# Tiptap 编辑器定制守则与回归清单

> **改动文章编辑器（`public/tiptap-editor.js`、`public/managers/tiptap-*.js`、`scripts/build-tiptap-bundle.js` 及编辑器相关 CSS）前必须先读本守则。**

## 现状

文章编辑器是 Tiptap（`public/tiptap-editor.js` 黑盒适配器，导出与旧 Vditor 封装同名的 `HybridMarkdownEditor`，`app.js` 零改造）。内核来自预打包 bundle（`public/vendor/tiptap/tiptap.bundle.js`，`scripts/build-tiptap-bundle.js` 产物，经 `managers/tiptap-runtime.js` 转发）；所有定制扩展集中在 `public/managers/tiptap-extensions.js`。

`public/hybrid-editor.js` 是**旧 Vditor 编辑器，已不被 `index.html` 加载**，仅存续为了给一批源码断言型测试（`test_code_block_presentation.js` 等）当参照——不要"顺手修好它"，也不要删，改编辑器行为只改 Tiptap 侧。

## 行为铁律

- **打字时 == 刷新后**：任何输入行为改动（输入规则、回车语义、块转换）的验收标准都是「输入当场得到的文档与 Markdown 结构 == `setValue(serialize(doc))` 重新解析的结果」。不满足就是数据不一致，修到满足为止。
- **软换行基线不变**：顶层普通段落（含引用块内段落）的 Enter = 段内 `<br>`；标题/列表/代码/表格交给各自默认键位。行为基线是 `refactor-ai-s3-thoughts` 分支，`main` 与它**不等价**，排查时不能用 `main` 替代基线。
- **定制必须走框架机制**（Extension / InputRule / NodeView / Decoration / PM transaction）。禁止直接改 PM 管辖的 DOM（DOMObserver 会在重绘时抹掉外来属性——锚点 id、高亮类这类东西只能走 Decoration），禁止字符串替换编辑器值做"批量修正"。
- **警惕信号**：如果一个修复需要绕过框架机制才能实现，或同类问题第二次出现，先停下来判断：是数据模型问题、框架使用问题，还是该进内核 bundle 的问题（`scripts/build-tiptap-bundle.js`）——不要叠补丁。

## 内核隐式契约（每一条都真实踩过，改前逐条核对）

- **Input rule runner**：Enter 键位会以串尾虚拟 `"\n"` 补跑一遍规则（模拟即将插入的换行），IME `compositionend` 后以**空串**补跑；「光标前文本」窗口只有 **500 字符**，`(?:^|\n)` 的 `^` 在超长段落会误中窗口开头而非块首，块首分支必须复核 `range.from === $caret.start()`；多条规则按扩展声明顺序取**第一条命中即停**（同数组内按声明序）。
- **`MdSoftBreak`（hardBreak）**：`leafText: () => '\n'`（写在 `extendNodeSchema` 里，顶层字段会被白名单丢弃）是所有以 `\n` 开头的 find 的前提——runner 的匹配串和 `textBetween` 复核都靠它把 `<br>` 读成换行。动它之前先读 `test/test_tiptap_soft_enter_block_rules.js` 的注释。
- **`tiptap-markdown` 浅合并陷阱**：收集 markdown 配置是浅合并（`{...默认, ...extension.storage.markdown}`）：**不要覆盖内置节点的 `addStorage`**——`parse` 对象会被整体替换，上游 `setup`（如 task-lists 的 `[ ]` 识别插件）直接失明。要改解析期 DOM 行为（如 `DumbPadMixedTaskListGuard` 撤 taskList 盖章），新增**独立扩展**用自己的 `storage.markdown.parse.updateDOM`，且 `updateDOM` 按扩展注册顺序执行，守卫必须注册在目标扩展**之后**。
- **StarterKit v3 自带 `TrailingNode`**：文档末尾是非段落块时补一个空段落（对首次 parse 的生效有惰性），markdown 序列化里不可见——结构断言要归一化掉末尾空段落。
- **官方扩展 `.extend({ addXxx })` 会整体替换该方法**：`DumbPadCodeBlock` 只加 `addNodeView`，别顺手加 `addInputRules`（会把官方 ```` ``` ````+空格 规则顶掉）。
- **行内 mark 的 `priority` 就是「一次操作 = 一个整体」**：PM 按 schema rank（Tiptap `priority`）排序取共同前缀决定开闭元素，rank 在 link/bold/code 之后的 mark 会被它们**切成多段**，刷新后 `getMarkRange` 只沿连续段展开——取消一次去掉一段。现有次序 `annotation 1100 > draw 1090 > mdHighlight 1080 > Link 1000`；新增行内 mark 要参与叠加就得显式写 `priority`。跨行内代码靠的是另一条机制——`tiptap-editor.js` 的 `create` 钩子把 `codeType.excluded` 里的装饰类 mark（`annotation` / `draw` / `mdHighlight`）过滤掉；已固化成拆段形态的旧数据由 `normalizeDecorationMarks()` 在载入时连接，谓词是「gap 里每个节点都必须带 `code` mark」。
- **代码围栏互补分工**：官方 CodeBlock 自带 ```` ``` ````+空格 开块与三连回车退出（`exitOnTripleEnter`），自定义围栏规则（`CodeFenceInputShortcut`）与之互补：空段落 ```` ``` ````+空格归官方，回车开块/收尾补转归我们。
- **退格阶梯必须单调向上、有限步终止**：`DumbPadListBlankLineBackspace` 每一步都要把删除流朝「更上层/更前」推进并终到达 lift 终点；把空行「挪进父条目」会让空行退出列表后又被 PM 默认并回条目文字尾部，连退每圈吞一个字符。嵌套首空条目改为连同内层列表一起消费、光标上并；列表后的顶层空段退格显式删段并并入列表末文字块，勿依赖 PM 在「列表+空段」边界的 `joinBackward`。
- **列表行距不变式**：退格阶梯每一步都在交换「兄弟条目间隙（`li+li`：桌面 `0.32em` / 移动 `0.25em`）」与「条目内段落间隙」，两者不相等则交换步光标漂移差额（实测 −5.27px）；条目内段落 margin 必须与 `:last-child` 无关。定稿：`li > p` 与 taskItem 的 `li > div > p` 写 `margin-top:0; margin-bottom:X`（`X` = 基线 `0.25em` / `@media (min-width:981px)` `0.32em`，(0,4,2) 特异性）；`li[data-checked] + li{margin-top:0}` 与 `ul/ol{margin-bottom:0}` 不可删。详见 `docs/technical-overview.md`。
- **退格/行距类真机验收夹具必须 ≥2 个兄弟条目**：单条目夹具测不出兄弟间隙交换步的漂移。量光标读 `selection.anchorNode` 祖先 `<p>` 的 `getBoundingClientRect().top`，且只在真实 CDP 键入/退格下测。

## 编辑器改动必跑测试

按改动面取交集（`test/test_*.js` 自动纳入 `npm test`）：

| 改动内容 | 必跑命令 |
| :-- | :-- |
| **任何编辑器改动** | `npm run test:tiptap-roundtrip`、`npm run test:tiptap-caret`、`npm run check` |
| Enter / 内联标记 / `/time` | `npm run test:hybrid-editor-time-command` + 真机回归 |
| 软换行 / 块级输入规则（`# - 1. >`） | `npm run test:tiptap-soft-enter-block-rules`、`npm run test:tiptap-soft-enter-link` + 真机 `npm run test:editor-input-browser` |
| 代码围栏输入（`CodeFenceInputShortcut`） | `npm run test:tiptap-code-fence-input` + 真机 `npm run test:editor-input-browser` |
| 分隔线 / 文首 `---` | `npm run test:tiptap-divider-input`、`npm run test:tiptap-frontmatter-input` + 真机 `npm run test:editor-input-browser` |
| `setValue` / 撤销历史 / 远端载入 | `npm run test:tiptap-undo-history` |
| 源码模式 | `npm run test:source-mode-button` + 真机 `npm run test:source-mode-browser` |
| 列表 / 任务列表混排解析 | `npm run test:tiptap-mixed-task-list` |
| 待办三态（`- [~] `）与复选框对齐 | `npm run test:tiptap-task-states`（复选框几何须真机量，禁用 padding/垂直 margin） |
| 列表嵌套 / 退格语义 / 空条目解析 | `npm run test:tiptap-list-nesting` + 真机过一遍 Enter→Backspace 缩进对比 |
| 斜杠命令菜单（`/file` 等） | `npm run test:tiptap-slash-menu` + 真机 `npm run test:slash-menu-browser` |
| 嵌入媒体（音视频与 Range serving） | `npm run test:tiptap-media-embed`、`node test/test_asset_routes.js` + 真机 `npm run test:media-embed-browser` |
| 批注 / 划线 / 选区菜单整体性 | `npm run test:tiptap-underline-annotation`、`npm run test:tiptap-selection-menu` + 真机 `npm run test:tiptap-underline-annotation-browser` |
| 引用块按键与样式 | `npm run test:tiptap-blockquote-input`、`npm run test:css-integrity` + 真机 `npm run test:blockquote-style-browser` |
| Mermaid / 代码块 NodeView | 真机 `npm run test:mermaid-preview-browser` |
| 文章目录 / 落点闪光 / 区段子条目 | `npm run test:toc-jump-highlight`、`npm run test:toc-marks` + 真机 `npm run test:toc-marks-browser` |
| 文章未命名标题自动推导 | `npm run test:article-title` |

新行为必须有 jsdom 测试钉住（`test/test_<领域>.js` + `package.json` 的 `test:<name>`）；涉及真实鼠标管线、光标、computed style 的补真机浏览器测试。
