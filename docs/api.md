# DumbPad API 文档

Base URL: `http://localhost:PORT`  
认证方式取决于部署模式：默认兼容旧 PIN；启用个人安全模式后使用浏览器会话或受限 API token。

机器可读 OpenAPI 3.1 文档：`/openapi.json`。API token 只应存在于受信任的本地脚本或服务端自动化中，不能嵌入浏览器前端或公开客户端。

除登录和配置端点外，`/api/*` 默认需要认证。浏览器使用 HttpOnly Cookie；自动化使用 `Authorization: Bearer <token>`。启用 `AUTH_V2_ENABLED=true` 后，旧 PIN Cookie 与 PIN Bearer 都不再可用，token 只可访问内容 API，不能访问认证、数据空间、备份或恢复管理端点。

### 错误响应约定

所有失败响应都是 JSON，至少带一个 `error` 字段（人类可读的英文短句）；能机器判别的失败额外带 `code`。**不要靠 `error` 文案分支**——文案可能调整，`code` 才是稳定判据。

```json
{ "error": "Instant draft id is invalid", "code": "INVALID_INSTANT_DRAFT_ID" }
```

现有 `code` 值：`INVALID_INSTANT_DRAFT_ID`、`INVALID_INSTANT_DRAFT_TEXT`、`INVALID_DAY_FILTER`、`BASE_VERSION_REQUIRED`、`INVALID_SEARCH_SCOPE`。版本冲突（`409`）统一带 `currentVersion`，先取回服务端当前版本再重放本地意图，不要盲目重试。

> **尚未全量覆盖**：部分 `4xx`（尤其是认证与数据管理端点）目前只有 `error`、没有 `code`。`code` 存在时优先用它；不存在时只能按状态码与 `error` 判断。

### 响应字段命名

历史原因，少数列表端点用 `snake_case` 外层字段包住 `camelCase` 的条目字段，例如 `GET /api/notepads` 返回 `{ "notepads_list": [...], "note_history": "default" }`，而列表条目里是 `createdAt` / `updatedAt` / `editSessionIds`。`note_history` 是服务端回显的分页历史 cookie 值（未设置时为 `"default"`），不是数据字段。这些形状为兼容既有客户端保持不变。

---

## Auth 与配置 API

### 认证模式

| 模式 | 启用条件 | 浏览器认证 | 自动化认证 |
|---|---|---|---|
| Legacy | 默认 | `dumbpad_auth` PIN Cookie | `Authorization: Bearer <PIN>`，拥有完整权限，仅用于迁移兼容 |
| Personal security V1 | `AUTH_V2_ENABLED=true` | `dumbpad_auth_session` 随机会话 Cookie | `Authorization: Bearer <API token>`，仅 `content:*` / `thoughts:*` scope |

Personal security V1 的初次设置用旧 PIN 或一次性 `AUTH_BOOTSTRAP_TOKEN` 验证。设置完成后，登录使用主密码；可信设备可跳过日常 TOTP，新设备和高风险数据管理操作需要 TOTP。API token 不能调用 `/api/auth/*` 或 `/api/data-management/*`，也没有存储、备份、认证管理 scope。

### GET /api/auth/status

读取认证状态，不泄露认证密钥或配置值。未启用 V2 时响应 `{ "mode": "legacy" }`；启用且尚未初始化时返回 `{ "mode": "setup" }`，初始化后返回 `{ "mode": "login" }`。

### POST /api/auth/setup/start

仅在 V2 未初始化时可用。请求体包含 `legacyPin` 或 `bootstrapToken`、至少 12 字符的 `password` 和可选 `deviceLabel`。成功响应返回 10 分钟有效的 `setupId`、`totpSecret` 和 `otpAuthUri`；密钥只用于随后的本次设置，不能写入日志。

### POST /api/auth/setup/confirm

请求 `{ "setupId": "...", "totpCode": "123456" }`。验证 TOTP 后创建认证状态、首次会话和十个仅显示一次的 `recoveryCodes`。恢复码必须由用户自行保存，服务端只保存其哈希。

### POST /api/auth/login

请求：

```json
{
  "password": "long administrator password",
  "totpCode": "123456",
  "trustDevice": true,
  "deviceLabel": "Windows · browser"
}
```

可信设备只需要主密码；新设备必须同时提供 `totpCode`。成功后写入随机会话 Cookie；最多保存五台可信设备。达到上限时登录仍成功，但响应 `deviceTrustLimited: true`，不签发新的可信设备 Cookie，也不会自动挤掉旧设备。

### POST /api/auth/recovery/start 与 POST /api/auth/recovery/confirm

当验证器不可用时，先用主密码和一枚恢复码调用 `recovery/start`，再用返回的临时新 `totpSecret` 配置验证器，并将 `recoveryId` 与新验证码提交到 `recovery/confirm`。恢复码只能使用一次；完成后旧 TOTP 密钥失效。

### POST /api/auth/elevate

已登录浏览器提交 `{ "totpCode": "123456" }` 后获得最多 10 分钟的高风险验证。创建/撤销 API token、撤销可信设备和任何非只读数据管理请求均需要此状态。

### POST /api/auth/logout

撤销当前浏览器会话并清除认证 Cookie。

### API token 与可信设备

| Endpoint | 说明 |
|---|---|
| `POST /api/auth/api-tokens` | 高风险验证后创建 `{ name, scopes, expiresAt? }`；token 仅在本次响应返回一次。允许 scope：`content:read`、`content:write`、`thoughts:read`、`thoughts:write`。 |
| `GET /api/auth/api-tokens` | 高风险验证后列出 token 元数据，不返回 token 明文。 |
| `DELETE /api/auth/api-tokens/:tokenId` | 高风险验证后立即撤销 token。 |
| `GET /api/auth/devices` | 高风险验证后列出可信设备元数据，不返回设备 token。 |
| `DELETE /api/auth/devices/:deviceId` | 高风险验证后撤销设备及其关联会话。 |

### POST /api/verify-pin

校验 PIN，成功后写入 `dumbpad_auth` HTTP-only Cookie。

**请求体：**

```json
{ "pin": "123456" }
```

**响应：**

```json
{ "success": true }
```

**错误：**

- `400` — PIN 格式非法。
- `401` — PIN 错误。
- `429` — 登录失败次数过多，临时锁定。

### GET /api/pin-required

读取当前是否需要 PIN。

**响应：**

```json
{
  "required": true,
  "locked": false
}
```

不返回 PIN 长度：该端点免鉴权，暴露长度会在尝试前缩小爆破空间。

### GET /api/config

读取前端启动配置。

**响应：**

```json
{
  "siteTitle": "DumbPad",
  "baseUrl": "http://localhost:3000",
  "version": "1.0.8-abcd1234",
  "highlightLanguages": ["javascript", "python"],
  "assetMaxFileBytes": 20971520,
  "hiddenFloatingActions": ["clipboard-import-trigger"],
  "authMode": "legacy"
}
```

`hiddenFloatingActions` 是悬浮功能按钮的隐藏黑名单（服务端 `DUMBPAD_HIDDEN_FLOATING_ACTIONS`，默认 `["clipboard-import-trigger"]`）。前端只切换对应按钮的 `hidden` 属性，不删除节点与事件绑定，因此从配置里去掉某个 id 即可恢复；`fab-toggle-group`（移动端「更多」）与 `scroll-helper` 属于界面外壳，不可隐藏。可配置 id 与校验规则见 `public/managers/floating-actions-config.js`。

---

## Notepad API

Notepad 是文章元数据；正文内容通过 Note API 读写。

> **`/api/notepads/:id` 与 `/api/notes/:id` 用同一个 id，但不是同一个资源。** 两者最容易踩的坑是「拿到 200 却读不到正文」：元数据端点**永远不返回 `content`**，`PATCH` 也只改置顶（pin），不碰正文。按目的选端点：
>
> | 目的 | 端点 |
> |---|---|
> | 列文章 / 过滤 / 排序 / 新建 / 改标题 / 改置顶 / 删除 | `/api/notepads`、`/api/notepads/:id` |
> | 读正文 | `GET /api/notes/:id` |
> | 读章节结构（标题大纲与 slug） | `GET /api/notes/:id/outline` |
> | 整篇覆盖保存 | `POST /api/notes/:id` |
> | 局部编辑（append / replace / section 等 9 种 action） | `PATCH /api/notes/:id` |
> | 多条编辑原子提交 | `POST /api/notes/:id/edits` |
>
> 判断「这篇是不是空的」只能看 `GET /api/notes/:id` 的 `content`；`GET /api/notepads/:id` 返回 200 且没有 `content` 键是正常现象，不代表空文章。

文章同步使用的 GET 接口（文章列表、单篇元数据、正文和正文大纲）均返回 `Cache-Control: no-store, private`，客户端不应将响应当作可长期缓存的数据源。

### GET /api/notepads

读取文章列表。

**Query 参数：**

| 参数 | 类型 | 说明 |
|---|---|---|
| `title` | string | 按标题包含过滤 |
| `sortBy` | string | 排序字段，默认 `updatedAt` |
| `order` | string | `asc` 或 `desc`，默认 `desc` |

**响应：**

```json
{
  "notepads_list": [
    {
      "id": "default",
      "name": "Default",
      "version": 1,
      "createdAt": 1778966668430,
      "updatedAt": 1778966668430
    }
  ],
  "note_history": "default"
}
```

### POST /api/notepads

创建文章，并写入初始正文。

**请求体：**

```json
{
  "name": "新文章",
  "content": "# Hello"
}
```

**响应：** 新 Notepad 元数据。

### GET /api/notepads/:id

读取单篇文章的当前元数据（名称、置顶状态与 `version`），不返回正文。自动化在重命名、置顶或正文编辑后需要读取最新版本时，应使用此端点，避免拉取完整文章列表后再过滤。

**响应：** `Notepad` 元数据；不存在时返回 `404`。

### PUT /api/notepads/:id

重命名文章。

**请求体：**

```json
{
  "name": "新标题",
  "baseVersion": 1
}
```

**响应：**

```json
{
  "id": "1778966668430",
  "name": "新标题",
  "version": 2,
  "createdAt": 1778966668430,
  "updatedAt": 1778966669000,
  "nameChanged": false
}
```

**错误：**

- `404` — Notepad 不存在。
- `409` — 服务端版本比 `baseVersion` 新。

### PATCH /api/notepads/:id

更新文章置顶状态。写入使用 `baseVersion` 做乐观并发保护；置顶时服务端写入 `pinnedAt`，目录会把置顶文章排在日期分组之前。

**请求体：**

```json
{
  "pinned": true,
  "baseVersion": 2
}
```

**响应：** 更新后的 Notepad 元数据。

```json
{
  "id": "1778966668430",
  "name": "新文章",
  "pinned": true,
  "pinnedAt": 1778966669500,
  "version": 3
}
```

**错误：**

- `400` — `pinned` 不是布尔值。
- `404` — Notepad 不存在。
- `409` — 服务端版本比 `baseVersion` 新。

### DELETE /api/notepads/:id

将文章移入垃圾桶。`default` 文章不能删除。

**响应：**

```json
{
  "success": true,
  "message": "Notepad moved to trash",
  "trashItem": {
    "trashId": "1778966669000-notepad-abc123",
    "type": "notepad",
    "sourceId": "abc123",
    "title": "新文章",
    "preview": "# Hello",
    "deletedAt": 1778966669000,
    "originalUpdatedAt": 1778966668430,
    "payloadKey": "trash/notepads/1778966669000-notepad-abc123.json"
  }
}
```

### POST /api/upload

上传原始文本内容并创建文章。

请求 body 是原始文本；文件名通过 `x-filename` header 传入。

```bash
curl -X POST http://localhost:3000/api/upload \
  -H "x-filename: notes.md" \
  --data-binary @notes.md
```

---

## Note API

Note 是某个 Notepad 的正文内容。保存接口使用 `baseVersion` 做乐观并发保护。

文章底部的修改次数独立于 `version`：`editCount` 统计成功保存的连续编辑过程，`editCountStartedAt` 是该文章首次启用统计的服务端时间。旧文章不把 `version - 1` 转换成新计数，首次有效正文修改从 1 开始；修改次数悬停提示说明统计起点。重命名和置顶仍更新同步版本，但不增加 `editCount`。

浏览器在每次实际正文变化时更新本地会话活动；连续 60 秒无正文变化后更换 `editSessionId`，并携带上一会话的 `previousEditSessionId`。保存、PATCH 和批量编辑均可附带这两个可选字段（会话 ID 为 1～128 个字母、数字、下划线或连字符，非法值按缺省处理）。同一已记录会话的有效保存只计一次，即使持续输入导致请求间隔超过一分钟；新会话引用已记录的上一会话时，按输入停顿而非保存延迟开启下一次计数。不同设备一分钟内开始的会话合并为同一轮；未携带会话 ID 的旧客户端/API 调用按服务端有效正文保存之间的 60 秒间隔分轮。

正文 GET、成功保存/PATCH/批量编辑响应以及保存产生的 `notes_update` 广播附带 `editCount`、`editCountStartedAt`、`updatedAt`；统计未启动时正文响应的起点为 `null`、次数为 0。统计只在原正文写锁内随已有元数据保存，不新增轮询、心跳或对象存储请求，也不参与 `baseVersion` 校验。缓存只保留最后正文快照，离线期间未上传的中间编辑轮次无法还原。

### GET /api/notes/:id

读取正文。

**响应：**

```json
{
  "content": "# Hello",
  "version": 1
}
```

### GET /api/notes/:id/outline

读取正文的 Markdown 标题大纲，便于按小节定位编辑（配合 `replace_section` / `append_to_section`），无需下载并自行解析全文。

**响应：**

```json
{
  "version": 1,
  "outline": [
    { "id": "intro", "text": "Intro", "level": 1, "line": 0 },
    { "id": "usage", "text": "Usage", "level": 2, "line": 3 }
  ]
}
```

`id` 是标题 slug（与编辑器目录一致），`line` 为 0 基行号。

**错误：**

- `404` — Notepad 不存在。

### POST /api/notes/:id

覆盖保存正文。

**请求体：**

```json
{
  "content": "# Updated",
  "baseVersion": 1,
  "userId": "browser-tab-id",
  "editSessionId": "editing-session-id",
  "previousEditSessionId": "previous-editing-session-id"
}
```

**响应：**

```json
{
  "success": true,
  "version": 2,
  "editCount": 1,
  "editCountStartedAt": 1800000000000,
  "updatedAt": 1800000000000
}
```

内容与已存正文完全一致时不视为一次修改：不写存储，`version` 与 `updatedAt` 保持不变、不广播，响应附带 `"unchanged": true`（幂等，重复保存 / 失败重试不会推高版本与修改次数）。

**错误：**

- `400` — Notepad id 非法。
- `409` — 服务端版本比 `baseVersion` 新。

### PATCH /api/notes/:id

局部修改正文。

**请求体：**

```json
{
  "action": "append",
  "text": "\n追加内容",
  "baseVersion": 1,
  "userId": "api"
}
```

支持的 `action`：

| action | 必填字段 | 说明 |
|---|---|---|
| `append` | `text` | 在末尾追加 `text` |
| `prepend` | `text` | 在开头插入 `text` |
| `replace` | `target`、`replacement` | 替换所有 `target` |
| `replace_first` | `target`、`replacement` | 只替换第一个 `target` |
| `insert_before` | `target`、`text` | 在第一个 `target` 前插入 `text` |
| `insert_after` | `target`、`text` | 在第一个 `target` 后插入 `text` |
| `replace_section` | `section`、`text` | 替换某个标题下的正文（服务端保留标题行本身；`text` 仅传标题下方正文，不要包含标题行本身） |
| `append_to_section` | `section`、`text` | 在某个标题正文末尾追加 |
| `overwrite` | `text` | 用 `text` 覆盖全文 |

对任意基于 `target`/锚点的 action，可附加 `expectedCount`（正整数）断言匹配次数：实际匹配数不符时返回 `400` 并带上 `matchCount`，避免改错副本或误伤多处。

`section` 优先取标题 slug（推荐先调用 `GET /api/notes/:id/outline` 获取精准 slug）；文档中唯一的标题文本（包括中文）也可直接使用（服务端支持自动剥离 `()` 等 Markdown 格式符号后进行容错匹配）。若存在多个同名标题，接口将返回 `400`（`ambiguous_section`），此时须使用 outline 中的唯一 slug。

**响应：**

```json
{
  "success": true,
  "modified": true,
  "version": 2,
  "matchCount": 1,
  "replaced": 1
}
```

> **默认不回传正文。** 长文一次 `append` 曾把上百 KB 的 Markdown 塞回响应（实测 392 KB 的文章 append 约 100 字返回 132 KB），而调用方通常只需要 `version`。需要全文时显式加 `?include=content`，响应里才会多一个 `content` 字段（内容与改动后一致）。

`matchCount`/`replaced` 仅在按 `target` 匹配的 action 出现；`section` 类 action 会回显命中的 `section` slug。

**错误：**

- `400` — action 非法、`target`/`section` 未找到、`expectedCount` 不符（带 `matchCount`）等。
- `404` — Notepad 不存在。
- `409` — 服务端版本比 `baseVersion` 新。

### POST /api/notes/:id/edits

按顺序原子地应用一批局部编辑。整批共享一次写锁与一次版本递增：每个 edit 都作用在上一个 edit 的结果上，任一 edit 失败则整批拒绝（返回失败的 `index`），正文不会被写入一半。

**请求体：**

```json
{
  "baseVersion": 1,
  "userId": "api",
  "edits": [
    { "action": "replace", "target": "v1", "replacement": "v2", "expectedCount": 1 },
    { "action": "append", "text": "\ndone" }
  ]
}
```

`edits` 中每一项的字段与 `PATCH /api/notes/:id` 完全一致。

**响应：**

```json
{
  "success": true,
  "modified": true,
  "version": 2,
  "results": [
    { "index": 0, "action": "replace", "modified": true, "matchCount": 1, "replaced": 1 },
    { "index": 1, "action": "append", "modified": true }
  ]
}
```

与 `PATCH /api/notes/:id` 相同：默认不回传正文，需要时加 `?include=content`。

**错误：**

- `400` — `edits` 为空/非数组，或某个 edit 无效（返回 `index` 与该 edit 的错误信息）。
- `404` — Notepad 不存在。
- `409` — 服务端版本比 `baseVersion` 新。

---

## 文章资源 API

图片与文章附件使用独立资源层保存。图片上传时原始文件完整保留，同时生成浏览用 WebP 预览；普通附件只保存原文件和元数据。文章正文只保存资源 URL，因此不会把文件编码进 Markdown。原图/附件均可保真下载，预览仅用于图片展示。

### POST /api/assets/images

上传一张图片。请求体是原始二进制内容，不是 JSON 或 Base64。支持 JPEG、PNG、WebP、AVIF、GIF；单文件最大 `50MB`。服务端会检查真实图片格式，而不信任请求头。

**请求头：**

| Header | 必填 | 说明 |
|---|---|---|
| `Content-Type` | 是 | 图片 MIME，例如 `image/png` |
| `X-Asset-Name` | 否 | `encodeURIComponent` 编码后的原始文件名，用于下载文件名 |

**响应：**

```json
{
  "id": "f2f621c1-5d64-462f-8e3a-5bc1dd4c16a7",
  "assetId": "f2f621c1-5d64-462f-8e3a-5bc1dd4c16a7",
  "name": "architecture-4k.png",
  "type": "image/png",
  "kind": "image",
  "size": 8240551,
  "previewUrl": "/api/assets/f2f621c1-5d64-462f-8e3a-5bc1dd4c16a7/preview",
  "originalUrl": "/api/assets/f2f621c1-5d64-462f-8e3a-5bc1dd4c16a7/original",
  "downloadUrl": "/api/assets/f2f621c1-5d64-462f-8e3a-5bc1dd4c16a7/download"
}
```

`previewUrl` 返回经缩放的 WebP，可直接放在 `<img>` 中；`originalUrl` 以原始 MIME 返回完整原图；`downloadUrl` 添加附件下载响应头。所有资源 URL 以不可变 id 为键，可按长期缓存处理。

相同字节的图片重复上传会返回 `200` 和已有资源对象；新文件返回 `201`。调用方应按 `id` 识别是否复用，不能把 `201` 视为唯一的成功状态。

```bash
curl -X POST http://localhost:3000/api/assets/images \
  -H "Authorization: Bearer $DUMBPAD_API_TOKEN" \
  -H "Content-Type: image/png" \
  -H "X-Asset-Name: architecture-4k.png" \
  --data-binary @architecture-4k.png
```

### POST /api/assets/files

上传一份普通文章附件。请求体是原始二进制内容，不是 JSON 或 Base64。默认单文件最大 `100MiB`，可通过服务端 `ASSET_MAX_FILE_BYTES` 调低。

允许 PDF、纯文本/Markdown/CSV、Office 文档、音视频和 ZIP/RAR/7z；HTML、SVG、脚本和可执行文件会被拒绝。服务端会校验扩展名与声明 MIME 的匹配，并且所有普通附件都强制下载，不能以内联页面执行。

**请求头：**

| Header | 必填 | 说明 |
|---|---|---|
| `Content-Type` | 是 | 固定为 `application/octet-stream` |
| `X-Asset-Name` | 是 | `encodeURIComponent` 编码后的原始文件名 |
| `X-Asset-Type` | 否 | 浏览器报告的原始 MIME，用于与扩展名交叉校验 |

**响应：** 与图片资源相同，但 `kind` 为 `file`，`previewUrl` 为 `null`。

相同字节的普通附件同样会复用已有资源并返回 `200`；新文件返回 `201`。

```bash
curl -X POST http://localhost:3000/api/assets/files \
  -H "Authorization: Bearer $DUMBPAD_API_TOKEN" \
  -H "Content-Type: application/octet-stream" \
  -H "X-Asset-Name: report.pdf" \
  -H "X-Asset-Type: application/pdf" \
  --data-binary @report.pdf
```

### GET /api/assets/:id/:variant

读取图片或普通附件资源。

| `variant` | 行为 |
|---|---|
| `preview` | 仅图片可用，返回 WebP 预览，适合正文渲染 |
| `original` | 返回上传时的原始字节与原始 MIME；**PDF** 返回 `Content-Disposition: inline` + `X-Content-Type-Options: nosniff`，供浏览器内置 PDF viewer 以 `<iframe>` 原生渲染；**音视频附件**（`video/*`、`audio/*`）以 `Content-Disposition: inline` 返回并支持 `Range` 请求（`206` 分段 + `Accept-Ranges: bytes`），供编辑器内嵌播放器引用；其余普通附件强制下载 |
| `download` | 返回原始字节，并带 `Content-Disposition: attachment`（PDF 同样强制下载） |

不存在或非法 id 返回 `404`；`preview`、`original`、`download` 之外的 variant 同样返回 `404`。

> **可编辑文本附件**（`kind=file` 且扩展名为 `txt` / `md` / `markdown` / `csv`）、**PDF** 与 **`download` 变体**：这些响应返回 `Cache-Control: no-store, private` 而不是 `immutable`。文本附件可通过下面的 `/content` 端点原地改写；PDF 的 `Content-Disposition` 为 `inline`；`/download` 在附件通过 `PATCH /api/assets/:id` 重命名后必须立即下发最新的 `Content-Disposition` 文件名，避免旧响应继续躺在浏览器缓存里。图片等资源的 `/preview` 与 `/original` 仍维持一年 `immutable` 缓存。

### PATCH /api/assets/:id

重命名既有附件（支持修改显示名与安全兼容扩展名，如 `.txt` ↔ `.md`），默认同步更新所有引用该资产的文章 Markdown（图片 alt、媒体卡、`dumbpad-file=1` 胶囊与裸 `/download` 链接）及 Thought `attachments[]`，并触发 WebSocket 与搜索重建；资产 `id` 与不可变 URL 保持不变。

**请求体（JSON）：**

| 字段 | 类型 | 说明 |
|---|---|---|
| `name` | string | 必填，新附件名称；省略扩展名时自动保留当前扩展名 |
| `syncReferences` | boolean | 可选，默认 `true`；设为 `false` 时仅更新资产元数据，不改写文章/Thought 引用 |
| `userId` | string | 可选，操作端标识，透传为 WebSocket 广播发送方 |

**状态与约束：**

| 状态 | 含义 |
|---|---|
| `200` | `{ "success": true, "unchanged": false, "asset": {...}, "updatedNotes": [{ "id": "...", "version": 2 }], "updatedNoteIds": [...], "updatedThoughtIds": [...] }` |
| `400` | 名称为空、主干无效、图片试图更换为不兼容格式，或普通文件扩展名不在白名单 / 与原类型不兼容 |
| `404` | 资产不存在或 id 非法 |
| `409` | `{ "error": "...", "code": "DUPLICATE_ASSET_NAME" }` —— 同类型（`image` / `file`）下已存在同名附件 |

### GET /api/assets/:id/content

读取文本类附件的正文（UTF-8），供「方案 A 附件浮层」的预览 / 编辑使用。响应 `Cache-Control: no-store, private`。

```json
{
  "id": "f2f621c1-5d64-462f-8e3a-5bc1dd4c16a7",
  "name": "context-compaction.md",
  "type": "text/markdown",
  "size": 30100,
  "contentVersion": 3,
  "content": "# 标题\n\n正文"
}
```

`contentVersion` 是乐观并发版本，新建资产为 `0`，每次真实改动 `+1`。图片、PDF、音视频等非文本资产返回 `415`；未知 id 返回 `404`。

### PUT /api/assets/:id/content

**原地**改写文本类附件的字节（不新建资产、不改 id，三个入口与下载链接始终指向同一份数据）。请求体是 `text/plain; charset=utf-8` 的 UTF-8 原文，版本放在请求头。

| 项 | 说明 |
|---|---|
| `Content-Type` | `text/plain; charset=utf-8` |
| `X-Asset-Base-Version` | 打开浮层时由 `GET /content` 拿到的 `contentVersion`；必须是非负整数 |
| body | UTF-8 文本；空正文、非法 UTF-8、超过 `ASSET_MAX_FILE_BYTES` 均拒绝 |

| 状态 | 含义 |
|---|---|
| `200` | `{ "success": true, "contentVersion": 4, "size": 30120, "unchanged": false }`；字节完全相同时 `unchanged: true` 且不涨版本 |
| `400` | 缺 body / 空正文 / 非法 UTF-8 / `X-Asset-Base-Version` 不是非负整数 |
| `404` | 资产不存在 |
| `409` | `{ "error": "...", "currentVersion": 4 }` —— `baseVersion` 落后，服务端内容未被覆盖；前端复用 `app.js` 的三方合并与冲突 toast |
| `413` | 正文超过大小上限 |
| `415` | 非文本类资产（图片 / PDF / 音视频 / 压缩包）不可编辑 |

同一资产 id 的读-改-写在进程内串行化，两个并发写入带同一个 `baseVersion` 时必定一个 `200`、一个 `409`。

```bash
curl -X PUT http://localhost:3000/api/assets/f2f621c1-5d64-462f-8e3a-5bc1dd4c16a7/content \
  -H "Content-Type: text/plain; charset=utf-8" \
  -H "X-Asset-Base-Version: 3" \
  --data-binary @note.md
```

### GET /api/assets

列出全部图片与普通附件资源，按最新在前返回元数据，供附件管理界面做多选与清理。

**Query 参数：**

| 参数 | 类型 | 说明 |
|---|---|---|
| `kind` | `image` / `file` | 可选，仅返回一种资源类型 |
| `limit` | number | 可选，`1` 到 `100`；传入后启用游标分页 |
| `cursor` | string | 上一页返回的 `nextCursor` |

不传 `limit` 和 `cursor` 时保持原有完整 `{ "assets": [...] }` 响应。分页请求额外返回 `hasMore` 与 `nextCursor`。

**响应：**

```json
{
  "assets": [
    {
      "id": "f2f621c1-5d64-462f-8e3a-5bc1dd4c16a7",
      "assetId": "f2f621c1-5d64-462f-8e3a-5bc1dd4c16a7",
      "name": "architecture-4k.png",
      "type": "image/png",
      "kind": "image",
      "size": 8240551,
      "createdAt": 1737000000000,
      "previewUrl": "/api/assets/f2f621c1-5d64-462f-8e3a-5bc1dd4c16a7/preview",
      "originalUrl": "/api/assets/f2f621c1-5d64-462f-8e3a-5bc1dd4c16a7/original",
      "downloadUrl": "/api/assets/f2f621c1-5d64-462f-8e3a-5bc1dd4c16a7/download"
    }
  ]
}
```

普通附件的 `kind` 为 `file`、`previewUrl` 为 `null`。

### POST /api/assets/bulk-delete

一次删除多个资源，请求体为 JSON，`ids` 是资源 id 数组（最多 1000 个），供附件管理界面的多选删除使用。

**请求体：**

```json
{ "ids": ["<asset-id-1>", "<asset-id-2>"] }
```

**响应：** `deleted` 为成功删除的 id 列表，`missing` 为未找到的 id 列表。

```json
{ "success": true, "deleted": ["<asset-id-1>"], "missing": ["<asset-id-2>"] }
```

`ids` 缺失或为空返回 `400`；超过 1000 个返回 `413`。属破坏性操作，需用户确认后再调用。

### DELETE /api/assets/:id

删除单个资源。成功返回 `{ "success": true, "id": "<asset-id>" }`；不存在或非法 id 返回 `404`。属破坏性操作，需用户确认后再调用。

---

## 即时草稿 API

即时草稿（Instant Draft）是“用完即走”的单行记录，不是永久笔记或待办历史。服务端按自己的本地日历分区，把 **3 天窗口**（今天 + 前 2 天）内的记录放进即时草稿主视图；滑出窗口的记录不会被删除，而是移入**归档**（本地后端 `instant-drafts-archive.json`，S3 后端同名 key），可在前端即时草稿右上角历史按钮打开只读抽屉查看（也可直接调用 `GET /api/instant-drafts/archive` 按日期翻查）。窗口内的历史日仅供查看，编辑器只开放给今天；过往只读记录支持复制全文与重新“加入今日”。需要长期、可检索的内容仍建议转成 Thought 或文章。

> **路径兼容**：本节所有端点都以 `/api/instant-drafts` 为规范路径；改名前的 `/api/today-drafts` 由同一组 handler 长期挂载为 alias，两者响应逐字节一致。新代码请只用规范路径。

### 数据模型

```json
{
  "id": "today-standup-01",
  "text": "回复团队消息",
  "completed": false,
  "day": "2026-08-05",
  "version": 1,
  "createdAt": 1785888000000,
  "updatedAt": 1785888000000
}
```

`id` 由客户端提供，必须匹配 `[A-Za-z0-9][A-Za-z0-9_-]{2,95}`，便于离线重试幂等化。`text` 不能为空；产品约定是一句简短、当日要处理的事项，不在 API 层截断内容。`version` 用于同一条记录的乐观并发控制。

### GET /api/instant-drafts

读取 3 天窗口（今天 + 前 2 天）内的全部草稿，每条带自己的 `day`。

**Query 参数：**

| 参数 | 类型 | 说明 |
|---|---|---|
| `day` | `all` / `today` | 默认 `all` 返回整个窗口；`today` 只返回 `day` 等于服务端今天的行。过滤发生在窗口清理之后，因此不会改变被归档的内容。其他取值返回 `400` 与 `code: "INVALID_DAY_FILTER"` |

**响应：**

```json
{
  "day": "2026-08-05",
  "items": [{ "id": "today-standup-01", "text": "回复团队消息", "completed": false, "day": "2026-08-05", "version": 1 }]
}
```

`day` 字段是服务端的今天；条目自己的 `day` 可能落在窗口内的任何一天。

### GET /api/instant-drafts/:id

读取窗口内的一条草稿。不存在、已滑出窗口（已归档）或已删除时返回 `404`；非法 id 返回 `400` 与 `code: "INVALID_INSTANT_DRAFT_ID"`。

### GET /api/instant-drafts/archive

读取归档：滑出 3 天窗口后不再展示、但长期保留在服务端（S3 后端则在对象存储）的草稿，按 `createdAt` 从新到旧返回。

**Query 参数：**

| 参数 | 类型 | 说明 |
|---|---|---|
| `day` | `YYYY-MM-DD` | 只返回该日（草稿自己的 `day`，不是归档时间）的记录 |
| `from` / `to` | `YYYY-MM-DD` | 闭区间的日期范围 |
| `limit` | 整数 | 返回条数，默认 200、上限 1000；`total` 始终是过滤后的总条数 |

日期格式非法返回 `400` 与 `code: "INVALID_ARCHIVE_FILTER"`。

**响应：**

```json
{
  "total": 42,
  "items": [
    { "id": "today-standup-01", "text": "回复团队消息", "completed": false, "day": "2026-08-01", "version": 1, "createdAt": 1785888000000, "updatedAt": 1785888000000, "archivedAt": 1786406400000 }
  ]
}
```

归档是只读的：归档条目不能再 `PUT` / `DELETE`，`GET /api/instant-drafts/:id` 也不会返回它们（`404`）。只有滑出窗口的记录会进归档；用户主动 `DELETE` 的草稿是明确的丢弃意图，不会归档。

### PUT /api/instant-drafts/:id

创建或更新一条草稿。新 id 不传 `baseVersion`，返回 `201`；已有 id 必须传当前 `baseVersion`，成功返回 `200`。版本过期返回 `409` 与 `currentVersion`，未传已有记录的版本返回 `400` 与 `code: "BASE_VERSION_REQUIRED"`。

**请求体：**

```json
{ "text": "回复团队消息", "completed": false, "baseVersion": 1 }
```

创建时可以携带 `day`（`YYYY-MM-DD`）：离线草稿跨过午夜后才重放，它应落回原来的日子；只接受窗口内的 `day`，窗口外（或缺省）由服务端盖章今天。**更新永远保留记录原有的 `day`**，请求体的 `day` 会被忽略。

**响应：**

```json
{ "success": true, "created": false, "draft": { "id": "today-standup-01", "version": 2 } }
```

### DELETE /api/instant-drafts/:id

删除窗口内的一条草稿。请求体必须包含当前 `baseVersion`；成功返回 `{ "success": true, "deleted": true, "draft": { ... } }`。这是破坏性操作，自动化执行前应获得用户确认。删除不会进入归档。

实时客户端还会收到 WebSocket `instant_drafts_update` 事件，`action` 为 `create`、`update` 或 `delete`，`payload` 是受影响的草稿对象。改名前的 `today_drafts_update` 仍会与之一并双发，供缓存了旧 bundle 的客户端使用；新代码只监听新名。

完整机器可读契约可通过 `GET /openapi.json` 查询；其中的 `paths` 与 `components.schemas` 可用于查找不常用端点和字段。

---

## Quick Thoughts API

Thought 是一个**主任务 + 子任务（最多二层）**的待办结构。

### 数据模型

```json
{
  "id": "1778966668430",
  "text": "完成项目报告",
  "subItems": [
    { "id": "sub_001", "text": "收集数据",    "completed": false },
    { "id": "sub_002", "text": "写初稿",      "completed": true  }
  ],
  "completed": false,
  "createdAt": 1778966668430,
  "updatedAt": 1778966668486
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 主任务唯一标识 |
| `text` | string | 主任务内容 |
| `subItems` | array | 子任务列表 |
| `subItems[].id` | string | 子任务唯一标识 |
| `subItems[].text` | string | 子任务内容 |
| `subItems[].completed` | boolean | 子任务完成状态 |
| `completed` | boolean | 主任务完成状态 |
| `tags` | array | 用户可见标签 |
| `version` | number | 乐观并发版本号 |
| `createdAt` | number | 创建时间戳 |
| `updatedAt` | number | 更新时间戳 |

### Thought 附件

对资源库中的图片或普通文件，先上传到 Assets API，再把 `{ "assetId": "..." }` 放进 Thought 的 `attachments` 数组即可。服务端会验证资源存在，并补全文件名、MIME、大小和预览/下载 URL；完整上传响应对象仍可直接提交。不存在或非法 `assetId` 返回 `400`，并提供稳定的错误 `code`。旧版 `dataUrl` 附件仍兼容。

---

### GET /api/thoughts

获取所有 Thoughts，支持搜索和日期过滤。

**Query 参数：**

| 参数 | 类型 | 说明 |
|---|---|---|
| `q` | string | 搜索关键词（匹配主任务 + 子任务文本） |
| `date` | string | 日期过滤，格式 `YYYY-MM-DD` |
| `tag` | string | 按用户标签精确过滤 |
| `status` | `all` / `todo` / `done` | 按完成状态过滤；省略或 `all` 表示全部。 |
| `limit` | number | 限制返回数量，最大 50 |
| `light` | `1` / `true` | 轻量列表模式，只返回基础 Thought 字段，不读取 AI meta 和 relation count。用于手动关联搜索等高频输入场景。 |
| `format` | `page` | 可选游标分页模式；省略时继续返回兼容的 `Thought[]` 数组。 |
| `cursor` | string | `format=page` 返回的下一页游标。 |
| `sort` | `timeline` | 可选。仅在 `format=page` 下使用，按页面时间线顺序（置顶、未完成、子任务部分完成、创建时间）返回，并配套返回专用游标；省略时维持按最近更新排序，适合同步程序。 |
| `updatedSince` | number | 仅返回 `updatedAt` 大于该 Unix 毫秒时间戳的 Thought。 |

**响应：** `Thought[]`

列表项会额外包含：

| 字段 | 类型 | 说明 |
|---|---|---|
| `relationCount` | number | 当前 Thought 已生成的关联数量 |

**示例：**
```bash
# 获取全部
curl http://localhost:3000/api/thoughts

# 搜索
curl "http://localhost:3000/api/thoughts?q=报告"

# 手动关联等轻量搜索
curl "http://localhost:3000/api/thoughts?q=报告&limit=8&light=1"

# 供同步程序使用的游标分页和增量读取
curl "http://localhost:3000/api/thoughts?format=page&light=1&limit=50&updatedSince=1778966668430"

# 按日期
curl "http://localhost:3000/api/thoughts?date=2026-05-17"

# 组合
curl "http://localhost:3000/api/thoughts?q=车&date=2026-05-17"
```

当 `format=page` 时，响应结构为：

```json
{
  "items": [{ "id": "1778966668430", "version": 4 }],
  "nextCursor": "eyJ1cGRhdGVkQXQiOjE3Nzg5NjY2Njg0MzAsImlkIjoiMTc3ODk2NjY2ODQzMCJ9",
  "hasMore": true
}
```

---

### GET /api/thoughts/search

轻量 Thought 关键词搜索，服务端基于 `indexes/thoughts-index.json`（单个索引文件，含全文检索语料）过滤，只为命中的条目读取完整对象；S3 后端下避免全量读取。供手动关联搜索等 UI 快速选择器使用。索引缺少检索字段时自动回退全量读取，保证结果完整。

**Query 参数：**

| 参数 | 类型 | 说明 |
|---|---|---|
| `q` | string | 搜索关键词（匹配主任务 + 子任务 + 标签，大小写不敏感）；必填，空串返回空列表 |
| `limit` | number | 返回上限，默认 8，最大 20 |

**响应：** `{ "items": [{ "id", "text", "subItems", "tags", "completed", "pinned", "createdAt", "updatedAt" }] }`

```bash
curl "http://localhost:3000/api/thoughts/search?q=%E5%A4%87%E4%BB%BD&limit=8"
```

---

### GET /api/thoughts/:id

获取单条 Thought。

**查询参数：**

| 参数 | 说明 |
| :-- | :-- |
| `light=1` | 剥掉附件里的内联 `dataUrl`（base64），只留元数据 + `url`。跳转/卡片渲染用这个：一条带 3MB 内联 PDF 的 Thought，完整响应约 4.3MB，light 响应约 300 字节。 |

**响应：** `Thought` 或 `404`

```bash
curl http://localhost:3000/api/thoughts/1778966668430
curl "http://localhost:3000/api/thoughts/1778966668430?light=1"
```

**附件的两种形态：**

- 图片走 asset store：`previewUrl` / `originalUrl` / `downloadUrl`。
- 其它文件默认内联：`dataUrl`（base64，上限 4MB）。列表与 `?light=1` 不返回 `dataUrl`，改为返回 `url`（见下），字节按需取。

---

### GET /api/thoughts/:id/attachments/:attId

按需取某个附件的字节。

- 内联附件：直接吐出解码后的内容，`Content-Type` 取附件声明；光栅图 `inline`，其余（含 SVG）`attachment` + 原始文件名。
- asset 型附件：302 到 `/api/assets/...`（只允许本站 asset 路径）。

```bash
curl -OJ "http://localhost:3000/api/thoughts/1778966668430/attachments/att-1?v=3"
```

`url` 里的 `?v=` 是 Thought 版本号：附件被替换后 URL 会变，避免浏览器缓存显示旧字节。

---

### POST /api/thoughts

创建新 Thought。

**请求体：**
```json
{
  "text": "完成项目报告",
  "subItems": [
    { "id": "sub_001", "text": "收集数据", "completed": false },
    { "id": "sub_002", "text": "写初稿",   "completed": false }
  ]
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `text` | 是 | 主任务内容（不可为空） |
| `subItems` | 否 | 子任务列表，默认 `[]` |

**响应：** `200` 返回创建的 Thought

**错误：** `400` — `text` 为空或缺失

```bash
curl -X POST http://localhost:3000/api/thoughts \
  -H "Content-Type: application/json" \
  -d '{"text":"买日用品","subItems":[{"id":"a1","text":"牛奶","completed":false}]}'
```

---

### PATCH /api/thoughts/:id

更新 Thought。通过 `action` 字段区分操作类型。

所有会写入的 PATCH 请求都应带上当前 Thought 的 `baseVersion`。服务端版本更高时返回 `409` 和 `{ "error": "...", "currentVersion": 5 }`；客户端应先读取远端状态并合并，不应使用旧内容覆盖重试。

成功响应始终返回完整更新对象，无需为了取得新 `version` 额外再读一次：

```json
{
  "success": true,
  "thought": {
    "id": "1778966668430",
    "version": 5,
    "updatedAt": 1778966669500
  }
}
```

### GET /api/meta

读取不含密钥的 API 能力与限制，供 Agent 在调用前探测认证模式、存储后端、Agent/AI 可用状态以及分页限制。

**响应：**

```json
{
  "version": "1.0.9-abcd1234",
  "auth": { "mode": "legacy" },
  "storage": { "backend": "local" },
  "capabilities": {
    "agent": { "enabled": false, "ready": false },
    "ai": { "insightReady": false, "queueAvailable": true },
    "s3": { "enabled": false }
  },
  "limits": { "assetMaxFileBytes": 20971520, "assetPageMax": 100, "thoughtPageMax": 50 }
}
```

#### action: `toggle_complete`

切换主任务完成状态。

```json
{ "action": "toggle_complete" }
```

#### action: `toggle_subitem`

切换子任务完成状态。

```json
{
  "action": "toggle_subitem",
  "subId": "sub_001"
}
```

**错误：** `404` — 子任务不存在

#### action: `add_subitem`

新增子任务。

```json
{
  "action": "add_subitem",
  "text": "最终审阅"
}
```

**错误：** `400` — `text` 为空

#### action: `update_subitem`

更新子任务内容和/或状态。

```json
{
  "action": "update_subitem",
  "subId": "sub_001",
  "text": "收集数据(已完成)",
  "completed": true
}
```

`text` 和 `completed` 至少传一个。  
**错误：** `404` — 子任务不存在

#### action: `delete_subitem`

删除子任务。

```json
{
  "action": "delete_subitem",
  "subId": "sub_001"
}
```

**错误：** `404` — 子任务不存在

#### action: `overwrite`

批量更新主任务文本和子任务列表。

```json
{
  "action": "overwrite",
  "text": "完成项目报告 v2",
  "subItems": [
    { "id": "sub_001", "text": "收集数据", "completed": true },
    { "id": "sub_002", "text": "写初稿",   "completed": true }
  ]
}
```

`text` 和 `subItems` 至少传一个。

#### action: `append` / `replace`

文本追加/替换（兼容旧版）：

```json
{ "action": "append", "text": " - 追加的内容" }
```

```json
{ "action": "replace", "target": "旧文本", "replacement": "新文本" }
```

---

### DELETE /api/thoughts/:id

将 Thought 移入垃圾桶，并清理活动 relation 引用。

**响应：**

```json
{
  "success": true,
  "trashItem": {
    "trashId": "1778966669000-thought-1778966668430",
    "type": "thought",
    "sourceId": "1778966668430",
    "title": "完成项目报告",
    "preview": "完成项目报告 收集数据",
    "deletedAt": 1778966669000,
    "originalUpdatedAt": 1778966668486,
    "payloadKey": "trash/thoughts/1778966669000-thought-1778966668430.json"
  }
}
```

**错误：** `404` — Thought 不存在

```bash
curl -X DELETE http://localhost:3000/api/thoughts/1778966668430
```

---

## AI Relations API

AI Relations 是后台派生能力，不阻塞 Thought 创建、编辑和保存。

### GET /api/thoughts/:id/relations

读取某条 Thought 的关联列表。

如果 Thought 不存在，接口返回 `200` 和空列表，避免前端出现可见 404 噪声。

**响应：**

```json
{
  "id": "1778966668430",
  "status": "ready",
  "relations": [
    {
      "thought": {
        "id": "1778966668500",
        "text": "S3 只能作为后台备份",
        "tags": ["S3"],
        "completed": false,
        "createdAt": 1778966668500
      },
      "score": 0.85,
      "confidence": 0.9,
      "relationType": "supports",
      "method": "entity+topic+vector",
      "reasons": ["候选是本地优先原则的具体实现"],
      "signals": {
        "entity": 1,
        "topic": 0.5,
        "vector": 0.78,
        "reranker": 0.98
      }
    }
  ]
}
```

`relationType` 可能值：

```text
duplicate
question_answer
supports
contradicts
step_sequence
cause_effect
same_project
same_topic
example_of
alternative
related_context
loosely_related
```

---

### DELETE /api/thoughts/:id/relations/:targetId

删除一条误判关联。

删除后会：

- 从 `relations/{id}.json` 移除 edge。
- 从反向 `relations/{targetId}.json` 移除 edge。
- 写入 `relations.suppressed/{id}.json`。
- 写入 `relations.suppressed/{targetId}.json`。

后续 relations 重建会跳过 suppressed edge，避免误判立刻回来。

**响应：**

```json
{
  "success": true,
  "removed": true
}
```

---

### POST /api/thoughts/:id/relations

手动创建一条 relation。手动 relation 优先级高于 AI rebuild，不会被后台重算删除。

**请求体：**

```json
{
  "targetId": "1778966668500",
  "relationType": "related_context"
}
```

**响应：**

```json
{
  "success": true,
  "relation": {
    "targetId": "1778966668500",
    "relationType": "related_context",
    "method": "manual",
    "manual": true
  }
}
```

**错误：**

- `400` — 参数非法或不能关联自己。
- `404` — source 或 target Thought 不存在。

---

### POST /api/thoughts/:id/ai-process

手动将单条 Thought 加入 AI 处理队列。

**响应：**

```json
{
  "queued": true,
  "id": "1778966668430"
}
```

---

### POST /api/thoughts/:id/ai-insight

手动为当前 Thought 生成“思考扩展”。该接口不会进入后台关系队列，也不会改写 Thought 正文、标签或子任务；结果写入 Thought meta 的 `insight` 字段。

该功能必须配置独立模型 `AI_INSIGHT_MODEL`，并且不能与 `AI_CHAT_MODEL` 相同。未配置时返回 `503`，不会回退到原 Chat/抽取模型。服务端使用 `AI_INSIGHT_MAX_CHARS`（默认 `800`）限制存储的 Markdown 长度。

**响应：**

```json
{
  "success": true,
  "insight": {
    "status": "ready",
    "markdown": "**下一步**：先验证最小上下文是否足够支持判断。",
    "generatedAt": 1778966669000,
    "updatedAt": 1778966669000,
    "model": "dedicated-insight-model",
    "contextIds": [
      "thought:1778966668000",
      "notepad:research"
    ],
    "error": null
  }
}
```

**错误：**

- `404` — Thought 不存在。
- `503` — 未配置独立 insight 模型，或 insight 模型复用了原 Chat 模型。
- `409` — 生成期间 Thought 的正文、子任务文本或用户标签已变更，旧结果被丢弃；请重新生成。
- `500` — provider 请求失败或返回内容异常；失败信息会写入 `meta.insight.error`。

---

### POST /api/thoughts/ai-backfill

将缺失或非 ready 的 Thought 加入 AI 处理队列。

**请求体：**

```json
{
  "limit": 50
}
```

**响应：**

```json
{
  "queued": 12
}
```

---

### POST /api/thoughts/relations-rebuild

基于已有 ready AI meta 重建 relations。

该接口不会重新提取 Thought，不会重新生成 embedding；适合在一批 Thought 都已有 meta 后，重新计算关联。

**请求体：**

```json
{
  "limit": 100
}
```

**响应：**

```json
{
  "rebuilt": 100
}
```

---

### GET /api/thoughts/:id/ai-status

读取单条 Thought 的 AI 处理状态。

`status` 可能为 `pending`、`ready`、`stale`、`empty`、`error` 或 `missing`。`stale` 表示 Thought 语义内容已修改，已有关联和 insight 基于旧版本。

**响应：**

```json
{
  "id": "1778966668430",
  "status": "ready",
  "relationCount": 3,
  "suggestionCount": 1,
  "aiTags": ["产品"],
  "stages": { "...": "..." },
  "models": {
    "extract": "deepseek-v4-flash",
    "embedding": "Qwen/Qwen3-Embedding-0.6B",
    "rerank": null,
    "insight": "dedicated-insight-model"
  },
  "insight": {
    "status": "ready",
    "markdown": "**下一步**：先验证最小上下文是否足够支持判断。",
    "generatedAt": 1778966669000,
    "updatedAt": 1778966669000,
    "model": "dedicated-insight-model",
    "contextIds": ["thought:1778966668000"],
    "error": null
  },
  "diagnostics": { "...": "..." }
}
```

---

### GET /api/thoughts/ai-queue/status

读取后台 AI 队列状态。

**响应：**

```json
{
  "queueSize": 0,
  "processing": 0,
  "concurrency": 3
}
```

---

## 交互 AI Agent API（阶段 A）

交互 Agent 是用户主动发起的只读工作流，与 Thought 创建后的后台 AI 队列完全独立。首期只开放 `recall_context`：从当前 Thought 中找回有限的相关 Thought/文章片段，返回可核验引用；不会写入 Thought、Notepad、标签、任务或 relation。

需要显式配置 `AI_AGENT_ENABLED=true`、`AI_AGENT_BASE_URL`、`AI_AGENT_API_KEY` 与 `AI_AGENT_MODEL`。未配置时创建运行返回 `503`，不会回退到 `AI_CHAT_MODEL` 或 `AI_INSIGHT_MODEL`。

### GET /api/agent/capability

读取当前 Agent 是否可用，不返回密钥或 provider URL。

```json
{
  "enabled": true,
  "ready": true,
  "reason": null,
  "model": "your-agent-model"
}
```

### POST /api/agent/runs

创建一次异步运行。当前只接受 Thought 来源；相同主体、工作流、来源版本和 `idempotencyKey` 在未结束前会复用同一个运行。

```json
{
  "workflowId": "recall_context",
  "source": { "kind": "thought", "id": "thought-id" },
  "idempotencyKey": "client-generated-unique-key"
}
```

**响应：** `202`（新建）或 `200`（复用）

```json
{
  "runId": "agr_...",
  "status": "queued",
  "reused": false,
  "run": { "id": "agr_...", "workflowId": "recall_context", "status": "queued" }
}
```

### GET /api/agent/runs/:runId

读取运行终态或当前状态。`result` 中的 `claims` 只能引用同一次工具读取实际返回的 `citations`；`sourceStale=true` 表示当前 Thought 已在运行后改变，结果仍可阅读但基于旧版本。

```json
{
  "run": {
    "id": "agr_...",
    "status": "completed",
    "sourceStale": false,
    "result": {
      "summary": "找到两条可回看的旧想法。",
      "claims": [{ "text": "…", "citationIds": ["src_1"] }],
      "citations": [{ "citationId": "src_1", "sourceRef": { "kind": "thought", "id": "...", "version": 3, "excerptHash": "sha256:...", "label": "...", "location": { "start": 0, "end": 120 } } }]
    }
  }
}
```

### GET /api/agent/runs/:runId/events

以 SSE 推送单次运行的用户可见进度。支持 `Last-Event-ID` 或 `?lastEventId=` 续传；内存缓冲不足时发送 `run.reset`，客户端应改用 `GET /api/agent/runs/:runId` 恢复终态。事件包括 `run.started`、`retrieval.started`、`retrieval.completed`、`generation.started`、`text.delta`、`run.completed`、`run.failed` 与 `run.cancelled`。

浏览器同源请求使用登录 Cookie。原生 `EventSource` 不能携带 Bearer header，因此外部 API 客户端若使用 PIN Bearer 认证，应使用可设置请求头的流式 HTTP 客户端，而不是把 PIN 放到 URL。

### POST /api/agent/runs/:runId/cancel

幂等请求取消未结束运行。取消只停止模型/工具调用，不会回滚或改写任何用户内容。

**错误：**

- `400` — 工作流、来源、运行 ID 或幂等键非法。
- `401` / `403` — 未认证或运行不属于当前主体。
- `404` — Thought 或运行不存在。
- `429` — 超出单次工具/上下文/每日运行限制。
- `503` — Agent 模型未配置。

---

## Trash API

垃圾桶保存已删除的文章和 Thought。它属于用户数据，local 和 S3 backend 都通过 `scripts/storage.js` 写入同一组逻辑路径：

- `trash/index.json`
- `trash/notepads/<trashId>.json`
- `trash/thoughts/<trashId>.json`

### GET /api/trash

读取垃圾桶轻量列表。

**响应：**

```json
{
  "items": [
    {
      "trashId": "1778966669000-notepad-abc123",
      "type": "notepad",
      "sourceId": "abc123",
      "title": "新文章",
      "preview": "# Hello",
      "deletedAt": 1778966669000,
      "originalUpdatedAt": 1778966668430,
      "payloadKey": "trash/notepads/1778966669000-notepad-abc123.json"
    }
  ]
}
```

### GET /api/trash/:trashId

读取单个垃圾桶项目和完整 payload。Notepad payload 包含 `{ notepad, content }`；Thought payload 包含 `{ thought, meta, relations, suppressed }`。

### POST /api/trash/:trashId/restore

恢复垃圾桶项目。恢复后会重新写入当前数据空间，并从垃圾桶删除对应 payload 和 index 记录。若恢复 Notepad 时 id 或标题冲突，服务端会生成恢复用 id/标题；恢复 Thought 时会过滤已经不存在的 relation 目标，并补回仍存在目标的反向 relation。

**响应：**

```json
{
  "success": true,
  "restored": {
    "type": "thought",
    "item": {
      "id": "1778966668430",
      "text": "完成项目报告",
      "restoredAt": 1778966669500
    },
    "affectedRelationIds": ["1778966668430", "1778966668500"]
  }
}
```

### DELETE /api/trash/:trashId

永久删除一个垃圾桶项目。只删除垃圾桶 index 记录和 payload，不影响活动数据。

**响应：** `{ "success": true }`

### DELETE /api/trash

清空垃圾桶。

**响应：**

```json
{
  "success": true,
  "deleted": 3
}
```

---

## Data Management API

数据管理 API 只通过后端操作本地文件和 S3，不会把 S3 credential 暴露给前端。

### GET /api/data-management/status

读取当前存储后端、layout、active S3 prefix 和 inventory。

**响应：**

```json
{
  "backend": "s3",
  "layout": "split",
  "dataDir": "/path/to/data",
  "s3": {
    "configured": true,
    "bucket": "dumbpad",
    "prefix": "dumbpad",
    "spaceRoot": "dumbpad",
    "endpoint": "https://...",
    "region": "s3-cn-east-1"
  },
  "inventory": {
    "prefix": "dumbpad",
    "objectCount": 20,
    "totalBytes": 1024,
    "groups": {}
  }
}
```

### GET /api/data-management/s3/spaces

列出当前 bucket 中可选择的数据空间。非 S3 backend 返回空列表。

**响应：**

```json
{
  "backend": "s3",
  "root": "dumbpad",
  "currentPrefix": "dumbpad",
  "spaces": [
    {
      "prefix": "dumbpad",
      "name": "dumbpad",
      "objectCount": 20,
      "totalBytes": 1024,
      "layout": "nested"
    }
  ]
}
```

### POST /api/data-management/s3/select-space

切换 active S3 prefix。成功后前端应刷新页面。

**请求体：**

```json
{ "prefix": "dumbpad-prod" }
```

**响应：**

```json
{
  "success": true,
  "prefix": "dumbpad-prod",
  "requiresReload": true
}
```

### POST /api/data-management/s3/inventory

读取指定 prefix 的对象统计。

**请求体：**

```json
{ "prefix": "dumbpad-prod" }
```

### POST /api/data-management/s3/backup

备份一个 S3 prefix 到另一个 prefix。

**请求体：**

```json
{
  "prefix": "dumbpad-prod",
  "backupPrefix": "dumbpad-prod-backup-20260531",
  "confirmPrefix": "dumbpad-prod",
  "dryRun": true
}
```

`dryRun: false` 时 `confirmPrefix` 必须和 `prefix` 完全一致。

备份目标 prefix 下已有对象时（意味着同名对象将被覆盖，可能压掉另一个数据空间），非 dry-run 请求还会被视作破坏性操作：要求 `DUMBPAD_ENABLE_DESTRUCTIVE_DATA_OPERATIONS=true`，且 `confirmBackupPrefix` 必须与 `backupPrefix` 完全一致。备份到空 prefix 不受此限制。

### POST /api/data-management/s3/delete

> 默认禁用。只有部署环境显式设置 `DUMBPAD_ENABLE_DESTRUCTIVE_DATA_OPERATIONS=true` 时，非 dry-run 请求才可能执行；该遗留接口将被归档/恢复流程替代。

删除指定 S3 prefix 下的对象。危险操作必须先 dry-run，再用 `confirmPrefix` 执行。

**请求体：**

```json
{
  "prefix": "dumbpad-test",
  "confirmPrefix": "dumbpad-test",
  "dryRun": true
}
```

### POST /api/data-management/import-local-to-s3

把本地 data 目录导入到 S3 prefix。

**请求体：**

```json
{
  "sourceDataDir": "/path/to/data",
  "prefix": "dumbpad-prod",
  "reportDir": "/path/to/reports",
  "confirmPrefix": "dumbpad-prod",
  "dryRun": true
}
```

### POST /api/data-management/local-overwrite-s3

> 默认禁用。只有部署环境显式设置 `DUMBPAD_ENABLE_DESTRUCTIVE_DATA_OPERATIONS=true` 时，非 dry-run 请求才可能执行；不得用于日常同步。

用本地 data 覆盖 S3 prefix。接口会先计算现有对象、备份和删除预览。

**请求体：**

```json
{
  "sourceDataDir": "/path/to/data",
  "prefix": "dumbpad-prod",
  "backupPrefix": "dumbpad-prod-backup-20260531",
  "confirmPrefix": "dumbpad-prod",
  "dryRun": true
}
```

### POST /api/data-management/s3-overwrite-local

用 S3 prefix 覆盖本地 data 目录。`targetDataDir` 必须是明确命名为 `data` 的目录。

**请求体：**

```json
{
  "prefix": "dumbpad-prod",
  "targetDataDir": "/path/to/data",
  "confirmPrefix": "dumbpad-prod",
  "dryRun": true
}
```

---

## Search 与分享 API

### GET /api/search

全局搜索，跨三个数据域：Notepad（文章）、Thought、Instant Draft（即时草稿）。匹配语义为**精确多关键词 AND**：查询按空白分词（上限 8 个），每个关键词都必须出现（大小写不敏感，标题 / 正文 / 标签任一位置）才算命中，不做模糊近似。

架构上由 `server/search/` 的领域 provider 注册表驱动（notepad / thought / instant_draft 各自提供实现），新增数据域只需注册一个 provider；每个结果都带 `type` 字段标识来源域。

**Query 参数：**

| 参数 | 类型 | 说明 |
|---|---|---|
| `q` / `query` | string | 搜索关键词，支持空格分隔多关键词（AND）；空串返回空结果 |
| `scope` | `notepads` / `thoughts` / `instant_drafts` / `all` | 搜索范围，默认 `all`。改名前的 `today_drafts` 仍被接受，并归一化到 `instant_drafts` |
| `page` | number | 页码，默认 `1` |
| `pageSize` | number | 每页数量，默认返回全部 |

**响应：**

```json
{
  "query": "部署 笔记",
  "keywords": ["部署", "笔记"],
  "results": [
    {
      "id": "default",
      "title": "Default",
      "type": "notepad",
      "matchType": "content",
      "matches": [],
      "snippet": "...部署...",
      "snippetStart": 12,
      "snippetPrefixLength": 3,
      "matchCount": 4,
      "occurrencesTruncated": false,
      "occurrences": [
        { "line": 3, "lineText": "运行部署脚本", "context": null, "matchCount": 1, "section": "步骤" }
      ]
    }
  ],
  "totalPages": 1,
  "currentPage": 1
}
```

**字段说明：**

- 旧字段（`id` / `type` / `title` / `name` / `snippet` / `snippetStart` / `snippetPrefixLength` / `matchType` / `matches`）全部保留；`matches` 恒为 `[]`（高亮改由调用方按 `keywords` 精确标注）。
- `matchCount`：命中总数 =（标题命中计 1）+（含命中的行数）。
- `coLineCount`：**同时包含全部关键词的行数**（多关键词时的最强相关性信号）。
- `occurrences`：按行聚合的命中明细，排序为**相关性优先**（命中的不同关键词数多的行在前，其次行内命中数，最后按行序；单关键词保持行序）。每条含：
  - `line`（0 起行号）、`lineText`（该行原文）；
  - `matchCount`（该行命中次数）、`distinctKeywords`（该行命中的不同关键词数）；
  - `hitIndex`（该行首个命中在**全文档命中序列**中的序号，调用方按同一语义在渲染结果中数第 N 个命中即可精确跳转）；
  - `block`（块类型：`{ type: 'heading', level }` / `todo` / `list` / `quote` / `code`（围栏内行）/ `text`，供 UI 显示徽标）；
  - `section`（notepad 域为所属 ATX 标题，感知围栏代码块；其他域为 `null`）、`context`（Thought 域标注 `正文` / `子任务` / `标签`，其他域为 `null`）。
  - 单文档上限 50 条，超出由 `occurrencesTruncated: true` 标记（`matchCount` 始终是未截断的真实总数）。
- 排序：文档级——标题命中 > `coLineCount` 多 > 命中数多 > 更新时间新；域内排序一致，域间按 notepad → thought → instant_draft。

### PUT /api/share/theme

保存分享页默认跟随的深浅主题与外观预设（需登录鉴权，`express.json({ limit: '16kb' })`）。

**请求体：**

```json
{
  "theme": "dark",
  "appearance": {
    "accent": "indigo",
    "drawColor": "emerald",
    "highlightColor": "pink",
    "annotationColor": "rose",
    "calloutStyle": "quote",
    "headingStyle": "underline",
    "listStyle": "guide"
  }
}
```

**响应：**

```json
{
  "ok": true,
  "shareTheme": {
    "theme": "dark",
    "appearance": { "...": "..." },
    "updatedAt": 1778966668430
  }
}
```

### GET /api/share/:id

生成只读分享链接。

**响应：**

```json
{
  "shareUrl": "http://localhost:3000/s/default?t=token"
}
```

### GET /s/:id?t=token

公开只读分享页，返回 HTML；默认应用服务端保存的 `share-theme.json`（及同源浏览器预设）并保留分享页独立的主题切换记忆。token 无效返回 `403`，文章不存在返回 `404`。

---

## Health API

### GET /health

服务健康检查。

**响应：**

```json
{
  "status": "ok",
  "timestamp": "2026-05-31T00:00:00.000Z"
}
```

---

## WebSocket 事件

Thoughts 的实时广播事件类型为 `thoughts_update`：

```json
{
  "type": "thoughts_update",
  "action": "create | update | delete",
  "payload": { ... }
}
```

Relations 更新事件：

```json
{
  "type": "relations_update",
  "thoughtId": "1778966668430",
  "relationsCount": 3
}
```

即时草稿更新事件（改名前的 `today_drafts_update` 仍会双发，字段完全一致）：

```json
{
  "type": "instant_drafts_update",
  "action": "create | update | delete",
  "payload": { "id": "today-standup-01", "version": 2 }
}
```

---

## 画布（Canvases，Excalidraw）

- `GET /api/canvases`：列出画布元数据（支持 `?kind=`、`?project=`、`?status=`、`?includeArchived=1`，按置顶优先 + `updatedAt` 降序，`Cache-Control: no-store, private`）。
- `POST /api/canvases`：创建画布（支持 `template: "blank" | "flowchart" | "mindmap"`，返回 `201 { canvas, scene, version: 1 }`，广播 `canvas_change`）。
- `GET /api/canvases/:id`：获取单张画布元数据、场景 JSON 与 `version`。
- `GET /api/canvases/:id/projection`：获取服务端语义拓扑投影（`nodes/edges/notes/elementCount/freedrawCount/hasHandwriting/searchableText`）。
- `GET /api/canvases/:id/preview`：返回 WebP 预览图（带 `ETag` / `304`）或离线占位 SVG；文章公开分享页会在 SSR 阶段将此地址降级为静态隐私占位卡。
- `PUT /api/canvases/:id`：保存画布场景（必填 `baseVersion`，支持 `mutationId` 幂等与可选 `previewWebpBase64`；版本冲突返回 `409 VERSION_CONFLICT` 含远端最新 `canvas/scene`；大于 `64KB` 的内嵌图片自动外置去重至 `/api/assets/<id>/original` 并在响应返回 `externalizedFiles`；场景超 4MB 返回 `413`；成功后广播轻量 `canvas_update`）。
- `PATCH /api/canvases/:id`：更新 `name/pinned/type/status/projects/tags`（可选 `baseVersion` 校验，广播 `canvas_change`）。
- `DELETE /api/canvases/:id`：软删除移入垃圾桶（返回 `{ success: true, trashId }`，可通过 `POST /api/trash/:trashId/restore` 恢复）。

全局搜索 `/api/search` 已新增 `scope=canvases`（并纳入 `scope=all`），返回 `type: "canvas"` 结果。

---

## Agent 定向读取、关键点与原生 MCP（Stage 1A）

### 定向读取与侧车元数据
- `GET /api/notes/:id/outline`：返回 `{ version, type, projects, tags, status, outline, keypointsSummary }`，其中 `outline` 每项包含 `id / text / level / line / endLine / chars / todoOpenCount / todoDoneCount / keypointCount`（自动过滤围栏代码块内的假标题与假待办）。
- `GET /api/notes/:id/sections/:slug?includeChildren=0|1`：按小节定向读取正文及该节命中的关键点；小节不存在或重名时返回 `400` 并附带 `outline` 与 `recoveryHint` 供 Agent 自愈重试。
- `PATCH /api/notepads/:id/meta`：更新侧车 `{ type, projects, tags, status }`，**不递增**正文 `version`。
- `GET /api/keypoints?project=&role=&noteId=&q=&limit=50`：跨文章查询侧车关键点，附带三步自愈定位结果 `located`（`anchored / relocated / fuzzy / orphaned`）。
- `GET / POST /api/notes/:id/keypoints`、`PATCH / DELETE /api/notes/:id/keypoints/:kpId`：单篇文章关键点 CRUD，不污染 Markdown 正文且不递增正文 `version`。

### Agent Token 鉴权、守卫与幂等
- Legacy PIN 模式支持环境变量 `DUMBPAD_AGENT_TOKENS=name:policy:secret,...`（`secret >= 24` 字符，`policy` 为 `proposal | direct`）；Auth V2 模式 `POST /api/auth/api-tokens` 支持 `{ role: "standard" | "agent", writePolicy: "proposal" | "direct" }`。
- 凡 `req.actor.kind === 'agent'`：永久拦截 `overwrite`（`403 AGENT_OVERWRITE_FORBIDDEN`）、`type: "log"` 非追加操作（`403 LOG_APPEND_ONLY`）、`DELETE /api/trash*`、`/api/data-management/*` 与 `/api/auth/*`（`403 AGENT_FORBIDDEN`）。
- `PATCH /api/notes/:id` 与 `POST /api/notes/:id/edits` 支持 `Idempotency-Key` 请求头（或 `idempotencyKey` / `mutationId` 字段），24h TTL / 2000 条 LRU 防重复写入；`409` 与小节失配均返回结构化 `code / retryable / recoveryHint`。

### 原生 Streamable HTTP MCP（`POST /api/mcp`）
- JSON-RPC 2.0 协议，支持 `initialize`（`protocolVersion: "2025-03-26"`）、`notifications/initialized`（HTTP `202`）、`ping`、`tools/list` 与 `tools/call`。
- 内置 9 个标准工具：`get_workspace_overview`、`search_workspace`、`get_document_outline`（支持 `notepad` 与 `canvas` 拓扑投影）、`read_targeted_content`、`read_full_content`、`get_edit_history`（查询文章变更账本、来源引用与已拒提案理由）、`capture_content`、`update_metadata_and_keypoints`、`edit_article_content`。
- 附零依赖本地转发脚本 `scripts/mcp-stdio-bridge.js`（环境变量 `DUMBPAD_URL`、`DUMBPAD_AGENT_TOKEN`），供仅支持本地 `stdio` 的 MCP 客户端直接接入。

---

## 人机共维：侧车组织、变更账本与待确认提案（Stage 2 后端）

### 统一侧车组织与筛选
- `status` 取值：`inbox` / `active` / `archived`。存量缺少 `status` 的老数据读取归一化为 `active`（避免升级后涌入收件箱）；新建未指定 `projects` 且未指定非默认 `type` 的条目默认为 `inbox`；`archived` 默认从 `GET /api/notepads`、`GET /api/canvases` 与 `GET /api/search` 隐藏（显式传 `?includeArchived=1` 或 `?status=archived` 才返回）。
- `GET /api/notepads` 新增筛选参数：`?project=&type=&status=&includeArchived=1`。
- `PATCH /api/thoughts/:id/meta`：更新单条 Thought 的侧车 `{ projects, status }`（不递增正文 `version`，不触发 AI 过期重算）。
- `GET /api/organization/projects?project=&includeArchived=1`：跨文章、Thought 与画布按项目集合聚合并返回 `statusCounts`。
- `GET /api/search`（及 MCP `search_workspace`）：文章命中项与每条 `occurrences[]` 同步携带 `section` 与 `sectionSlug`（围栏感知），方便 Agent 与前端一步跳转对应小节；内置 `recall_context` Agent 的 `get_notepad_excerpt` 同步透出所在 `sectionSlug` 与用户显式标注的侧车关键点摘要。

### 旁路变更账本与安全撤回
- `GET /api/notes/:id/ledger?limit=50`：读取单篇文章的旁路变更账本（环形保留最近 50 条，最新在前）。
- `POST /api/notes/:id/ledger/:entryId/revert`：在 `withNotepadWriteLock` 内用该条记录的唯一上下文 `reverseEdit` 对当前正文执行正向增量撤回并生成 `version + 1`；若目标片段已被后续人工修改覆盖，返回 `409 REVERT_CONFLICT`（绝不回退整篇旧快照覆盖后续人工修改）。

### 待确认提案（Proposals）
- 当 `req.actor.kind === 'agent'` 且 `writePolicy === 'proposal'`（默认）时：
  - 修改 `type: "project" | "reference"` 文章，或对 `type: "scratch"` 文章执行非追加类改写时，`PATCH /api/notes/:id`、`POST /api/notes/:id/edits`（返回 HTTP `202`，`mode: "proposal"`）及 MCP `edit_article_content` 自动转为创建 `pending` 提案，不改动正文与 `version`，并广播 WebSocket `proposals_update`。
- `GET /api/proposals?status=pending&targetType=notepad&targetId=&limit=50`、`GET /api/proposals/:id`：查询提案列表与详情。
- `POST /api/proposals`：显式提交待确认提案（支持 `citations` / `sourceRefs` 来源引用数组，校验 `baseVersion` 并预演 `applyNoteEdits` 生成 `previewDiff`，返回 `201`）。
- `POST /api/proposals/:id/accept`：原子接受提案（禁止 `proposal` 策略 Agent 自批，返回 `403 PROPOSAL_APPROVAL_FORBIDDEN`）；支持可选 `{ editedText }` 或 `{ edits }` 在接受前由主人微调文案（记为 `editedByOwner: true`）；当正文版本未变或虽升版但提案涉及的小节原文未变时原子落盘、写入变更账本并广播 `notes_update` + `proposals_update`；否则标记为 `stale` 并返回 `409 PROPOSAL_STALE`。
- `POST /api/proposals/:id/reject`：拒绝提案（可选 `reason`），不改动正文并广播 `proposals_update`。

### 内置文章 AI 助手（真流式 SSE + 原生工具调用 + Exa 联网）
- `GET /api/article-ai/config`：返回当前环境可用模型配置（`enabled`、`chat` / `insight` 模型列表）及 Exa 联网状态（`webSearch: { available, provider: "exa", hasApiKey }`，不泄露任何 API Key）。
- `POST /api/article-ai/chat`：接受 `{ noteId, message, history?, modelTier?, activeSectionSlug?, selectedText?, allowCrossProject?, allowWebSearch? }`，上游启用 `stream: true` 并以 SSE 流式实时推送 `meta / delta / draft_reset / tool_start / tool_done / proposal / keypoint_suggestion / message / usage / done / error` 事件。系统提示采用渐进披露（L0 大纲 + 元数据 + 关键点 + 近期账本 + 当前焦点，不预塞全文），内置本地工具 + 可开关的 Exa MCP 联网工具（`web_search_exa`、`web_fetch_exa`，无 `EXA_API_KEY` 也可直接免费使用官方 `https://mcp.exa.ai/mcp`），任何正文修改均只生成待确认提案卡，绝不静默改写正文。

---

## 主动智能：提醒与整理中心（Stage 3C）

> 入口独立挂载在全局工具区 `#toggle-reminders`（铃铛图标），与未来独立工作区「计划（`#toggle-plan`）」「反思（`#toggle-reflections`）」完全解耦。

- `GET /api/intelligence/plan?project=`：跨文章、侧车 `todo` 关键点、未完成 Thought 与今日即时草稿聚合待办汇总（区分 `- [ ]` 待办与 `- [/]` 进行中，自动跳过围栏代码块与归档文档），按 `#项目` 分组并返回精确 `sectionSlug` / `lineNumber` 供一键直达（`Cache-Control: no-store, private`）。
- `GET /api/intelligence/reflections?days=14&project=`：规则优先双轨复盘与收件箱整理快照（100% 离线可用）：列出 `inbox` 文章/画布与未归属 Thought、超 3 天未整理提醒、待审 AI 提案提醒、基于共享标签与关键词重叠的离线规则聚类、近期 `decision`/`keypoint` 关键点与人机变更账本统计。
- `POST /api/intelligence/triage`：一键整理操作，支持单条 `{ domain: "notepad"|"canvas"|"thought", id, action: "activate"|"archive"|"assign_project", project? }` 或批量 `{ action, project?, items: [...] }`，走各域写锁持久化并广播 WebSocket 更新。
- `POST /api/intelligence/reflections/summarize`：可选 AI 周期复盘接口，仅消费紧凑规则快照生成中文 Markdown 周期复盘与整理建议；未配置 AI 模型时返回 `503 AI_NOT_CONFIGURED`，不影响离线规则与整理功能。
