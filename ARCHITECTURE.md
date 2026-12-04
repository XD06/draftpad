# DumbPad 系统架构全景

> 本文只写"看代码看不出来"的边界与约束。函数级细节、逐文件说明一律不写，避免腐烂。
> 模块级实现细节见 [docs/technical-overview.md](docs/technical-overview.md)，该文档由代码事实驱动，比本文更新更频繁。

## 1. 系统全景

无构建步骤的单体 Node 服务：浏览器直接加载原生 ES module，服务端一个 Express 进程同时提供 HTTP API、静态资源和 WebSocket。

```mermaid
graph TD
    Browser[浏览器 public/ 原生 ES module] -->|HTTP /api/*| Routes[routes/*.js]
    Browser -->|静态资源| Static[routes/static-routes.js]
    Browser -->|WebSocket| WS[server/websocket.js]
    Routes --> Storage[scripts/storage.js 存储边界]
    Routes --> Search[server/indexing.js 搜索索引]
    WS --> Routes
    Routes -->|异步, 不阻塞写入| AIQueue[scripts/ai-queue.js]
    Browser -->|SSE /api/agent/*| Agent[routes/agent-routes.js]
    Agent --> AgentCore[scripts/agent/*]
    AgentCore -->|只读| Storage
    AIQueue --> AIProvider[scripts/ai-provider.js]
    Storage --> Local[(data/ 本地 JSON/txt)]
    Storage --> S3[(S3 兼容对象存储)]
    Storage --> Trash[(data/trash 回收站)]
    Backup[scripts/backup/backup-cli.js 宿主机执行] -.读取.-> Local
    Backup -.读取.-> S3
```

关键结构约束：**前端永远不直连 S3**。所有云端读写都经由 `scripts/storage.js` 之后的后端 API。

## 2. 模块划分与依赖边界

| 层 | 位置 | 职责 | 硬约束 |
| :-- | :-- | :-- | :-- |
| 前端视图 | `public/` | UI 渲染、手势、本地缓存、离线 outbox | 不持有 S3/AI 凭据，不绕过 `storage` 边界 |
| HTTP 路由 | `routes/*.js` | 参数校验、HTTP 状态、广播副作用 | 不拼本地路径、不拼 S3 key；持久化只调 `scripts/storage.js` |
| 后端入口 | `server.js` | 中间件、route 注册、WebSocket 挂载 | 只注册，不承载业务逻辑 |
| 领域服务 | `scripts/` | 存储、AI、备份、安全、资产策略 | `scripts/agent/*` 与 `scripts/ai-queue.js` 是两条独立运行线 |
| 存储边界 | `scripts/storage.js` | 唯一的用户数据读写出口 | 上层不感知 local/S3、legacy/split layout |
| 运行时数据 | `data/` | Notepad/Thought/资产/索引/回收站 | 已 gitignore，任何代码不得假设其结构稳定 |

### 两条 AI 运行线必须隔离

- **后台管线** `scripts/ai-queue.js` + `scripts/ai-provider.js`：Thought 创建后异步生成 meta/embedding/relations，写回 storage 并通过 WebSocket 广播。
- **交互 Agent** `scripts/agent/*`：用户手动触发的只读 `recall_context`，走 SSE，独立 `AI_AGENT_*` 配置。

二者**不得互相调用**：Agent 不复用后台队列，后台队列不写入 AgentRun。任一方失败都不能阻塞 Thought/Notepad 保存。

### 三个"用完即走/短生命周期"域互不串线

- **Instant Drafts**（`routes/today-drafts-routes.js` + `public/managers/today-drafts/`）：按服务端日期滚动清理的单行清单（保留今天 + 前 2 天的窗口，历史日只读翻页；单日超出纸面时按 44px 纸纹切成同一天里的多页，日与页拉平成一条页序列，翻页手势不分叉；行操作走**长按唤出的图标菜单**（复制 / 转为 Thought / 转为文章 / 删除），横向手势只归翻页——纸边约 22% 宽的热区起笔即翻页，行中段正文本区不认领翻页以保住点按编辑），独立写锁 + 独立 `instant_drafts_update` 事件（改名前的 `today_drafts_update` 仍双发）。对外路径以 `/api/instant-drafts` 为准，`/api/today-drafts` 作为 alias 长期挂载；存储文件仍是 `today-drafts.json`。滑出 3 天窗口的草稿不再删除，而是移入 `instant-drafts-archive.json`（S3 同名 key）只读归档——界面不展示，`GET /api/instant-drafts/archive` 可随时按日期翻查，删除意图（用户主动 DELETE）不归档。
- **Trash**（`routes/trash-routes.js`）：回收站只经 storage 边界。
- **AgentRun**（`scripts/agent/agent-run-service.js`）：运行记录，不参与搜索与关系。

这三个域都**不进入** Thought 的 AI、标签、关系流程，也不应被搜索索引吸收。

## 3. 关键数据流向

**Thought 快速写入（必须保持"不等待"）**
`用户操作 → ThoughtsManager 乐观更新 → ThoughtApiClient → 失败则 ThoughtOutbox 落 localStorage → 服务端写入成功后 ai-queue 异步补 meta/relation → WebSocket 推状态`

任何把 AI、S3 同步、关系计算塞进这条同步路径的改动都是回归。

**Notepad 编辑**
`app.js → note-sync-controller 启动缓存（先渲染本地，后台校验远端版本）→ note-routes → storage.writeNoteContent（临时文件 + rename 原子写）→ WebSocket notes_update`

**分页与搜索**
`GET /api/thoughts?format=page&light=1&sort=timeline` 在 `STORAGE_LAYOUT=split` 下走 `indexes/thoughts-index.json` 完成筛选排序，只读当前页对象；索引缺失、`legacy` 布局或**任意关键词全文搜索**时回退完整读取。回退是正确性要求，不能以不完整结果冒充搜索结果。

**备份（宿主机侧，不在应用容器内）**
`systemd timer → scripts/backup/backup-cli.js snapshot → 去重加密仓库 → 自动追加 health 校验`。S3 源 Adapter 只暴露读能力；运行桶与备份桶、两套凭证相同都会被写路径拒绝。

## 4. 核心抽象与设计约束

- **单一存储边界**：`scripts/storage.js` 暴露 Notepad/Thought/Instant Draft/Trash/AI meta/relations/indexes 的统一方法集，并持有 `withThoughtWriteLock()` 异步互斥锁，Thought 的读-改-写必须整体包在锁内。
- **乐观并发**：Notepad/Thought/Instant Draft 都用 `baseVersion`；冲突返回 `409`，前端必须可恢复，不能死锁。
- **本地优先 + 离线 outbox**：Thought 与 Instant Draft 在浏览器侧各有 outbox（`localStorage`），联网后按 id 回放。
- **写锁分级**：Thought 一把锁，Instant Draft 一把独立锁，互不阻塞。
- **破坏性操作默认关闭**：`DUMBPAD_ENABLE_DESTRUCTIVE_DATA_OPERATIONS=false` 是默认值，空间删除、本地覆盖 S3、S3 覆盖本地、非 dry-run 本地导入都会被拒。
- **`S3_PREFIX` 是数据集隔离边界**：测试 / 真实 / 备份必须用不同 prefix。
- **鉴权双轨**：Legacy PIN 与 Personal security V1（`AUTH_V2_ENABLED=true`）并存。V2 启用后旧 PIN Cookie 与 PIN Bearer 全部失效，API token 只带 `content:*` / `thoughts:*` scope，不能调用 `/api/auth/*` 和 `/api/data-management/*`。
- **Cookie 用 `SameSite=Lax` 而非 Strict**：已安装 PWA 冷启动在部分移动端浏览器没有 same-site initiator，Strict 会丢 Cookie，导致每次完全退出都要重输 PIN/密码。
- **界面开关只走 `/api/config`，且只切 `hidden`**：`DUMBPAD_HIDDEN_FLOATING_ACTIONS`（按钮 id 黑名单）由 `config/index.js` 解析、`GET /api/config` 下发，前端 `public/managers/floating-actions-config.js` 只翻按钮的 `hidden` 属性——不删节点、不解绑事件，所以从配置里去掉 id 功能就回来了，不需要改代码。`/api/config` 在鉴权豁免名单里（登录前就要能拿到），因此**只允许放 UI 开关这类非敏感字段**。`fab-toggle-group`（移动端「更多」）与 `scroll-helper` 属界面外壳，出现在黑名单里会被拒绝并回报 `protected`，防止把工具条藏成展不开。值在服务启动时求值，改配置需要重启。未设置时的默认名单是 `clipboard-import-trigger`（`config/index.js` 的 `DEFAULT_HIDDEN_FLOATING_ACTIONS`），且 `index.html` 里按钮的初始 `hidden` 必须与默认名单一致——`test:floating-actions-config` 用一条推导断言钉住这一点。

## 5. 外部依赖与集成点

| 集成点 | 接入位置 | 降级行为 |
| :-- | :-- | :-- |
| S3 兼容对象存储 | `scripts/s3-service.js` | 无；后端必需或退回 local |
| OpenAI-compatible chat / embedding / rerank | `scripts/ai-provider.js` | 无 key 时 noop provider，核心保存不受影响 |
| 交互 Agent 模型 | `scripts/agent/agent-model-client.js` | 默认 `AI_AGENT_ENABLED=false` |
| 备份桶 | `scripts/backup/s3-backup-repository.js` | 无参数时只跑只读 `health` |
| Tiptap / ProseMirror（编辑器内核） | `public/tiptap-editor.js` + `public/managers/tiptap-*.js`（离线 bundle `public/vendor/tiptap/`） | bundle 按需加载，不占首屏关键路径；`hybrid-editor.js`（Vditor 版）已退役，文件待删除 |
| Marked + 扩展 | `server.js` 与前端共用 | — |
| Fuse.js（搜索） | `server/indexing.js` | 数据源来自 `storage.getSearchDocuments()` |

## 6. 技术债务与已知取舍

- **画布目前仅为 Stage 0 独立沙箱**：`scripts/build-excalidraw-bundle.js` 与 `scripts/excalidraw/` 将 React 与 Excalidraw `0.18.0-30a4c63` 打包到自托管的 `public/vendor/excalidraw/`（零外网回退，含 `Patch A~E` 五处构建补丁、扩展形状/阴影预览式 `autoshape` 与 13 种扩展形状离线素材库预装）；临时 `spike.html` 在桌面端 100% 保留原生官网 UI/UX（仅按需从原生菜单开启双向导图大纲），并在手机与平板端叠加两段式一体化工具配置浮窗、克制几何边界吸附/箭头磁吸与手绘自闭合、5 布局 + 6 配色导图套件与双向大纲抽屉、双端 `⊕` 快捷连节点与智能防遮挡上下文条，以及 15 项直立拟真文具笔盒图标。正式路由、保存、同步和 Tiptap 集成尚未开始，不能将沙箱中的本地文件导出当成主站保存。验证范围与实测门禁见 [Stage 0 说明](docs/canvas-stage0-touch-validation.md)。
- **`server.js` 仍是约 28KB 的入口 + 注册中心**：已拆出 13 个 route 模块，但 Notepad 部分业务与中间件编排仍留在其中。继续拆的前提是保持 URL、HTTP 状态、响应体和 WebSocket 副作用完全不变。
- **前端无构建步骤与零配置内容哈希缓存**：新增 `public/` 下的模块必须确认 service worker 的 asset manifest 能覆盖到，否则 PWA 离线会 404。服务端启动时由 `scripts/asset-versioning.js` 计算 `public/`（除动态 manifest、`/vendor/` 与品牌图标外）及挂载第三方静态资源的内容 SHA-1 指纹：响应 `/`、`/index.html` 时按序自动注入 `<script type="importmap">`（必须严格位于首个 `<link rel="modulepreload">` 与 `<script type="module">` 之前）、扁平化 `modulepreload` 与 `?v=<hash>` 链接，响应 `/service-worker.js` 时同步改写 `CORE_ASSETS` 与 `RUNTIME_FINGERPRINT`（跨版仅在指纹一致时继承 `/vendor/` 与 `/font/` 缓存，防止依赖升级后残留旧 bundle）。匹配哈希的静态请求由 Express 下发 `Cache-Control: public, max-age=31536000, immutable`、SW 直接走 `0ms cacheFirst`；未带哈希的静态请求继续保留 `450ms network-first`（由 `test/test_pwa_cache_regression.js` 固化）。
- **PWA 冷启动壳层与 0ms 同构渲染快照**：已缓存 App Shell（`/`、`/index.html`）在非强制刷新时由 SW 走 `0ms` Stale-While-Revalidate（立即回传缓存壳并在后台校验与刷新，若后端重定向到 `/login` 则清理缓存壳；显式 `reload` 走 `600ms network-first`）。编辑区首帧预水合优先读取独立键 `dumbpad_rendered_html_v1`（`public/managers/rendered-snapshot-cache.js`，当前存储格式 `version: 2`，LRU 最多 3 篇）中的只读渲染态 HTML 填充 `#boot-preview`（仅在激活时动态挂载 `.typora-editor-shell` / `.vditor-wysiwyg` / `.tiptap` 类名，校验当前明暗 `theme`、`accent` 强调色、签名及 Mermaid `<svg>` 内联 `<style>` 完整性，并在 Tiptap 挂载完毕的同一同步 turn 内从 `#boot-preview` 预热仅含 `<style>` 的 Mermaid SVG 内存缓存后再卸除类与 DOM、恢复滚动与点击光标），严禁反写回正文或参与同步；正文签名/主题/强调色不一致、版本旧于 `2` 或处于源码模式时自动回退 `#boot-editor`，确保 `note.content` 与 `dumbpad_startup_cache_v1` 始终是唯一数据真值。
- **编辑器 Enter 行为是行为基线，不是实现细节**：Tiptap 适配器的 `SoftEnterShortcut`（`public/managers/tiptap-extensions.js`）只在顶层普通段落拦截 Enter 插入软换行，标题/列表/引用/代码/组合输入继续交给 Tiptap 原生键位。软换行出来的那一行，其**行首**输入 `# `/`- `/`1. `/`> ` 由 `SoftBreakBlockRules` 就地拆块并应用块类型，段落里手打的 ```` ```lang ```` 行在回车时由 `CodeFenceInputShortcut` 当场开出代码块（此后输入在块内，不必敲收尾围栏；完整围栏的收尾反引号可补转），混排列表（普通项 + 任务项同列表）由 `DumbPadMixedTaskListGuard` 撤掉 tiptap-markdown 的整条 `taskList` 盖章（否则 PM 装配出一个幽灵空待办并随保存固化）——四者共同保证「打字时 == 刷新后」（存储格式与回车语义都不变）。行为等价基线是 Vditor 时期的 `refactor-ai-s3-thoughts` 分支，`main` 与之**不等价**，排查时不能用 `main` 替代基线；任何调整必须跑 `npm run test:tiptap-roundtrip`、`npm run test:tiptap-caret`、`npm run test:tiptap-soft-enter-block-rules`、`npm run test:tiptap-code-fence-input`、`npm run test:tiptap-mixed-task-list`（外加真机 `npm run test:editor-input-browser`）并做真实编辑器手动回归。
- **Thought 分页游标不可混用**：`sort=timeline` 是页面专用排序（置顶 + 完成状态 + 创建时间），默认分页按 `updatedAt`，两者游标语义不同。
- **`legacy` 布局的 `thoughts.json` 是单文件全量读写**：数据量大时是性能瓶颈，迁移到 `STORAGE_LAYOUT=split` 才能真正利用索引分页。
- **备份 CLI 不自动加载项目 `.env`**：避免把运行桶凭证带进备份写路径；因此每次必须显式传参或依赖 root-only 的 `/etc/dumbpad/backup.env`。
