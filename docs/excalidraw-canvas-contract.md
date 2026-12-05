# Excalidraw Stage 0 画布定制守则

> **改动 Excalidraw 离线打包、扩展形状、导图套件、触屏笔盒、autoshape 或几何吸附前必须先读本守则。**

## 端型与零外网基线

- 锁定 `@excalidraw/excalidraw@0.18.0-30a4c63` + React `18.3.1`，字体与 `minimap-worker`/`subset-worker` 全量离线自托管于 `public/vendor/excalidraw/`，`External Req` 必须为 `0`。
- 桌面端（`data-touch-ui="none"`）保持 100% 官网原生 UI/UX（不加自研浮条，扩展图形仅进原生素材库与原生 `autoshape`）；手机/平板（`phone`/`tablet`）叠加图标优先无侵入增强层。

## `0.18.0-30a4c63` 内核隐式契约

- `api.scrollToContent` 已移除 → 统一用 `fitViewportToContent`（`api.setViewport` + `getCommonBounds`）；线宽预设用 `currentItemStrokeWidthKey`（`thin`/`medium`/`bold`/`extraBold`）；箭头双向绑定用 `FixedPointBinding`（`{ elementId, fixedPoint, mode: 'orbit' }`）+ 对称 `boundElements`。
- 首次检测 `pointerType === 'pen'` 会默认自锁 `penMode: true`，须由 `ExcalidrawHost` 拦截首次自动加锁并交由显式开关控制；笔触期间在捕获阶段屏蔽画布 `touch` 防掌托断笔。
- 严禁覆写 `.mobile-toolbar .ToolIcon` 的 `min-width`，否则会挤掉移动端底栏末尾 `⋮`（`bucketfill` / `stickynote` / `autoshape`）。

## 扩展形状与 `autoshape` 构建补丁红线

- 严禁改磁盘 `node_modules/`；五处补丁统一写在 `scripts/build-excalidraw-bundle.js` 的 `createExcalidrawProdPatchPlugin` 并断言各命中 `1` 次：
  - `Patch A`：`r0` 钩子兼顾扩展多边形 `polygon: true` 与缺口自闭合恢复的原生 `_n` 图元；
  - `Patch B`：`Uk` 放行 `o.polygon` 渲染实时半透明阴影预览；
  - `Patch C`：`Hf.finalize` `!n.polygon` 阻断闭环多边形误升格为箭头；
  - `Patch D`：`ms` 触发按钮加注 `.dumbpad-tool-group-trigger` 并接入 `__DUMBPAD_ON_TOOL_GROUP_TRIGGER__`；
  - `Patch E`：`ms` 子选项接入 `__DUMBPAD_ON_TOOL_GROUP_OPTION__`。
  且须与 `esm.sh` 剥离合并在同一个 `onLoad` 回调内防 esbuild 短路。
- 闭环扩展多边形使用标准 `type: 'line', polygon: true, roundness: null`（禁止 `roundness: { type: 2 }` 否则 Catmull-Rom 样条使尖角变形），严格满足 `points[0] === [0, 0]`、`points.at(-1) === [0, 0]`、`(x, y)` 为首点场景坐标且轮廓零自交；`recognizeExtendedPolygon()` 须尊重用户手写曲线与开放宽弧，缺角补齐 `completeMissingCorner()` 仅作用于尖角多边形（以 `rawEllipseRms > 0.048` + `rdpStrict` 排除圆弧，并按正弦定理放行锐角），配合 `refinePolygonCorners()` 锐化角点且 `classifyNativeRecovery()` 严格限定 `nativePreliminary?.type === 'freedraw'`；`geometry-snap.js` 保持克制近邻阈（裁剪 `≤ 18/zoom`、延伸与箭头磁吸 `≤ 16/zoom`、直度 `maxDev/chordLen ≤ 0.065`），绝不强拉远端划线或宽弧。

## 关键运行时不变量

- **`tunnel-rat` 与文本回流不变量**：`<MainMenu>` / `<WelcomeScreen>` 通过 `tunnel-rat` 的 `useLayoutEffect([children, version])` 同步子树，因此 `entry.jsx` 中 `NativeMainMenu` / `NativeWelcomeScreen` 必须包在 `React.memo` 中且回调（如 `onOpenOutline`）须经 `useCallback` 固定，场景派生状态（如 `syncMindmapState`）须用 ref 签名去重（`lastMindmapSigRef`），否则会触发 React `#185` 无限更新；读取导图绑定文本时须优先 `el.originalText ?? el.text` 以避开容器自动换行注入的 `\n`。
- **触屏两段式分组触发消歧与防遮挡不变量**：Excalidraw `IconButton`（`ee`）会过滤 `aria-haspopup` 且 `.tool-popover-content` 无 Portal，因此必须靠 `Patch D` 的 `.dumbpad-tool-group-trigger` 与 capture 阶段同步消歧（禁止用 `queueMicrotask`，否则在 `capture` 与 React `bubble` 之间抢先执行导致双翻转）；手机端收起原生样式行时，`.mobile-shape-actions > div:first-child` 须保留 `visibility: hidden` + `flex: 1 1 0%` 占位（禁用 `display: none` 否则右侧撤销/重做左跳）；重击配置统一展开 `TouchToolConfigPopover`（`data-touch-style-open` 为 `false` 隐藏原生样式行，仅选中图元或关闭 `bucketfill` 浮窗后降级放行）。
- **触屏拟真文具笔盒与零 React/DOM 冲突不变量**：15 项笔盒图标（`scripts/excalidraw/touch-pen-case.js` / `scripts/excalidraw/touch-pen-case.css`）严格作用域在 `.dp-excalidraw-shell[data-dp-touch-surface="phone|tablet"]`（禁用桌面态 `.ToolIcon` 修改），仅以 `.ToolIcon__icon::before`（`data:image/svg+xml`）+ `::after`（CSS `mask-image`）渲染并隐藏内部 `<svg>`，禁止增删或替换 React 自管的 `<svg>` 节点；`syncPenCaseHostAttrs` 只以 DOM `dataset` 与 `--dp-*` 变量写入外层容器，严禁新增 React `setState`；手机底栏样式须用 `.App-bottom-bar > .Island:not(.mobile-shape-actions)` 并高于 `.mobile-shape-actions` 层级，防止把空样式行绘成全宽边框或压住 `.tool-popover-content`。

## 触控与浏览器回归注意事项

- 触屏浮层统一经共享模块级 `lastTouchActionAt` 去重 + 透明 `#touch-popover-backdrop` 隔离点空白关闭；双指撤销/三指重做延后至 `requestAnimationFrame`。
- Chromium CDP `Input.dispatchTouchEvent` 拖拽结束后有约 `500ms` 合成 `click` 冷却期，测试脚本在拖拽后点按原生 React 按钮前需等待 `600ms`。
- 在真机（安卓/鸿蒙）复测通过前保留 `public/vendor/excalidraw/spike.html`，不提前接入主站业务路由、`scripts/storage.js` 或 Tiptap；未来正式接入工作区时须同时遵守 `docs/workspace-pipeline-contract.md`。

## 必跑构建与回归命令

```bash
npm run build:excalidraw
npm run test:excalidraw-pen-case
npm run test:excalidraw-mindmap-suite
npm run test:excalidraw-geometry-snap
npm run test:excalidraw-touch-tool-disclosure
npm run test:excalidraw-extended-shapes
npm run test:excalidraw-spike-tools-browser
npm run test:excalidraw-spike-responsive-browser
```

详细验收清单见 `docs/canvas-stage0-touch-validation.md`。
