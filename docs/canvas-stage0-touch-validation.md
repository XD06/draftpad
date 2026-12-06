# Stage 0 画布：桌面官网还原与触屏交互增强验证

2026-12-02，基于 `main@8c91d8a` 的未提交工作区完成 Stage 0 升级与三端交互验证。入口为 `/vendor/excalidraw/spike.html`。本页是独立自检沙箱，尚未接入正式工作区、服务端保存、同步或文章编辑器；Stage 0 状态保持「待安卓/鸿蒙实体设备复测」。

## 一、三端统一内核与分层设计

锁定 `@excalidraw/excalidraw@0.18.0-30a4c63`（与 `excalidraw.com` 同提交源码）、React `18.3.1` 与同一份 Excalidraw v2 JSON 场景；完整字体、Worker（`minimap-worker.chunk.js`、`subset-worker.chunk.js`）与多语言分块全量自托管在 `public/vendor/excalidraw/`，通过构建期剥离 `esm.sh` 外网回退实现零外网请求（`External Req = 0`）。

| 端型与判定 | 界面与交互策略 |
| :--- | :--- |
| **桌面端**（`data-touch-ui="none"`，细指针 + `desktop`） | **100% 原生还原 `excalidraw.com`**：保留全部原生顶部工具栏（含便利贴、油漆桶、套索、画框、激光笔等）、左侧属性面板、小地图开关、命令面板、搜索、右键菜单、本地打开/保存/导出、明暗/系统主题与语言切换；默认零自研浮条。 |
| **手机端**（`data-touch-ui="phone"`，`phone` 或窄/矮触屏） | 完整保留原生工具链，保持 `.mobile-toolbar` 单行与原生 `36px` 宽算（确保末尾 `⋮` 扩展菜单包含油漆桶 `bucketfill`、便利贴 `stickynote`、画框、激光笔不裁切）；顶部同行融入图标优先快捷组（模板/样式、实时缩放适屏、仅笔绘），叠加图标优先上下文操作栏与双指/三指轻点手势。 |
| **平板端**（`data-touch-ui="tablet"`，粗指针大屏） | 完整保留原生紧凑顶部工具栏、按需属性岛、底部缩放与小地图；右上角叠加紧凑图标组（模板/样式、仅笔绘），单选图形四向自动浮出 `+` 快连圆点与图标优先上下文操作栏，兼顾手写笔与单指快建流程图/思维导图。 |

## 二、手机 / 平板专属增强细节

1. **防误锁与防掌托（GoodNotes / Procreate 取向）**：
   - 修复 `0.18.0-30a4c63` 首次落笔自动锁死 `penMode: true` 的行为：首次检测 `pointerType === 'pen'` 时保留变量笔压与 `.ToolIcon__penMode` 显式入口，但默认不封锁手指绘制；仅当用户主动点击仅笔绘图标或原生笔模式开关时才进入纯笔绘模式。
   - 在宿主捕获阶段监听 `pointerdown` / `pointermove` / `pointerup`：笔尖接触画布期间屏蔽落在画布上的 `touch` 掌触事件，防止断笔；慢速起笔不触发右键上下文菜单。
2. **Excalidraw 原生质感图标优先浮层与平板四向 `+` 快连（Freeform / Miro / XMind 取向）**：
   - 采用与 Excalidraw 0.18.0 一致的 `#ffffff / #232329` 岛台面板、`#e0dfff / #5b57d1` 激活态与 `1.65px` 细线图标：单选图形或便利贴浮出向下一步 / 向右分支 / 判断节点（导图节点显示子节点 / 同级节点）及编辑文字 / 复制 / 删除图标；多选浮出编组·解组 / 复制 / 删除图标，整体控制在单行紧凑宽度内（320px 手机不溢出）。
   - 修复流程图起步模板箭头缺失 `points` 导致向右下角斜歪及菱形过窄折行问题：现以明确垂直 `points`、宽菱形（`180×80` 单行居中）和 `FixedPointBinding`（`fixedPoint` + `mode: 'orbit'`）生成垂直居中箭头；`appendConnectedNode()` 同步完成双向绑定并调用 `ensureElementVisible()` 平移入安全视野。
   - 控件采用捕获隔离 + 共享去重时间戳 + 透明背景遮罩（`#touch-popover-backdrop`），杜绝点击穿透到画布落点/双击加字或同步重建按钮导致一次点按执行两次；输入文字、拖拽图元、打开原生菜单/弹窗/素材库时自动隐藏让路。
3. **手势与内核 API 修复**：
   - 在画布空白/有效区域支持**双指轻点撤销、三指轻点重做**（严格限制 `≤ 280ms`、`≤ 14px` 位移并延后至当前 `pointerup` 帧后执行，不干扰双指缩放平移）。
   - 修复升级 `0.18.0-30a4c63` 后的桥接兼容：`api.scrollToContent()` 已改为 `fitViewportToContent()`（基于 `api.setViewport` + `getCommonBounds`），线宽预设同步为 `currentItemStrokeWidthKey`（`thin` / `medium`），并新增 `resetViewportZoom()`、`focusSelectedText()`、`triggerUndo()`、`triggerRedo()`、`duplicateSelected()`、`deleteSelected()`、`toggleGroupSelected()`。
4. **第二步扩展：13 种扩展形状 + 原生拖拽阴影预览式「手绘转形状」**：
   - 新增纯 JS 几何模块 [extended-shapes.js](../scripts/excalidraw/extended-shapes.js)，提供 13 种兼容 Excalidraw v2 标准图元规格与 `bucketfill` 填充的扩展形状：**三角形、倒三角、直角三角、五边形、六边形、五角星、平行四边形、梯形、块状箭头、对话气泡、流程文档、云朵、数据库圆柱**（除圆柱体采用双向编组外，其余均为单一 `line` 闭环 `polygon: true`，`roundness: null`）。
   - **桌面端**保持零侵入，通过 `api.updateLibrary({ merge: true })`（确定性 ID `dumbpad-ext-shape-*`）自动预装进原生右侧「个人素材库」侧栏，支持离线直拖/点插；**手机与平板端**在快捷弹窗（`#touch-templates-popover`）内提供 4 列紧凑图标网格，并在单选多边形或复合形状时在 `#touch-selection-bar` 展示「编辑文字」（自动生成/聚焦同组居中文字标签）与复制/删除操作。
   - **扩展原生「手绘转形状（`autoshape`）」**：在 [build-excalidraw-bundle.js](../scripts/build-excalidraw-bundle.js) 通过 esbuild 构建期精确补丁注入扩展识别钩子（`globalThis.__DUMBPAD_AUTOSHAPE_RECOGNIZE__`）、放行闭环多边形（`polygon: true`）在绘制过程中的**半透明阴影预览**（`(!Ge(o) || o.polygon)`）并阻断落笔后被误升格为箭头（`!n.polygon`）。现支持手绘**三角形（正/倒/直角/侧向）、五边形、六边形（平顶/尖顶）、五角星（一笔画自交五角星与空心十边形轮廓）、平行四边形、梯形**边画边出半透明预览阴影、松手即成型；对矩形、菱形、椭圆、线段与箭头保持保守让路，完整保留 Excalidraw 原生识别。
5. **手机 / 平板工具两段式防遮挡交互与一体化工具配置浮窗**：
   - **问题修复与交互分级**（桌面端 `data-touch-ui="none"` 保持 100% 零改动）：在 [touch-tool-disclosure.js](../scripts/excalidraw/touch-tool-disclosure.js) 建立独立状态机，首次点击非激活工具仅切换工具或展开分组子工具选择浮条（`.tool-popover-content`），并通过 `body[data-touch-style-open="false"]` 隐藏手机端 `.mobile-shape-actions > div:first-child`（保留 `flex: 1 1 0%` 与 `visibility: hidden` 占位以稳住右侧 `[撤销] [重做]`）及平板端 `.compact-shape-actions-island`，彻底消除子工具与底部/顶部样式栏的重叠遮挡。
   - **一体化工具配置浮窗**（[touch-tool-config.jsx](../scripts/excalidraw/touch-tool-config.jsx)、[touch-tool-config.js](../scripts/excalidraw/touch-tool-config.js)、[touch-tool-panel.css](../scripts/excalidraw/touch-tool-panel.css)）：第 2 次点击已激活工具、绘制两笔/多笔后再次点击当前工具、或从扩展菜单选入无底栏主按钮的工具（如 `bucketfill`）时，收起子工具浮条并弹出单一浮窗 `[data-testid="touch-tool-config-popover"]`，一次呈现该工具所需的全部可配项——顶部子工具一键切换（`freedraw`/`autoshape`、`rectangle`/`diamond`/`ellipse`、`arrow`/`line`）、描边色板与自定义拾色器、填充背景色板（`bucketfill` 隐藏透明格）、填充样式、描边宽度（`thin`/`medium`/`bold`）、压感模式、边框样式、线条质感、边角、箭头类型与端点、文本字体/字号/对齐及透明度滑块——无需在原生 `[描边色] [背景色] [⚙]` 之间反复点击；仅选中画布现有图元且浮窗未打开时才按需显示原生样式栏。与 `#touch-templates-popover` 双向互斥。
   - **分组触发器精准消歧与绘制后重击修复**：Excalidraw `0.18.0-30a4c63` 的 `IconButton`（`ee`）会过滤掉 Radix `Popover.Trigger` 注入的 `aria-haspopup` 属性，且 `.tool-popover-content` 无 Portal 直接挂在工具栏容器内。构建脚本 [build-excalidraw-bundle.js](../scripts/build-excalidraw-bundle.js) 通过 Patch D（在 `ms` 触发按钮注入 `.dumbpad-tool-group-trigger` 类名并接入 `__DUMBPAD_ON_TOOL_GROUP_TRIGGER__`）和 Patch E（选定子工具后由 `__DUMBPAD_ON_TOOL_GROUP_OPTION__` 自动收起气泡），取代 capture/React-bubble 之间的微任务竞态；同时 `onCanvasPointerDown()` 在落笔使用后保留 `justPickedSubTool = true`，保证任意次绘制后再次点击当前激活工具都能稳定打开配置浮窗。
6. **模块 A：几何边界吸附、箭头磁吸与手绘自闭合精确整形（克制近邻校准）**：
   - **纯 JS 克制几何磁吸引擎**（[geometry-snap.js](../scripts/excalidraw/geometry-snap.js)）：支持在矩形、菱形、椭圆（含旋转坐标换算）与闭环多边形（`polygon: true`）内部绘制 2 点线段或近似直线笔画（要求弦长 `≥ 28`、最大偏离比 `maxDev/chordLen ≤ 0.065`、路径比 `≤ 1.06 * chordLen`）时，仅当端点位于边界近邻容限内（**超出边界裁剪 Trim `≤ 18/zoom`**、**差一点延伸 Extend `≤ 16/zoom` 且 `≤ 0.14 * minDim`**），才自动贴合至精确边缘交点；对落于非旋转矩形对边且夹角在 `±4.5°` 内的分隔线做正交对齐，放行远离边界（如 `≥ 30px`）的内部分段与弯曲涂鸦，不强行拉扯。
   - **箭头/连线端点磁吸与 `FixedPointBinding`**：绘制 `arrow` 仅当起终点处于图形外缘 `≤ 16/zoom` 或浅边缘内部 `≤ min(16/zoom, 0.18 * minDim)` 时才磁吸绑定至四边中点（`min(16/zoom, 0.14 * edgeLen)` 容限内优先 `[0.5,0]` / `[1,0.5]` / `[0.5,1]` / `[0,0.5]`）或精确最近周界点，规范重算 `points` 并对称写入两端图形 `boundElements` 与 `{ elementId, fixedPoint, mode: 'orbit' }`，与节点拖拽联动兼容；远离边缘或中途偏离的箭头不误吸。
   - **手绘转形状精确闭环、缺角补齐与过冲裁剪**：在 [extended-shapes.js](../scripts/excalidraw/extended-shapes.js) `normalizeAutoshapeLoop()` 严格裁剪穿过起始角的过冲尾端（保留 `innerLen ≥ 0.70 * totalLen` 主体，裁剪 `tailLen ≤ 0.24 * totalLen`，无交点最近点兜底 `≤ 0.10 * diag`），将克制闭环阈值收敛至 `gapRatio ≤ 22%`（`> 12%` 需同时满足 `absTurnDeg ≥ 225°`、`|netTurnDeg| ≥ 215°`、`effGap/effDiag ≤ 0.45` 且凸包占空 `≥ 0.14 * W * H`），确保开放宽 C 形弧（~28–30% 缺口）不误闭合；针对缺一个角的折线多边形引入 `completeMissingCorner()`（通过 `rawEllipseRms > 0.048`、`rdpStrict` 与尖角 `≥ 52°` 仅放行直线多边形、排除圆弧，并按正弦定理放行锐角顶点射线求交补全最后拐角）及 `refinePolygonCorners()` / `estimatePolygonStartAngle()`（`±16°` 正位规整，其余保留手绘斜角）；当原生识别因微缺口或过冲退回 `freedraw` 时，`classifyNativeRecovery()` 严格限定在 `nativePreliminary?.type === 'freedraw'` 条件下按 `ellipseRms ≤ 0.056` / `hullFillRatio [0.68, 0.87]` 与 `0.10` 正方正圆均衡恢复矩形/正方、菱形或椭圆/正圆，经 [build-excalidraw-bundle.js](../scripts/build-excalidraw-bundle.js) `Patch A`（`_n` / `Di` / `PE`）返回原生图元。
   - **开关可控**：默认开启智能边界吸附；[entry.jsx](../scripts/excalidraw/entry.jsx) 仅在画布绘制结束落笔时通过单次无历史快照替换执行（Ctrl+Z 一步完整撤销，无多余阴影撤销步），触屏一体配置浮窗（`freedraw` / `autoshape` / `line` / `arrow`）内置「智能边界吸附」一键开关（`[data-testid="tool-config-smart-snap"]`），[spike.html](../public/vendor/excalidraw/spike.html) 调试接口同步提供 `setSmartSnapEnabled` / `getSmartSnapEnabled`。
7. **模块 B：思维导图与多结构图形套件、双向大纲切换、配色模板与双端 `⊕` 手柄**：
   - **纯 JS 结构图与排版引擎**（[mindmap-suite.js](../scripts/excalidraw/mindmap-suite.js)）：内建 5 种结构布局（`mindmap` 思维导图、`logic` 逻辑图、`org` 组织架构图、`tree` 树形图、`timeline` 时间轴）与 6 套配色主题（`vibrant` 多彩清新、`business` 商务靛蓝、`forest` 森系青翠、`warm` 暖阳珊瑚、`morandi` 莫兰迪灰、`minimal` 极简黑白）。全布局按文字测量节点宽高（时间轴椭圆根节点按内接宽度放大防不必要折行），以递归子树带宽/高算保证零节点重叠，对称写入 `FixedPointBinding`（`mode: 'orbit'`）并保留文本 `boundElements`；`extractMindmapTree()` 读取 `el.originalText ?? el.text` 防止容器自动折行换行符回流，支持 5 种布局与 6 套配色之间无损即时切换，同时完整保留画布上的非导图元素。
   - **双向大纲抽屉与零入侵桌面入口**（[mindmap-outline.jsx](../scripts/excalidraw/mindmap-outline.jsx)、[mindmap-outline.css](../scripts/excalidraw/mindmap-outline.css)、[entry.jsx](../scripts/excalidraw/entry.jsx)）：内置响应式 `[data-testid="mindmap-outline-drawer"]`（桌面/平板侧边抽屉，手机底抽屉），支持层级缩进、文本实时双向同步（含中文 IME 输入法合成态隔离与快捷键 `Enter` 同级 / `Tab` 缩进 / `Shift+Tab` 提升 / `Backspace` 删空节点 / 遮罩 `onPointerDown` 武装防幽灵点击）、5 布局与 6 配色一键切换。桌面端通过原生 `☰` 主菜单条目 `[data-testid="menu-mindmap-outline"]` 进入（默认零挂载自定义浮层）；手机/平板经顶栏升级后的毛玻璃 `#touch-studio-bar` 内 `#touch-outline-btn` 一键切换，且 `#touch-templates-popover` 升级为结构图视觉缩略图卡片 + 配色色板面板。
   - **双端定向 `⊕` 快捷手柄与智能防遮挡上下文条**：`getMindmapDirectionalHandles()` 在手机与平板（桌面保持原生零浮层）均按当前布局动态渲染蓝色 `⊕` 快捷添加圆点（如导图中心左右添加、分支外延 `child` + 向下 `sibling`、组织图向下下级 + 向右同级、时间轴上下外延子项 + 向右后续时间点），窄屏贴边水平自动收拢且严禁压住选中图元中心或垂直错位；`computeSmartSelectionBarPosition()` 综合非选中节点碰撞区、手柄占区与 `#touch-studio-bar` 评分择优安放 `#touch-selection-bar`，彻底避免在选中分支节点时遮盖中心主题/父节点。

8. **模块 C：手机 / 平板拟真文具笔盒图标、平板形状收拢提拔与质感抛光**：
   - **纯 CSS 伪元素 + 离线自包含文具 SVG 架构**（[touch-pen-case.js](../scripts/excalidraw/touch-pen-case.js)、[touch-pen-case.css](../scripts/excalidraw/touch-pen-case.css)、[entry.jsx](../scripts/excalidraw/entry.jsx)）：为 `hand`、`selection`、`lasso`、`freedraw`（钢笔）、`autoshape`（星芒魔法笔）、`eraser`（纸套橡皮）、`shapes`（默认圆+方+三角组合形状入口）、`rectangle`/`diamond`/`ellipse`（镂空模板卡）、`arrow`、`line`（刻度直尺）、`bucketfill`（倾斜油漆桶 + `--dp-fill-color` 漆滴）、`laser`（直立红光激光笔）、`text`（活字印章）、`stickynote`（纯折角便利贴，去除底部灰杆装饰）、`image`（拍立得相纸）、`frame`（取景画框）共 17 项工具 + `shapes` 复合图标生成 `viewBox="0 0 36 48"` 拟真文具 SVG `data:image/svg+xml` 与动态 `mask-image` 墨水/漆色/便签层，并构建明暗两套对比度调色（零外网请求、`External Req = 0`）。
   - **平板形状收拢、主栏补入油漆桶/激光笔与零入侵隔离**（[build-excalidraw-bundle.js](../scripts/build-excalidraw-bundle.js) `Patch F1` / `Patch F2a` / `Patch F2b`）：平板端（`tablet`）将「矩形 / 菱形 / 椭圆」3 项收拢为 1 个形状分组按钮（默认显示圆+方+三角组合图标，点击展开 3 项并在选中后切换为对应形状图标，箭头与直尺保持各自独立），腾出的 2 个主栏槽位补入**油漆桶填充（`bucketfill`）**与**激光笔（`laser`）**并在 `⋮` 扩展菜单同步去重；手机端（`phone`）保持原有槽位不增删（形状入口同步使用圆+方+三角默认图标，油漆桶与激光笔仍留在 `⋮` 内防溢出）；桌面端（`data-dp-touch-surface="none"`）完全不命中任何笔盒或收拢规则，100% 维持官网原生扁平图标与工具布局。
   - **实时墨水/漆色反馈与零 `setState` 更新**：`ExcalidrawHost` 通过纯 DOM `dataset` / `--dp-ink-color` / `--dp-fill-color` / `--dp-sticky-color` 变量同步当前激活颜色与分组子工具，不触发多余 React 重渲染与 `tunnel-rat` 状态回流；选中激活工具呈「微浮出笔袋 + 柔和柔光托底」质感，同时在 [touch-tool-panel.css](../scripts/excalidraw/touch-tool-panel.css) 中将一体浮窗圆角与色板升级为圆形高亮色点（平板端 `top: 72px` 稳定让位顶部工具栏）。

## 三、自动回归结果

```sh
npm run build:excalidraw
npm run test:excalidraw-pen-case
npm run test:excalidraw-mindmap-suite
npm run test:excalidraw-geometry-snap
npm run test:excalidraw-touch-tool-disclosure
npm run test:excalidraw-extended-shapes
npm run check
npm run test:css-integrity
npm run test:pwa-cache
npm run test:excalidraw-spike-tools-browser
npm run test:excalidraw-spike-responsive-browser
```

2026-12-06 模块 C 微调（平板形状 3 合 1 组合图标与选中切换、平板主栏补入油漆桶与激光笔及 `⋮` 去重、纯折角便利贴去灰杆，手机槽位与桌面原生保持不变）验证后上述十一项门禁全部退出 0 通过：

- **构建体积**：`entry.js` `1759.4 KB raw / 555.7 KB gzip`；首载闭包（JS 闭包 + `zh-CN` + CSS）`2167.9 KB raw / 657.4 KB gzip`；全量 JS `7305.3 KB raw / 2395.0 KB gzip`；CSS `216.5 KB raw / 33.3 KB gzip`；自托管字体 `234` 个（`12.50 MB`）；9 处生产构建补丁（`Patch A~E` + 平板 `Patch F1/F2a/F2b`）均精确命中 `1` 次，零 `esm.sh` 外链。
- **静态、单测与缓存**：`test:excalidraw-pen-case` 校验 17 项工具 + `shapes` 复合图标的明暗 SVG `data URI` 编码、11 项墨水/填充/便签遮罩与高对比自适应色值、`buildPenCaseStylesheet()` 严格触屏作用域与 6 组 `.dumbpad-tool-group-trigger` 子工具覆盖（含 `shapes`/`diamond`/`ellipse` 切换），以及静态样式括号配平与零 `.mobile-toolbar .ToolIcon` 宽度篡改；`test:excalidraw-mindmap-suite`、`test:excalidraw-geometry-snap`、`test:excalidraw-touch-tool-disclosure`、`test:excalidraw-extended-shapes`、`check`（407 个 JS 文件 + 服务冒烟）、`test:css-integrity` 与 `test:pwa-cache` 全绿。
- **浏览器工具回归**（`test:excalidraw-spike-tools-browser`）：验证桌面端 `line` 近邻裁剪/延伸与 `30px` 远端不误吸、`arrow` 近邻 `FixedPointBinding`、`autoshape` 多边形实时预览与 `~12%` 缺口圆闭合 vs `~30%` 开放 C 弧拒闭合、`bucketfill` 填充闭环三角、原生 13 扩展素材库及手机笔绘防自锁/防掌托/慢起笔；两端 `External Req = 0`。
- **浏览器响应式回归**（`test:excalidraw-spike-responsive-browser`）：覆盖桌面 `1440×900`（`data-dp-touch-surface="none"` 且原生 SVG `opacity === 1`，默认零自研浮层 + 原生菜单打开双向大纲创建逻辑图并关闭）与手机 `320×720`、`412×850`、`850×412`、平板 `768×1024`、`1024×768` 五个触屏视口——验证平板形状收拢（初始显示圆+方+三角组合图标、展开选菱形/椭圆切换图标，箭头与直尺独立保留）、平板主栏直达 `bucketfill` 与 `laser` 且 `⋮` 零重复、纯折角便利贴、手机原有槽位零变动、`#e03131` 实时墨水 `--dp-ink-color` 跟随、明暗双主题与无遮挡子工具浮窗，以及导图布局/配色/大纲/`⊕` 手柄/手势/WebP 导出全链路；六个视口均 `External Req = 0`；Chrome `412×850` 十次挂载卸载采样 `21.4→27.9→27.9 MB (Δ6.6*)`（未强制 GC）。

## 四、实体真机复测清单

请在安卓手机、安卓平板、鸿蒙平板打开 `/vendor/excalidraw/spike.html`（可通过模板弹窗内「诊断浮窗」打开 HUD，或直接访问 `?diagnostics`）：

1. 桌面端访问确认与 `excalidraw.com` 一致（本地打开/保存/导出、便利贴/油漆桶/套索/小地图/主题完整）。
2. 手机竖屏/横屏底栏保持单行且末尾 `⋮` 扩展菜单可点击进入油漆桶填充、便利贴、画框与激光笔；平板四向 `+` 圆点与上下浮动操作栏互不遮挡。
3. 实体手写笔落笔不自动锁死手指绘制；掌心贴屏书写不断笔；切换仅笔绘图标后手指仅缩放/平移。
4. 选中节点点击向下一步 / 向右分支 / 判断 / 子节点图标后拖动节点，箭头绑定始终跟随；点击编辑文字图标正常拉起中文输入法且输入期间浮条自动隐藏。
5. 双指轻点撤销、三指轻点重做、双指捏合缩放互不干扰且不触发整页穿透滚动；诊断显示 `External Req = 0`，连开关 10 次内存压测无崩溃或持续飙升。
6. 桌面端打开右侧「素材库」及触屏端打开「更多形状」网格可插入 13 种扩展形状；切换 `autoshape`（手绘转形状）徒手绘三角形/五角星/六边形，落笔前出现半透明预期形状阴影、松手精确成型，且矩形/圆形/箭头保持原生识别，`bucketfill` 油漆桶正常填充闭环多边形。
7. 手机/平板点击工具图标第 1 次切换工具/展开子工具浮条且不被样式行遮挡（手机底栏右侧撤销重做不跳位）；第 2 次点击或画图落笔后再次点击同一工具时收起子工具并展开一体化工具配置浮窗（可一次性调节描边/填充/粗细/压感/边框/质感/箭头/字体/智能边界吸附/透明度）；点击 `⋮ -> 油漆桶填充` 立即弹出无透明格子的填充色浮窗。
8. 在矩形/椭圆/多边形内画超出或差一点（近邻范围内）的分割直线自动贴合边缘，远离边界（如 ≥30px）的内部划线不误拉；拉箭头靠近图形边缘或四边中点自动磁吸对齐且拖动图形跟随；微缺口或画过头的 `autoshape` 手绘圆/矩形/三角自动补齐闭合并锐化识别，而 30% 大缺口开放弧线不误强行闭合。
9. 手机/平板点击顶栏样式弹窗可切换思维导图/逻辑图/组织架构图/树形图/时间轴 5 种结构与 6 套配色主题并保持文字无损同步；选中分支节点后上下文操作条自动避开父节点/相邻节点不遮挡、节点边缘显现蓝底 `⊕` 快捷添加点；点击顶栏大纲图标（桌面从 `☰ -> 思维导图与大纲` 打开）可双向编辑文本与节点层级，关闭后画布即时排版。
10. 手机/平板端底部与顶部工具栏呈拟真文具笔盒造型（选中工具微浮出、未选中稳坐笔袋，平板将矩形/菱形/椭圆收拢为圆+方+三角组合入口且选中后切换对应图标、箭头与直尺独立保留，平板主栏直达油漆桶填充与直立红光激光笔且 `⋮` 去重，便利贴为纯折角便签无底杆装饰，手机端槽位保持不变且深浅双主题清晰无遮挡）；桌面端保持 100% Excalidraw 原生扁平图标与布局不变。

实体设备确认前保留 `spike.html`，不提前开始 Stage 1B 或修改主站业务路由/存储/Tiptap。
