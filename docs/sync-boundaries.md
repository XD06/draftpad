# DumbPad 同步边界说明

本文档定义 DumbPad 当前和后续同步实现的边界。核心原则是：记录入口必须本地优先、快速可用；AI、S3、多端广播都是后台能力，不能阻塞用户创建和编辑。

## 1. 总原则

- Notepad 和 Thought 的用户输入是主数据，必须优先保存。
- AI meta、AI relation、搜索索引、启动缓存都是派生数据，可以重建。
- 手动 relation 和 suppressed relation 是用户判断，必须持久化并优先于 AI。
- 前端不直连 S3；前端只调用 DumbPad 后端 API。
- WebSocket 只做轻量通知和局部刷新，不承担唯一数据源职责。
- S3 是 storage backend 的一种实现，不改变前端 API，也不应该让首屏和快速记录等待额外 AI 流程。
- 顶部同步云图标是同步状态入口；异常状态要能进入设置里的同步面板处理。

## 2. 数据归属

| 数据 | 示例字段/文件 | 归属 | 是否必须同步 | 是否可重建 | 说明 |
| --- | --- | --- | --- | --- | --- |
| Notepad 元数据 | `notepads.json` | 用户数据 | 是 | 否 | 包含 id、name、createdAt、updatedAt、version。 |
| Notepad 内容 | `*.txt` | 用户数据 | 是 | 否 | 用户正文，保存失败时前端启动缓存可兜底。 |
| Thought 本体 | `thoughts.json` 或 `thoughts/*.json` | 用户数据 | 是 | 否 | 包含 text、subItems、tags、completed、version、createdAt、updatedAt。 |
| Thought 用户标签 | `thought.tags` | 用户数据 | 是 | 否 | 标签由用户最终确认，AI 只能建议。 |
| Thought 子任务 | `thought.subItems` | 用户数据 | 是 | 否 | 子任务文本和完成状态属于 Thought 本体。 |
| 即时草稿 | `today-drafts.json` | 用户数据 | 是 | 否 | 保存服务端 3 天窗口（今天 + 前 2 天）内的单行事项；读写时滑出窗口的项移入归档，不再删除。 |
| 即时草稿归档 | `instant-drafts-archive.json` | 用户数据 | 是 | 否 | 滑出 3 天窗口的草稿，只读长期保留（`archivedAt` 记录归档时间）；通过 `GET /api/instant-drafts/archive` 与前端只读历史记录抽屉查看（可复制或重新加入今日），不进垃圾桶/AI/全文搜索。 |
| 手动 relation | `relations/*.json` 中 `source=manual` | 用户数据 | 是 | 否 | 双向写入，AI rebuild 不得删除。 |
| suppressed relation | `relations.suppressed/*.json` | 用户数据 | 是 | 否 | 用户删除关系后的“不要再推荐”记忆。 |
| 垃圾桶 | `trash/index.json`、`trash/notepads/*.json`、`trash/thoughts/*.json` | 用户数据 | 是 | 否 | 保存已删除文章和 Thought 的恢复 payload；永久删除后才移除。 |
| AI meta | `thoughts.meta/*.json` | 派生数据 | 建议同步 | 是 | 保存摘要、实体、主题、embedding、AI 标签建议、状态。同步可提升速度，但丢失后可 backfill。 |
| AI relation | `relations/*.json` 中 `source=ai` | 派生数据 | 建议同步 | 是 | 可通过 `relations-rebuild` 重建。 |
| AgentRun | `agent-runs/<runId>.json`、`agent-runs/active-index.json` | 派生数据 | 可选 | 是 | 用户主动“找回相关内容”的运行状态、最小审计摘要和结构化引用；不保存 Prompt、工具原始结果或文本增量。 |
| 搜索索引 | `indexes/*.json` | 派生数据 | 可选 | 是 | 用于加速搜索，启动或迁移后可重建。 |
| 前端启动缓存 | localStorage `dumbpad_startup_cache` | 本机缓存 | 否 | 是 | 只用于快速首屏和离线兜底，不是同步真相；容量不足时只淘汰可重建的 clean 正文快照，保留 dirty 内容及合并基线。 |

## 3. 存储后端边界

当前 storage 由 `scripts/storage.js` 统一封装：

- `STORAGE_BACKEND=local`：数据写入 `data/`。
- `STORAGE_BACKEND=s3`：数据写入 S3 兼容对象存储。
- `STORAGE_LAYOUT=legacy`：Thought 存在单个 `thoughts.json`。
- `STORAGE_LAYOUT=split`：Thought 拆到 `thoughts/<id>.json`，更适合多端和 S3。

S3 key 结构：

- `notepads.json`
- `<notepad-name>.txt` 或 `default.txt`
- `thoughts.json` 或 `thoughts/<id>.json`
- `today-drafts.json`
- `thoughts.meta/<id>.json`
- `relations/<id>.json`
- `relations.suppressed/<id>.json`
- `agent-runs/<runId>.json`
- `agent-runs/active-index.json`
- `indexes/<name>.json`
- `trash/index.json`
- `trash/notepads/<trashId>.json`
- `trash/thoughts/<trashId>.json`

后续多端同步应优先基于 split layout 设计，因为单文件 `thoughts.json` 在多端同时修改时冲突面更大。

## 4. 写入触发

### Notepad

- 创建 notepad：前端可先生成安全 id 并本地乐观插入；后端写 `notepads.json` 和初始内容文件后返回最终 notepad。
- 重命名 notepad：校验 `baseVersion`，更新元数据和内容文件名，广播 `notepad_change`；前端可先局部更新列表，失败时回滚。
- 保存正文：校验 `baseVersion`，写正文文件，更新 `updatedAt/version`，广播带 `saveId/contentHash/version` 的 `notes_update`。
- PATCH 正文：校验 `baseVersion`，按 action 修改正文，更新 `updatedAt/version`，广播 `notes_update`。
- 修改次数：正文有效保存/PATCH/批量编辑在原写锁内更新独立 `editCount`，不改变同步版本规则。浏览器连续一分钟无实际正文变化才换编辑会话；同会话的频繁保存只计一次。响应和正文广播附带计数、统计起点与服务端更新时间，接收更新本身不增加计数。重命名、置顶、noop 和冲突失败均不计入。旧文章从首次有效正文修改开始统计，不由历史版本估算。
- 删除 notepad：先写入垃圾桶 payload，再删除活动元数据和正文文件，广播 `notepad_change`；前端可先从列表移除，失败时回滚。
- 恢复 notepad：从垃圾桶 payload 写回元数据和正文；若 id 或标题冲突，生成恢复用 id/标题，然后从垃圾桶移除该记录。

Notepad 的前端启动缓存只用于：

- 首屏快速显示最近列表和内容。
- 保存失败时保留本地脏内容。
- 恢复在线或 WebSocket 重连后尝试 `syncCurrentDirtyNote()`。
- 设置同步面板展示当前 note 的 dirty/conflict 状态、版本、缓存时间和缓存中的 dirty note 列表。
- `public/app.js` 将缓存正文版本、当前编辑器基准版本和已确认的远端版本分开保存；启动缓存不能改写 `currentNotepads[].version`，面板的“服务端版本”只读取成功的列表/元数据/正文响应。尚未确认时显示“未确认/正在确认”，网络失败时保留“上次确认”标记，不冒充已同步。
- 选择文章、启动完成、打开同步面板，以及网络恢复、WebSocket 重连、页面回前台都会对账当前文章；对账请求 `GET /api/notepads/:id`，只有远端版本高于当前正文基准才请求正文。每篇文章的对账 Promise 复用，普通入口 10 秒节流，明确恢复事件/用户打开面板可强制绕过节流；已有正文加载会被等待，避免重复 GET。
- 正文和元数据同步 GET 使用 `cache: 'no-store'`，服务端对应 GET 返回 `Cache-Control: no-store, private`。启动不预取其他文章正文，用户切换文章时再按需读取；对账后台网络失败静默保留本地内容并允许下一次恢复事件重试。
- 启动缓存写入失败时先重试原缓存，再移除非当前文章的 clean 正文快照；仍超限时再移除当前 clean 快照。dirty/conflict 正文及 `baseContent` 不参与裁剪，缓存暂时降级后按冷却间隔自动重试，不影响服务端正文保存。

启动缓存不是多端合并协议，不能覆盖服务端较新版本。

### Thought

- 创建 Thought：先写 Thought 本体，广播 `thoughts_update:create`，再异步入 AI 队列。
- 修改 Thought：校验 `baseVersion`，写 Thought 本体，广播 `thoughts_update:update`，再异步入 AI 队列。
- 删除 Thought：先写入垃圾桶 payload，再删除本体、AI meta、本 thought 的 relation、suppressed relation，并清理其他 thought 指向它的 relation/suppressed 引用，广播 `thoughts_update:delete`。
- 恢复 Thought：从垃圾桶 payload 写回 Thought、AI meta、relation 和 suppressed relation；已不存在的 relation 目标会被过滤，仍存在的目标会补回反向 relation。
- 标签修改：作为 Thought `overwrite` 的一部分写入 `thought.tags`，属于用户数据。
- 子任务修改：作为 Thought PATCH action 写入 `thought.subItems`，属于用户数据。
- 正文、子任务文本或用户标签改变时，服务端保留旧 AI meta、relation 和 insight，但标记其为 `stale`；完成状态和置顶等非语义字段不触发该标记。

Thought 创建和修改不能等待 AI extract、embedding、rerank 或 S3 之外的额外流程。后端 API 返回后，AI 状态通过 `ai_status_update` 逐步刷新。

### 即时草稿

- `GET /api/instant-drafts`、`GET /api/instant-drafts/:id` 读取服务端 3 天窗口（今天 + 前 2 天）内的记录，并在访问时把滑出窗口的日期移入归档（不再直接删除）。改名前的 `/api/today-drafts` 由同一组 handler 长期挂载为 alias。
- 归档是只读的：`GET /api/instant-drafts/archive`（alias `/api/today-drafts/archive`）按 `day` / `from` / `to` / `limit` 翻查，条目多一个 `archivedAt`。归档不广播事件、不参与窗口清理，也不能再 PUT/DELETE；用户主动删除的草稿不会进归档。
- 新记录用客户端生成的 id 调用 `PUT /api/instant-drafts/:id`，不带 `baseVersion`；更新与删除必须带当前 `baseVersion`，版本过期返回 `409`。创建可以携带窗口内的 `day`（离线草稿跨过午夜后才重放时落回原日，窗口外由服务端盖章今天）；更新永远保留记录原有的 `day`。
- 成功创建、更新、删除后广播 `instant_drafts_update`，其 payload 只包含受影响的一条草稿；改名前的 `today_drafts_update` 与之一并双发。
- 前端将 3 天窗口缓存和待同步 outbox 分开保存（outbox 克隆携带 `day`）；本机存在待同步项时，不以 WebSocket 的远端版本覆盖它。
- outbox 冲刷是链式的：同步进行中再次触发的冲刷会在当前请求结束后立即重跑；网络失败以 3 秒退避自动重试；离开即时草稿视图前会先冲刷待同步项，而不是丢弃定时器。
- WebSocket 重连（`ws_connected`）时，除重试 outbox 外还会重新拉取窗口列表，补齐断线期间其他设备的更新。
- 即时草稿管理器在应用启动的空闲时段即创建（编辑器/Thought 工作区也会），保证后台也能接收 `instant_drafts_update` 推送并冲刷 outbox，而不是等用户首次打开今日视图。
- 草稿不写入垃圾桶、Thought AI、relation 或搜索索引；滑出窗口后只进归档（不进垃圾桶，也不参与搜索）。需要长期、可检索地保留时，仍应先显式创建 Thought 或文章。

## 5. Relation 边界

`relations/<id>.json` 是混合文件，同时保存用户手动边和 AI 派生边：

- 手动边：`method=manual` 或 `source=manual`，用户数据。
- AI 边：`source=ai`，派生数据。

规则：

- 所有 relation 都应双向可见。
- 用户手动创建 relation 时，A->B 和 B->A 同时写入。
- 用户删除 relation 时，A->B 和 B->A 同时删除，并写入双向 suppressed relation。
- 手动创建 relation 会清除同一 pair 的 suppressed 记录，表示用户重新确认需要关联。
- AI rebuild 只能增删 AI 边，不能删除手动边。
- AI rebuild 遇到 suppressed pair 时不得重新推荐。
- Thought 删除时必须移除其他 relation 文件里指向该 Thought 的边。
- Thought 恢复时只恢复仍指向现存 Thought 的 relation，并同步补回反向边，避免单向关系和错误计数。

## 6. AI 边界

AI 运行在后端，入口包括：

- 创建 Thought 后自动 `queueThought(id, "create")`。
- 用户点击重试后 `POST /api/thoughts/:id/ai-process`。
- 用户在 AI 面板点击思考扩展后 `POST /api/thoughts/:id/ai-insight`。
- 迁移或维护时 `POST /api/thoughts/ai-backfill`。
- 维护时 `POST /api/thoughts/relations-rebuild`。

修改 Thought 后不自动重新运行 AI；需要用户在 AI 面板手动触发。`ai-insight` 也不进入后台关系队列，且必须配置独立 `AI_INSIGHT_MODEL`，不能复用原 `AI_CHAT_MODEL`。

AI 状态：

- `pending`：已经入队或正在处理。
- `ready`：AI meta 和 relation 已完成。
- `empty`：Thought 没有可分析文本。
- `error`：AI 处理失败，可重试。
- `stale`：Thought 的语义输入已变更，现有 AI 关联和 insight 对应旧版本，需由用户手动重新运行。
- `missing`：没有 meta，通常是旧数据或缓存缺失。

AI 产物：

- `ai.summary/entities/topics/intent/keywords/timeScope/tags/embedding`
- `insight.status/markdown/model/contextIds/generatedAt/truncated/error`
- relation 候选和理由
- relation count

AI 标签只作为 `aiTags` 建议返回。用户点击接受后才写入 `thought.tags`。

AI 日志应保留在后端控制台，用于定位任务是否入队、模型是否调用、耗时和失败原因；日志不得输出 API key 或完整敏感正文。

交互 Agent 与上述后台队列是两条独立运行线：

- `POST /api/agent/runs` 仅由用户在 Thought 中明确发起；阶段 A 只提供只读 `recall_context`，不能修改 Thought、Notepad、标签、任务或 relation。
- AgentRun 通过 `agent-runs/` 独立保存；服务重启时未完成运行标记为可重试失败，绝不继续执行或伪造完成。
- 单次生成使用 SSE，WebSocket 仍只负责主数据和既有 AI 状态通知。
- Agent 只能读取服务端预先构建的有限 `allowedReadSet`，并以 `sourceRef` 引用实际读取过的片段。搜索索引尚未就绪时跳过文章候选，不能为 Agent 触发全量索引构建。
- 模型、网络、运行记录或 SSE 失败都不得阻塞 Thought/Notepad 的写入、同步或现有后台 AI。

## 7. WebSocket 边界

当前事件：

- `notes_update`：notepad 正文发生变化，其他客户端刷新或更新内容。保存产生的事件应携带 `version`，并尽量携带 `saveId/contentHash` 用于客户端识别自己的保存确认。
- `notepad_change`：notepad 列表发生创建、重命名、删除等变化。
- `thoughts_update`：Thought 本体发生创建、修改、删除。
- `relations_update`：某个 Thought 的 relation 数量或内容发生变化。
- `ai_status_update`：某个 Thought 的 AI 状态发生变化。
- `instant_drafts_update`：3 天窗口内的一条草稿被创建、更新或删除，payload 为该条草稿（含 `day`）。改名前的 `today_drafts_update` 与之同时发出、内容相同。
- `canvas_change`：画布发生创建、重命名/置顶更新、删除或从垃圾桶恢复。
- `canvas_update`：画布场景保存后的轻量通知，仅携带 `canvasId/version/updatedAt/previewUpdatedAt/elementCount/name/mutationId`，不广播完整场景 JSON。

WebSocket 只负责通知：

- 客户端收到事件后，应以 API 返回或本地状态合并为准。
- WebSocket 丢失时，刷新页面或重新拉取 API 必须能恢复一致。
- 不应把大正文、完整 AI meta、完整 relation 图谱都塞进 WebSocket。

## 8. 冲突与版本

Notepad、Thought、Instant Draft 和 Canvas 使用 `version/baseVersion` 做乐观并发：

- 客户端保存时带上 `baseVersion`。
- 服务端发现当前版本更高时，若远端正文已经等于本次保存正文，应返回成功并标记 `unchanged=true`；否则返回 `409`。
- 前端只应在本地未保存内容和远端保存内容确实不一致时提示冲突。自己的保存确认、无版本的旧式实时 WS 消息、同内容远端版本都不应触发冲突 toast。
- Notepad 保存遇到 `409` 时，前端应把服务端 `currentVersion` 记录到本地缓存的 `remoteVersion`，并标记 `conflict=true`。
- 加载本地 dirty 缓存时，如果远端版本更高但正文一致，应清理 dirty/conflict 状态并视为已同步。
- 存在 conflict 标记时，自动恢复同步和手动“重试同步当前内容”都不得覆盖远端。
- 用户可复制本地内容，或明确选择“放弃本地并加载远端”；该操作应清除 dirty/conflict 缓存。

当前不做完整 CRDT/OT。后续如果要增强多端编辑，优先方向是：

- Notepad 正文仍保持整篇版本冲突。
- Thought 因为结构化字段较小，可以按字段或 action 做更细粒度合并。
- Instant Draft 是单行临时数据；冲突时先取回服务端当前版本，只重放明确的本地单条意图，不把它当作可长期保存的冲突副本。
- 手动 relation 和 suppressed relation 以 pair 为最小合并单位。
- AI 派生数据不参与冲突，必要时重建。

## 9. 启动和离线策略

启动顺序建议：

1. 读取前端启动缓存，快速显示上次 notepad 列表和当前内容。
2. 后台请求不缓存的 `/api/notepads`；选择文章时先显示缓存，再等待已有正文加载并请求当前文章元数据。
3. 服务端返回后比较版本，较新才请求 `/api/notes/:id` 并更新 UI 和缓存；版本相同跳过正文读取。
4. 如果本地有 dirty 内容，恢复在线后尝试保存；遇到 409 不自动覆盖。
5. Thought 视图打开时再请求 `/api/thoughts`，不阻塞 Notepad 首屏。
6. AI 状态、relation 面板按需请求，或通过 WebSocket 轻量刷新。
7. 即时草稿视图打开时读取 `/api/instant-drafts` 并重试本机 outbox；它不阻塞文章首屏，跨日内容只恢复到 3 天窗口以内（今天可编辑，历史日只读翻页查看）。

设置同步面板的职责：

- 点击顶部同步云图标可打开该面板。
- 当前 note 没有 dirty 内容时，显示轻量同步状态，不展示本地内容 textarea。
- 当前 note 有 dirty 内容时，显示本地内容、复制入口、加载远端入口。
- 当前 note 无冲突且在线时，允许手动重试同步当前内容。
- 缓存中存在多个 dirty note 时，列出名称、状态和缓存时间，点击后切换到对应 notepad。
- 该面板只处理可见和当前 note 的恢复动作，不承诺批量离线同步队列。

离线能力当前只覆盖轻量兜底，不承诺完整离线队列。大规模离线创建、删除、合并不在当前阶段范围内。

## 10. 后续实现约束

- 不把 AI backfill 或 relation rebuild 放到启动关键路径。
- 不让 S3 直连暴露到前端。
- 不因为 AI provider 不可用而影响 Thought 创建、修改、删除。
- 不让 AgentRun、Agent SSE 或 Agent provider 失败影响用户主数据写入；AgentRun 是可删除、可重建的派生数据。
- 不因为 S3 之外的派生数据失败而阻断用户主数据写入。
- 多端同步要先保证用户数据，再优化 AI meta、relation、索引等派生数据。
- 每个新的同步功能都要说明它写入的是用户数据还是派生数据。
