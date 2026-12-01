# 拾页 · 局域网同步服务端设计

> 客户端方案已定：**系统相机拍照 → ZXing core 解码二维码 → 拉取快照**。
> 这份文档只讲服务端：新增什么、怎么实现、现有代码改哪几行。

---

## 0. 核心决策：开第二个端口，不要动管理端

这是整份设计里最重要的一条。

现有服务 `HOST` 默认 `127.0.0.1`（`apps/server/src/server/config.ts:57`），所有 `/api/*` **没有任何鉴权**。如果图省事把 `HOST` 改成 `0.0.0.0`，等于把删除文章、改采集规则、看代理密码这些接口全部暴露给同网段所有人——只加一个 `X-Sync-Token` 也救不了，因为管理端接口不认这个 token。

**正确做法：两个 HTTP 实例。**

```
127.0.0.1:5178   管理端（保持现状，永不出网）
0.0.0.0:5179     同步端（只挂 /api/sync/*，全部只读）
```

同步端是一个独立的 H3 实例，路由表里**只有同步接口**，物理上不存在能写库的路径。这样：

- token 泄漏 → 最坏情况是别人能下载你的文章库，不能删、不能改、不能碰代理配置
- 同步端可以随时关闭（配一个开关），关掉后手机立刻连不上
- 不需要给现有 `/api/*` 补鉴权，改动面小

代码上就是 `index.ts` 里多一个 `serve()`：

```ts
// apps/server/src/server/index.ts
const server = serve(app, { port: config.port, hostname: config.host })

// 新增：局域网同步端（仅当 config.syncEnabled）
let syncServer: Awaited<ReturnType<typeof serve>> | null = null
if (config.syncEnabled) {
  const syncApp = createSyncApp({ logger })
  syncServer = serve(syncApp, { port: config.syncPort, hostname: '0.0.0.0' })
  logger.info('同步端已监听', { url: `http://${lanIp()}:${config.syncPort}` })
}
```

`config.ts` 加两个字段：`syncEnabled`（env `SYNC_ENABLED=1`）、`syncPort`（env `SYNC_PORT`，默认 `5179`）。

---

## 1. 全流程时序

```
[PC] 启动服务（SYNC_ENABLED=1）
  │  打印局域网地址，如 192.168.1.10:5179
  │  内存生成配对码 4F7K2M9  (TTL 300s，一次性)
  ▼
[PC 设置页] 显示二维码：SHIYE://192.168.1.10:5179/4F7K2M9
  │                      （40 字符，QR 版本 3，好拍好识别）
  ▼
[手机] 点"拍照连接" → 系统相机拍屏幕 → ZXing 解码 → 解析出 host/port/code
  │
  │  POST http://host:port/api/sync/pair   { "code": "4F7K2M9" }
  ▼
[PC] 校验配对码（存在、未过期、未用过、失败次数 < 5）
  │  返回 { token: "3f9c...（32 hex）", serverName, version }
  ▼
[手机] 保存 token（EncryptedSharedPreferences）
  │
  │  GET /api/sync/databases        Header: X-Sync-Token
  ▼
[PC] 返回库列表 [{ name, sizeBytes, articleCount, snapshotId, modifiedAt }]
  │
[手机] 用户选一个库
  │  GET /api/sync/info?db=webcrawler.db
  ▼
[PC] { snapshotId, sizeBytes, articleCount, userVersion, schemaVersion }
  │
  ├─ snapshotId 与本地已导入的一致 → 手机提示"已是最新"，结束
  ▼
[手机] GET /api/sync/snapshot?db=webcrawler.db
  │     Range: bytes=0-               （断点续传时带实际偏移）
  ▼
[PC] 生成快照（首次 ~1-3s，之后命中缓存）
  │  200/206 + Content-Length + ETag + X-Content-SHA256
  │  createReadStream 流式下发
  ▼
[手机] 写 .download 临时文件 → 校验 SHA256 → 原子替换 → 切换当前库
```

**后续更新只走到第 6 步**：比对 `snapshotId`，不一致才下载。

---

## 2. 二维码内容格式（受客户端"拍照解码"约束）

客户端用 ZXing 解静态照片，**payload 越短越稳**。别把 32 位 token 放进二维码（版本 6~7，模块变密，拍屏幕容易失败）。

```
SHIYE://192.168.1.10:5179/4F7K2M9
  ↑       ↑           ↑    ↑
协议  局域网 IP      端口  6 位配对码
```

- 总长 30~45 字符，大写字母数字 + `://./`，ZXing 会用 **alphanumeric 模式**编码 → QR 版本 3（29×29）
- 配对码字符集去掉易混的 `0 O 1 I L`，用 `23456789ABCDEFGHJKMNPQRSTUVWXYZ`
- 解析容错：客户端对大小写、`shiye://`/`SHIYE://`、末尾 `/` 都做归一化

生成方式给两个选择：

- **推荐**：服务端只返回 JSON（地址 + 配对码），**二维码由 Web 前端画**（`qrcode` 库），后端不加依赖
- 或者服务端出图：`GET /api/sync/qr.png` 用 `qrcode` 包 `toBuffer`，`errorCorrectionLevel: 'M'`、`margin: 4`、`width: 320`

---

## 3. 鉴权设计

### 3.1 长期 token

```
database/sync-token.txt   32 字节 hex，文件权限 0600
```

- 首次启动不存在则生成
- 请求头 `X-Sync-Token` 传递（**不要放 query**，访问日志会原样记下来）
- 比较用 `crypto.timingSafeEqual`，长度不等先 return false（否则它自己会抛异常）
- 重置：`POST /api/sync/token/reset`，**只允许来自 127.0.0.1 的请求**（同步端在局域网，靠这一条防远程重置）

### 3.2 配对码

```ts
interface PairCode {
  code: string          // 6 位
  expiresAt: number     // Date.now() + 300_000
  used: boolean
  failures: number
}
```

- 内存 `Map<string, PairCode>`，**不进数据库**（重启即失效，这是特性）
- 一次性：配对成功立即 `used = true`
- 失败计数按 IP 累计，**5 次锁定 60 秒**（防 6 位码暴力枚举：36^6 也不小，但没必要留口子）
- 设置页提供"重新生成"按钮 → `POST /api/sync/pair/new`（仅本机）

> 为什么不用 JWT / 签名：这是单用户局域网工具，token 就是共享密钥，越简单越好维护。签名方案只会让你在时钟偏移和密钥轮换上多踩两个坑。

---

## 4. 接口清单

全部挂在同步端 `:5179`，前缀 `/api/sync`，除 `pair` 外都要求 `X-Sync-Token`。

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| POST | `/api/sync/pair` | 配对码 | 换长期 token |
| GET | `/api/sync/databases` | token | 可导入的库列表 |
| GET | `/api/sync/info?db=` | token | 单个库的元信息与快照标识 |
| GET | `/api/sync/snapshot?db=&slim=1` | token | 二进制流，支持 Range |
| POST | `/api/sync/token/reset` | 仅本机 | 重置 token，旧 token 立即失效 |
| POST | `/api/sync/pair/new` | 仅本机 | 重新生成配对码 |
| GET | `/api/sync/health` | 无 | 供客户端探测连通性，返回 `{ ok: true }` |

### 响应示例

```jsonc
// GET /api/sync/databases
{
  "serverName": "WebCrawler",
  "version": "0.8.0",
  "databases": [
    { "name": "webcrawler.db", "sizeBytes": 136100864, "articleCount": 925,
      "snapshotId": "7f3a91c2d8e4", "modifiedAt": "2026-12-01T01:58:12.000Z",
      "userVersion": 0 }
  ]
}

// GET /api/sync/info?db=webcrawler.db
{
  "name": "webcrawler.db", "sizeBytes": 136100864, "articleCount": 925,
  "snapshotId": "7f3a91c2d8e4", "userVersion": 0, "schemaVersion": 12,
  "slim": false, "snapshotCached": true
}
```

`articleCount` 要开库查 `SELECT COUNT(*)`，130 MB 上约 30–80 ms，**按 `snapshotId` 缓存 5 分钟**，别每次列表都查。

---

## 5. 快照生成（全篇最容易出错的地方）

### 5.1 为什么不能直接 `createReadStream(dbFile)` 发出去

三个理由，每一个都足以造成事故：

1. **WAL 撕裂**：库处于 WAL 模式，主库文件在 checkpoint 过程中会有一段时间不是自洽状态，文件级拷贝可能读到半页，拷出来的库 `quick_check` 直接报错。
2. **并发写**：抓取任务正在写入时，你发出去的是一份"某一瞬间的字节序列"，但它不对应任何事务边界。
3. **体积**：库里有大量空闲页（你的库 136 MB，实际数据约 60 MB），整份发出去是浪费一半带宽。

### 5.2 用 `VACUUM INTO`

```ts
// lib/snapshot-cache.ts
import { DatabaseSync } from 'node:sqlite'

export async function buildSnapshot(srcFile: string, outFile: string): Promise<void> {
  if (existsSync(outFile)) return                     // 已存在直接复用
  const tmp = outFile + '.tmp'
  rmSync(tmp, { force: true })
  const db = new DatabaseSync(srcFile)                // 只读打开也够用
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec(`VACUUM INTO '${tmp.replace(/\\/g, '/')}'`)  // 注意：目标文件必须不存在
  db.close()
  renameSync(tmp, outFile)                            // 生成完成才原子改名，避免半成品被读到
}
```

`VACUUM INTO` 给你的是：**一致性快照 + 已合并 WAL + 无空闲页**。136 MB 的库耗时约 1–3 秒，60 MB 约 1 秒。

### 5.3 缓存与单飞

```
tmp/sync/<dbName>-<snapshotId>.db        快照本体
tmp/sync/<dbName>-<snapshotId>.json      元信息（sha256、size、articleCount）
```

- `snapshotId = sha256(fileName + mtimeMs + size + userVersion).slice(0, 12)`
- **单飞（single-flight）**：`Map<string, Promise<string>>`，同一个库的并发请求共享一个生成 Promise。否则 3 个客户端同时连，会跑 3 次 `VACUUM INTO`，把磁盘 IO 打满
- **清理**：启动时清空 `tmp/sync/`；运行期每个库只保留最新 1 份，旧的在生成成功后删掉
- **磁盘检查**：生成前 `statfs` 或简单比对剩余空间 < 2×库大小就拒绝，返回 507

### 5.4 `slim` 参数

`slim=1` 时快照里 `UPDATE article SET rawHtml = NULL`（体积降到 44%）。**注意：slim 库不能再写回**，客户端要按只读处理。如果以后要做"手机端编辑回传"，只能用非 slim。

---

## 6. 流式下发与断点续传

```ts
// routes/sync.ts 片段
const size = statSync(file).size
const range = getHeader(event, 'range')          // 形如 bytes=1048576-
let start = 0
if (range) {
  const m = /^bytes=(\d+)-(\d*)$/.exec(range.trim())
  if (m) start = Number(m[1])
  if (start >= size) {
    return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } })
  }
}
const end = size - 1
const stream = createReadStream(file, { start, end })

return new Response(Readable.toWeb(stream) as ReadableStream, {
  status: start > 0 ? 206 : 200,
  headers: {
    'content-type': 'application/vnd.sqlite3',
    'content-length': String(end - start + 1),
    'accept-ranges': 'bytes',
    'etag': `"${snapshotId}"`,
    'x-content-sha256': sha256OfSnapshot,
    'x-article-count': String(articleCount),
    'x-user-version': String(userVersion),
    'cache-control': 'no-store',
    ...(start > 0 ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
  },
})
```

要点：

1. **`If-None-Match` 命中 `ETag` → 返回 304**，客户端就不用下载了（这是"已是最新"的实现）
2. **HEAD 请求要能返回同样的头**（客户端先拿 `Content-Length` 和 ETag，再决定下不下）
3. **不要对 `.db` 开 gzip**。SQLite 文件接近熵上限，压缩率个位数，纯烧 CPU 还增加延迟。如果前面挂 nginx，显式 `gzip off` 或在响应里带 `Content-Encoding: identity`
4. **客户端断开要销毁流**：`event.node.req.on('close', () => stream.destroy())`，否则用户取消下载后服务端还在读磁盘
5. **只支持单段 Range**，多段（`bytes=0-99,200-299`）直接当 200 全量处理，不值得实现

---

## 7. 现有代码要改哪里（精确清单）

| 文件 | 改动 |
| --- | --- |
| `server/config.ts:57` | 新增 `syncEnabled` / `syncPort`，默认 `false` / `5179` |
| `server/index.ts:17` 后 | 条件启动第二个 H3 实例，退出时一并 `close()` |
| `server/app.ts` | **不动**。同步端是独立 app，不注册进现有路由表 |
| 新增 `server/lib/sync-auth.ts` | token 读写、`timingSafeEqual` 校验、配对码 Map、限流 |
| 新增 `server/lib/snapshot-cache.ts` | `buildSnapshot` / 单飞 / 清理 / sha256 |
| 新增 `server/server/sync-app.ts` | `createSyncApp()`：H3 实例 + 三个中间件（日志、本机限定、token）+ 路由 |
| 新增 `server/routes/sync.ts` | 6 个 handler，复用 `listDatabaseFiles()` |
| `web/src/views/SettingsView.vue` | 加"局域网同步"卡片：开关、地址、二维码、配对码、倒计时、重置按钮 |

`lib/database-registry.ts` 的 `DatabaseFileInfo` 已经有 `name/file/size/modifiedAt/selected`，**够用**，不用改；`listDatabaseFiles()` 直接复用。

---

## 8. 安全清单

- [ ] 同步端路由表里**没有任何写操作**（代码审查时看一遍 route 数组的 method）
- [ ] `db` 参数必须过 `isValidDatabaseName()`（已存在，正则限定 `.db/.sqlite/.sqlite3`，天然防路径穿越）
- [ ] 解析出的绝对路径必须 `startsWith(getDataDir())` 二次校验
- [ ] `pair` 接口限流：同 IP 5 次/分钟，失败 5 次锁 60s
- [ ] `token/reset`、`pair/new` 只接受 `127.0.0.1` / `::1`
- [ ] 日志里 token 脱敏（只留前 4 后 4）
- [ ] 进程退出时删除 `tmp/sync/`
- [ ] 不记录完整 URL query（避免 `?db=` 之外的东西进日志）

---

## 9. 错误码约定

| HTTP | code | 客户端行为 |
| --- | --- | --- |
| 401 | `NO_TOKEN` | 清本地 token，回到配对页 |
| 403 | `BAD_TOKEN` | 同上 |
| 400 | `BAD_CODE` | 提示"配对码不正确"，留在当前页 |
| 429 | `PAIR_LOCKED` | 提示"尝试过多，请 60 秒后重试" |
| 404 | `DB_NOT_FOUND` | 刷新库列表 |
| 412 | `SCHEMA_TOO_NEW` | 提示"请升级拾页"（服务端 `schemaVersion` 大于客户端支持值） |
| 416 | `RANGE_INVALID` | 丢弃临时文件，从 0 重下 |
| 507 | `NO_SPACE` | 提示"服务端磁盘空间不足" |

---

## 10. 实施顺序

1. `sync-auth.ts` + `config` 开关 + 第二个 `serve()`：先做到 `curl http://ip:5179/api/sync/health` 能通
2. `databases` / `info` 两个只读接口 + 前端设置页显示地址和配对码
3. `snapshot-cache.ts` + `snapshot` 接口（先不实现 Range，能下完整文件即可）
4. 补 Range / ETag / 304 / HEAD
5. `pair` 换 token + 限流 + 本机限定
6. 前端二维码（`qrcode` 库）+ 配对码倒计时
7. 收尾：清理策略、错误码、退出清理

按这个顺序，每一步都能独立验证，不会出现"写完了但连不上、不知道哪一层的问题"。

---

## 附：curl 自测

```bash
# 1. 健康检查（不需要 token）
curl -s http://192.168.1.10:5179/api/sync/health

# 2. 配对码换 token
curl -s -X POST http://192.168.1.10:5179/api/sync/pair \
  -H 'content-type: application/json' -d '{"code":"4F7K2M9"}'

# 3. 库列表
curl -s http://192.168.1.10:5179/api/sync/databases -H "X-Sync-Token: $TOKEN"

# 4. 只取头部（看大小与 ETag）
curl -sI "http://192.168.1.10:5179/api/sync/snapshot?db=webcrawler.db" \
  -H "X-Sync-Token: $TOKEN"

# 5. 断点续传的最后 1MB，验证 206 与 Content-Range
curl -s -o /dev/null -D - -H "X-Sync-Token: $TOKEN" \
  -H "Range: bytes=$(( $(stat -c%s /tmp/x.db) - 1048576 ))-" \
  "http://192.168.1.10:5179/api/sync/snapshot?db=webcrawler.db"
```
