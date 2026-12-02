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

## 三、自动回归结果

```sh
npm run build:excalidraw
npm run test:excalidraw-extended-shapes
npm run check
npm run test:css-integrity
npm run test:pwa-cache
npm run test:excalidraw-spike-tools-browser
npm run test:excalidraw-spike-responsive-browser
```

2026-12-02 上述七项门禁全部退出 0 通过：

- **构建体积**：`entry.js` `1653.1 KB raw / 523.7 KB gzip`；首载闭包（JS 闭包 + `zh-CN` + CSS）`2038.3 KB raw / 622.0 KB gzip`；全量 JS `7199.1 KB raw / 2363.0 KB gzip`；CSS `193.2 KB raw / 29.9 KB gzip`；自托管字体 `234` 个（`12.50 MB`）。
- **静态、单测与缓存**：`test:excalidraw-extended-shapes` 校验 13 种几何构建器（零自交闭环多边形）及手绘多边形/五角星/平行四边形/梯形识别与矩形/菱形/圆形让路；`check` 校验 384 个 JS 文件并完成服务启动冒烟（跳过 `public/vendor/` 下 148 个已打包分块）；`test:css-integrity` 与 `test:pwa-cache` 全绿。
- **浏览器工具回归**（`test:excalidraw-spike-tools-browser`）：验证桌面 `1250×820` 原生绘图、桌面端 `autoshape` 手绘三角松手前实时半透明阴影预览（`newElement.polygon === true` 且 `opacity < 100`）、落笔成型及一笔画五角星/六边形转换、`bucketfill` 对手绘闭环三角形填充、原生矩形/圆形无抢占退化、右侧素材库离线渲染 ≥ 13 项预装图形；手机 `412×850` 笔绘叠加掌触不断笔且不自锁手指、手指即刻续画、仅笔绘开关拦截/放行手指、慢起笔不弹右键菜单；两端 `External Req = 0`。
- **浏览器响应式回归**（`test:excalidraw-spike-responsive-browser`）：覆盖桌面 `1440×900`（原生菜单打开/导出/深色模式/Web 导入与零触控层）与手机 `320×720`、`412×850`、`850×412`、平板 `768×1024`、`1024×768` 五个触屏视口——无水平溢出、单行底栏、`⋮` 扩展菜单可见并可切入 `bucketfill` / `stickynote` / `autoshape`、手机端快捷弹窗 13 形状图标插入与多边形同组文字编辑、触屏 `autoshape` 手绘三角预览成型、模板流程图垂直箭头与单行菱形、图标栏与原生控件零重叠、模板/风格切换、`FixedPointBinding` 生成与触屏拖拽箭头跟随、编辑文字唤起与让路、平板四向 `+` 快连、双指撤销/三指重做/捏合缩放、多选编组/复制/删除、横竖屏切换保持场景、Mermaid/素材库遮罩避让、WebP 预览导出；六个视口均 `External Req = 0`；Chrome `412×850`（DPR=2）十次挂载卸载采样 `17.7→20.7→17.7 MB (Δ-0.0*)`（未强制 GC）。

## 四、实体真机复测清单

请在安卓手机、安卓平板、鸿蒙平板打开 `/vendor/excalidraw/spike.html`（可通过模板弹窗内「诊断浮窗」打开 HUD，或直接访问 `?diagnostics`）：

1. 桌面端访问确认与 `excalidraw.com` 一致（本地打开/保存/导出、便利贴/油漆桶/套索/小地图/主题完整）。
2. 手机竖屏/横屏底栏保持单行且末尾 `⋮` 扩展菜单可点击进入油漆桶填充、便利贴、画框与激光笔；平板四向 `+` 圆点与上下浮动操作栏互不遮挡。
3. 实体手写笔落笔不自动锁死手指绘制；掌心贴屏书写不断笔；切换仅笔绘图标后手指仅缩放/平移。
4. 选中节点点击向下一步 / 向右分支 / 判断 / 子节点图标后拖动节点，箭头绑定始终跟随；点击编辑文字图标正常拉起中文输入法且输入期间浮条自动隐藏。
5. 双指轻点撤销、三指轻点重做、双指捏合缩放互不干扰且不触发整页穿透滚动；诊断显示 `External Req = 0`，连开关 10 次内存压测无崩溃或持续飙升。
6. 桌面端打开右侧「素材库」及触屏端打开「更多形状」网格可插入 13 种扩展形状；切换 `autoshape`（手绘转形状）徒手绘三角形/五角星/六边形，落笔前出现半透明预期形状阴影、松手精确成型，且矩形/圆形/箭头保持原生识别，`bucketfill` 油漆桶正常填充闭环多边形。

实体设备确认前保留 `spike.html`，不提前开始 Stage 1B 或修改主站业务路由/存储/Tiptap。
