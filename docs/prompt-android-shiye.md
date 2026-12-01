# 拾页 Android App 开发提示词

> <u>用途：把下面「提示词正文」整段贴给 AI 编码助手（Claude Code / Cursor / Android Studio Gemini 均可）。  
> 配套资源：`docs/ic_launcher-source.png`（应用图标源图），导出脚本 `apps/server/scripts/export-android-db.mjs`。</u>

---

## 提示词正文

### 0. 你的角色

你是一名资深 Android 工程师，精通 Kotlin、Jetpack Compose、Material 3 Expressive 与 SQLite 调优。请从零实现一个可直接编译运行（`./gradlew assembleDebug` 通过）的 Android 应用。不要产出伪代码或占位实现，所有功能都要真实可用。

### 1. 产品定义

- **应用名**：拾页
- **applicationId**：`com.shiye.reader`
- **一句话**：把网页采集平台积累的文章库装进口袋，随时翻阅。
- **形态**：**纯本地离线阅读器**，不联网、无账号、无后端。数据来自用户导入的 SQLite 文件。
- **目标用户**：自己用。允许 `minSdk 34`（Android 14）、`targetSdk 37`（Android 17），不需要兼容低版本。

### 2. 技术约束（硬性）

| 项   | 要求                                                                          |
| --- | --------------------------------------------------------------------------- |
| 语言  | Kotlin 2.x，协程 + Flow                                                        |
| UI  | **Jetpack Compose + Material 3**，`enableEdgeToEdge()`，禁止 XML 布局             |
| 架构  | 单 Activity + Navigation Compose，MVVM（ViewModel + StateFlow + UiState）       |
| 数据库 | **手写 `SQLiteOpenHelper`**，直接操作外部导入的 db 文件                                   |
| 依赖  | 只允许 androidx 官方库 + Coil(图片) + kotlinx-serialization。**不要引入 Hilt/Koin/Room** |
| 建库  | `applicationId com.shiye.reader`，`namespace` 同名，版本号 1.0.0                   |

**关于 Room 的红线**：这张库是外部生成的，**没有 `room_master_table`**，`Room.databaseBuilder().createFromAsset()` 会直接抛 *"Room cannot verify the data integrity"*。因此禁止使用 Room，也不要试图给它补建 Room 元数据表。用原生 `SQLiteDatabase` + 手写 DAO（返回 data class，Cursor 手动映射）。

### 3. 数据源：必须按真实 schema 实现

用户导入的 `.db` 是 SQLite 3 标准文件，**表全部是 `STRICT` 表**，UTF-8，`page_size=4096`。只读业务表 + 仅对 `article` 表做删除。请严格按下面字段实现（大小写敏感，字段名是驼峰）：

```sql
-- 文章主表（唯一要展示/搜索/删除的表）
CREATE TABLE "article" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "createdAt" TEXT, "updatedAt" TEXT,      -- ISO8601 UTC，形如 2026-11-30T08:31:02.756Z
  "siteId" INTEGER, "categoryId" INTEGER, "taskId" INTEGER,
  "title" TEXT, "url" TEXT,                -- url 上有唯一索引 ux_article_url
  "author" TEXT, "summary" TEXT,
  "content" TEXT,                          -- 清洗后的正文纯文本，平均 24 KB
  "rawHtml" TEXT,                          -- 原始 HTML，平均 46 KB，占库体积大头
  "coverUrl" TEXT,
  "extra" TEXT,                            -- JSON 字符串，可能为 NULL 或 "{}"
  "detailStatus" TEXT,                     -- pending | collected | failed
  "articleTime" TEXT
) STRICT;

-- 站点（用于筛选下拉与来源展示）
CREATE TABLE "site" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "name" TEXT, "domain" TEXT,
  "baseUrl" TEXT, "pluginName" TEXT, "status" TEXT, "description" TEXT, ...) STRICT;

-- 栏目
CREATE TABLE "category" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "siteId" INTEGER, "name" TEXT,
  "code" TEXT, "listUrl" TEXT, "ruleId" INTEGER, "enabled" INTEGER, "parentId" INTEGER, ...) STRICT;
```

要点：

1. **没有外键约束**（`foreign_keys` 关闭），`site`/`category` 可能被删而 `article.siteId` 仍指向旧 id → 关联查询必须用 `LEFT JOIN`，站点名取不到时显示"未知来源"，不能丢行。
2. `enabled` 等布尔字段是 `INTEGER` 0/1。
3. 时间统一按 **ISO8601 UTC 字符串**存储，SQL 里可直接字符串比较排序；展示时必须转本地时区（`Instant.parse` → `ZoneId.systemDefault()`），格式 `yyyy-MM-dd HH:mm`。
4. **列表查询绝不能 `SELECT *`**：`content` 和 `rawHtml` 合计占 95% 体积，列表只取 `id,title,url,author,summary,coverUrl,articleTime,detailStatus,siteId,categoryId,createdAt`。
5. 搜索用 `LIKE`：`title LIKE ? OR summary LIKE ? OR content LIKE ?`，必须自己转义用户输入中的 `%`、`_`、`\`（`ESCAPE '\'`）。文章量级约千条、正文 24 KB，`LIKE` 全表扫描约 100–300 ms，可接受；**若耗时 > 500 ms 再考虑在导入时建 FTS5 虚表**，不要一开始就上。
6. 导入的库文件头可能是 WAL 模式（`journal_mode=wal`）。打开时用 `SQLiteDatabase.openDatabase(path, null, OPEN_READWRITE)`，**不要用 `OPEN_READONLY`** —— 只读模式在 WAL 文件上会因无法创建 `-shm` 而报 `unable to open database file`。首次打开时执行一次 `PRAGMA journal_mode=DELETE`（失败可忽略），后续就不再依赖侧车文件。

### 4. 功能需求

#### 4.1 文章列表（首页）

- `LazyColumn` 无限滚动，**keyset 分页**（`WHERE id < :lastId ORDER BY id DESC LIMIT 30`），不要用 `LIMIT ? OFFSET ?`（深页会越来越慢）。
- 列表项卡片信息层级：
  - 标题（最多 2 行，`maxLines=2, overflow=Ellipsis`）
  - 摘要（最多 2 行，正文为空时回退到 `content` 前 120 字，注意流式截取不要整段读进内存）
  - 元信息行：`站点名 · 栏目名 · 相对时间`（今天显示"3 小时前"，7 天内显示"3 天前"，更早显示日期）
  - 右侧状态点：`pending` 灰点（待采详情）、`failed` 红点、`collected` 不显示
  - 有 `coverUrl` 时左侧 56dp 圆角缩略图，Coil 加载，失败静默降级为首字色块
- 顶部：搜索框（点击展开，防抖 300 ms）+ 筛选 chips 横向滚动（站点 / 栏目 / 状态）。
- 「更多筛选」打开 `ModalBottomSheet`：文章时间范围（`DateRangePicker`）、采集时间范围、排序字段（id / articleTime / createdAt）+ 升降序、重置按钮。
- 筛选条件变化时滚回顶部并重置分页。

#### 4.2 搜索

- 输入即搜（防抖 300 ms），命中关键词在标题与摘要中**高亮**（`AnnotatedString` + `SpanStyle(background)`）。
- 搜索结果为空时展示空态：插画 + "没有找到相关文章" + 「清除筛选」按钮。
- 搜索历史（最近 10 条，SharedPreferences 存），可单条删除与全部清空。

#### 4.3 详情

- 进入页面才查询完整字段（含 `content`、`extra`）。
- 布局：`LargeTopAppBar` + 折叠大标题；正文是可滚动 `Text`（`LineHeight = 1.7em`，字号可调：小/中/大，设置持久化）。
- 正文渲染规则：`content` 已是清洗后的纯文本，**按空行分段**渲染成段落间距 12dp 的多个 `Text`，不要整段塞一个 Text（否则无法分段）。
- 顶部信息条：站点 · 栏目 · 作者 · 发布时间；`extra` 里有键值对时以 chips 展示。
- 底部固定操作栏（3 个等宽按钮）：**原文** / **复制链接** / **删除**。
- 正文区域支持长按选择文字（`SelectionContainer`）。

#### 4.4 原文

- 点击「原文」用 **Chrome Custom Tabs**（`androidx.browser`）打开 `article.url`，未安装浏览器时降级 `Intent.ACTION_VIEW`。
- `url` 为空时按钮置灰并提示"该文章没有原文链接"。

#### 4.5 删除（单条 + 批量）

- 单条：详情页底部「删除」→ `AlertDialog` 二次确认（显示文章标题）→ `DELETE FROM article WHERE id = ?` → 返回列表并 `Snackbar` 提示「已删除」+「撤销」。
- 批量：列表**长按进入选择模式**，TopAppBar 切换为上下文模式（显示"已选 3 项"、全选、取消、删除图标）。删除走事务：`BEGIN; DELETE ...; COMMIT;`，分批每 100 条。
- **撤销实现**：删除前把整行数据（含 `content`、`rawHtml`）读进内存并保留最近一次操作，撤销时按原 id `INSERT OR REPLACE` 回写。只在一次删除操作内有效（Snackbar 消失即丢弃）。
- 删除需同步更新列表与内存中的分页状态，不要整页重刷。

#### 4.6 数据库管理（第二 Tab）

核心诉求：**可以切换 db 文件、添加、删除**。

- 存储结构：
  ```
  filesDir/db/<uuid>.db        每份导入的库
  filesDir/db/registry.json    索引：id, displayName, fileName, sizeBytes, articleCount, importedAt, userVersion
  ```
- 列表页每个库一张卡片：文件名、大小（MB）、文章数、导入时间、是否"当前使用"（高亮边框 + "使用中"徽标）。
- 操作：
  - **添加**：`ActivityResultContracts.OpenDocument`，过滤 `application/x-sqlite3`、`application/vnd.sqlite3`、`application/octet-stream` 三种 MIME，并同时校验扩展名 `.db/.sqlite/.sqlite3/.db3`。复制到 `filesDir/db/` 前先做校验：
    1. 前 16 字节必须是 `SQLite format 3\0`
    2. 打开后 `PRAGMA quick_check(1)` 返回 `ok`
    3. `sqlite_master` 里必须存在 `article` 表  
       任一失败 → 删除临时文件 + 明确报错（"这不是有效的拾页数据库"）
  - **切换**：关闭当前 `SQLiteDatabase` → 更新 `registry.json` 的 current → 重开连接 → 广播刷新所有页面（用一个 `AppDatabase` 单例持有 `MutableStateFlow<DbHandle>`，UI 订阅即可，不要重启进程）。
  - **删除**：当前使用中的库不允许直接删除，先提示"请先切换到其他数据库"；其他库删除时二次确认并删文件。
  - 删除/切换后，列表与详情页必须回到干净状态（清空分页、关闭已打开的详情）。
- 导入成功后若当前没有可用库，自动切换为当前库；若已有当前库，弹 `Snackbar`「已导入，是否切换？」。

#### 4.7 文件关联（从文件管理器直接打开）

必须能注册为 `.db/.sqlite` 的打开方式，用户在系统文件管理里点文件 → "打开方式" → 能选到「拾页」。

`AndroidManifest.xml` 里的 Activity 需要这些 intent-filter（`scheme` 只声明 `content` 与 `file`，Android 7+ 实际只会走 `content://`）：

```xml
<intent-filter android:label="用拾页打开">
    <action android:name="android.intent.action.VIEW" />
    <category android:name="android.intent.category.DEFAULT" />
    <category android:name="android.intent.category.BROWSABLE" />
    <data android:scheme="content" android:mimeType="application/x-sqlite3" />
    <data android:scheme="content" android:mimeType="application/vnd.sqlite3" />
    <data android:scheme="content" android:mimeType="application/octet-stream"
          android:pathPattern=".*\\.db" />
    <data android:scheme="content" android:mimeType="application/octet-stream"
          android:pathPattern=".*\\.sqlite" />
    <data android:scheme="file" android:mimeType="*/*"
          android:pathPattern=".*\\.db" />
</intent-filter>
```

处理逻辑：`onCreate`/`onNewIntent` 读取 `intent.data`，用 `contentResolver.openInputStream(uri)` 走与 4.6 完全相同的「导入 → 校验 → 询问是否切换」流程。注意：

- 很多文件管理器把 `.db` 报成 `application/octet-stream`，所以 `pathPattern` 分支不能省；但 `pathPattern` 对 `content://` 的匹配依赖 provider 给的路径，命中率不稳定，因此**另外提供"用拾页打开"的显式入口**（数据库页的"从文件导入"按钮）作为兜底。
- 同一文件重复打开时按 `sizeBytes + 文件名` 判断，已存在则直接提示"该数据库已导入，是否切换"。

### 5. UI / 视觉规范

- **风格**：Material 3 Expressive，圆角 20–28dp，留白充足，浅色为主、跟随系统深浅色 + **动态取色**（Android 12+ `dynamicLightColorScheme` / `dynamicDarkColorScheme`，低版本回退到自定义种子色 `#2F6F5E` 墨绿）。
- **字体**：标题 `Medium` 字重 + 收紧字距（`letterSpacing = (-0.3).sp`），正文 `Normal`，数字等宽（时间、条数用 `FontFeatureSettings "tnum"`）。
- **动效**：
  - 列表首屏错位淡入（每项延迟 30 ms，最多 8 项）
  - 详情页大标题随滚动折叠
  - 删除用 `animateItemPlacement` 移除，不整列表跳动
  - 切换数据库时全屏淡入过渡，不闪白
- **状态设计**（三个必须都有）：
  - 加载态：骨架屏（灰块 + shimmer），**不要用转圈**
  - 空态：图形 + 一句说明 + 主行动按钮（如"导入数据库"）
  - 错误态：明确原因 + 重试按钮（例如"数据库被占用，无法读取"）
- **触控**：所有可点区域 ≥ 48dp；列表项提供 `Ripple`；多选模式下禁用下拉刷新。
- **底部导航**：两个 Tab —— 文章 / 数据库（图标：`Icons.AutoMirrored.Outlined.MenuBook`、`Icons.Outlined.Storage`），使用 `NavigationBar`。设置（字号、主题、关于）放右上角溢出菜单。

### 6. 应用图标

源图已提供：`docs/ic_launcher-source.png`（1024×1024）。请据此生成 **adaptive icon**：

- 前景层 `ic_launcher_foreground.xml`（矢量或 432dp PNG）：图形需落在 **108dp 画布中央 66dp 安全区**内，四周留白，不要贴边。
- 背景层：纯色 `#F5F1E8`（纸白）。
- 同时提供 **Android 13+ 主题图标**（`monochrome` 单色层，纯 `#000000` 剪影）。
- 生成 `mipmap-anydpi-v26/ic_launcher.xml` 与 `ic_launcher_round.xml`，并补齐 mdpi~xxxhdpi 各密度 PNG 兜底。
- 图标禁止出现文字、字母、拼音。

### 7. 性能与边界

- 首次启动无数据库时，直接进空态引导导入，**不要崩溃**、不要反复弹 Toast。
- 60 MB 级 db 首次 `quick_check` 可能耗时 1–2 s，放在 `Dispatchers.IO`，UI 显示进度。
- 所有数据库操作必须在 `Dispatchers.IO`；查询用 `rawQuery` + 手写 Cursor 映射，注意 `cursor.use { }` 防泄漏。
- 文章量级 900+（可能增长到数万），列表 `Paging` 不必上，自己维护链表即可；但必须做 `remember` 缓存避免滚动时重复查询。
- 进程被杀后恢复：记住当前 tab、筛选条件、滚动位置（`SavedStateHandle`）。
- 删除操作不可撤销出 Snackbar；不提供"清空全部"这种危险入口。

### 8. 验收清单（自检，逐条确认）

- [ ] 空环境启动 → 引导页 → 导入 `sample.db` → 正常列出文章
- [ ] 搜索"斗罗"能命中，标题高亮，清空后恢复全量
- [ ] 按站点 + 状态筛选组合生效，切 tab 回来条件保留
- [ ] 详情页正文分段正确、可调字号、原文用 Custom Tabs 打开
- [ ] 单条删除有二次确认，撤销后文章回到原位置
- [ ] 长按多选删除 10 条，列表不闪烁，计数正确
- [ ] 导入第二个 db → 切换 → 文章数变化 → 旧库状态保留
- [ ] 删除非当前库成功；删除当前库被拦截并提示
- [ ] 文件管理器点 `.db` 能选到「拾页」并完成导入
- [ ] 深色模式、动态取色、横屏、字号 200% 均不破版
- [ ] `./gradlew lint` 无 error，`assembleDebug` 通过

### 9. 不要做的事

- 不要用 Room、不要用 XML 布局、不要引入后端或网络请求
- 不要修改 `article` 表结构，不要写 `rawHtml`（本应用只读它、不生成它）
- 不要在列表查询里 select `content` / `rawHtml`
- 不要为了"兼容老设备"降低 `minSdk`
- 不要用 `LIMIT/OFFSET` 分页
- 不要隐藏删除的不可逆性（必须有确认）

---

## 附：如何生成测试用数据库

```bash
node apps/server/scripts/export-android-db.mjs \
  --src database/webcrawler.db \
  --out dist/android-export.db \
  --drop-html --user-version 1
```

若要测"详情页原始 HTML"路径，去掉 `--drop-html`。
