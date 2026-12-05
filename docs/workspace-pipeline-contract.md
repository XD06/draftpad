# Workspace Pipeline Contract（工作区、同步、缓存、动效统一接入契约）

> **所有新增工作区（如画布、计划与反思等）及跨工作区、同步、PWA 缓存、动效、路由、桌面工作台改动，动手前必须先读本契约，收尾前必须通过文末全部自动化门禁与真机三查。**

---

## 1. 路由与跨工作区生命周期契约

统一入口：`public/managers/workspace-router.js`（`WorkspaceRouter`）与 `public/app.js`。

### 1.1 工作区注册与样式按需激活
- 所有顶层工作区必须在 `WorkspaceRouter` 的 `HASH_BY_WORKSPACE` 中登记（如 `editor` / `thoughts` / `today`），由 `resolveWorkspace()` 统一裁决 URL hash、query 与 `dumbpad_last_workspace_v1`。
- 非默认工作区专属 CSS 在 `public/index.html` 中使用 `media="print"` 延迟激活，在 `WorkspaceRouter.applyShellState(workspace)` 切入前同步翻为 `media="all"`——保证首屏零阻塞且切换瞬间零无样式闪烁。
- 桌面宽屏（`body.desktop-workbench-active`）工作区切换与栏位编排统一走 `public/managers/desktop-workbench.js`，工作区内部不得另起一套端型壳层骨架。

### 1.2 离开前刷写铁律（防 `display:none` 后丢滚动/草稿）
- `WorkspaceRouter.syncFromLocation()` 必须在调用 `applyShellState(workspace)` 隐藏旧视图**之前**触发 `onBeforeWorkspaceChange(previousWorkspace, workspace)`。
- 所有依赖真实 DOM 几何的状态（文章 `scrollTop`、光标锚点、渲染快照、草稿刷写）必须挂在 `onBeforeWorkspaceChange` 中持久化；严禁在视图被 `display:none` 之后读取滚动位或宽高。

### 1.3 非活跃工作区禁写视口铁律（防杀进程后位置清零）
- `pagehide`、`visibilitychange(hidden)`、滚动监听及定时持久化中，**只有当前活跃工作区**允许保存自身的滚动/光标快照。
- 写入前必须核验容器处于有效布局态（例如编辑器 `contentWidth > 0`、`(workspaceRouter?.activeWorkspace ?? 'editor') === 'editor'` 且容器非 `display:none`），严禁在 `#today` / `#thoughts` / 新工作区关闭页面时把文章滚动位覆写为 `0`。

### 1.4 延迟初始化不得覆写上次访问目标
- 从非文章工作区冷启动时，`initializeApp()` 必须在 early return 前从 `dumbpad_startup_cache_v1` 预填 `currentNotepadId`，并用 `hasResolvedInitialNotepad` 守卫首次后台拉取列表——严禁后台 `loadNotepads()` 把用户上次访问的文章静默重置为 `'default'`。

---

## 2. 乐观更新、多端同步与冲突解决契约

适用于文章（Notepad）、Thoughts、Instant Drafts 及所有后续新增工作区（含「计划与反思」、画布等）：

### 2.1 乐观并发六条铁律
1. **界面乐观，版本号保守**：高频可逆写操作先改 UI 并写本地脏缓存/`Outbox`，**禁止客户端乐观自增 `version`**；`baseVersion` 在请求真正出队发送时读取，仅在服务端 `200` 后按响应 `version` 推进本地状态与缓存。
2. **单实体严格串行（或折叠）**：同一实体的所有变体（新建、正文保存、改名、置顶、子项切换）必须进入同一个按 `entityId` 隔离的串行队列或可折叠 `Outbox`；`create` 在途期间的新输入/改名/删除按同 ID 吸收或抵消。
3. **用户意图单调不倒退**：任意 `POST`/`PUT`/`PATCH` 响应落地前必须校验当前 `revision`/编辑态；若请求飞行期间用户已有新输入，响应只能推进 `version` 与 `baseContent`，**绝不回写覆盖编辑器现值**。
4. **按可逆性分级，不可逆禁乐观**：创建/编辑/勾选/置顶走 0ms 乐观 + 持久化兜底；删除优先软删进 Trash 或抵消未落盘 `create`；**不可逆或跨实体事务**（清空回收站、S3↔Local 覆盖、鉴权设置、全库附件引用改写）禁止乐观，必须 Loading 等服务端确认。
5. **409 分层自愈，禁止死锁**：`409` 先区分「仅元数据升版且正文基准未变」（静默推进 `version`）与「远端正文变更」（拉取远端后重读最新本地内容尝试三路合并，或经由 `Outbox.rebaseConflict` 保留本地/采用远端），严禁静默丢弃用户离线输入。
6. **AI 写入与周期实例化隔离**：后台 AI 归纳/统计与用户手写正文必须分字段或分资源存储，AI 异步回写不得推进用户手写 `baseVersion`；按天/周/月自动生成的「计划/反思」实例采用确定性周期键幂等 `upsert`，不得用随机 ID 多端乐观创建。

### 2.2 后台脏标记与切回强制对账铁律
- 当工作区处于后台时，收到 WebSocket 重连（`ws_connected`）、前后台恢复（`visibilitychange` / `pageshow`）或远端广播（`notes_update` 等），不要在后台无意义重绘，必须**置脏标志**（如 `editorNeedsReconcile` / `editorNeedsListRefresh`）。
- 用户切回该工作区时，必须在进入钩子（如 `openEditorView()`）立刻检查脏标志并触发强制对账（`reconcileCurrentNote(..., { force: true })`）——彻底杜绝「手机停在别的页面时 PC 改了内容，切回后拿着旧版本编辑引发假冲突」。
- 编辑器 `input` 事件在内容与基准无实质变化时必须跳过脏缓存写入。

### 2.3 长文三路合并与冲突呈现规范
- **行级三路合并**：长文类并发合并统一走 `public/managers/note-sync-controller.js` 的加权行级 LCS 三路合并（CRLF 归一化、非空行高权重 + 空行对齐守卫），多处不重叠修改自动静默合并，仅真正改在同一段时判为冲突。
- **0 侵入冲突提醒**：
  - 主界面**禁止**插入会挤占或推移编辑区布局的顶部冲突横幅；
  - 统一采用 **可点击 Toast（`检测到同步冲突：点此查看差异并解决`）+ `#settings-button` 常驻红点（`<span class="sync-conflict-dot">`）**；
  - 红点必须使用独立 `<span>` 子节点而非 `::after`，禁止与桌面竖轨 `#desktop-rail [data-tooltip]::after` 冲突；
  - 点击 Toast 或带红点的 `#settings-button` 直接跳转 `设置 → 同步与云端`，并立即 `hideNoteConflictToast()`；`settingsModal.classList.contains('visible')` 期间禁止再次弹出冲突 Toast 遮挡底部按钮。
- **分块可视化差异解决**：
  - 差异分析模块 `public/managers/note-conflict-diff.js` 仅在发生冲突且渲染解决器时动态 `import()` 懒加载（首屏 0 字节）；
  - 默认以「可读视图」展示版本差原因、所属标题与行号（`§ 标题 · 第 X 行`）、非空上下邻行、红/绿行内词级差异，支持每块独立选「保留本机 / 采用远端 / 两者都保留」及批量快捷选，一键合并保存至最新远端版本；原始 Markdown 源码与全文作为按需切换项折叠。
- **短生命周期域隔离**：Instant Drafts、Trash、AgentRun 与新业务域如需隔离，不得串入 Thought 的 AI / 标签 / 关系 / 全文搜索流程。

---

## 3. PWA 缓存、版本哈希与首屏性能预算

**移动端冷启硬目标**：4× CPU + Fast 4G 下核心工作区首屏可读/可交互 ≤ 1.5s。

- **首屏静态闭包红线**：新工作区核心逻辑、重型编辑器/画布、设置子面板、冲突差异计算器一律通过动态 `import()` 按需加载，**严禁**进入 `/app.js` 静态依赖闭包（由 `collectStaticModuleGraph(['/app.js'])` 自动守卫）。
- **Service Worker 覆盖红线**：
  - 新增 `public/` 下的 JS / CSS / 图标（包括动态 `import()` 目标）必须登记进 `public/service-worker.js` 的 `CORE_ASSETS`；
  - 带 `?v=<hash>` 的静态资源走 0ms `cacheFirst`；无 hash 的 HTML 导航与静态资源维持 network-first + 缓存回退（导航 600ms / 静态 450ms）；`/api/*` 始终绕过 SW；
  - 鉴权 Cookie 维持 `SameSite=Lax`，防止已安装 PWA 冷启丢登录态。
- **渲染快照与缓存失效**：任何持久化 DOM 快照必须绑定版本号 + 主题（light/dark）+ 强调色签名；不得缓存缺失内联 `<style>` 的 Mermaid SVG。

---

## 4. 统一动效节奏、触控手势与交互红线

- **共享 Motion Token（`public/Assets/styles.css`）**：
  - 打开：`var(--motion-dur-open)`（260ms）+ `var(--motion-ease-open)`；
  - 关闭：`var(--motion-dur-close)`（210ms）+ `var(--motion-ease-close)`；
  - 按压微交互：`var(--motion-dur-micro)`（150ms）+ `var(--motion-ease-press)`；
  - 所有新弹窗、抽屉、底部 Sheet、浮层必须复用上述 Token，禁止各工作区各写一套节奏。
- **平滑显隐机制**：弹窗 / 抽屉 / 遮罩统一通过 `opacity + visibility`（`.visible` / `.open`）切换过渡，严禁直接用 `display: none` 切断退出动画。
- **移动端 GPU 满帧红线**：禁止在全屏遮罩层动画期间挂载实时 `backdrop-filter: blur(...)`；左右抽屉 1:1 跟手滑动关闭统一复用 `public/managers/mobile-drawer-gestures.js`。
- **可撤销删除统一走 Undo Snackbar + 列表退场/恢复动画**：
  - 所有**可撤销 / 可进垃圾桶**的列表条目删除（文章、Thought、即时草稿及后续新工作区条目）禁止弹阻塞式确认 Modal，统一调用 `public/managers/undo-snackbar.js`（数据与回收站计数在提交瞬间立即更新并弹出 Snackbar，不等动画，连续删除自动合并为同一批次）+ `public/managers/list-delete-motion.js`（内容左滑 `170ms` + 盒体收拢 `230ms @ +110ms`；撤销展开 `250ms` + 内容落位 `210ms @ +70ms` + `--accent-wash` 闪烁 `900ms @ +140ms`；≥80 行或大间距卡片自动走纯 `transform` FLIP；退出中途撤销直接捕获当前视觉态无缝反转，禁闪跳；`prefers-reduced-motion` 自动跳过）；
  - 仅**不可逆高危操作**（永久删除垃圾桶条目、清空垃圾桶、永久删附件、放弃本地冲突、S3↔Local 覆盖）保留 `ConfirmationManager` 确认弹窗。
- **界面功能开关**：任何可隐藏的界面按钮统一走 `config/index.js` → `/api/config` → 前端只切 `hidden` 属性，不删 DOM、不解绑事件。

---

## 5. 新工作区接入 Checklist 与必跑门禁

每新增一个工作区，完成开发后逐项打勾：

- [ ] **路由**：登记进 `HASH_BY_WORKSPACE`；`onBeforeWorkspaceChange` 刷写前一个工作区状态；离开/隐藏时非活跃工作区不写视口位置；专属 CSS 用 `media="print"` 按需激活。
- [ ] **同步**：写操作遵守乐观并发六条铁律；后台收到 WS/切回前台时只置脏标记、切入时强制对账；长文/结构化冲突接入「Toast + 设置红点 + 分块可视化对比」。
- [ ] **PWA & 首屏**：工作区重模块动态 `import()` 懒加载（不入 `/app.js` 静态图）；新增静态资源已登记进 `public/service-worker.js` `CORE_ASSETS`。
- [ ] **动效 & 端型**：复用 `--motion-*` Token、`opacity + visibility` 显隐、禁全屏遮罩实时模糊；移动端复用跟手抽屉手势；桌面端接入 `desktop-workbench.js`。
- [ ] **门禁注册**：把新工作区 ID 加入 `test/browser/workspace-lifecycle-sync.js` 的 `NON_EDITOR_WORKSPACES` 数组，自动继承跨工作区杀进程恢复与后台对账 E2E。

### 必跑自动化门禁

```bash
npm run check                               # 全量语法检查 + 服务启动冒烟
npm run test:workspace-contract             # 跨工作区路由/闭包/SW/动效/冲突静态门禁
npm run test:note-sync                      # 三路合并、对账、冲突差异与恢复回归
npm run test:pwa-cache                      # Service Worker 资产清单与缓存策略回归
npm run test:cold-start                     # 版本哈希、importmap、首屏静态图与快照回归
npm run test:mobile-pwa-perf                # 懒渲染、统一动效 Token 与跟手抽屉回归
npm run test:css-integrity                  # 全量 CSS 括号配平与关键布局不变式
npm run test:workspace-lifecycle-browser    # 真机 Chrome：跨工作区杀进程恢复 + 后台对账 + 冲突解决 E2E
```

### 收尾真机三查（防单测盲区）
1. **彻底关页冷启**（关闭 tab / 杀 PWA 重进，不用 F5 替代）；
2. **跨工作区后台写入**（停在新工作区，由另一端修改文章，再切回文章验证自动对账）；
3. **PC + 手机真实视口截图目检**（检查遮挡、红点/Tooltip 位置、卡片截断、键盘/安全区）。
