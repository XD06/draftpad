# Storage Interface

本文档描述 `scripts/storage.js` 对上层暴露的稳定接口。重构时应优先保持这些方法的语义、返回结构和错误模式不变，再考虑拆分 implementation。

## 职责

`storage.js` 是 DumbPad 用户数据的唯一读写入口。调用方不应该直接关心数据当前落在本地文件、S3 对象存储、legacy layout 还是 split layout。

它负责：

- 初始化当前 backend 和 layout。
- 隐藏本地路径与 S3 key 规则。
- 维护 active S3 prefix。
- 读写 Notepad、Note、Thought、Relation、AI meta 和搜索 index。
- 读写垃圾桶索引和已删除 Notepad/Thought payload。
- 兼容 legacy 数据结构。

它不负责：

- HTTP status 和 response body。
- 前端 UI 状态。
- AI prompt、provider 调用或队列调度。
- WebSocket 广播。

## 用户数据接口

这些方法读写用户真实数据，调用方必须把它们视为持久化边界：

- `readNotepadsMeta()`
- `saveNotepadsMeta(data)`
- `readNoteContent(notepad)`
- `writeNoteContent(notepad, content)`
- `readThoughts()`
- `saveThoughts(thoughts)`
- `readThought(id)`
- `writeThought(thought)`
- `deleteThought(id)`
- `moveNotepadToTrash(notepad)`
- `moveThoughtToTrash(thought)`
- `listTrashItems()`
- `getTrashItem(trashId)`
- `restoreTrashItem(trashId)`
- `deleteTrashItem(trashId)`
- `emptyTrash()`
- `readRelations()`
- `writeRelations(relations)`
- `suppressRelation(sourceId, targetId)`

约束：

- 不改变 Notepad、Thought、Relation 的字段含义。
- 不在调用方拼接 S3 key 或本地文件路径。
- 删除 relation 后写入 suppressed，AI rebuild 不能立即恢复被用户否定的关系。
- 垃圾桶属于用户数据，必须走 storage 边界同步到 local/S3，调用方不直接拼接 `trash/*` 路径。

## 垃圾桶格式

垃圾桶使用索引加独立 payload：

- `trash/index.json`：轻量列表，包含 `trashId/type/sourceId/title/preview/deletedAt/originalUpdatedAt/payloadKey`。
- `trash/notepads/<trashId>.json`：文章元数据和正文内容。
- `trash/thoughts/<trashId>.json`：Thought 本体，以及删除时可读取到的 AI meta、relations、suppressed relations。
- `trash/canvases/<trashId>.json`：画布元数据、Excalidraw v2 场景 JSON 及可选 WebP 预览备份。

恢复时从 payload 写回当前数据空间，并从垃圾桶删除对应 payload 和 index 记录。永久删除只删除垃圾桶 payload，不影响活动数据。

Thought 恢复会过滤已经不存在的 relation 目标，并补回仍存在目标的反向 relation/suppressed relation，避免恢复后出现单向关系或错误计数。

## 派生数据接口

这些方法读写可重建或可缓存的数据：

- `readThoughtMeta(id)`
- `writeThoughtMeta(id, meta)`
- `readAgentRun(id)`
- `saveAgentRun(run)`
- `listActiveAgentRuns()` / `listNonterminalAgentRuns()`
- `rebuildAgentRunActiveIndex()`
- `readIndex()`
- `writeIndex(index)`
- `rebuildIndexes()`
- `readCanvasPreview(id)` / `writeCanvasPreview(id, buffer)` / `deleteCanvasPreview(id)`（存于 `canvases.previews/<id>.webp`，已加入备份 `DERIVED_PREFIXES` 排除列表）

画布主数据（Canonical，纳入备份与垃圾桶）：

- `withCanvasWriteLock(task)`（无环锁序：`withCanvasWriteLock` -> `withTrashWriteLock`）
- `readCanvasesMeta()` / `saveCanvasesMeta(meta)`（`canvases-meta.json`）
- `readCanvasScene(id)` / `writeCanvasScene(id, scene)` / `deleteCanvasScene(id)`（`canvases/<id>.json`）
- `moveCanvasToTrash(canvas)` / `restoreTrashItem(trashId)`（`trash/canvases/<trashId>.json`）

关键点侧车主数据（Canonical，纳入备份，不升文章正文 `version`）：

- `withKeypointWriteLock(noteId, task)`（无环锁序：`withNotepadWriteLock` -> `withKeypointWriteLock` -> `withTrashWriteLock`）
- `readNoteKeypoints(noteId)` / `writeNoteKeypoints(noteId, doc)` / `deleteNoteKeypoints(noteId)`（`keypoints/<noteId>.json`）
- `listAllKeypointNoteIds()`

人机共维主数据（Canonical，纳入备份）：

- **旁路变更账本**：`readEditLedger(entityType, entityId)` / `writeEditLedger(entityType, entityId, doc)` / `deleteEditLedger(entityType, entityId)`（`edit-ledger/<entityType>/<entityId>.json`，单篇环形保留最近 50 条，在对应主实体写锁内连带写入）
- **待确认提案**：`withProposalWriteLock(task)`（无环锁序：`withNotepadWriteLock` -> `withProposalWriteLock` -> `withTrashWriteLock`），`readProposal(id)` / `writeProposal(proposal)` / `deleteProposal(id)` / `listProposals(filter)` / `countPendingProposals()`（`proposals/<proposalId>.json`）

约束：

- 派生数据损坏时应允许重建，不应阻塞核心 Note/Thought 保存。
- AI meta 和 search index 不应改变 Thought 本体字段。
- AgentRun 写入使用独立 `withAgentRunWriteLock()`，存放在 `agent-runs/<runId>.json` 与轻量 `agent-runs/active-index.json`；不保存原始 idempotency key、Prompt、工具完整结果或文本增量。
- AgentRun 在 local/S3 都是派生数据。S3 没有跨对象条件写，因此该锁、幂等与日配额仅保证单进程语义；多实例部署需先增加共享原子协调层。

## S3 Prefix 约束

- active prefix 只能通过 `getS3Prefix()` 和 `setS3Prefix(prefix)` 读取与更新。
- S3 初始化应在进程内复用同一个初始化结果或 in-flight Promise，避免每个请求重复 HEAD `notepads.json`、`thoughts.json` 和 `default.txt`。
- S3 notepad 正文 key 解析可以进程内缓存；切换 active prefix 时必须清空该缓存。
- `S3_SPACE_ROOT` 只用于列出可选择的数据空间，不应让前端直接接触 S3 credential。
- split layout 的 key 规则必须集中在 storage/S3 工具层，不应散落到 route 或前端。

## 后续拆分条件

只有在当前接口测试稳定后，才考虑把 implementation 拆为：

```text
scripts/storage/
  index.js
  local-adapter.js
  s3-adapter.js
  notes-store.js
  thoughts-store.js
  relations-store.js
  indexes-store.js
```

拆分后仍应由 `scripts/storage.js` 或等价入口提供兼容接口，避免上层调用方集体改动。
