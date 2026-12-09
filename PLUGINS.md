# 插件开发指南

一句话：**插件是服务端源码的一部分**。在 `apps/server/src/plugins/` 下新建一个 `.ts` 文件，用 `definePlugin` 定义并 `export default`，重启服务就能用——**不用在任何地方登记**，服务端启动时自动扫描目录。

- 适用版本：核心 `0.8.x`（`PLUGINS_PACKAGE.version = 0.8.0`）
- 相关源码：
  - `apps/server/src/plugin-system/sdk.ts` — 编写入口 `definePlugin`、类型约束与运行时兜底校验
  - `apps/server/src/plugin-system/types.ts` — 契约、返回值结构、`PluginContext`
  - `apps/server/src/plugin-system/index.ts` — 内存注册表 `PluginRegistry`（按 id / 阶段取插件）
  - `apps/server/src/plugins/index.ts` — 启动时递归扫描目录、汇总清单、收集加载失败项
  - `apps/server/src/server/services/plugin-service.ts` — 启动注册、列表、启停、错误日志
  - `apps/server/src/core/engine.ts` — 引擎接入（列表插件 / 详情插件 / 解析器插件链）
- 现成示例：[`demo-fixture.ts`](apps/server/src/plugins/demo-fixture.ts)（最简）、[`examples/example-flow-news.ts`](apps/server/src/plugins/examples/example-flow-news.ts)（全流程，可直接照抄）、[`examples/example-parser-clean.ts`](apps/server/src/plugins/examples/example-parser-clean.ts)（解析器）

---

## 1. 三分钟写第一个插件

新建 `apps/server/src/plugins/my-site.ts`：

```ts
import { definePlugin, type FlowListItem } from '../plugin-system/sdk.js'

export default definePlugin({
  config: {
    id: 'my-site',          // 规则里引用这个 id，改动会断掉已有规则
    name: '我的站点',
    type: 'flow',
    version: '1.0.0',
    description: '演示站点',
  },

  async getList(url, ctx) {
    // headersFor(url)：按目标地址取「站点级 + 规则 + 运行选项」合并后的请求头
    const response = await ctx.request.get(url, { headers: ctx.headersFor(url) })
    if (!response.ok) throw new Error(`列表页打不开：HTTP ${response.status}`)

    const doc = ctx.parser.parseHtml(response.text)
    const links: FlowListItem[] = []
    for (const item of doc.selectAll('.item')) {
      const anchor = item.selectFirst('a')
      const href = anchor?.attr('href')
      if (!anchor || !href) continue
      links.push({
        url: ctx.parser.resolveUrl(href, response.finalUrl),
        title: ctx.parser.cleanText(anchor.text()),
      })
    }
    return links
  },

  async getDetail(url, ctx) {
    const response = await ctx.request.get(url, { headers: ctx.headersFor(url) })
    if (!response.ok) throw new Error(`详情页打不开：HTTP ${response.status}`)

    const doc = ctx.parser.parseHtml(response.text)
    const title = ctx.parser.cleanText(doc.selectFirst('h1')?.text() ?? '')
    // 拿不到标题就 throw：引擎会把这一篇记为失败，而不是塞一条空标题进库
    if (!title) throw new Error('没有解析到标题')
    return { title, content: doc.selectFirst('.content')?.html() ?? '' }
  },
})
```

**不用再改任何文件**：`src/plugins/index.ts` 在模块加载时递归扫描同目录，把所有导出的插件收进清单，进程启动时注册一次。

重启服务后，规则测试器的「列表插件 / 详情插件」下拉里就能选到它；保存到规则里则是在 `list.plugin` / `detail.plugin` 填同一个 `id`。

### 目录约定

```
apps/server/src/plugins/
├── index.ts                    # 汇总入口：自动扫描，永远不用编辑它
├── demo-fixture.ts             # 平铺
├── news/site-a.ts              # 可以按站点 / 业务建子目录
└── examples/                   # 可以任意套目录
    ├── example-flow-news.ts
    └── example-parser-clean.ts
```

扫描规则（`collectPluginFiles`）：

| 规则 | 说明 |
| --- | --- |
| 递归子目录 | 层级不限，按站点 / 业务分组更清楚 |
| 只收与 `index.ts` 同扩展名的文件 | 开发期 `.ts`，构建后 `.js` |
| 跳过 `.` 与 `_` 开头的**文件和目录** | `_shared.ts`、`_draft/` 这类私有物不会进清单 |
| 跳过 `node_modules`、`*.d.ts` | — |
| 只排除根目录的 `index.ts` | 子目录里的 `index.ts` 照样可以是插件 |
| 按路径排序加载 | 注册表、日志、界面列表的顺序稳定 |

导出写法两种都认：`export default definePlugin({...})` 优先，其次 `export const plugin = definePlugin({...})`。

**同一个 `config.id` 出现两次**时，后加载的那个会被跳过并记一条失败日志（常见于构建残留让新旧两份同时存在），不会静默覆盖。

---

## 2. 两种插件，四个函数

| 类型 | `config.type` | 可实现的函数 | 职责 |
| --- | --- | --- | --- |
| 全流程 | `flow` | `getList(url, ctx)` / `getDetail(url, ctx)` | 自己抓页面、自己解析；规则里只填分页方式（或什么都不填） |
| 解析器 | `parser` | `parseList(url, fields, ctx)` / `parseDetail(url, fields, ctx)` | 平台已抽好字段，插件做二次加工 |

- **两个函数可以只写任意一个**：只写 `getList` 就只出现在「列表插件」下拉里，只写 `getDetail` 就只出现在「详情插件」下拉里。
- 能力不用声明，由实现的函数推导（`pluginSlots()`），不存在「声明了但没实现」的错配。界面上的中文类型也由此得来：`列表插件` / `详情插件` / `列表 + 详情插件` / `解析器（列表 + 详情）`。
- 类型与函数必须匹配：`flow` 里写 `parseList`、`parser` 里写 `getList`，编译期就报错。

解析器插件的最小例子（只改字段、不碰网络）：

```ts
import { definePlugin } from '../plugin-system/sdk.js'

export default definePlugin({
  config: { id: 'my-clean', name: '我的清洗', type: 'parser' },

  async parseList(_url, fields, ctx) {
    return { ...fields, title: ctx.parser.cleanText(String(fields.title ?? '')) }
  },

  async parseDetail(_url, fields, ctx) {
    return { ...fields, content: ctx.parser.cleanHtml(String(fields.content ?? '')) }
  },
})
```

---

## 3. 返回值结构

类型定义在 `plugin-system/types.ts`，`definePlugin` 会按它检查你的返回值。

**`getList` → `FlowListItem[]`**

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `url` | ✅ | 文章地址。相对地址请用 `ctx.parser.resolveUrl()` 补全；非 `http(s)` 的条目会被引擎丢弃 |
| `title` `author` `summary` `content` `coverUrl` `articleTime` | | 列表阶段就能拿到的字段，直接挂到链接上；`articleTime` 可给原始字符串，入库前统一转 ISO 8601 |
| `extra` | | 自定义字段，作为该条的 `metadata` 往下传（详情阶段会与 `sourceUrl` / `listTitle` 合并） |

**`getDetail` → `FlowDetailResult`**

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `title` | | 省略时继承列表阶段拿到的标题；详情和列表都没有标题时这一篇记为失败（「缺少标题」），不入库 |
| `url` | | 页面里抽到的规范地址。**引擎始终用列表链接的地址**，这里返回值只作参考（写了也不会改变去重结果） |
| `author` `summary` `content` `coverUrl` `articleTime` `extra` | | 同 `getList` |

**`parseList` / `parseDetail` → `ArticleFields`（`Record<string, unknown>`）**

拿到的是 `url` + 当前字段对象，返回的对象**直接用于保存**。不想改就原样 `return fields`。

---

## 4. `ctx` 提供什么

| 能力 | 说明 |
| --- | --- |
| `ctx.request` | 平台请求器：`get` / `post` / `getText` / `getJson`。**纯 HTTP，不执行 JS**；已绑定本次运行的代理，SSRF 校验、重定向、超时、响应体上限由平台统一处理。响应是 `{ status, ok, headers, text, body, finalUrl, redirects, setCookies, contentType, charset, isText, elapsedMs, json() }`。单次请求传 `{ proxy: null }` 可强制直连。**不要自己造 HTTP 客户端** |
| `ctx.headers` | 本次运行针对 `context.url` 的生效请求头（已按站点域名校验过） |
| `ctx.headersFor(url)` | 按**目标地址**解析生效请求头：同域返回合并结果，跨域返回 `{}`。用 `ctx.request` 抓任意地址时都该传它，见下一节 |
| `ctx.fetchPage(url)` | 按本次运行的模式抓页面：`browser` 模式走浏览器渲染，返回 `{ html, finalUrl, status }`。与引擎内部抓取同一条路径（代理 / SSRF / 超时一致），插件不需要（也不该）自己 launch 浏览器 |
| `ctx.proxy` / `ctx.mode` | 本次运行使用的代理与模式，只读。测试器里选的 Browser / 代理会原样传进来 |
| `ctx.parser` | `parseHtml` / `count` / `extractText` / `extractHtml` / `extractAttribute` / `extractList` / `extractObject` / `extractFields` / `extractJsonFields` / `extractJsonPath` / `cleanText` / `cleanHtml` / `htmlToText` / `extractImages` / `resolveUrl` / `normalizeUrl` / `selectWithin`；`parseHtml` 返回的文档另有 `selectAll` / `selectFirst` |
| `ctx.html2object(html, schema, removeSelector?)` | request-pack 的整页解析器：按 schema 一次把 HTML 解析成结构化对象，**返回类型自动推导**。与 `ctx.schema` 搭配使用，插件里不用再 import request-pack |
| `ctx.schema` | `html2object` 的字段构造器：`text` / `html` / `attr` / `json`（解析 JSON-LD）/ `loop`（列表）/ `object`（嵌套）/ `nullable`（未匹配返回 null） |
| `ctx.site` / `ctx.category` | 本次运行的站点与栏目快照（`id` / `name` / `domain` / `baseUrl`；栏目含 `listUrl`），只读 |
| `ctx.rule` | 本次运行的**生效规则**快照：`{ id?, version, config }`，`config` 是「站点默认 < 栏目 < 任务覆盖」合并后的完整规则 |
| `ctx.requestOptions` | 本次运行的请求级配置（超时 / 请求头 / 编码 / 重试等），只读 |
| `ctx.logger` | `info` / `warn` / `error`，写入任务日志（`stage=plugin`）。不要用 `console` |
| `ctx.siteId` / `ctx.categoryId` | 当前站点与栏目 id（同 `ctx.site.id` / `ctx.category.id`） |

### 4.1 站点请求头与登录态

站点可以在「站点 → 请求头」里维护任意请求头（Cookie、`Authorization` 等），采集时按域名自动注入。插件要主动用上它：

```ts
const response = await ctx.request.get(url, { headers: ctx.headersFor(url) })
```

- 合并顺序与引擎一致：**站点级 < 规则 `request.headers` < 本次运行选项**；
- **跨域返回 `{}`**：站点 Cookie 只发给站点自己的域，插件里抓微信公众号、图片 CDN 时不会误带；
- `ctx.headers` 是 `context.url` 的现成结果，等价于 `ctx.headersFor(context.url)`；
- 响应里的 `Set-Cookie` **只有走 `ctx.fetchPage` 才会回写**站点请求头；用 `ctx.request` 抓到的 `Set-Cookie` 不会落库，需要续期登录态就让插件走 `ctx.fetchPage`。

### 4.2 几个容易踩的点

- **`ctx.request` 吃不到浏览器**：它在任何模式下都是 HTTP。页面靠 JS 渲染（SPA、无限滚动）时必须用 `ctx.fetchPage`，否则拿到的只是空壳 HTML。
- **`ctx.request` 走代理，但不受任务限速约束**：限速器只管「文章与文章之间」的间隔，插件在 `getList` 里循环发一百个请求不会被它拦住，需要自己控制节奏。
- **重试默认关闭**：`ctx.request.get(url)` 的 `retries` 默认 0，且只有 `GET` / `HEAD` 会重试；需要时显式传 `{ retries: 2 }`。
- **4xx / 5xx 不会抛错**：`ctx.request.get` 返回的是响应对象，必须自己判 `response.ok`（或 `status`）。忘了判就会把错误页当成正常页面解析，最后得到一堆空字段。
- **别把大响应整个塞进正文**：`content` 请自己过一遍 `ctx.parser.cleanHtml`，不要把整页 `<html>` 丢进去。**插件路径不经过管道的清洗步骤**——服务端不会替你清 `content`，只有前端渲染时会再清洗一次。

### 4.3 整页解析：`ctx.html2object`

```ts
async getDetail(url, ctx) {
  const response = await ctx.request.get(url, { headers: ctx.headersFor(url) })
  const data = ctx.html2object(response.text, {
    title: ctx.schema.text('.detail-wrapper h3.title'),
    author: ctx.schema.nullable(ctx.schema.text('.author')),
    content: ctx.schema.html('.context'),
    tags: ctx.schema.loop('.tag', ctx.schema.text('')),
  })
  if (!data.title) throw new Error('没有解析到标题')
  return { title: data.title, author: data.author ?? '', content: data.content, extra: { tags: data.tags } }
}
```

需要第三方包时直接 `pnpm add <pkg> --filter @webcrawler/server`，在插件里正常 `import`——插件和服务端同一个编译单元。但**解析 HTML、发请求这两件事优先用 `ctx` 提供的能力**，重复引一份 `cheerio` 只会让构建变重。

---

## 5. 规则里怎么挂插件

### 5.1 全流程插件

```jsonc
{
  "list": { "plugin": "my-site" },
  "detail": { "plugin": "my-site" }
}
```

- `list.plugin` 与 `list.itemSelector` 二选一：配了 `list.plugin` 后 `itemSelector` 不再参与提取（引擎先看插件）；同时配 `linkSelector` / `titleSelector` 会被规则校验直接拒绝；
- `detail.plugin` 与 `detail.fields` 二选一，同时配会被拒绝；
- 列表阶段**可以不配 `pagination`**：插件自己拿到一页地址就返回一页条目，翻页交给平台。

### 5.2 引擎替你做了什么

插件只管「地址进、数据出」，剩下的由引擎补齐，别在插件里重复做：

**列表阶段**（`getList`）

| 引擎行为 | 说明 |
| --- | --- |
| 传入地址 | 优先用 `context.url`（任务执行器 / 测试器按分页逐页传入），其次 `list.url`，最后 `category.listUrl` |
| 补绝对地址 | 相对地址按列表页地址解析，再 `normalizeUrl`（去 `utm` 等跟踪参数） |
| 丢弃非法条目 | 非 `http(s)`、缺 `url`、重复地址都计入 `duplicateCount`，不进库 |
| 字段映射 | `title` / `author` / `summary` / `content` / `articleTime` 去空白后原样挂到链接上；`coverUrl` 转绝对地址（非 `http(s)` 丢弃）；`extra` 整体作为该条的 `metadata`；`sourceUrl` 记为列表页地址 |
| 返回值校验 | 必须返回数组；返回对象会被判为「必须返回数组」并整页失败 |

**详情阶段**（`getDetail`）

| 引擎行为 | 说明 |
| --- | --- |
| 传入地址 | 列表链接的 `url`（插件返回的 `url` 不改变它） |
| 标题兜底 | `record.title` → 列表标题 → 都没有则记「缺少标题」，该篇不入库 |
| 封面归一 | `coverUrl` 转绝对地址，非法则留空 |
| 元数据 | `extra` 合并进 `metadata`，并附 `sourceUrl` / `listTitle` |
| 平台不再跑规则 | 详情插件路径下，规则的 `detail.fields` 不参与提取 |

### 5.3 解析器插件链

规则里按顺序列出插件 id，最多 10 个：

```jsonc
{
  "list": { "itemSelector": ".item", "parserPlugins": ["my-clean"] },
  "detail": { "fields": { "content": { "type": "html", "selector": ".content" } } },
  "parserPlugins": ["my-clean"]
}
```

- **列表阶段**用 `list.parserPlugins`：每个列表项提取完过一遍链，插件抛错时该条按「重复 / 非法」计数并记警告，不中断整页；
- **详情阶段**用顶层 `parserPlugins`：在字段提取完成后、清洗与校验之前跑，作用于整组字段（可以在这里改 `content`，后续清洗与校验会按改后的值走）；
- 两个阶段互不影响，同一个插件可以只挂在其中一个阶段。

---

## 6. 类型约束与运行时校验

`definePlugin` 的入参类型会做这些检查（`test/plugin-system/builtin.test.ts` 里有对应的 `@ts-expect-error` 用例）：

| 写法 | 结果 |
| --- | --- |
| `type: 'flow'` + `getList` | ✅ |
| `type: 'flow'` + `getDetail` 只返回 `{ content }` | ✅ 标题由引擎继承列表标题 |
| `type: 'flow'` + `parseList` | ❌ 全流程插件只能用 getList / getDetail |
| 两个函数都不写 | ❌ 至少要实现一个 |
| `getList` 返回 `[{ title }]` | ❌ 缺少必填的 `url` |
| `getDetail` 返回字符串 | ❌ 必须是字段对象 |
| `type: 'parser'` + `getList` | ❌ 解析器插件只能用 parseList / parseDetail |

运行时还有一层兜底（`validatePluginModule`），挡住绕过 `definePlugin` 手写对象、或插件文件里导出了别的东西的情况。校验不通过的插件**不会进注册表**，界面上标为「实现有问题」，且不允许启用。

---

## 7. 注册、启停与生效时机

- **只在启动时注册一次**：`src/plugins/index.ts` 在模块加载时递归扫描目录（顶层 await），`createApp()` 调 `registerBuiltinPlugins()` 把启用中的插件写进内存注册表。运行期不扫描目录、不重读文件。
- **数据库只存开关**：`plugin` 表只有 `pluginId + enabled`。名称、类型、支持位置、源码位置全部来自代码，不存在「库里和代码对不上」。
- **新插件默认启用**：第一次注册时补一行 `enabled=1`；已有的记录不动，尊重用户停用。
- **改代码 → 重启服务**。`pnpm dev` 的 tsx watch 会自动重启。
- **启停立即生效**：插件模块已在内存里，停用 = 从注册表移除，启用 = 写回注册表，同时落库，重启后保持。实现有问题的插件不能启用（接口返回 409）。
- **单个插件出错只影响它自己**：扫描失败、校验失败、注册失败都会记一条 `stage=plugin` 的错误日志，其它插件照常工作。

---

## 8. 调试与接口

1. **规则测试器**（`/tester`）：列表页签选「列表插件」、详情页签选「详情插件」（下拉里只有已启用的插件，且按能力过滤），填地址直接跑；结果里能看到每条链接、每个字段与错误信息。
2. **插件管理**（`/plugins`）：看类型、支持位置、源码位置、状态（已启用 / 已停用 / 实现有问题），详情抽屉里能看该插件的错误日志。
3. **任务日志**（`/logs`）：`stage=plugin` 的记录就是插件在真实采集里的输出。

相关接口：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/plugins` | 列表。查询参数：`page` / `pageSize` / `keyword` / `type`（`flow`\|`parser`）/ `enabled`（`true`\|`false`）/ `status`（`enabled`\|`disabled`\|`invalid`） |
| `GET` | `/api/plugins/:id` | 详情，含最近一条错误 |
| `PATCH` | `/api/plugins/:id/status` | 启停。body `{ "enabled": true }`；不传 body 则切换当前状态 |
| `GET` | `/api/plugins/:id/errors` | 错误日志，`limit` 默认 20、最大 100 |

调试技巧：在插件里 `ctx.logger.info(...)` 打点，比 `console.log` 更容易在日志页里按 `stage=plugin` 过滤。

---

## 9. 常见问题

**Q：能不能放一个 `.js` 插件到某个目录，让服务端自动加载？**
只能放在 `src/plugins/` 下的任意子目录，跟着服务端一起编译；运行时不会读取仓库外的目录。这是有意的取舍：换来完整类型、第三方依赖、构建期检查，代价是新增插件要重新构建 / 重启。

**Q：插件能不能单独发布 / 热更新？**
不能。插件与服务端同版本编译，`config.version` 只是展示用的标签。需要跨项目复用时，把解析逻辑抽成普通模块，由插件 `import`。

**Q：为什么没有「扫描」「重建注册表」按钮？**
插件是代码，不是运行时资源。`src/plugins/index.ts` 在模块加载时自动扫描并缓存结果，重启即生效；界面上只剩启用开关。

**Q：新加的插件没出现在列表里？**
看日志里 `stage=plugin` 的错误：常见原因是文件没有 `export default definePlugin(...)`、`config.type` 与实现的函数不匹配、`config.id` 与已有插件重复、或者文件名 / 目录以 `_`、`.` 开头被跳过了。单个文件出错不影响其它插件，修好后重启即可。

**Q：规则里选了列表插件，分页还生效吗？**
生效。引擎传给 `getList` 的是**分页后的那一页地址**（`context.url`），不是规则里写死的 `list.url`。插件只需要按传入地址返回当页条目。

**Q：详情跑出来正文是空的？**
两种常见原因：① 正文在页面的 JSON 接口里，不在 HTML 里，需要 `ctx.request.get` 打接口；② 接口返回的字段层级和你想的不一样（比如正文在 `data.content`、标题在 `data.chapter.title`）。先在测试器里看插件返回值，再决定要不要 throw。

**Q：插件抓到的接口一直 401 / 403？**
站点需要登录态时，请求必须带站点请求头：`ctx.request.get(url, { headers: ctx.headersFor(url) })`。只写 `ctx.request.get(url)` 不会自动带头。

**Q：插件里循环发请求把站点打挂了？**
插件不受任务限速约束。批量抓详情时自己 `await` 串行、或按几十条一批加 `setTimeout` 停顿，别用 `Promise.all` 一次性打出去。
