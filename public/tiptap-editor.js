/**
 * Tiptap 黑盒适配器：导出与旧 Vditor 封装同名的 HybridMarkdownEditor 类，
 * 保持 getValue/setValue/光标/导航/阅读模式等公开契约不变（app.js 零改造）。
 * 序列化格式与旧编辑器逐字节对齐，roundtrip 由 test/test_tiptap_roundtrip.js 固化。
 */
import {
    Editor,
    StarterKit,
    Markdown,
    getMarkdownSpec,
    Table,
    TableRow,
    TableCell,
    TableHeader,
    lowlight,
    PM,
} from './managers/tiptap-runtime.js';
import {
    AnnotationMark,
    DrawMark,
    DumbPadUnderline,
    MdHighlight,
    MdSoftBreak,
    SoftEnterShortcut,
    QuoteBackspaceShortcut,
    SoftBreakBlockRules,
    CodeFenceInputShortcut,
    DividerInputShortcut,
    FrontmatterLeadInputShortcut,
    DumbPadMixedTaskListGuard,
    DumbPadEmptyTaskItemParseRule,
    DumbPadEmptyListMarkerParseRule,
    DumbPadFrontmatterParseRule,
    SearchHitHighlight,
    searchHitPluginKey,
    JumpTargetHighlight,
    jumpTargetPluginKey,
    TaskListInputShortcut,
    DumbPadTaskList,
    DumbPadCodeBlock,
    DumbPadTaskItem,
    DumbPadDoingTaskItem,
    HeadingAnchor,
    headingAnchorPluginKey,
    DumbPadHeading,
    HeadingAlignControl,
    CalloutDecorator,
    TimeCommandShortcut,
    TimeMarkerNode,
    DumbPadListBlankLineBackspace,
    DumbPadMobileInputRuleSettler,
    DumbPadTaskItemInPlaceShortcut,
    DumbPadCodeBlockInputGuard,
    DumbPadAutoLink,
    isStrictHttpUrl,
} from './managers/tiptap-extensions.js';
import { TiptapSelectionMenu } from './managers/tiptap-selection-menu.js';
import { TiptapSlashMenu } from './managers/tiptap-slash-menu.js';
import { createFileCommandController, TiptapArticleUploadProgress } from './managers/tiptap-file-command.js';
import {
    buildArticleFileMarkdown,
    buildArticleImageMarkdown,
    buildArticleMediaMarkdown,
} from './managers/article-file-command.js';
import { isAudioFile, isImageFile, isVideoFile } from './managers/asset-api-client.js';
import {
    DumbPadArticleFileLink,
    DumbPadImage,
    TiptapImageInteractions,
} from './managers/tiptap-image-interactions.js';
import { TiptapImagePaste } from './managers/tiptap-image-paste.js';
import { DumbPadTableStack } from './managers/tiptap-table-stack.js';
import { DumbPadTableControls } from './managers/tiptap-table-controls.js';
import {
    TiptapPointerFocusGuard,
    isMobileKeyboardOpen,
    isTouchOrMobileViewport,
    preserveViewportScroll,
    releaseEditorFocus,
} from './managers/tiptap-pointer-focus.js';
import { DumbPadMedia } from './managers/tiptap-media.js';
import {
    CoauthorDecorations,
    coauthorDecoPluginKey,
    collectTextSegments,
    findSnippetPmRange,
} from './managers/tiptap-coauthor-decorations.js';
import { buildMarkdownHeadingIndex, captureScrollAnchor, resolveAnchoredScrollTop } from './managers/heading-index.js';

// frontmatter 假代码块按 YAML 高亮（官方插件对未注册语言会回退
// highlightAuto，产生随机着色）。
lowlight.registerAlias('yaml', 'dumbpad-frontmatter');

const EMPTY_LIST_MARKER_RE = /^([ \t]*)(?:[-*+]|\d{1,9}[.)])[ \t]*$/;
// 上面那条的多行形态，只用于「全文有没有空标记行」的预检：必须**不比它更严**，
// 否则会漏掉真正需要归一化的输入（多容忍一个 CRLF 的 \r，宁可多走一趟状态机）。
const EMPTY_LIST_MARKER_LINE_ANYWHERE_RE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]*\r?$/m;
const LIST_MARKER_LINE_RE = /^([ \t]*)(?:[-*+]|\d{1,9}[.)])[ \t]+/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * 输入变更通知的合并窗口（毫秒）。一次按键 = 一次文档事务 = 一次全量
 * Markdown 序列化（tiptap-markdown 的 serializer 是整篇重写，实测 2.4 万字
 * 约 21ms、7.8 万字约 67ms），连续打字时逐键都做一遍会吃掉整个帧预算。
 * 这里把「文档变了 → 上报值」改成尾随合并：窗口内连续输入只序列化一次。
 *
 * 契约没有变松——任何持久化/切文/隐藏页面的读取点都必须先
 * `flushPendingInput()`（`editor.value` 代理 getter 已内置），所以窗口内
 * 的值不会丢：要么被 flush 掉，要么被 `setValue` 的新文档取代（载入路径
 * 由调用方自己持有真值，见 setValue 里的说明）。
 */
const INPUT_NOTIFY_DELAY_MS = 180;

/**
 * 空列表项的序列化形态（行首只有标记、没有内容）在 Markdown 里有唯一的解析歧义：
 * 空条目**不能打断段落**（CommonMark），前一行是段落文字时它会退化成惰性续行，
 * 而只由 `-` 组成的行又恰好是 setext 标题下划线——`- 甲\n  - ` 重新解析变成
 * `## 甲`（父行被吞成二级标题、空项消失）。「列表下唯一的空嵌套项」（回车 + Tab
 * 的正常打字流）和「段落后的空列表」（打字流：回车 + `- ` 后未输入）都会踩中。
 *
 * 本归一化在序列化出口为这类行补一个空行（空行关闭段落，空条目即可正常起列表，
 * 实测该形态往返逐字节稳定）：仅当**空标记行的缩进比上一非空行的列表标记更深**
 * （新起一层）或上一行不是列表行时触发；同缩进的后续空项（`- 乙` 之后的 `  - `）
 * 本来就解析正确，不动。幂等：补过空行后上一行是空行，规则不再命中。
 * 围栏代码块、`$$` 数学块与文首 frontmatter 内部一律跳过。
 */
export function normalizeAmbiguousEmptyListMarkers(value = '') {
    const source = String(value ?? '');
    // Fast path：没有「只由列表标记组成的行」就无从归一化，直接返回。
    // 逐行状态机（含围栏 / 数学块 / frontmatter 的跟踪）对绝大多数文章是纯白跑，
    // 而这一步在每次序列化出口都会执行——单条正则扫全文比 split + 逐行判断便宜得多。
    // 正则与 EMPTY_LIST_MARKER_RE 同宽（行内只有缩进 + 单个标记 + 可选空白）。
    if (!EMPTY_LIST_MARKER_LINE_ANYWHERE_RE.test(source)) return source;
    const lines = source.split('\n');
    let fenceMarker = null;
    let fenceLength = 0;
    let inMathBlock = false;
    // 文首 frontmatter：第 0 行的开栏 --- 不算闭栏，闭栏之后的行重置为
    // 「块边界」状态（frontmatter 是独立的块，其后的空标记行本就合法）。
    let inFrontmatter = source.startsWith('---\n');
    let frontmatterClosed = false;
    let previousMarkerIndent = -1;
    let previousBlank = true;
    const output = [];
    for (const line of lines) {
        if (inFrontmatter && !frontmatterClosed) {
            output.push(line);
            if (output.length > 1 && line.trim() === '---') {
                frontmatterClosed = true;
                previousMarkerIndent = -1;
                previousBlank = true;
            } else {
                previousMarkerIndent = -1;
                previousBlank = false;
            }
            continue;
        }
        if (!fenceMarker && !inMathBlock && /^\s*\$\$/.test(line)) {
            const dollarPairs = (line.match(/\$\$/g) || []).length;
            if (dollarPairs % 2 === 1) inMathBlock = true;
            output.push(line);
            previousMarkerIndent = -1;
            previousBlank = false;
            continue;
        }
        if (inMathBlock) {
            output.push(line);
            const dollarPairs = (line.match(/\$\$/g) || []).length;
            if (dollarPairs % 2 === 1) {
                inMathBlock = false;
                previousMarkerIndent = -1;
                previousBlank = true;
            }
            continue;
        }
        const fence = line.match(FENCE_OPEN_RE);
        if (fenceMarker) {
            output.push(line);
            if (fence && fence[1][0] === fenceMarker && fence[1].length >= fenceLength
                && !line.trim().slice(fence[1].length).includes(fenceMarker)) {
                fenceMarker = null;
                previousMarkerIndent = -1;
                previousBlank = true;
            }
            continue;
        }
        if (fence) {
            fenceMarker = fence[1][0];
            fenceLength = fence[1].length;
            output.push(line);
            previousMarkerIndent = -1;
            previousBlank = false;
            continue;
        }
        const marker = line.match(EMPTY_LIST_MARKER_RE);
        if (marker && !previousBlank && marker[1].length > previousMarkerIndent) {
            output.push('');
        }
        const listed = line.match(LIST_MARKER_LINE_RE);
        previousMarkerIndent = listed ? listed[1].length : -1;
        previousBlank = !line.trim();
        output.push(line);
    }
    return output.join('\n');
}

const CALLOUT_ESCAPED_QUOTE_LINE_RE = /^([ \t]*>[ \t]*(?:>[ \t]*)*)\\\[!(NOTE|TIP|WARNING)\\\](?=[ \t]|$)/i;

/**
 * 取消 prosemirror-markdown 对引用块首行 `[!NOTE|TIP|WARNING]` 的反斜杠转义，
 * 让存储、源码模式与分享页保持标准 GFM Alert 原文（`> [!NOTE]`）。跳过
 * 文首 frontmatter 与围栏代码块内部，不损伤字面代码示例。
 */
export function unescapeCalloutMarkers(value = '') {
    const source = String(value ?? '');
    if (!source.includes('\\[!')) return source;
    const lines = source.split('\n');
    let fenceChar = null;
    let fenceLen = 0;
    let inFrontmatter = source.startsWith('---\n');
    let frontmatterClosed = false;
    const output = [];
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (inFrontmatter && !frontmatterClosed) {
            output.push(line);
            if (i > 0 && line.trim() === '---') frontmatterClosed = true;
            continue;
        }
        const fenceMatch = line.match(/^[ \t]*(`{3,}|~{3,})/);
        if (fenceMatch) {
            const marker = fenceMatch[1];
            if (!fenceChar) {
                fenceChar = marker[0];
                fenceLen = marker.length;
            } else if (marker[0] === fenceChar && marker.length >= fenceLen && line.trim() === fenceChar.repeat(marker.length)) {
                fenceChar = null;
                fenceLen = 0;
            }
            output.push(line);
            continue;
        }
        if (fenceChar) {
            output.push(line);
            continue;
        }
        output.push(line.replace(CALLOUT_ESCAPED_QUOTE_LINE_RE, '$1[!$2]'));
    }
    return output.join('\n');
}

export class HybridMarkdownEditor {
    /**
     * `performanceMonitor` 由 app.js 传入（`?debugPerformance=1` 时启用）。它只在
     * 开关打开时生效，关闭时 measure/count 直接透传、不读时钟——所以这里不需要
     * 再判 enabled 分支。
     */
    constructor(container, { input, performanceMonitor = null, onCaretChange = null, onHistoryChange = null } = {}) {
        if (!globalThis.DumbPadTiptap) {
            throw new Error('Tiptap failed to load.');
        }

        this.container = container;
        this.container.classList.add('typora-editor-shell', 'vditor');
        this.onInput = input || (() => {});
        this.onCaretChange = typeof onCaretChange === 'function' ? onCaretChange : (() => {});
        this.onHistoryChange = typeof onHistoryChange === 'function' ? onHistoryChange : (() => {});
        this._lastHistoryKey = '';
        this._historyPlugin = null;
        this._historyUndoBaseline = 0;
        this._historyRedoBaseline = 0;
        this._sourceUndoCount = 0;
        this._sourceRedoCount = 0;
        this._inSourceHistoryCommand = false;
        this.performanceMonitor = performanceMonitor;
        this.listeners = new Map();
        this.isReadingMode = false;
        this.headingLineBySlug = new Map();
        this.headingIds = [];
        this._headingAnchorQueued = false;
        this._lastValue = '';
        this._serializedDoc = null;
        this._serializedValue = '';
        this._parsedDocuments = new Map();
        this._parsedDocumentSize = 0;
        this.ready = false;
        this.sourceMode = false;
        this.assetMaxFileBytes = null;
        this.assetApi = null;
        this.isComposing = false;
        this.fileCommand = createFileCommandController(this);
        this._inputNotifyTimer = null;
        // 最近一次「用户真的放过光标」的位置（见 trackCaretWhileFocused）。
        this._trackedCaret = null;
        this._suppressCaretCallback = false;
        this._activeScrollRestore = null;
        this._scrollRestoreGen = 0;
        this._pendingHydration = null;
        this._hydrationInputGuardsCleanup = null;
        this._hasRealLayout = typeof document !== 'undefined' && typeof document.createRange?.().getClientRects === 'function';

        this.readyPromise = new Promise((resolve) => { this._resolveReady = resolve; });

        // 滚动层：旧编辑器的 DOM 形状是 #hybrid-editor > .vditor-wysiwyg(滚动) >
        // pre.vditor-reset(内容)。styles/ios-theme 的滚动与高度规则全部挂在
        // .vditor-wysiwyg 上，缺了这层页面会无法滚动。
        this.scroller = document.createElement('div');
        this.scroller.className = 'vditor-wysiwyg';
        container.appendChild(this.scroller);

        this.editor = new Editor({
            element: this.scroller,
            editorProps: {
                // 复用旧 vditor 的全部内容区样式（styles.css 117 条规则），
                // 保证切换内核后视觉零变化；reading-content 供阅读进度条精确绑定正文。
                attributes: { class: 'tiptap ProseMirror vditor-reset reading-content' },
                // 自定义 NodeView 不在此处挂载：Tiptap v3 的 createView 只认
                // 扩展 addNodeView（见 tiptap-extensions.js 的
                // DumbPadCodeBlock / DumbPadTaskItem）。
                // /file 命令的 Enter 拦截走 directProps：优先级高于
                // SoftEnterShortcut 等插件键位，/file 不会被软换行吃掉。
                handleKeyDown: (view, event) => Boolean(this.fileCommand?.handleKeyDown(view, event)),
            },
            extensions: [
                // AnnotationMark 排在最前，且 priority 高于 Link（见 tiptap-extensions.js）：
                // PM 的 mark 渲染按 schema rank 排序取共同前缀开闭元素，annotation rank
                // 必须小于 code / link，跨行内代码与跨链接的批注才渲染成一个连续的
                // has-annotation span（否则被切成三段、三个徽标）。
                AnnotationMark,
                SoftEnterShortcut,
                QuoteBackspaceShortcut,
                TaskListInputShortcut,
                Markdown.configure({
                    html: true,
                    linkify: false,
                    breaks: true,
                    transformPastedText: true,
                    transformCopiedText: true,
                }),
                // 粘贴的 --- 头与 setValue 走同一条解析（frontmatter → 代码块），
                // 否则首个 --- 变 <hr>、第二个被 setext 吃掉，落库即损坏。
                DumbPadFrontmatterParseRule,
                StarterKit.configure({
                    hardBreak: false,
                    heading: false,
                    // 代码块交给官方 CodeBlockLowlight（PM Decoration 高亮）
                    codeBlock: false,
                    // 下划线交给 DumbPadUnderline：上游 parseHTML 用 value.includes('underline')
                    // 判定 style 规则，会把批注的 `text-decoration:underline wavy #e74c3c` 和划线
                    // 的 `underline blue` 也算成下划线，于是刷新后多出一条直线下划线，并且 `<u>`
                    // 被写回正文。这里关掉原版，只替换解析判定。
                    underline: false,
                    // 关掉 Link 的 openOnClick 与内置 linkifyjs autolink（后者会把邮箱和
                    // 无协议文件名误识别为链接，又会漏掉 `(https://..., https://...)` 形态）。
                    // 裸 HTTP(S) 链接的载入期/编辑期识别统一交给 DumbPadAutoLink。
                    link: {
                        openOnClick: false,
                        autolink: false,
                        shouldAutoLink: (url) => isStrictHttpUrl(url),
                    },
                }),
                DrawMark,
                // 下划线 mark 的解析判定由 DumbPadUnderline 收窄（tiptap-extensions.js）
                DumbPadUnderline,
                MdHighlight,
                MdSoftBreak,
                // 软换行后的「视觉行首」输入块标记（# - 1. >）就地拆块，见 tiptap-extensions.js
                SoftBreakBlockRules,
                // 手打的 ``` 围栏在收尾反引号落下时转正为代码块，见 tiptap-extensions.js
                CodeFenceInputShortcut,
                // 分隔线当场成型：软换行后的视觉行首打 `---` 立刻拆块成线。官方规则只锚 PM
                // 块首，这一档在屏幕上一直是字面文本，而重新解析会被 setext 当成标题下划线
                // （静默改内容），见 tiptap-extensions.js
                DividerInputShortcut,
                // 文章最开头打 --- 当场转正为 frontmatter 块（与粘贴 / setValue 同形态）
                FrontmatterLeadInputShortcut,
                DumbPadHeading,
                HeadingAnchor,
                HeadingAlignControl,
                // GFM Alert 提示块装饰（NOTE / TIP / WARNING，PM Decoration 渲染）
                CalloutDecorator,
                // 全局搜索跳转的词级 + 块级命中高亮（PM Decoration，见 tiptap-extensions.js）
                SearchHitHighlight,
                // 目录跳转的落点闪光（PM Decoration，见 tiptap-extensions.js）
                JumpTargetHighlight,
                // 旁路共维视觉装饰（AI/用户修改细虚线/标题微胶囊 + 关键点底纹，纯 Decoration 不改文档）
                CoauthorDecorations,
                TimeCommandShortcut,
                TimeMarkerNode,
                // 图片节点由 DumbPadImage 提供（关闭原生 draggable，换位走
                // 指针拖拽事务）；宽度/类名由 PM Decoration 应用。
                DumbPadImage,
                // 嵌入媒体（/file 上传的音视频，内联播放器节点，解析期把
                // dumbpad-video/audio 占位 img 升级成媒体节点）。
                DumbPadMedia,
                Table.configure({ resizable: false }),
                TableRow,
                TableHeader,
                TableCell,
                DumbPadTaskList,
                DumbPadTaskItem.configure({ nested: true }),
                // 待办三态：`- [~] ` 解析成进行中条目（data-doing），必须在
                // DumbPadTaskList 之后（updateDOM 按注册顺序跑，见 tiptap-extensions.js）
                DumbPadDoingTaskItem,
                // 空任务项（- [ ] ）解析补丁：必须在 DumbPadTaskList 之后、赶在
                // github-task-lists 之前补尾随空格，见 tiptap-extensions.js
                DumbPadEmptyTaskItemParseRule,
                // 空列表标记行（- 甲\n  - ）不再被 setext 吞掉父行，见 tiptap-extensions.js
                DumbPadEmptyListMarkerParseRule,
                // 混排列表撤 taskList 章（必须在 DumbPadTaskList 之后），见 tiptap-extensions.js
                DumbPadMixedTaskListGuard,
                // frontmatter 假代码块按 YAML 高亮，避免官方插件对未注册
                // 语言回退 highlightAuto 产生的随机着色。
                DumbPadCodeBlock.configure({
                    lowlight,
                }),
                TiptapSelectionMenu,
                TiptapImageInteractions,
                // 窄屏表格折卡：自然宽放不下时把每行折成一张卡（Decoration，
                // 不改 DOM），见 managers/tiptap-table-stack.js
                DumbPadTableStack,
                DumbPadTableControls,
                // 粘贴/拖入图片一律走资产上传（否则内核把 Base64 直接写进正文，
                // 且没有 dumbpad-width，渲染按原宽铺满纸面）。见 tiptap-image-paste.js
                TiptapImagePaste.configure({ getAdapter: () => this }),
                // 点图片/附件/媒体等装饰性节点不夺焦、不把旧光标滚进视野、
                // 移动端不弹键盘。见 tiptap-pointer-focus.js
                TiptapPointerFocusGuard,
                DumbPadArticleFileLink,
                DumbPadAutoLink,
                TiptapArticleUploadProgress,
                // 斜杠命令菜单（/time、/file，可经 registerSlashCommand 扩展）。
                // 必须排在扩展列表末尾：PM 的 handleKeyDown 按插件注册的逆序咨询，
                // 菜单要抢在 SoftEnterShortcut / TimeCommandShortcut 之前处理
                // Enter/↑↓/Escape；菜单关闭时全部放行，原语义不变。
                // 注意 directProps（/file 的 editorProps.handleKeyDown）永远先于
                // 一切插件：完整键入 "/file" + Enter 仍走旧路径（文本由选择后
                // 的 deletePendingCommand 删除），菜单主要服务补全与点击/触摸。
                TiptapSlashMenu.configure({ getContext: () => this }),
                // 空列表项退格 = 清除继承标记、原地留缩进空行（无 Tab 嵌套路径的
                // 退格半边，键入半边由官方输入规则在尾部空行上自然生效）。
                // 必须排在 TiptapSlashMenu 之后（handleKeyDown 逆序咨询），
                // 抢在 Tiptap listKeymap 的空项 lift 之前，见 tiptap-extensions.js。
                DumbPadListBlankLineBackspace,
                // 移动端 IME compositionend 与 DOM readDOMChange 后补跑一次内核输入规则，
                // 保证退格留缩进后打 `- ` / `1. ` / `[ ] ` 在 Android/iOS 上稳定转嵌套列表。
                DumbPadMobileInputRuleSettler,
                // 移动端 PWA 代码块回车 / 换行 / 粘贴 / DOM 拆分自愈守卫，见 tiptap-extensions.js。
                DumbPadCodeBlockInputGuard,
                // 列表项首段落上的 [ ] 就地转待办（内核规则此时会抬升到根，
                // 嵌套待办「渲染到最前面」的根因）。priority 101 先于内核
                // TaskItem 规则咨询，与 SoftBreakBlockRules 同套路，
                // 见 tiptap-extensions.js。
                DumbPadTaskItemInPlaceShortcut,
            ],
            content: '',
            autofocus: false,
        });

        // Tiptap 的 Code mark 排除其他装饰类 marks（excluded 默认含 bold/italic/
        // strike/underline/link/draw/mdHighlight/annotation），行内代码 chip 是
        // schema 层的「mark 禁区」——后果是「标记盖住行内代码」在 addMark 时被 PM
        // 直接丢弃：一条批注/一次画线于 code 边界断开，存储与渲染都变成两段（两个
        // 徽标、波浪线断开），刷新后 getMarkRange 只沿连续段展开，取消一次只去掉一段。
        // 批注/画线/高亮都是**内容层**语义（用户视角「一个操作 = 一个整体」），这里
        // 豁免它们不被 code 排除；代码 chip 自身样式不受影响——code mark 仍在文字上，
        // 只是被外层 span 包住（rank 由 priority 决定：annotation 1100 > draw 1090 >
        // mdHighlight 1080 > code）。bold/italic/link 等文字级语义保持被排除的默认。
        // 只动这一个数组，Code 的其他行为（渲染、序列化、输入规则）不变。
        //
        // 必须在构造函数中同步应用豁免（不能等 this.editor.on('create') 异步触发）：
        // app.js 会在 new HybridMarkdownEditor(...) 之后立刻同步调用 setValue(pendingEditorValue)
        // 载入草稿或首屏文章。若等 create 宏任务，首次 setValue 触发的 normalizeDecorationMarks()
        // 就会因为 codeType.excluded 仍未豁免而被 ProseMirror 静默丢弃 addMark，导致刷新后
        // 跨行内代码的批注/画线/高亮重新裂开成两段。
        this._exemptDecorationMarksFromCode();
        this._installFastMarkdownParser();

        this.editor.on('create', () => {
            this.ready = true;
            this._resolveReady();
            this._exemptDecorationMarksFromCode();
            // 若在 create 宏任务到来前已有内容载入，兜底收敛一次
            this.normalizeDecorationMarks();
            const dom = this.editor?.view?.dom;
            if (dom && !this._compositionListenersBound) {
                this._compositionListenersBound = true;
                dom.addEventListener('compositionstart', () => {
                    this.isComposing = true;
                });
                dom.addEventListener('compositionend', () => {
                    this.isComposing = false;
                    // composition 期间推迟了 Markdown 全量序列化，提交上屏后再安排一次合并上报。
                    if (this._pendingInputAfterComposition) {
                        this._pendingInputAfterComposition = false;
                        this.scheduleInputNotify();
                    }
                    // Step 4 hook: 若输入法组合期间有远端更新被延后，上屏后顺势应用。
                    if (typeof this._flushDeferredRemoteUpdate === 'function') {
                        setTimeout(() => this._flushDeferredRemoteUpdate(), 0);
                    }
                    this.scheduleMobileKeyboardCaretComfort({ reason: 'edit' });
                });
            }
            if (dom) {
                this.bindMobileKeyboardCaretComfort(dom);
                this._bindHydrationInputGuards(dom);
            }
            this.notifyHistoryStateChanged(true);
        });

        this.editor.on('update', ({ transaction }) => {
            // Tiptap v3 的 setEditable（阅读模式切换）也会 emit update，
            // 必须过滤掉未改变文档的事务，否则启动即上报空变更、
            // 触发脏笔记保存与 409 冲突（"内容已在其他设备更新"）。
            // dumbpadNormalize 是装饰 mark（批注/画线/高亮）的拆段连接事务：修复内容
            // 本身就是加载进来的内容，不能被当作用户编辑触发保存。
            if (!transaction || !transaction.docChanged || transaction.getMeta('dumbpadNormalize') || transaction.getMeta('dumbpadRemotePatch') || transaction.getMeta('dumbpadHydrateChunk')) return;
            this.scheduleInputNotify();
            const isPaste = Boolean(transaction.getMeta('paste'))
                || transaction.getMeta('uiEvent') === 'paste'
                || (Date.now() - (this._lastPasteEventAt || 0) < 350);
            const docGrowth = (transaction.doc?.content?.size || 0) - (transaction.before?.content?.size || 0);
            // Android 输入法剪贴板面板常走 InputConnection.commitText（不触发 DOM paste 事件），
            // 一次插入多字符时同样需要多拍回稳以等待剪贴板抽屉收起回标准键盘。
            const isBulkInsert = isPaste || docGrowth >= 12;
            const nearDocEnd = (this.editor.state.doc.content.size - this.editor.state.selection.from) <= 16;
            const alignEndVoid = isBulkInsert || nearDocEnd;
            this.scheduleMobileKeyboardCaretComfort({
                reason: isBulkInsert ? 'paste' : 'edit',
                alignEndVoid,
                settleMs: isBulkInsert ? [140, 320] : 0,
            });
        });

        this.editor.on('selectionUpdate', () => {
            this.trackCaretWhileFocused();
            if (!this._suppressCaretCallback) this.onCaretChange();
        });

        this.editor.on('transaction', ({ transaction }) => {
            if (typeof transaction?.meta?.isComposing === 'boolean') {
                this.isComposing = transaction.meta.isComposing;
            } else if (this.editor?.view) {
                this.isComposing = Boolean(this.editor.view.composing);
            }
            // /file 挂起位置的随事务重映射（上传期间用户继续编辑）。
            if (transaction?.docChanged) this.fileCommand?.handleTransaction(transaction);
            this.notifyHistoryStateChanged();
        });

        this.editor.on('destroy', () => {
            this.cancelScrollRestoreSettle();
            this.teardownMobileKeyboardCaretComfort();
        });
    }

    /* ---------------- 事件总线（与旧类同名契约） ---------------- */

    addEventListener(eventName, callback) {
        if (!this.listeners.has(eventName)) this.listeners.set(eventName, new Set());
        this.listeners.get(eventName).add(callback);
    }

    removeEventListener(eventName, callback) {
        this.listeners.get(eventName)?.delete(callback);
    }

    dispatch(eventName, detail) {
        this.listeners.get(eventName)?.forEach((callback) => callback(detail));
    }

    whenReady() {
        return this.readyPromise;
    }

    /* ---------------- 值读写 ---------------- */

    getValue() {
        if (this.sourceMode) {
            return this.getSourceTextarea()?.value ?? this._lastValue;
        }
        this.flushPendingHydration();
        // 同一份不可变文档只序列化一次：getValue 在一次输入事件里会被
        // 调用多次（上报、目录、保存、光标快照），PM 的 doc 是不可变对象，
        // 身份没变就说明 Markdown 不会变。任何事务都会换掉 doc 身份，
        // 因此缓存永远不会给出过期的值。
        const doc = this.editor.state.doc;
        if (this._serializedDoc === doc) return this._serializedValue;
        // 序列化前先取原文：measure 的返回值取决于通知模式（关闭时返回 true），
        // 不能把它当数据用——这里只借它计时，原文自己接。
        let serialized;
        const serialize = () => {
            serialized = this.editor.storage.markdown.getMarkdown();
            return serialized;
        };
        if (this.performanceMonitor?.enabled) {
            this.performanceMonitor.measure('serialize_wysiwyg', serialize);
            this.performanceMonitor.count('serialize_wysiwyg');
        } else {
            serialize();
        }
        // 空标记行归一化（见函数注释）与 Callout 方括号去转义共同组成唯一出口链，
        // 让「打字时 == 源码视图 == 刷新后 == 分享页」始终逐字等价。
        const value = unescapeCalloutMarkers(normalizeAmbiguousEmptyListMarkers(this.fenceToFrontmatter(serialized)));
        this._serializedDoc = doc;
        this._serializedValue = value;
        return value;
    }

    /**
     * YAML frontmatter 在文档内以 language=dumbpad-frontmatter 的代码块呈现
     * （与旧编辑器一致：WYSIWYG 可见可编辑，作为卡片内的代码块渲染），
     * 序列化时映射回 --- 包裹的原文形态。只处理文档最前方的块，
     * 字节级还原由 test/test_tiptap_roundtrip.js 固化。
     */
    frontmatterToFence(value) {
        const FRONTMATTER_LEAD_RE = /^---\n([\s\S]*?)\n---(?:\n|$)/;
        const match = String(value ?? '').match(FRONTMATTER_LEAD_RE);
        if (!match) return String(value ?? '');
        const inner = match[0].slice(4, match[0].length - 4);
        return '```dumbpad-frontmatter\n' + inner + '```\n' + String(value ?? '').slice(match[0].length);
    }

    fenceToFrontmatter(markdown) {
        const FENCE_RE = /^```dumbpad-frontmatter\n([\s\S]*?)\n?```(?:\n|$)/;
        const match = String(markdown ?? '').match(FENCE_RE);
        if (!match) return markdown;
        return '---\n' + match[1] + '\n---\n' + markdown.slice(match[0].length);
    }

    _bindHydrationInputGuards(dom) {
        if (!dom || this._hydrationInputGuardsCleanup) return;
        const onEditAttempt = () => {
            if (this._pendingHydration) {
                this.flushPendingHydration();
            }
        };
        const events = ['beforeinput', 'keydown', 'paste', 'drop'];
        for (const eventName of events) {
            dom.addEventListener(eventName, onEditAttempt, true);
        }
        this._hydrationInputGuardsCleanup = () => {
            for (const eventName of events) {
                dom.removeEventListener(eventName, onEditAttempt, true);
            }
        };
    }

    hasPendingHydration() {
        return Boolean(this._pendingHydration);
    }

    whenHydrated() {
        if (!this._pendingHydration) return Promise.resolve();
        return new Promise((resolve) => {
            this._pendingHydration.resolvers.push(resolve);
        });
    }

    _clearHydrationSchedule(hydration) {
        if (!hydration) return;
        if (hydration.rafId) {
            if (hydration.rafKind === 'raf') globalThis.cancelAnimationFrame?.(hydration.rafId);
            else clearTimeout(hydration.rafId);
            hydration.rafId = 0;
        }
        if (hydration.fallbackTimer) {
            clearTimeout(hydration.fallbackTimer);
            hydration.fallbackTimer = 0;
        }
    }

    _resolveHydrationWaiters(hydration) {
        const waiters = hydration?.resolvers;
        if (!waiters || !waiters.length) return;
        hydration.resolvers = [];
        for (let i = 0; i < waiters.length; i += 1) {
            try { waiters[i](); } catch (_err) {}
        }
    }

    cancelPendingHydration() {
        const hydration = this._pendingHydration;
        if (!hydration) return;
        this._pendingHydration = null;
        this._clearHydrationSchedule(hydration);
        try { hydration.spacerEl?.remove?.(); } catch (_err) {}
        this._resolveHydrationWaiters(hydration);
    }

    _finalizeCompletedHydration(hydration) {
        if (!hydration) return;
        this._clearHydrationSchedule(hydration);
        try { hydration.spacerEl?.remove?.(); } catch (_err) {}
        this._pendingHydration = null;
        if (this.editor && !this.editor.isDestroyed) {
            this._cacheParsedDocument(hydration.targetMarkdown, this.editor.state.doc);
            const depths = this._getHistoryDepths();
            this._historyUndoBaseline = depths ? depths.done : 0;
            this._historyRedoBaseline = depths ? depths.undone : 0;
            this._sourceUndoCount = 0;
            this._sourceRedoCount = 0;
            this.notifyHistoryStateChanged(true);
        }
        this._resolveHydrationWaiters(hydration);
    }

    _parseElementToNormalizedDoc(hostEl) {
        const DOMParserCtor = PM?.model?.DOMParser || globalThis.DumbPadTiptap?.PM?.model?.DOMParser;
        if (!DOMParserCtor || !this.editor?.schema) return null;
        let host = hostEl;
        if (typeof hostEl === 'string') {
            host = document.createElement('div');
            host.innerHTML = hostEl;
        }
        const rawDoc = DOMParserCtor.fromSchema(this.editor.schema).parse(host);
        return this._normalizeDecorationMarksOnDoc(rawDoc, this.editor.schema);
    }

    flushPendingHydration() {
        const hydration = this._pendingHydration;
        if (!hydration) return false;
        this._clearHydrationSchedule(hydration);
        const remainingCount = hydration.totalUnits - hydration.hydratedUnits;
        if (remainingCount > 0 && this.editor?.view && !this.editor.isDestroyed) {
            let remainingFrag = null;
            if (hydration.tokenStream) {
                const sliceEl = hydration.tokenStream.renderGroupSliceAsElement(hydration.hydratedUnits, hydration.totalUnits);
                const sliceDoc = this._parseElementToNormalizedDoc(sliceEl);
                remainingFrag = sliceDoc?.content || null;
            } else if (hydration.children) {
                const FragmentCtor = PM?.model?.Fragment || globalThis.DumbPadTiptap?.PM?.model?.Fragment;
                remainingFrag = FragmentCtor.from(hydration.children.slice(hydration.hydratedUnits));
            }
            if (remainingFrag) {
                const curState = this.editor.state;
                const prevSuppressCaret = this._suppressCaretCallback;
                this._suppressCaretCallback = true;
                try {
                    const tr = curState.tr
                        .replaceWith(hydration.hydratedEndPos, curState.doc.content.size, remainingFrag)
                        .setMeta('addToHistory', false)
                        .setMeta('preventUpdate', true)
                        .setMeta('dumbpadHydrateChunk', true);
                    this.editor.view.dispatch(tr);
                    hydration.hydratedUnits = hydration.totalUnits;
                    hydration.hydratedEndPos += remainingFrag.size;
                } finally {
                    this._suppressCaretCallback = prevSuppressCaret;
                }
            }
        }
        this._finalizeCompletedHydration(hydration);
        return true;
    }

    _armHydrationStallTimer(hydration) {
        if (!hydration) return;
        if (hydration.fallbackTimer) {
            clearTimeout(hydration.fallbackTimer);
        }
        hydration.fallbackTimer = setTimeout(() => {
            hydration.fallbackTimer = 0;
            if (this._pendingHydration === hydration) {
                this.flushPendingHydration();
            }
        }, 800);
    }

    _scheduleNextHydrationChunk(hydration) {
        if (!hydration || this._pendingHydration !== hydration) return;
        this._armHydrationStallTimer(hydration);
        const scheduleFn = typeof globalThis.requestAnimationFrame === 'function'
            ? (cb) => {
                hydration.rafKind = 'raf';
                return globalThis.requestAnimationFrame(cb);
            }
            : (cb) => {
                hydration.rafKind = 'timeout';
                return setTimeout(cb, 0);
            };
        hydration.rafId = scheduleFn(() => {
            hydration.rafId = 0;
            if (this._pendingHydration !== hydration) return;
            if (!this.editor?.view || this.editor.isDestroyed) {
                this.cancelPendingHydration();
                return;
            }
            const nextEnd = Math.min(hydration.totalUnits, hydration.hydratedUnits + hydration.chunkBlocks);
            let sliceFrag = null;
            if (nextEnd > hydration.hydratedUnits) {
                if (hydration.tokenStream) {
                    const sliceEl = hydration.tokenStream.renderGroupSliceAsElement(hydration.hydratedUnits, nextEnd);
                    const sliceDoc = this._parseElementToNormalizedDoc(sliceEl);
                    sliceFrag = sliceDoc?.content || null;
                } else if (hydration.children) {
                    const FragmentCtor = PM?.model?.Fragment || globalThis.DumbPadTiptap?.PM?.model?.Fragment;
                    const sliceNodes = hydration.children.slice(hydration.hydratedUnits, nextEnd);
                    if (sliceNodes.length > 0) sliceFrag = FragmentCtor.from(sliceNodes);
                }
            }
            if (sliceFrag) {
                const curState = this.editor.state;
                const prevSuppressCaret = this._suppressCaretCallback;
                this._suppressCaretCallback = true;
                try {
                    const tr = curState.tr
                        .replaceWith(hydration.hydratedEndPos, curState.doc.content.size, sliceFrag)
                        .setMeta('addToHistory', false)
                        .setMeta('preventUpdate', true)
                        .setMeta('dumbpadHydrateChunk', true);
                    this.editor.view.dispatch(tr);
                } finally {
                    this._suppressCaretCallback = prevSuppressCaret;
                }
                hydration.hydratedUnits = nextEnd;
                hydration.hydratedEndPos += sliceFrag.size;
            } else {
                hydration.hydratedUnits = hydration.totalUnits;
            }
            if (hydration.spacerEl) {
                const remaining = hydration.totalUnits - hydration.hydratedUnits;
                if (remaining > 0) {
                    hydration.spacerEl.style.height = `${remaining * 44}px`;
                } else {
                    hydration.spacerEl.remove();
                }
            }
            if (hydration.hydratedUnits >= hydration.totalUnits) {
                this._finalizeCompletedHydration(hydration);
            } else {
                this._scheduleNextHydrationChunk(hydration);
            }
        });
    }

    setValue(value, emit = true, options = {}) {
        this.cancelPendingHydration();
        this.cancelScrollRestoreSettle();
        this._exemptDecorationMarksFromCode();
        const nextValue = String(value ?? '');
        const previousValue = this._lastValue;
        this._lastValue = nextValue;
        this._deferredRemoteUpdate = null;
        // 载入会整篇替换文档，窗口里挂起的输入变更已经没有意义：它的值既被
        // 新文档取代，上报出去还会让上层把旧文章标脏。丢弃而不是 flush。
        // emit=true 时下面会主动上报一次（远端更新 = 恰好一次变更通知）。
        this.discardPendingInput();
        // 正文换了，上一条正文里记下的光标位置就没有意义了（PM 位置是文档内的
        // 绝对偏移，换文档后指向别处）。不清的话「在 A 文点了光标 → 切到 B 文 →
        // 切源码」会把 A 的位置映射进 B，跳到毫不相干的一段。内容相同则保留
        // （同一份正文里那个位置依然成立）。
        if (nextValue !== previousValue) this._trackedCaret = null;
        // 源码模式下 textarea 就是可见的编辑面：切文章（以及远端更新）时它必须
        // 跟着换。否则 textarea 里留着上一篇的原文，用户点一下切回渲染就会
        // `setValue(textarea.value)` 把**上一篇文章的正文**写进当前文章——
        // 实测「上上次切换的文章」正是这么来的，而且会顺带触发一次自动保存。
        if (this.sourceMode) {
            const sourceTextarea = this.getSourceTextarea();
            if (sourceTextarea) {
                sourceTextarea.value = nextValue;
                // 整体换正文（切文章 / 载入）：旧文档的滚动像素没有意义，别把视线
                // 钉在上一篇文章的位置上；切文落点由上层光标快照管理。
                this.autosizeSourceTextarea(sourceTextarea, { preserveScrollTop: false });
            }
        }
        const cached = this._parsedDocuments.get(nextValue);
        const chunkThreshold = Number(options?.chunkThreshold) > 0 ? Number(options.chunkThreshold) : 90;
        const canAutoChunk = this._hasRealLayout
            && !this.sourceMode
            && !emit
            && (typeof document === 'undefined' || !document.hidden);
        const canUseChunking = Boolean(
            this.editor?.view
            && (options?.forceChunked === true || (options?.forceChunked !== false && canAutoChunk))
        );
        const isNarrowViewport = typeof window !== 'undefined' && window.innerWidth > 0 && window.innerWidth <= 767;
        const defaultInitialBlocks = isNarrowViewport ? 14 : 35;
        const defaultChunkBlocks = isNarrowViewport ? 22 : 45;
        const initialCountOption = Math.max(1, Number(options?.initialChunkBlocks) || defaultInitialBlocks);
        const chunkBlocks = Math.max(1, Number(options?.chunkBlocks) || defaultChunkBlocks);

        let parsedDoc = cached?.doc || null;
        let tokenStream = null;
        if (!parsedDoc && canUseChunking) {
            const parser = this.editor?.storage?.markdown?.parser;
            if (parser) {
                this._exemptDecorationMarksFromCode();
                const streamOrHtml = parser.parse(this.frontmatterToFence(nextValue), {
                    asTokenStream: true,
                    asElement: true,
                });
                if (streamOrHtml && streamOrHtml.isTokenStream) {
                    if (streamOrHtml.groupCount > chunkThreshold) {
                        tokenStream = streamOrHtml;
                    } else {
                        parsedDoc = this._parseElementToNormalizedDoc(
                            streamOrHtml.renderGroupSliceAsElement(0, streamOrHtml.groupCount)
                        );
                    }
                } else {
                    parsedDoc = this._parseElementToNormalizedDoc(streamOrHtml);
                }
            }
        }
        if (!parsedDoc && !tokenStream) {
            parsedDoc = this._parseMarkdownDoc(nextValue);
        }

        const shouldChunk = Boolean(
            canUseChunking && (
                (tokenStream && tokenStream.groupCount > chunkThreshold)
                || (parsedDoc && parsedDoc.childCount > chunkThreshold)
            )
        );
        const headingIndex = ((parsedDoc || tokenStream) && this.editor?.view)
            ? buildMarkdownHeadingIndex(nextValue)
            : null;
        if (headingIndex) {
            this.headingLineBySlug = headingIndex.headingLineBySlug;
            this.headingIds = headingIndex.headingIds;
            this._lastHeadingAnchorIds = headingIndex.headingIds.join('\u0001');
        } else {
            this.headingLineBySlug = new Map();
            this.headingIds = [];
            this._lastHeadingAnchorIds = null;
        }
        const prevSuppressCaret = this._suppressCaretCallback;
        this._suppressCaretCallback = true;
        try {
            if (shouldChunk && tokenStream) {
                const initialCount = Math.min(tokenStream.groupCount, initialCountOption);
                const firstDoc = this._parseElementToNormalizedDoc(
                    tokenStream.renderGroupSliceAsElement(0, initialCount)
                );
                const firstFrag = firstDoc.content;
                const hydratedEndPos = firstFrag.size;
                const tr = this.editor.state.tr
                    .replaceWith(0, this.editor.state.doc.content.size, firstFrag)
                    .setMeta('addToHistory', false)
                    .setMeta('preventUpdate', true)
                    .setMeta('dumbpadHydrateChunk', true);
                tr.setMeta(headingAnchorPluginKey, headingIndex ? headingIndex.headingIds : []);
                const startSel = PM?.state?.Selection?.atStart?.(tr.doc);
                if (startSel) tr.setSelection(startSel);
                this.editor.view.dispatch(tr);

                if (initialCount < tokenStream.groupCount) {
                    let spacerEl = null;
                    if (this.scroller && typeof document !== 'undefined') {
                        spacerEl = document.createElement('div');
                        spacerEl.className = 'tiptap-hydrate-spacer';
                        spacerEl.setAttribute('aria-hidden', 'true');
                        spacerEl.style.height = `${(tokenStream.groupCount - initialCount) * 44}px`;
                        this.scroller.appendChild(spacerEl);
                    }
                    const hydration = {
                        fullDoc: null,
                        children: null,
                        tokenStream,
                        totalUnits: tokenStream.groupCount,
                        hydratedUnits: initialCount,
                        targetMarkdown: nextValue,
                        hydratedEndPos,
                        chunkBlocks,
                        rafId: 0,
                        rafKind: 'raf',
                        fallbackTimer: 0,
                        resolvers: [],
                        spacerEl,
                    };
                    this._pendingHydration = hydration;
                    this._scheduleNextHydrationChunk(hydration);
                } else {
                    this._cacheParsedDocument(nextValue, this.editor.state.doc);
                }
            } else if (shouldChunk && parsedDoc) {
                const FragmentCtor = PM?.model?.Fragment || globalThis.DumbPadTiptap?.PM?.model?.Fragment;
                const children = [];
                for (let i = 0; i < parsedDoc.childCount; i += 1) {
                    children.push(parsedDoc.child(i));
                }
                const initialCount = Math.min(children.length, initialCountOption);
                const firstNodes = children.slice(0, initialCount);
                const firstFrag = FragmentCtor.from(firstNodes);
                const hydratedEndPos = firstFrag.size;
                const tr = this.editor.state.tr
                    .replaceWith(0, this.editor.state.doc.content.size, firstFrag)
                    .setMeta('addToHistory', false)
                    .setMeta('preventUpdate', true)
                    .setMeta('dumbpadHydrateChunk', true);
                tr.setMeta(headingAnchorPluginKey, headingIndex ? headingIndex.headingIds : []);
                const startSel = PM?.state?.Selection?.atStart?.(tr.doc);
                if (startSel) tr.setSelection(startSel);
                this.editor.view.dispatch(tr);

                if (initialCount < children.length) {
                    let spacerEl = null;
                    if (this.scroller && typeof document !== 'undefined') {
                        spacerEl = document.createElement('div');
                        spacerEl.className = 'tiptap-hydrate-spacer';
                        spacerEl.setAttribute('aria-hidden', 'true');
                        spacerEl.style.height = `${(children.length - initialCount) * 44}px`;
                        this.scroller.appendChild(spacerEl);
                    }
                    const hydration = {
                        fullDoc: parsedDoc,
                        children,
                        tokenStream: null,
                        totalUnits: children.length,
                        hydratedUnits: initialCount,
                        targetMarkdown: nextValue,
                        hydratedEndPos,
                        chunkBlocks,
                        rafId: 0,
                        rafKind: 'raf',
                        fallbackTimer: 0,
                        resolvers: [],
                        spacerEl,
                    };
                    this._pendingHydration = hydration;
                    this._scheduleNextHydrationChunk(hydration);
                } else {
                    this._cacheParsedDocument(nextValue, this.editor.state.doc);
                }
            } else if (parsedDoc && this.editor?.view) {
                const tr = this.editor.state.tr
                    .replaceWith(0, this.editor.state.doc.content.size, parsedDoc.content)
                    .setMeta('addToHistory', false)
                    .setMeta('preventUpdate', true);
                if (headingIndex) tr.setMeta(headingAnchorPluginKey, headingIndex.headingIds);
                const startSel = PM?.state?.Selection?.atStart?.(tr.doc);
                if (startSel) tr.setSelection(startSel);
                this.editor.view.dispatch(tr);
                // PM documents are immutable. Reuse only the parsed content, never
                // an EditorState, so selection and undo still follow load semantics.
                this._cacheParsedDocument(nextValue, this.editor.state.doc);
            } else {
                this.editor.chain().setMeta('addToHistory', false)
                    .setContent(parsedDoc || this.frontmatterToFence(nextValue), { emitUpdate: false }).run();
                this.normalizeDecorationMarks();
                this._cacheParsedDocument(nextValue, this.editor.state.doc);
            }
        } finally {
            this._suppressCaretCallback = prevSuppressCaret;
        }
        if (emit) {
            this.notifyEditorValueChanged(this.getValue());
        } else {
            this._lastValue = nextValue;
        }
        const depths = this._getHistoryDepths();
        this._historyUndoBaseline = depths ? depths.done : 0;
        this._historyRedoBaseline = depths ? depths.undone : 0;
        this._sourceUndoCount = 0;
        this._sourceRedoCount = 0;
        this.notifyHistoryStateChanged(true);
    }

    _installFastMarkdownParser() {
        const mdParser = this.editor?.storage?.markdown?.parser;
        if (!mdParser || mdParser._dumbpadFastParseInstalled) return;
        const extensions = this.editor?.extensionManager?.extensions || [];
        const setupHooks = [];
        const updateDomHooks = [];
        for (let i = 0; i < extensions.length; i += 1) {
            const ext = extensions[i];
            const spec = getMarkdownSpec(ext);
            const ctx = { editor: this.editor, options: ext.options };
            if (typeof spec?.parse?.setup === 'function') {
                setupHooks.push({ fn: spec.parse.setup, ctx });
            }
            if (typeof spec?.parse?.updateDOM === 'function') {
                updateDomHooks.push({ fn: spec.parse.updateDOM, ctx });
            }
        }
        const blockTags = Object.values(this.editor.schema.nodes)
            .filter((node) => node.isBlock)
            .map((node) => node.spec.parseDOM?.map((spec) => spec.tag))
            .flat()
            .filter(Boolean)
            .join(',');

        let setupApplied = false;
        const ensureSetup = () => {
            if (setupApplied) return;
            setupApplied = true;
            for (let i = 0; i < setupHooks.length; i += 1) {
                const { fn, ctx } = setupHooks[i];
                fn.call(ctx, mdParser.md);
            }
        };

        const extractBlockFromParagraph = (el) => {
            const parent = el.parentElement;
            if (!parent || parent.tagName !== 'P') return;
            const prepend = parent.cloneNode(false);
            while (parent.firstChild && parent.firstChild !== el) {
                prepend.appendChild(parent.firstChild);
            }
            if (prepend.childNodes.length > 0) {
                parent.parentNode?.insertBefore(prepend, parent);
            }
            parent.parentNode?.insertBefore(el, parent);
            if (parent.childNodes.length === 0) {
                parent.remove();
            }
        };

        const stripLeadingNewlinesOutsidePre = (root) => {
            const stack = [root];
            while (stack.length > 0) {
                const cur = stack.pop();
                const children = cur.childNodes;
                for (let i = 0; i < children.length; i += 1) {
                    const child = children[i];
                    if (child.nodeType !== 1 || child.tagName === 'PRE') continue;
                    const next = child.nextSibling;
                    if (next && next.nodeType === 3) {
                        const text = next.nodeValue;
                        if (text && text.charCodeAt(0) === 10) {
                            next.nodeValue = text.slice(1);
                        }
                    }
                    if (child.firstElementChild) {
                        stack.push(child);
                    }
                }
            }
        };

        const htmlToNormalizedElement = (renderedHTML, { inline = false, rawContent = '' } = {}) => {
            const element = document.createElement('div');
            element.innerHTML = renderedHTML;
            for (let i = 0; i < updateDomHooks.length; i += 1) {
                const { fn, ctx } = updateDomHooks[i];
                fn.call(ctx, element);
            }
            if (blockTags) {
                const candidates = element.querySelectorAll(blockTags);
                for (let i = 0; i < candidates.length; i += 1) {
                    if (candidates[i].parentElement?.tagName === 'P') {
                        extractBlockFromParagraph(candidates[i]);
                    }
                }
            }
            stripLeadingNewlinesOutsidePre(element);
            if (inline && typeof mdParser.normalizeInline === 'function') {
                mdParser.normalizeInline(element, rawContent);
            }
            return element;
        };

        mdParser._dumbpadFastParseInstalled = true;
        mdParser.parse = (content, { inline, asElement, asTokenStream } = {}) => {
            if (typeof content !== 'string') return content;
            ensureSetup();
            if (asTokenStream && !inline) {
                const env = {};
                const tokens = mdParser.md.parse(content, env);
                const groups = [];
                let groupStart = 0;
                for (let i = 0; i < tokens.length; i += 1) {
                    const tok = tokens[i];
                    const isTopCloseOrSelf = tok.level === 0 && (tok.nesting === -1 || tok.nesting === 0);
                    const touchesHtmlBlock = tok.type === 'html_block' || tokens[i + 1]?.type === 'html_block';
                    if (isTopCloseOrSelf && !touchesHtmlBlock) {
                        groups.push([groupStart, i + 1]);
                        groupStart = i + 1;
                    }
                }
                if (groupStart < tokens.length) {
                    groups.push([groupStart, tokens.length]);
                }
                return {
                    isTokenStream: true,
                    groupCount: groups.length,
                    renderGroupSliceAsElement(fromGroup, toGroup) {
                        const sliceStart = groups[fromGroup]?.[0] ?? 0;
                        const sliceEnd = groups[Math.min(toGroup, groups.length) - 1]?.[1] ?? 0;
                        if (sliceEnd <= sliceStart) return document.createElement('div');
                        const sliceHtml = mdParser.md.renderer.render(
                            tokens.slice(sliceStart, sliceEnd),
                            mdParser.md.options,
                            env,
                        );
                        return htmlToNormalizedElement(sliceHtml);
                    },
                };
            }
            const renderedHTML = mdParser.md.render(content);
            const element = htmlToNormalizedElement(renderedHTML, { inline, rawContent: content });
            return asElement ? element : element.innerHTML;
        };
    }

    _exemptDecorationMarksFromCode() {
        const codeType = this.editor?.state?.schema?.marks?.code;
        const exemptNames = ['annotation', 'draw', 'mdHighlight'];
        if (codeType && Array.isArray(codeType.excluded)) {
            codeType.excluded = codeType.excluded.filter(
                type => !exemptNames.includes(type.name));
        }
    }

    _normalizeDecorationMarksOnDoc(doc, schema = this.editor?.state?.schema) {
        if (!doc || !schema) return doc;
        const { marks } = schema;
        const codeType = marks.code;
        if (!codeType) return doc;
        // Fast path：连接只发生在「gap 全是行内代码」的两段之间，文档里没有
        // 行内代码就不可能有可连对象，直接返回（长文冷载入省掉下面的逐段建
        // 数组 + 三组扫描）。注意不能用源码字符串预检：豁免之前落盘的旧拆段
        // 是裸 HTML（<code> 无反引号），code mark 只存在于解析后的文档里。
        let hasInlineCode = false;
        doc.descendants((node) => {
            if (node.type?.spec?.code) return false;
            if (node.isText && codeType.isInSet(node.marks)) {
                hasInlineCode = true;
                return false;
            }
            return !node.isAtom;
        });
        if (!hasInlineCode) return doc;
        // identity(node)：null = 该节点不属于这一组；字符串 = 属于，且用它区分「是不是同一条」
        const groups = [
            marks.annotation && {
                identity: (node) => {
                    const mark = marks.annotation.isInSet(node.marks);
                    return mark ? String(mark.attrs.note ?? '') : null;
                },
                restore: (key) => marks.annotation.create({ note: key }),
            },
            marks.draw && {
                identity: (node) => {
                    const mark = marks.draw.isInSet(node.marks);
                    if (!mark) return null;
                    return `${String(mark.attrs?.color || '')}|${String(mark.attrs?.lineStyle || '')}`;
                },
                restore: (key) => {
                    const [color, lineStyle] = String(key || '').split('|');
                    const attrs = {};
                    if (color) attrs.color = color;
                    if (lineStyle) attrs.lineStyle = lineStyle;
                    return marks.draw.create(attrs);
                },
            },
            marks.mdHighlight && {
                identity: (node) => {
                    const mark = marks.mdHighlight.isInSet(node.marks);
                    return mark ? String(mark.attrs?.color || '') : null;
                },
                restore: (key) => marks.mdHighlight.create(key ? { color: key } : {}),
            },
        ].filter(Boolean);
        if (!groups.length) return doc;
        const TransformCtor = PM?.transform?.Transform;
        if (!TransformCtor) return doc;
        const tr = new TransformCtor(doc);
        let changed = false;
        doc.descendants((block, blockPos) => {
            if (block.type?.spec?.code) return false;
            if (!block.isTextblock) return true;
            const children = [];
            let childPos = blockPos + 1;
            block.forEach(child => {
                children.push({ node: child, from: childPos });
                childPos += child.nodeSize;
            });
            for (const group of groups) {
                let i = 0;
                while (i < children.length) {
                    const key = group.identity(children[i].node);
                    if (key === null) { i += 1; continue; }
                    let j = i + 1;
                    while (j < children.length && group.identity(children[j].node) === key) j += 1;
                    // 从 j 向后找下一个同一条的段；gap 里只要有一个节点不带 code 就不连
                    let k = j, target = null, gapIsAllCode = true;
                    while (k < children.length) {
                        const nodeKey = group.identity(children[k].node);
                        if (nodeKey !== null) {
                            if (nodeKey === key) target = k;
                            break;
                        }
                        if (!codeType.isInSet(children[k].node.marks)) gapIsAllCode = false;
                        k += 1;
                    }
                    if (target !== null && gapIsAllCode) {
                        tr.addMark(children[j].from, children[target].from, group.restore(key));
                        changed = true;
                        i = target;
                    } else {
                        i = j;
                    }
                }
            }
            return false;
        });
        return changed ? tr.doc : doc;
    }

    // 存储层无法表达「标记覆盖行内代码」：序列化器的 open/close 包不住 code_inline
    // （markdown-it 的 code_inline 是原子 token），豁免之前落盘的历史内容因此固化成
    // 「标记-代码-标记」两段（批注还是两个徽标）。excluded 豁免（见 create 钩子）之后
    // 新操作不再被切开，这里把**已经存成拆段形态**的旧内容用 addMark 连回一个整体：
    // 渲染恢复单 span 单徽标、线连续，取消一次就清干净。
    //
    // 身份：批注用 note 区分不是同一条；画线 / 高亮没有属性，同类型即同一条。
    // 防误伤（比批注原先的「gap 无裸文本就连接」更紧）：**两段之间的 gap 必须每个
    // 节点都带 code mark** 才连接。加了豁免之后，行内代码是唯一还能把一次操作切成
    // 两段的来源；gap 里出现任何不带 code 的文字（裸文本、或用户刻意跳过的加粗 /
    // 链接）就说明那是两次独立操作，不许合并。gap 里出现同类型的另一条标记也立刻停。
    // 已知代价：同段内「先画 甲、再单独画 丙、中间恰好只有一段行内代码」这种极少见
    // 手会被当成一次操作合并（存储里没有操作身份，无从区分），已由回归钉住该判定。
    // 连接后的文档序列化就是一条（旧文章下次保存自然收敛），
    // normalize→serialize→parse 幂等（实测）。
    // 修复事务带 dumbpadNormalize meta：不进撤销历史、不触发保存。
    normalizeDecorationMarks() {
        const { state } = this.editor;
        const nextDoc = this._normalizeDecorationMarksOnDoc(state.doc, state.schema);
        if (!nextDoc || nextDoc === state.doc) return;
        const tr = state.tr
            .replaceWith(0, state.doc.content.size, nextDoc.content)
            .setMeta('dumbpadNormalize', true)
            .setMeta('addToHistory', false);
        this.editor.view.dispatch(tr);
    }

    _flushDeferredRemoteUpdate() {
        if (!this._deferredRemoteUpdate) return;
        if (this.isComposing || this.editor?.view?.composing) return;
        const pending = this._deferredRemoteUpdate;
        this._deferredRemoteUpdate = null;
        this.setValuePreservingCaret(pending.value, pending.emit);
    }

    /**
     * 计算单次连续文本替换区间，供源码模式与单一纯文本段落的局部更新复用。
     * @returns {{start: number, oldEnd: number, newEnd: number, replacement: string}}
     */
    _findSingleTextDiff(previous, next) {
        const a = String(previous ?? '');
        const b = String(next ?? '');
        let start = 0;
        while (start < a.length && start < b.length && a[start] === b[start]) {
            start += 1;
        }
        let oldEnd = a.length;
        let newEnd = b.length;
        while (oldEnd > start && newEnd > start && a[oldEnd - 1] === b[newEnd - 1]) {
            oldEnd -= 1;
            newEnd -= 1;
        }
        return { start, oldEnd, newEnd, replacement: b.slice(start, newEnd) };
    }

    _mapOffsetAcrossTextDiff(offset, { start, oldEnd, newEnd }) {
        if (offset <= start) return offset;
        if (offset >= oldEnd) return Math.max(start, offset + (newEnd - oldEnd));
        return Math.min(start + (offset - start), newEnd);
    }

    _cacheParsedDocument(markdown, doc) {
        const key = String(markdown ?? '');
        if (!doc) return;
        const existing = this._parsedDocuments.get(key);
        if (existing) {
            this._parsedDocuments.delete(key);
            this._parsedDocuments.set(key, existing);
            return;
        }
        const size = key.length + doc.nodeSize;
        if (size > 1000000) return;
        this._parsedDocuments.set(key, { doc, size });
        this._parsedDocumentSize += size;
        while (this._parsedDocuments.size > 8 || this._parsedDocumentSize > 1000000) {
            const oldest = this._parsedDocuments.keys().next().value;
            this._parsedDocumentSize -= this._parsedDocuments.get(oldest).size;
            this._parsedDocuments.delete(oldest);
        }
    }

    /**
     * 把 Markdown 解析成独立的 ProseMirror 文档节点，供无感增量对比复用（不触碰实时视图 DOM）。
     */
    _parseMarkdownDoc(markdown) {
        const nextValue = String(markdown ?? '');
        const cached = this._parsedDocuments.get(nextValue);
        if (cached?.doc) return cached.doc;
        const parser = this.editor?.storage?.markdown?.parser;
        const DOMParserCtor = PM?.model?.DOMParser || globalThis.DumbPadTiptap?.PM?.model?.DOMParser;
        if (!parser || !DOMParserCtor) return null;
        this._exemptDecorationMarksFromCode();
        const parsedResult = parser.parse(this.frontmatterToFence(nextValue), { asElement: true });
        let host = parsedResult;
        if (typeof parsedResult === 'string') {
            host = document.createElement('div');
            host.innerHTML = parsedResult;
        }
        const rawDoc = DOMParserCtor.fromSchema(this.editor.schema).parse(host);
        return this._normalizeDecorationMarksOnDoc(rawDoc, this.editor.schema);
    }

    /**
     * 远端更新（WS notes_update / 重连同步 / 自动合并）时保持用户焦点、选区、IME 组合与视线。
     *
     * 相比整篇 setContent()：
     * 1) 正在中文/IME 组合输入时延后到 compositionend 落盘，绝不打断候选词；
     * 2) 正文与现值一致时直接 no-op，不动 DOM 与选区；
     * 3) 仅对比并替换首尾公共块之外的最小变更区间，光标所在段落未被远端改动时 DOM 完全不重建，
     *    ProseMirror 的 tr.mapping 自动把单点光标与非空选区映射到正确新位置；
     * 4) 若远端改动在光标上方插删了块导致光标纵坐标漂移，按视口锚点补偿 scrollTop，视线零跳动。
     */
    setValuePreservingCaret(value, emit = true) {
        this.flushPendingHydration();
        const nextValue = String(value ?? '');
        if (!this.sourceMode && (this.isComposing || this.editor?.view?.composing)) {
            this._deferredRemoteUpdate = { value: nextValue, emit };
            return;
        }
        this._deferredRemoteUpdate = null;

        if (this.sourceMode) {
            const textarea = this.getSourceTextarea();
            if (!textarea) {
                this.setValue(nextValue, emit);
                return;
            }
            const currentText = textarea.value;
            if (currentText === nextValue) {
                this._lastValue = nextValue;
                if (emit) this.notifyEditorValueChanged(nextValue);
                return;
            }
            const focused = document.activeElement === textarea;
            const selStart = Number(textarea.selectionStart || 0);
            const selEnd = Number(textarea.selectionEnd || 0);
            const diff = this._findSingleTextDiff(currentText, nextValue);
            const scroller = this.getScrollContainer();
            const savedScrollTop = scroller ? scroller.scrollTop : null;
            this._lastValue = nextValue;
            this.discardPendingInput();
            textarea.value = nextValue;
            this.autosizeSourceTextarea(textarea, { preserveScrollTop: true });
            if (focused) {
                const max = nextValue.length;
                const mappedStart = Math.max(0, Math.min(this._mapOffsetAcrossTextDiff(selStart, diff), max));
                const mappedEnd = Math.max(0, Math.min(this._mapOffsetAcrossTextDiff(selEnd, diff), max));
                textarea.setSelectionRange(mappedStart, mappedEnd);
                if (mappedStart === mappedEnd) {
                    this._trackedCaret = { mode: 'source', offset: mappedStart };
                }
            }
            const cached = this._parsedDocuments.get(nextValue);
            this.editor.chain().setMeta('addToHistory', false)
                .setContent(cached?.doc || this.frontmatterToFence(nextValue), { emitUpdate: false }).run();
            if (!cached) this.normalizeDecorationMarks();
            this._cacheParsedDocument(nextValue, this.editor.state.doc);
            if (scroller && savedScrollTop !== null && scroller.scrollTop !== savedScrollTop) {
                scroller.scrollTop = savedScrollTop;
            }
            if (emit) this.notifyEditorValueChanged(nextValue);
            return;
        }

        const currentValue = this.getValue();
        if (currentValue === nextValue) {
            this._lastValue = nextValue;
            if (emit) this.notifyEditorValueChanged(nextValue);
            return;
        }

        const view = this.editor?.view;
        const TextSelection = globalThis.DumbPadTiptap?.PM?.state?.TextSelection;
        let nextDoc = null;
        try {
            nextDoc = this._parseMarkdownDoc(nextValue);
        } catch (_err) {
            nextDoc = null;
        }
        if (!view || !TextSelection || !nextDoc) {
            const focused = this.editor.isFocused;
            const snapshot = focused ? this.getInlineCaretSnapshot() : null;
            this.setValue(nextValue, emit);
            if (focused && snapshot !== null) {
                requestAnimationFrame(() => {
                    try { this.setCaretAtVisibleOffset(snapshot); } catch (_error) {}
                });
            }
            return;
        }

        const oldDoc = view.state.doc;
        if (oldDoc.eq(nextDoc)) {
            this._cacheParsedDocument(nextValue, oldDoc);
            this._lastValue = nextValue;
            if (emit) this.notifyEditorValueChanged(nextValue);
            return;
        }

        this._exemptDecorationMarksFromCode();
        this.discardPendingInput();
        this._lastValue = nextValue;

        const oldCount = oldDoc.childCount;
        const newCount = nextDoc.childCount;
        let prefixCount = 0;
        while (prefixCount < oldCount && prefixCount < newCount
            && oldDoc.child(prefixCount).eq(nextDoc.child(prefixCount))) {
            prefixCount += 1;
        }
        let suffixCount = 0;
        while (suffixCount < (oldCount - prefixCount) && suffixCount < (newCount - prefixCount)
            && oldDoc.child(oldCount - 1 - suffixCount).eq(nextDoc.child(newCount - 1 - suffixCount))) {
            suffixCount += 1;
        }

        let oldFrom = 0;
        for (let i = 0; i < prefixCount; i += 1) oldFrom += oldDoc.child(i).nodeSize;
        let oldTo = oldDoc.content.size;
        for (let i = 0; i < suffixCount; i += 1) oldTo -= oldDoc.child(oldCount - 1 - i).nodeSize;

        let newFrom = 0;
        for (let i = 0; i < prefixCount; i += 1) newFrom += nextDoc.child(i).nodeSize;
        let newTo = nextDoc.content.size;
        for (let i = 0; i < suffixCount; i += 1) newTo -= nextDoc.child(newCount - 1 - i).nodeSize;

        const focused = this.editor.isFocused;
        const oldSel = view.state.selection;
        const hasLayout = typeof view.coordsAtPos === 'function' && typeof document.createRange().getClientRects === 'function';
        let caretTopBefore = null;
        if (hasLayout && focused && oldTo <= oldSel.from) {
            try { caretTopBefore = view.coordsAtPos(oldSel.from).top; } catch (_err) {}
        }

        const tr = view.state.tr;
        tr.setMeta('addToHistory', false);
        tr.setMeta('dumbpadRemotePatch', true);

        const oldMidCount = oldCount - prefixCount - suffixCount;
        const newMidCount = newCount - prefixCount - suffixCount;
        const singleMatchingTextblock = oldMidCount === 1 && newMidCount === 1
            && oldDoc.child(prefixCount).isTextblock
            && nextDoc.child(prefixCount).isTextblock
            && oldDoc.child(prefixCount).hasMarkup(nextDoc.child(prefixCount).type, nextDoc.child(prefixCount).attrs);

        if (singleMatchingTextblock) {
            const oldBlock = oldDoc.child(prefixCount);
            const newBlock = nextDoc.child(prefixCount);
            const oldInlineOnlyText = oldBlock.content.childCount <= 1 && newBlock.content.childCount <= 1
                && (!oldBlock.firstChild || (oldBlock.firstChild.isText && oldBlock.firstChild.marks.length === 0))
                && (!newBlock.firstChild || (newBlock.firstChild.isText && newBlock.firstChild.marks.length === 0));
            if (oldInlineOnlyText) {
                const diff = this._findSingleTextDiff(oldBlock.textContent, newBlock.textContent);
                const contentBase = oldFrom + 1;
                tr.replaceWith(
                    contentBase + diff.start,
                    contentBase + diff.oldEnd,
                    diff.replacement ? this.editor.schema.text(diff.replacement) : []
                );
            } else {
                tr.replaceWith(oldFrom + 1, oldTo - 1, newBlock.content);
            }
        } else {
            tr.replaceWith(oldFrom, oldTo, nextDoc.slice(newFrom, newTo).content);
        }

        const mappedFrom = Math.max(0, Math.min(tr.mapping.map(oldSel.from, 1), tr.doc.content.size));
        const mappedTo = Math.max(0, Math.min(tr.mapping.map(oldSel.to, -1), tr.doc.content.size));
        try {
            if (mappedFrom === mappedTo) {
                tr.setSelection(TextSelection.near(tr.doc.resolve(mappedFrom), -1));
            } else {
                const $anchor = tr.doc.resolve(mappedFrom);
                const $head = tr.doc.resolve(mappedTo);
                if ($anchor.parent.inlineContent && $head.parent.inlineContent) {
                    tr.setSelection(TextSelection.create(tr.doc, mappedFrom, mappedTo));
                } else {
                    tr.setSelection(TextSelection.near($anchor, -1));
                }
            }
        } catch (_err) {
            tr.setSelection(TextSelection.near(tr.doc.resolve(mappedFrom), -1));
        }

        // 不调 scrollIntoView()：防止未聚焦或正在阅读上下文时视口突然跳转到光标处。
        view.dispatch(tr);
        this.normalizeDecorationMarks();
        this._cacheParsedDocument(nextValue, this.editor.state.doc);

        if (caretTopBefore !== null) {
            try {
                const caretTopAfter = view.coordsAtPos(view.state.selection.from).top;
                const drift = caretTopAfter - caretTopBefore;
                if (Math.abs(drift) > 1) {
                    const scroller = this.getScrollContainer();
                    if (scroller) scroller.scrollTop += drift;
                }
            } catch (_err) {}
        }

        if (focused && view.state.selection.empty) {
            this._trackedCaret = { mode: 'wysiwyg', pos: view.state.selection.from };
        }
        if (emit) this.notifyEditorValueChanged(this.getValue());
    }

    /* ---------------- 模式与焦点 ---------------- */

    setReadingMode(enabled) {
        this.isReadingMode = Boolean(enabled);
        this.editor.setEditable(!this.isReadingMode);
        this.container.classList.toggle('is-reading-mode', this.isReadingMode);
        // 可编辑状态变了但不会产事务：让 mermaid 的 NodeView 重新判定该显示源码还是图。
        this.notifyMermaidModeChange();
        this.notifyHistoryStateChanged(true);
    }

    focus({ preventScroll = true } = {}) {
        if (this.isReadingMode) return;
        if (this.sourceMode) {
            this.getSourceTextarea()?.focus({ preventScroll });
            return;
        }
        // 不走 Tiptap commands.focus()：它在移动端会调无 preventScroll 的原生 focus()
        // 并叠加 scrollIntoView()，把页面顶缘/光标怼飞（见 setCaretAtMarkdownOffset 注释）。
        const dom = this.editor?.view?.dom;
        if (dom && typeof dom.focus === 'function') {
            dom.removeAttribute?.('inputmode');
            dom.removeAttribute?.('virtualkeyboardpolicy');
            dom.focus({ preventScroll });
        } else {
            this.editor?.commands?.focus?.();
        }
    }

    editorHasFocus() {
        return this.editor.isFocused;
    }

    _getHistoryDepths() {
        const state = this.editor?.state;
        if (!state?.plugins) return null;
        if (!this._historyPlugin) {
            this._historyPlugin = state.plugins.find(
                (plugin) => typeof plugin?.key === 'string' && plugin.key.startsWith('history$')
            ) || null;
        }
        const historyState = this._historyPlugin?.getState?.(state);
        if (!historyState) return null;
        return {
            done: Number(historyState.done?.eventCount || 0),
            undone: Number(historyState.undone?.eventCount || 0),
        };
    }

    getHistoryState() {
        if (!this.editor || this.editor.isDestroyed || this.isReadingMode) {
            return { canUndo: false, canRedo: false };
        }
        if (this.sourceMode) {
            return {
                canUndo: this._sourceUndoCount > 0,
                canRedo: this._sourceRedoCount > 0,
            };
        }
        const depths = this._getHistoryDepths();
        if (depths) {
            if (depths.done < this._historyUndoBaseline) {
                this._historyUndoBaseline = depths.done;
            }
            if (depths.undone < this._historyRedoBaseline) {
                this._historyRedoBaseline = depths.undone;
            }
            return {
                canUndo: Boolean(this.editor.can?.().undo?.()) && depths.done > this._historyUndoBaseline,
                canRedo: Boolean(this.editor.can?.().redo?.()) && depths.undone > this._historyRedoBaseline,
            };
        }
        return {
            canUndo: Boolean(this.editor.can?.().undo?.()),
            canRedo: Boolean(this.editor.can?.().redo?.()),
        };
    }

    notifyHistoryStateChanged(force = false) {
        const state = this.getHistoryState();
        const key = `${state.canUndo ? 1 : 0}:${state.canRedo ? 1 : 0}`;
        if (!force && key === this._lastHistoryKey) return;
        this._lastHistoryKey = key;
        this.onHistoryChange(state);
        this.dispatch('historychange', state);
    }

    undo() {
        if (!this.editor || this.editor.isDestroyed || this.isReadingMode) return false;
        if (this.sourceMode) {
            const textarea = this.getSourceTextarea();
            if (!textarea || this._sourceUndoCount <= 0) return false;
            textarea.focus({ preventScroll: true });
            this._inSourceHistoryCommand = true;
            let ok = false;
            try {
                ok = typeof document.execCommand === 'function' ? Boolean(document.execCommand('undo')) : false;
            } finally {
                this._inSourceHistoryCommand = false;
            }
            if (ok) {
                this._sourceUndoCount = Math.max(0, this._sourceUndoCount - 1);
                this._sourceRedoCount += 1;
                this.notifyHistoryStateChanged(true);
            }
            return ok;
        }
        if (!this.getHistoryState().canUndo) return false;
        const view = this.editor.view;
        const keepKeyboard = isMobileKeyboardOpen(view);
        const wasFocused = Boolean(view?.hasFocus?.());
        const runUndo = () => Boolean(this.editor.commands?.undo?.());
        const ok = keepKeyboard ? runUndo() : preserveViewportScroll(view, runUndo);
        if (!keepKeyboard && !wasFocused && isTouchOrMobileViewport()) {
            releaseEditorFocus(view);
        } else if (keepKeyboard && ok) {
            this.scheduleMobileKeyboardCaretComfort({ reason: 'edit' });
        }
        this.notifyHistoryStateChanged(true);
        return ok;
    }

    redo() {
        if (!this.editor || this.editor.isDestroyed || this.isReadingMode) return false;
        if (this.sourceMode) {
            const textarea = this.getSourceTextarea();
            if (!textarea || this._sourceRedoCount <= 0) return false;
            textarea.focus({ preventScroll: true });
            this._inSourceHistoryCommand = true;
            let ok = false;
            try {
                ok = typeof document.execCommand === 'function' ? Boolean(document.execCommand('redo')) : false;
            } finally {
                this._inSourceHistoryCommand = false;
            }
            if (ok) {
                this._sourceRedoCount = Math.max(0, this._sourceRedoCount - 1);
                this._sourceUndoCount += 1;
                this.notifyHistoryStateChanged(true);
            }
            return ok;
        }
        if (!this.getHistoryState().canRedo) return false;
        const view = this.editor.view;
        const keepKeyboard = isMobileKeyboardOpen(view);
        const wasFocused = Boolean(view?.hasFocus?.());
        const runRedo = () => Boolean(this.editor.commands?.redo?.());
        const ok = keepKeyboard ? runRedo() : preserveViewportScroll(view, runRedo);
        if (!keepKeyboard && !wasFocused && isTouchOrMobileViewport()) {
            releaseEditorFocus(view);
        } else if (keepKeyboard && ok) {
            this.scheduleMobileKeyboardCaretComfort({ reason: 'edit' });
        }
        this.notifyHistoryStateChanged(true);
        return ok;
    }

    /* ---------------- 值变更通知 ---------------- */

    notifyEditorValueChanged(value) {
        // 显式上报（/file 插图、斜杠命令、载入 emit=true 等）已经带着当前值，
        // 挂起的合并窗口没有存在意义：取消它，保证「一次变更 = 一次上报」。
        if (this._inputNotifyTimer !== null) {
            clearTimeout(this._inputNotifyTimer);
            this._inputNotifyTimer = null;
        }
        this._lastValue = value;
        this.dispatch('input', { value });
        this.onInput(value);
    }

    /**
     * 输入变更上报的合并入口（见 INPUT_NOTIFY_DELAY_MS 的说明）。
     * 窗口内的连续事务只保留最后一个：序列化发生在定时器里，而不是每个
     * 按键的 update 回调里。`flushPendingInput()` 立刻结清并同步上报。
     */
    scheduleInputNotify() {
        if (this.isComposing || this.editor?.view?.composing) {
            this._pendingInputAfterComposition = true;
            return;
        }
        this._pendingInputAfterComposition = false;
        clearTimeout(this._inputNotifyTimer);
        this._inputNotifyTimer = setTimeout(() => {
            this._inputNotifyTimer = null;
            // 编辑器已被销毁（页面关闭、实例重建）：此时 storage.markdown 与
            // doc 都已不可读，再序列化只会抛错。挂起的变更随实例一起作废。
            if (!this.editor || this.editor.isDestroyed) return;
            if (this.isComposing || this.editor?.view?.composing) {
                this._pendingInputAfterComposition = true;
                return;
            }
            this.notifyEditorValueChanged(this.getValue());
        }, INPUT_NOTIFY_DELAY_MS);
    }

    /**
     * 立刻把挂起的输入变更结清（同步上报）。持久化、切文、隐藏页面、
     * 读取当前值之前都必须先调它——否则窗口内最后几次按键的值还没上报。
     * 返回是否有挂起的变更被结清。
     */
    flushPendingInput() {
        this.flushPendingHydration();
        if (this._inputNotifyTimer === null && !this._pendingInputAfterComposition) return false;
        if (this._inputNotifyTimer !== null) clearTimeout(this._inputNotifyTimer);
        this._inputNotifyTimer = null;
        this._pendingInputAfterComposition = false;
        this.notifyEditorValueChanged(this.getValue());
        return true;
    }

    /** 丢弃挂起的输入变更（载入新文档前用：新文档的真值由调用方持有）。 */
    discardPendingInput() {
        const hadPending = this._inputNotifyTimer !== null || Boolean(this._pendingInputAfterComposition);
        if (this._inputNotifyTimer !== null) {
            clearTimeout(this._inputNotifyTimer);
            this._inputNotifyTimer = null;
        }
        this._pendingInputAfterComposition = false;
        return hadPending;
    }

    /* ---------------- 光标偏移映射（可见文本偏移 ↔ ProseMirror 位置） ---------------- */

    /** 光标前累计可见文本长度（不含 markdown 语法字符），对应旧 visibleOffset。 */
    getInlineCaretSnapshot() {
        const { state } = this.editor;
        if (!state.selection.empty) return null;
        return this.countVisibleTextBefore(state.selection.from);
    }

    countVisibleTextBefore(pos) {
        const { doc } = this.editor.state;
        let length = 0;
        doc.descendants((node, nodePos) => {
            if (!node.isText) return true;
            const nodeStart = nodePos;
            const nodeEnd = nodePos + node.nodeSize;
            if (pos >= nodeEnd) {
                length += (node.text || '').length;
            } else if (pos > nodeStart) {
                length += pos - nodePos;
            }
            return false;
        });
        return length;
    }

    /** 可见文本偏移 → 最近的光标 ProseMirror 位置（越界时钳制）。 */
    mapVisibleOffsetToPos(target) {
        const { doc } = this.editor.state;
        let acc = 0;
        let mappedPos = null;
        doc.descendants((node, nodePos) => {
            if (mappedPos !== null) return false;
            if (!node.isText) return true;
            const nodeLength = (node.text || '').length;
            if (target <= acc + nodeLength) {
                mappedPos = nodePos + (target - acc);
            } else {
                acc += nodeLength;
            }
            return true;
        });
        if (mappedPos === null) {
            mappedPos = this.editor.state.doc.content.size;
        }
        return Math.max(0, Math.min(mappedPos, this.editor.state.doc.content.size));
    }

    setCaretAtVisibleOffset(target, { scrollIntoView = true } = {}) {
        const TextSelection = globalThis.DumbPadTiptap.PM.state.TextSelection;
        const { doc } = this.editor.state;
        const maxPos = doc.content.size;
        const pos = Math.max(0, Math.min(this.mapVisibleOffsetToPos(Math.max(0, Number(target) || 0)), maxPos));
        let selection;
        try {
            selection = TextSelection.create(doc, pos);
        } catch (_error) {
            selection = TextSelection.near(doc.resolve(pos), -1);
        }
        const tr = this.editor.state.tr.setSelection(selection);
        // jsdom 等无布局环境没有 Range.getClientRects，滚动定位直接跳过。
        const hasLayout = typeof document.createRange().getClientRects === 'function';
        this.editor.view.dispatch(scrollIntoView && hasLayout ? tr.scrollIntoView() : tr);
    }

    /* ---------------- 持久化光标（对应旧 getPersistentCaretSnapshot 契约） ---------------- */

    isRestoringScroll() {
        if (!this._activeScrollRestore) return false;
        if (Date.now() >= this._activeScrollRestore.expiresAt) {
            this.cancelScrollRestoreSettle();
            return false;
        }
        return true;
    }

    cancelScrollRestoreSettle() {
        this._scrollRestoreGen = (this._scrollRestoreGen || 0) + 1;
        const active = this._activeScrollRestore;
        if (!active) return;
        this._activeScrollRestore = null;
        if (active.rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(active.rafId);
        if (active.reflowRafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(active.reflowRafId);
        if (active.timer) clearTimeout(active.timer);
        if (active.observer) active.observer.disconnect();
        active.cleanupListeners?.();
    }

    resetScrollPosition() {
        this.cancelScrollRestoreSettle();
        if (this.getScrollContainer === HybridMarkdownEditor.prototype.getScrollContainer) {
            const wysiwyg = this.scroller || this.container?.querySelector?.('.vditor-wysiwyg');
            const pageScroller = typeof document !== 'undefined'
                ? (document.scrollingElement || document.documentElement)
                : null;
            if ((!wysiwyg || wysiwyg.scrollTop === 0) && (!pageScroller || pageScroller.scrollTop === 0)) {
                return;
            }
        }
        const scroller = this.getScrollContainer();
        if (scroller) scroller.scrollTop = 0;
    }

    syncTableStackUpToBlock(maxBlockIndex = 30) {
        this.editor?.view?.dom?.__dumbpadSyncTableStack?.(maxBlockIndex);
    }

    getPersistentCaretSnapshot() {
        const scroller = this.getScrollContainer();
        if (this.sourceMode) {
            const textarea = this.getSourceTextarea();
            if (!textarea) return null;
            const scrollTop = Math.max(0, Number(scroller?.scrollTop || 0));
            const maxScroll = Math.max(0, Number(scroller?.scrollHeight || 0) - Number(scroller?.clientHeight || 0));
            return {
                mode: 'source',
                offset: Number(textarea.selectionStart || 0),
                // 源码 textarea 不自己滚（高度由内容撑开），视线在真正承载滚动的
                // 容器上：桌面 .vditor-wysiwyg，移动端整页 document.scrollingElement。
                scrollTop,
                scrollRatio: maxScroll > 0 ? Math.max(0, Math.min(1, scrollTop / maxScroll)) : 0,
                atTop: scrollTop <= 2,
                atBottom: maxScroll > 4 && (maxScroll - scrollTop) <= 2,
            };
        }
        if (!this.editor || this.editor.isDestroyed) return null;
        // 阅读模式或存在非空选区时同样需要保留当前滚动偏移，否则 pagehide /
        // visibilitychange 写不进最新的 scrollTop: 0，下次刷新会被旧快照拉回文中间。
        const offset = this.countVisibleTextBefore(this.editor.state.selection.from);
        const root = this.container.querySelector('.tiptap');
        const anchored = captureScrollAnchor(root, scroller);
        return {
            mode: 'wysiwyg',
            offset,
            visibleOffset: offset,
            ...anchored,
        };
    }

    restorePersistentCaret(snapshot = {}) {
        if (!snapshot) return false;
        this.cancelScrollRestoreSettle();
        const restoreGen = this._scrollRestoreGen;
        if (!this.ready) {
            this.whenReady().then(() => {
                if (this._scrollRestoreGen !== restoreGen) return;
                this.restorePersistentCaret(snapshot);
            }).catch(() => {});
            return true;
        }
        if (this.hasPendingHydration() && (
            Number(snapshot.scrollTop) > 300
            || Number(snapshot.anchor?.blockIndex) >= 25
            || snapshot.hasFocus
            || Number(snapshot.selectionStart) > 0
        )) {
            this.flushPendingHydration();
        }
        const hasSavedScrollTop = snapshot.scrollTop !== null
            && snapshot.scrollTop !== undefined
            && snapshot.scrollTop !== ''
            && Number.isFinite(Number(snapshot.scrollTop));
        const targetScrollTop = hasSavedScrollTop ? Math.max(0, Number(snapshot.scrollTop)) : null;
        if (snapshot.mode === 'source' && this.sourceMode) {
            const textarea = this.getSourceTextarea();
            if (!textarea) return false;
            const offset = Math.max(0, Number(snapshot.offset) || 0);
            const apply = () => {
                if (this._scrollRestoreGen !== restoreGen) return;
                const max = textarea.value.length;
                textarea.setSelectionRange(Math.min(offset, max), Math.min(offset, max));
                // 与快照同一容器。旧实现写 textarea.scrollTop（textarea 不自滚，
                // 等于没恢复），切文/刷新后源码模式的阅读位置永远回到顶部。
                const scroller = this.getScrollContainer();
                if (scroller && targetScrollTop !== null) {
                    scroller.scrollTop = resolveAnchoredScrollTop(null, scroller, snapshot);
                }
            };
            requestAnimationFrame(apply);
            return true;
        }
        const offset = Math.max(0, Number(snapshot.visibleOffset ?? snapshot.offset) || 0);
        const root = this.container.querySelector('.tiptap');
        const shouldTrackScroll = hasSavedScrollTop || Boolean(snapshot.anchor);
        const scrollerImmediate = shouldTrackScroll ? this.getScrollContainer() : null;
        const maxImmediate = scrollerImmediate
            ? Math.max(0, Number(scrollerImmediate.scrollHeight || 0) - Number(scrollerImmediate.clientHeight || 0))
            : 0;
        let lastWrittenTop = null;
        if (scrollerImmediate && shouldTrackScroll && maxImmediate > 1) {
            const immediateTop = resolveAnchoredScrollTop(root, scrollerImmediate, snapshot);
            scrollerImmediate.scrollTop = immediateTop;
            lastWrittenTop = scrollerImmediate.scrollTop;
        }

        const wasExternallyScrolled = (scroller) => {
            if (!scroller || lastWrittenTop === null) return false;
            const cur = scroller.scrollTop;
            if (Math.abs(cur - lastWrittenTop) <= 2) return false;
            const maxS = Math.max(0, (scroller.scrollHeight || 0) - (scroller.clientHeight || 0));
            if (cur < lastWrittenTop && Math.abs(cur - maxS) <= 2) return false;
            return true;
        };

        const applyScrollNow = (abortIfMoved = false) => {
            if (this._scrollRestoreGen !== restoreGen || !shouldTrackScroll) return;
            const scroller = this.getScrollContainer();
            if (!scroller) return;
            if (abortIfMoved && wasExternallyScrolled(scroller)) {
                this.cancelScrollRestoreSettle();
                return;
            }
            const liveRoot = this.container.querySelector('.tiptap');
            const nextTop = resolveAnchoredScrollTop(liveRoot, scroller, snapshot);
            scroller.scrollTop = nextTop;
            lastWrittenTop = scroller.scrollTop;
        };

        let activeState = null;
        if (shouldTrackScroll) {
            const abortOnUserAction = () => {
                if (this._activeScrollRestore === activeState) this.cancelScrollRestoreSettle();
            };
            const handleScrollCheck = () => {
                if (this._activeScrollRestore !== activeState || lastWrittenTop === null) return;
                const scroller = this.getScrollContainer();
                if (wasExternallyScrolled(scroller)) {
                    this.cancelScrollRestoreSettle();
                }
            };
            const handleKeyAbort = (ev) => {
                if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(ev.key)) {
                    abortOnUserAction();
                }
            };
            const scrollerTarget = this.scroller || this.container;
            scrollerTarget?.addEventListener?.('wheel', abortOnUserAction, { passive: true });
            scrollerTarget?.addEventListener?.('touchstart', abortOnUserAction, { passive: true });
            scrollerTarget?.addEventListener?.('pointerdown', abortOnUserAction, { passive: true });
            scrollerTarget?.addEventListener?.('scroll', handleScrollCheck, { passive: true });
            window?.addEventListener?.('wheel', abortOnUserAction, { passive: true });
            window?.addEventListener?.('touchstart', abortOnUserAction, { passive: true });
            window?.addEventListener?.('scroll', handleScrollCheck, { passive: true });
            window?.addEventListener?.('keydown', handleKeyAbort, { passive: true });

            const onMediaLoad = () => {
                if (this._scrollRestoreGen !== restoreGen || !activeState) return;
                if (activeState.reflowRafId && typeof cancelAnimationFrame === 'function') {
                    cancelAnimationFrame(activeState.reflowRafId);
                }
                activeState.reflowRafId = requestAnimationFrame(() => applyScrollNow(true));
            };
            root?.addEventListener?.('load', onMediaLoad, true);

            const observer = typeof ResizeObserver === 'function' && root
                ? new ResizeObserver(() => {
                    if (this._scrollRestoreGen !== restoreGen || !activeState) return;
                    if (activeState.reflowRafId && typeof cancelAnimationFrame === 'function') {
                        cancelAnimationFrame(activeState.reflowRafId);
                    }
                    activeState.reflowRafId = requestAnimationFrame(() => applyScrollNow(true));
                })
                : null;
            observer?.observe(root);

            activeState = {
                expiresAt: Date.now() + 1400,
                rafId: null,
                reflowRafId: null,
                timer: setTimeout(() => {
                    if (this._activeScrollRestore === activeState) this.cancelScrollRestoreSettle();
                }, 1400),
                observer,
                cleanupListeners: () => {
                    scrollerTarget?.removeEventListener?.('wheel', abortOnUserAction);
                    scrollerTarget?.removeEventListener?.('touchstart', abortOnUserAction);
                    scrollerTarget?.removeEventListener?.('pointerdown', abortOnUserAction);
                    scrollerTarget?.removeEventListener?.('scroll', handleScrollCheck);
                    window?.removeEventListener?.('wheel', abortOnUserAction);
                    window?.removeEventListener?.('touchstart', abortOnUserAction);
                    window?.removeEventListener?.('scroll', handleScrollCheck);
                    window?.removeEventListener?.('keydown', handleKeyAbort);
                    root?.removeEventListener?.('load', onMediaLoad, true);
                },
            };
            this._activeScrollRestore = activeState;
        }

        const rafId = requestAnimationFrame(() => {
            if (this._scrollRestoreGen !== restoreGen) return;
            if (!this.isReadingMode && !this.sourceMode) {
                this._suppressCaretCallback = true;
                try {
                    // 已持有显式 scrollTop（含 0）时禁止 tr.scrollIntoView() 把视口拉向旧光标。
                    this.setCaretAtVisibleOffset(offset, { scrollIntoView: !hasSavedScrollTop });
                } catch (_error) {
                    // 光标恢复是尽力而为，绝不打断编辑。
                } finally {
                    this._suppressCaretCallback = false;
                }
            }
            applyScrollNow();
        });
        if (activeState) activeState.rafId = rafId;
        return true;
    }

    /* ---------------- 源码模式 ---------------- */

    getSourceTextarea() {
        return this.container.querySelector('.tiptap-source-textarea');
    }

    /**
     * 文档前缀 [0, pos) 的 Markdown 长度。
     *
     * 这是「渲染光标」与「源码 textarea 光标」之间唯一的公共坐标系——但**必须与
     * textarea 内容同一空间**：textarea 装的是 `getValue()` 出口（`fenceToFrontmatter`
     * + `normalizeAmbiguousEmptyListMarkers`）变换后的文本，而序列化器直接产物里
     * frontmatter 是 ```` ```dumbpad-frontmatter ```` 围栏形态、深缩进空列表标记不补行。
     * 原始前缀长度放到变换后的文本上用，有 frontmatter 的文章整体偏 +19 字符
     * （围栏头 `dumbpad-frontmatter` 19 字符，真机反馈「切换后光标跑到下一行」，
     * 探针实测恰好偏两行）。出口链对**顶层块边界**序列的单调性无影响：frontmatter
     * 是独立的块，边界切出的前缀要么完整含它（整体转换、长度 −19）要么完全不含
     * （不转）；补行变换只增不减。块内候选是线性扫（本就不依赖单调）。映射
     * 「不满射」的既有性质不变：落在语法标记/空行中间的偏移贴到最近文本位
     * （差 ≤1 字符），与整行漂移不是一个量级。
     *
     * 切片切进 frontmatter 块**内部**（光标点在 YAML 行里再切源码）不需要额外分支：
     * 内核序列化器对截断的代码块节点照样补齐闭合围栏（`CodeFenceInputShortcut`
     * 依赖的同一条「收尾补转」契约），所以「成对才转」的 `fenceToFrontmatter`
     * 对所有切片位置统一生效。曾按直觉加过「开栏即时转换」，反向验证证明它与
     * 简单出口链等价——别再叠回来。
     *
     * 返回 null 表示「这个位置切不出合法 Markdown」：把表格从中间切开时，序列化器
     * 会拿到残缺的 row/cell 结构并抛错（真测踩过，整篇切换直接崩）。调用方必须把
     * null 当「不可用位置」跳过，而不是当 0——否则单调性判断会被污染。
     */
    serializePrefixLength(pos) {
        const { doc } = this.editor.state;
        const clamped = Math.max(0, Math.min(Number(pos) || 0, doc.content.size));
        try {
            const rawPrefix = this.editor.storage.markdown.serializer
                .serialize(doc.slice(0, clamped, false).content);
            // 与 getValue() 逐字节同一条出口链：前缀空间 == textarea 空间。
            return unescapeCalloutMarkers(normalizeAmbiguousEmptyListMarkers(this.fenceToFrontmatter(rawPrefix))).length;
        } catch (_error) {
            return null;
        }
    }

    /**
     * 记录「用户真的放过光标」这件事：只在编辑器聚焦、且选区是单点时记。
     *
     * 焦点门槛仍然需要，只是必须放在**记录时**而不是读取时——刚打开文章、用户
     * 一个字没碰，PM 的 selection 也在 pos 1；不区分的话「只滚动没点正文」会被
     * 当成光标在开头，切过去反而把视线拽回顶部（要修的正是这个毛病）。
     */
    trackCaretWhileFocused() {
        if (!this.editor || this.editor.isDestroyed) return;
        if (this.sourceMode) return;   // 源码模式下 textarea 才是真相，见 trackSourceCaret
        if (!this.editor.isFocused) return;
        const { selection } = this.editor.state;
        if (!selection.empty) {
            this._trackedCaret = null;   // 整段选择：不猜，交给滚动比例
            return;
        }
        this._trackedCaret = { mode: 'wysiwyg', pos: selection.from };
    }

    /** 源码侧同理：textarea 有焦点且是单点光标时才记。 */
    trackSourceCaret(textarea) {
        if (!this.sourceMode || !textarea) return;
        if (document.activeElement !== textarea) return;
        if (Number(textarea.selectionEnd || 0) !== Number(textarea.selectionStart || 0)) {
            this._trackedCaret = null;
            return;
        }
        this._trackedCaret = { mode: 'source', offset: Number(textarea.selectionStart || 0) };
    }

    /**
     * 当前可信光标 → Markdown 偏移；没有可信光标时返回 null。
     *
     * 不能在这里现查焦点：悬浮按钮的 click 之前必然先让编辑器失焦，等到切换那一刻
     * `isFocused` 早就是 false 了（真机实测：光标明明在文中，判定却一直是「不可信」，
     * 于是永远退回按比例落位）。所以光标在**放置的当时**记录（见
     * trackCaretWhileFocused），这里只读最近一次记录。
     *
     * 记录只存位置不存偏移：selectionUpdate 在方向键/点击时都会来，长文里每次都
     * 整篇序列化（实测 7.8 万字约 67ms）会吃掉输入预算；偏移留到切换时再算一次。
     */
    getCaretMarkdownOffset() {
        const tracked = this._trackedCaret;
        if (!tracked) return null;
        if (tracked.mode === 'source') {
            const textarea = this.getSourceTextarea();
            if (!textarea || textarea.value.length === 0) return 0;
            return Math.min(tracked.offset, textarea.value.length);
        }
        if (!this.editor || this.editor.isDestroyed) return null;
        const maxPos = this.editor.state.doc.content.size;
        if (tracked.pos > maxPos) return null;
        return this.serializePrefixLength(Math.min(tracked.pos, maxPos));
    }

    /**
     * Markdown 偏移 → 光标 ProseMirror 位置。
     *
     * `serializePrefixLength` 随位置**单调不减但不满射**：`# `、`- ` 这类语法
     * 标记在任何 PM 位置都会产出，所以源码里落在标记中间的偏移没有精确对应位置
     * ——取「前缀长度 >= 目标的最小位置」，贴到该块文字开头（比跑到块尾或文档
     * 顶部都好）。返回值可能是块边界这类间隙位置，由 setCaretAtMarkdownOffset
     * 的 `TextSelection.near` 兜住。
     *
     * 块级二分（边界是完整块，前缀长度在边界序列上严格不减）+ 块内线性细化
     * （表内不单调，见函数内注释）。只在切换时跑一次，不在输入路径。
     */
    mapMarkdownOffsetToPos(target) {
        const { doc } = this.editor.state;
        const wanted = Math.max(0, Number(target) || 0);
        const boundaries = [];
        doc.forEach((node, offset) => boundaries.push(offset + node.nodeSize));
        if (boundaries.length === 0) return 1;
        const lastBoundary = boundaries[boundaries.length - 1];
        if (wanted >= this.serializePrefixLength(lastBoundary)) return lastBoundary;

        let low = 0;
        let high = boundaries.length - 1;
        while (low < high) {
            const middle = (low + high) >> 1;
            if (this.serializePrefixLength(boundaries[middle]) >= wanted) high = middle;
            else low = middle + 1;
        }
        const blockEnd = boundaries[low];
        const blockStart = low === 0 ? 0 : boundaries[low - 1];
        if (wanted <= this.serializePrefixLength(blockStart)) return blockStart + 1;

        // 块内细化：候选是文本节点边界（升序），线性扫到**第一个**前缀 >= 目标
        // 的位置（找到即停，绝大多数块只有几个文本节点）。
        // 这里刻意不用块内二分：表格内前缀长度**不是单调的**——GFM 序列化器按
        // 已包含的行列宽补 padding，切到某格可能比切到前一格更短，二分会停在
        // 错误候选上（写二分后 jsdom 往返测试实测 FAIL：pos 81/len 107 被映射
        // 回 pos 78）。块级二分安全：边界是完整块，后一边界一定包含更多内容。
        // ponytail: 表格内部目标 = O(单元格数) 次整篇序列化，百格长文切换可达
        //   秒级；需要提速时给「表内目标」单独走块首回退，或做增量前缀。
        const textNodes = [];
        doc.nodesBetween(blockStart, blockEnd, (node, pos) => {
            if (node.isText) textNodes.push({ from: pos, to: pos + node.nodeSize, size: node.nodeSize });
        });
        if (textNodes.length === 0) return blockStart + 1;
        for (const entry of textNodes) {
            const startLen = this.serializePrefixLength(entry.from);
            if (startLen !== null && startLen >= wanted) return entry.from;
            const endLen = this.serializePrefixLength(entry.to);
            if (endLen !== null && endLen >= wanted) {
                if (wanted < endLen && entry.size > 0) {
                    const firstCharEnd = this.serializePrefixLength(entry.from + 1);
                    const realStart = firstCharEnd !== null ? (firstCharEnd - 1) : startLen;
                    if (realStart !== null) {
                        if (wanted <= realStart) return entry.from;
                        const span = endLen - realStart;
                        if (span > 0) {
                            const innerOffset = span === entry.size
                                ? (wanted - realStart)
                                : Math.round(((wanted - realStart) * entry.size) / span);
                            return entry.from + Math.max(0, Math.min(entry.size, innerOffset));
                        }
                    }
                }
                return entry.to;
            }
        }
        return blockEnd;
    }

    /** 把光标放到 Markdown 偏移处（两个编辑面通用）。 */
    setCaretAtMarkdownOffset(offset, { scrollIntoView = true, focus = true } = {}) {
        const wanted = Math.max(0, Number(offset) || 0);
        if (this.sourceMode) {
            const textarea = this.getSourceTextarea();
            if (!textarea) return false;
            const position = Math.min(wanted, textarea.value.length);
            // 先聚焦再设选区：不聚焦的话切进源码还得用户再点一下才能打字。
            // preventScroll：focus 的默认滚动对准的是 textarea 元素盒（内容等高，
            // 比视口高一个量级），一次就能把视线拽飞；视线统一交给下面的
            // scrollTextareaSelectionIntoView（按光标带状落位）。
            if (focus) textarea.focus({ preventScroll: true });
            textarea.setSelectionRange(position, position);
            // 记录同步到本面：下一次切换要读的是这里，而不是上一条正文里的位置。
            this._trackedCaret = { mode: 'source', offset: position };
            // textarea 自身不滚（高度由内容撑开），所以用选区位置换算外层滚动。
            if (scrollIntoView) this.scrollTextareaSelectionIntoView(textarea);
            return true;
        }
        if (!this.editor || this.editor.isDestroyed) return false;
        const TextSelection = globalThis.DumbPadTiptap.PM.state.TextSelection;
        const { state } = this.editor;
        const maxPos = state.doc.content.size;
        const position = Math.max(0, Math.min(this.mapMarkdownOffsetToPos(wanted), maxPos));
        // near() 而不是 create()：映射的兜底返回值（块首 +1 / 块尾）可能落在
        // 表格行、列表条目这类**间隙位置**，create 会造出非法光标；near 带
        // 向前偏置贴到最近的合法文本位。
        let selection = TextSelection.near(state.doc.resolve(position), 1);
        if (!selection) selection = TextSelection.atStart(state.doc);
        const tr = state.tr.setSelection(selection);
        // 先聚焦再 dispatch：若先 dispatch 后 dom.focus()，updateState 时 !hasFocus() 会跳过
        // selectionToDOM，随后 focus 沿用失活前缓存的旧 DOM 选区且与 currentSelection 相等，
        // 导致视觉光标与 PM state.selection 错位（退格删错节点）。先以 preventScroll 聚焦
        // 再 dispatch，updateState 可同步把新选区刷到 DOM 且不触发浏览器默认滚动。
        if (focus) this.editor.view.dom.focus({ preventScroll: true });
        // 不调 PM 的 scrollIntoView（含编辑器聚焦的场合）：它的最小滚动会把光标
        // 怼到视口顶缘（移动端真机实测光标行贴到 y≈5），切换场景要的是「保住
        // 滚动比例已恢复的视线，光标只在出带时轻推」。jsdom 没有布局，
        // 带状滚动内部自行跳过。
        this.editor.view.dispatch(tr);
        this._trackedCaret = { mode: 'wysiwyg', pos: selection.from };
        if (scrollIntoView) this.scrollEditorCaretIntoView();
        return true;
    }

    /**
     * textarea 的光标不在「自己的滚动容器」里（组件把高度撑开、滚动交给外层），
     * 所以 setSelectionRange 不会自动滚动。这里用一个离屏镜像量出光标真实的
     * 纵向偏移，再把外层滚动容器挪过去。
     *
     * 不能按「字符数 ÷ 每行字符数」估算折行：textarea 是等宽拉丁字体，中文在其中
     * 占双倍宽度，估算会把行数算少一半，长段落里能偏出几百像素。镜像复制影响
     * 折行的那几个属性（字体/行高/宽度/内边距/white-space/word-break），
     * 浏览器给出的 offsetTop 就是真实值。
     */
    measureTextareaCaretTop(textarea, offset) {
        const before = textarea.value.slice(0, Math.max(0, offset));
        const computed = window.getComputedStyle(textarea);
        const mirror = document.createElement('div');
        const style = mirror.style;
        style.position = 'absolute';
        style.left = '-99999px';
        style.top = '0';
        style.visibility = 'hidden';
        style.pointerEvents = 'none';
        // 与 textarea 同一套盒模型：宽度取 content box，避免 padding 参与折行。
        style.boxSizing = 'content-box';
        style.width = `${textarea.clientWidth}px`;
        style.font = computed.font;
        style.lineHeight = computed.lineHeight;
        style.letterSpacing = computed.letterSpacing;
        style.whiteSpace = 'pre-wrap';
        style.wordBreak = computed.wordBreak || 'normal';
        style.overflowWrap = computed.overflowWrap || 'break-word';
        style.padding = '0';
        const marker = document.createElement('span');
        // 光标前的文本 + 一个零宽锚点；锚点的 offsetTop 就是光标所在行的行顶。
        mirror.textContent = before;
        marker.textContent = '\u200b';
        mirror.appendChild(marker);
        document.body.appendChild(mirror);
        let top = 0;
        try {
            top = marker.offsetTop;
        } finally {
            mirror.remove();
        }
        return top + (parseFloat(computed.paddingTop) || 0);
    }

    scrollTextareaSelectionIntoView(textarea) {
        const scroller = this.getScrollContainer();
        if (!scroller || !textarea) return;
        const caretTop = this.measureTextareaCaretTop(textarea, Number(textarea.selectionStart || 0));
        const textareaRect = textarea.getBoundingClientRect();
        // 视口顶缘在**文档坐标**里的位置：内滚容器（桌面）用它自己的 rect.top；
        // 整页滚动（移动端 ios-theme，滚动容器是 document.scrollingElement）时它的
        // rect.top 已经带上了 −scrollTop，再减一遍等于把 scrollTop 加错两次——量出来
        // 的光标文档位偏高 scrollTop 那么多，于是「光标明明在可见带内」也会误判成出带，
        // 一次归位把视线甩到文末（真机 Android PWA 的视线/光标不统一）。
        // 与渲染侧孪生函数 scrollEditorCaretIntoView 同一处理，别只改一边。
        const isPageScroll = scroller === document.scrollingElement || scroller === document.documentElement;
        const scrollerTop = isPageScroll ? 0 : scroller.getBoundingClientRect().top;
        const vv = isPageScroll ? window.visualViewport : null;
        const vvOffsetTop = (vv && Number.isFinite(vv.offsetTop)) ? vv.offsetTop : 0;
        const visibleHeight = (vv && vv.height > 0) ? vv.height : scroller.clientHeight;
        // 光标相对滚动内容顶部的偏移 = textarea 在内容里的偏移 + 光标在其内的高度。
        const caretDocumentTop = scroller.scrollTop + (textareaRect.top - scrollerTop) + caretTop;
        const viewTop = scroller.scrollTop + vvOffsetTop;
        const viewBottom = viewTop + visibleHeight;
        if (caretDocumentTop < viewTop + visibleHeight * 0.15) {
            scroller.scrollTop = Math.max(0, caretDocumentTop - vvOffsetTop - visibleHeight * 0.3);
        } else if (caretDocumentTop > viewBottom - visibleHeight * 0.15) {
            // 出带下侧落 40%（真机反馈：70% 时「视线没回到光标处，手动向下再滑
            // 一点才舒服」——键盘开合与深切换走的都是这一支，光标贴屏幕下缘太靠
            // 拇指热区，40% 略高于视觉中心。与渲染侧孪生函数同步改，别只改一边）
            scroller.scrollTop = Math.max(0, caretDocumentTop - vvOffsetTop - visibleHeight * 0.4);
        }
    }

    /**
     * 渲染侧光标带状滚动：与 scrollTextareaSelectionIntoView 同一套 15% 边带 /
     * 30%·40% 落位——光标已在舒适带内就不动视线，切换场景先由滚动比例把视线
     * 放回原处，这里只在光标被甩出带外时轻推。无布局环境（jsdom）直接跳过。
     */
    scrollEditorCaretIntoView() {
        if (!this.editor || this.editor.isDestroyed || !this.ready) return;
        const scroller = this.getScrollContainer();
        if (!scroller) return;
        let coords = null;
        try {
            coords = this.editor.view.coordsAtPos(this.editor.state.selection.from);
        } catch (_error) {
            return;
        }
        if (!coords || !Number.isFinite(coords.top)) return;
        const isPageScroll = scroller === document.scrollingElement || scroller === document.documentElement;
        const viewOriginTop = isPageScroll ? 0 : scroller.getBoundingClientRect().top;
        const vv = isPageScroll ? window.visualViewport : null;
        const vvOffsetTop = (vv && Number.isFinite(vv.offsetTop)) ? vv.offsetTop : 0;
        const visibleHeight = (vv && vv.height > 0) ? vv.height : scroller.clientHeight;
        const caretDocumentTop = scroller.scrollTop + (coords.top - viewOriginTop);
        const viewTop = scroller.scrollTop + vvOffsetTop;
        const viewBottom = viewTop + visibleHeight;
        if (caretDocumentTop < viewTop + visibleHeight * 0.15) {
            scroller.scrollTop = Math.max(0, caretDocumentTop - vvOffsetTop - visibleHeight * 0.3);
        } else if (caretDocumentTop > viewBottom - visibleHeight * 0.15) {
            // 出带下侧落 40%：与源码侧孪生函数同一常数，同步改。
            scroller.scrollTop = Math.max(0, caretDocumentTop - vvOffsetTop - visibleHeight * 0.4);
        }
    }

    /**
     * 移动端软键盘唤出期间的 Notion 式光标舒适区维护：
     * 1) 底部留出约 2~3 行呼吸区（~56-92px），避免当前输入行紧压键盘顶缘、光标水滴被裁切；
     * 2) 顶部避开固定顶栏，点击不同位置输入时若本就在舒适区内则零晃动，仅在过低/过高时轻推；
     * 3) 末尾粘贴或键盘/剪贴板面板高度变化若导致浏览器把卡片过度滚入底部灰区，拉回卡片底缘
     *    贴齐键盘上方并保持光标舒适距，消除末尾大片空白灰底。
     */
    bindMobileKeyboardCaretComfort(dom) {
        if (!dom || this._mobileCaretComfortBound) return;
        this._mobileCaretComfortBound = true;
        this._mobileCaretDom = dom;
        this._lastPasteEventAt = 0;
        this._lastUserTouchScrollAt = 0;
        this._mobileCaretComfortRaf = null;
        this._mobileCaretComfortTimers = [];
        this._mobileCaretComfortSeq = 0;
        this._mobileCaretTouchStart = null;
        this._mobileTapTrack = null;
        this._lastMobileKbOpen = false;
        this._lastMobileKbVisibleHeight = 0;

        this._onMobilePaste = () => {
            this._lastPasteEventAt = Date.now();
        };
        this._onMobileBeforeInput = (event) => {
            if (event?.inputType === 'insertFromPaste') {
                this._lastPasteEventAt = Date.now();
            }
        };
        this._onMobileTouchStart = (event) => {
            const touch = event.touches?.[0];
            this._mobileCaretTouchStart = touch ? { x: touch.clientX, y: touch.clientY } : null;
        };
        this._onMobileTouchMove = (event) => {
            if (!this._mobileCaretTouchStart) return;
            const touch = event.touches?.[0];
            if (!touch) return;
            if (Math.hypot(touch.clientX - this._mobileCaretTouchStart.x, touch.clientY - this._mobileCaretTouchStart.y) > 10) {
                this._lastUserTouchScrollAt = Date.now();
                this.cancelMobileKeyboardCaretComfort();
            }
        };
        this._onMobileTouchEnd = () => {
            this._mobileCaretTouchStart = null;
        };
        this._onMobileTapDown = (event) => {
            if (event.pointerType === 'mouse') {
                this._mobileTapTrack = null;
                return;
            }
            this._mobileTapTrack = {
                pointerId: event.pointerId ?? 0,
                x: Number(event.clientX || 0),
                y: Number(event.clientY || 0),
                moved: false,
            };
        };
        this._onMobileTapMove = (event) => {
            const track = this._mobileTapTrack;
            if (!track || track.pointerId !== (event.pointerId ?? 0)) return;
            if (Math.hypot(Number(event.clientX || 0) - track.x, Number(event.clientY || 0) - track.y) > 10) {
                track.moved = true;
            }
        };
        this._onMobileTapUp = (event) => {
            const track = this._mobileTapTrack;
            if (!track || track.pointerId !== (event.pointerId ?? 0)) return;
            this._mobileTapTrack = null;
            if (track.moved) return;
            const view = this.editor?.view;
            if (view && isMobileKeyboardOpen(view)) {
                this.scheduleMobileKeyboardCaretComfort({ reason: 'tap', alignEndVoid: false, settleMs: 120 });
            }
        };
        this._onMobileViewportResize = () => {
            const view = this.editor?.view;
            if (!view || !this.ready || this.isReadingMode || this.sourceMode) return;
            const kbOpen = isMobileKeyboardOpen(view);
            const vv = window.visualViewport;
            const nav = window.navigator || globalThis.navigator;
            const vkH = Number(nav?.virtualKeyboard?.boundingRect?.height || 0);
            const curH = vkH > 0
                ? Math.max(0, Number(window.innerHeight || 0) - vkH)
                : Number(vv?.height || window.innerHeight || 0);
            const openedNow = kbOpen && !this._lastMobileKbOpen;
            const heightChanged = kbOpen
                && this._lastMobileKbVisibleHeight > 0
                && Math.abs(curH - this._lastMobileKbVisibleHeight) >= 24;
            this._lastMobileKbOpen = kbOpen;
            this._lastMobileKbVisibleHeight = curH;
            if (openedNow || heightChanged) {
                this.scheduleMobileKeyboardCaretComfort({ reason: 'keyboard-open', alignEndVoid: true, settleMs: [180, 340] });
            }
        };

        dom.addEventListener('paste', this._onMobilePaste, true);
        dom.addEventListener('beforeinput', this._onMobileBeforeInput, true);
        dom.addEventListener('pointerdown', this._onMobileTapDown, true);
        dom.addEventListener('pointermove', this._onMobileTapMove, true);
        dom.addEventListener('pointerup', this._onMobileTapUp, true);
        document.addEventListener('touchstart', this._onMobileTouchStart, { passive: true });
        document.addEventListener('touchmove', this._onMobileTouchMove, { passive: true });
        document.addEventListener('touchend', this._onMobileTouchEnd, { passive: true });
        window.visualViewport?.addEventListener?.('resize', this._onMobileViewportResize);
        window.navigator?.virtualKeyboard?.addEventListener?.('geometrychange', this._onMobileViewportResize);
    }

    cancelMobileKeyboardCaretComfort() {
        this._mobileCaretComfortSeq = (this._mobileCaretComfortSeq || 0) + 1;
        if (this._mobileCaretComfortRaf !== null && this._mobileCaretComfortRaf !== undefined) {
            globalThis.cancelAnimationFrame?.(this._mobileCaretComfortRaf);
            this._mobileCaretComfortRaf = null;
        }
        if (Array.isArray(this._mobileCaretComfortTimers) && this._mobileCaretComfortTimers.length > 0) {
            for (const timerId of this._mobileCaretComfortTimers) {
                clearTimeout(timerId);
            }
            this._mobileCaretComfortTimers = [];
        }
    }

    teardownMobileKeyboardCaretComfort() {
        this.cancelMobileKeyboardCaretComfort();
        if (!this._mobileCaretComfortBound) return;
        this._mobileCaretComfortBound = false;
        const dom = this._mobileCaretDom;
        this._mobileCaretDom = null;
        if (dom) {
            dom.removeEventListener('paste', this._onMobilePaste, true);
            dom.removeEventListener('beforeinput', this._onMobileBeforeInput, true);
            dom.removeEventListener('pointerdown', this._onMobileTapDown, true);
            dom.removeEventListener('pointermove', this._onMobileTapMove, true);
            dom.removeEventListener('pointerup', this._onMobileTapUp, true);
        }
        document.removeEventListener('touchstart', this._onMobileTouchStart);
        document.removeEventListener('touchmove', this._onMobileTouchMove);
        document.removeEventListener('touchend', this._onMobileTouchEnd);
        window.visualViewport?.removeEventListener?.('resize', this._onMobileViewportResize);
        window.navigator?.virtualKeyboard?.removeEventListener?.('geometrychange', this._onMobileViewportResize);
    }

    scheduleMobileKeyboardCaretComfort({ reason = 'edit', alignEndVoid = false, settleMs = 0 } = {}) {
        if (!this.editor || this.editor.isDestroyed || !this.ready || this.isReadingMode || this.sourceMode) return;
        this.cancelMobileKeyboardCaretComfort();
        const seq = this._mobileCaretComfortSeq;
        this._mobileCaretComfortRaf = requestAnimationFrame(() => {
            if (seq !== this._mobileCaretComfortSeq) return;
            this._mobileCaretComfortRaf = null;
            this.ensureMobileKeyboardCaretComfort({ reason, alignEndVoid });
        });
        const delays = Array.isArray(settleMs) ? settleMs : (settleMs > 0 ? [settleMs] : []);
        this._mobileCaretComfortTimers = [];
        for (const delay of delays) {
            if (!(delay > 0)) continue;
            const timerId = setTimeout(() => {
                if (seq !== this._mobileCaretComfortSeq) return;
                this._mobileCaretComfortTimers = (this._mobileCaretComfortTimers || []).filter((id) => id !== timerId);
                this.ensureMobileKeyboardCaretComfort({ reason, alignEndVoid });
            }, delay);
            this._mobileCaretComfortTimers.push(timerId);
        }
    }

    /**
     * resizes-visual 下当 layout 滚动（scroller.scrollTop）已触底或触顶时，剩余滚程位于
     * visualViewport.offsetTop。用 1px 隐形探针调用 scrollIntoView({ block: 'nearest' })
     * 让浏览器原生平移 visualViewport，既不依赖多余底部灰区 padding，又能把末行光标抬离键盘。
     */
    panMobileVisualViewport(scroller, remainingDelta, { vvTop, vvHeight, winHeight, visibleTop, visibleBottom }) {
        if (!window.visualViewport || !document.body) return false;
        const maxVvOffset = Math.max(0, Math.round(winHeight - vvHeight));
        let targetDocY = null;
        if (remainingDelta > 0) {
            if (vvTop >= maxVvOffset - 1) return false;
            const scrollHeight = Number(scroller.scrollHeight || 0);
            if (scrollHeight <= 0) return false;
            const desiredDocY = Math.min(scrollHeight - 1, Math.round(scroller.scrollTop + visibleBottom + remainingDelta));
            if (desiredDocY <= scroller.scrollTop + visibleBottom + 1) return false;
            targetDocY = desiredDocY;
        } else if (remainingDelta < 0) {
            if (vvTop <= 1) return false;
            const targetLayoutY = Math.max(0, visibleTop + remainingDelta);
            targetDocY = Math.max(0, Math.round(scroller.scrollTop + targetLayoutY));
        } else {
            return false;
        }
        const probe = document.createElement('div');
        probe.setAttribute('aria-hidden', 'true');
        probe.style.cssText = `position:absolute;left:${Math.round(scroller.scrollLeft || 0)}px;top:${targetDocY}px;width:1px;height:1px;pointer-events:none;visibility:hidden;`;
        document.body.appendChild(probe);
        try {
            if (typeof probe.scrollIntoView !== 'function') return false;
            probe.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            return true;
        } catch (_error) {
            return false;
        } finally {
            probe.remove();
        }
    }

    ensureMobileKeyboardCaretComfort({ reason = 'edit', alignEndVoid = false } = {}) {
        if (!this.editor || this.editor.isDestroyed || !this.ready || this.isReadingMode || this.sourceMode) return false;
        const view = this.editor.view;
        if (!view || !view.hasFocus() || view.composing) return false;
        if (!this.editor.state.selection.empty) return false;
        const isMobile = Boolean(window.matchMedia?.('(max-width: 980px)')?.matches) || isTouchOrMobileViewport();
        if (!isMobile || !isMobileKeyboardOpen(view)) return false;
        if (Date.now() - (this._lastUserTouchScrollAt || 0) < 300) return false;

        const scroller = this.getScrollContainer();
        if (!scroller) return false;
        let coords = null;
        try {
            coords = view.coordsAtPos(this.editor.state.selection.from);
        } catch (_error) {
            return false;
        }
        if (!coords || !Number.isFinite(coords.top) || !Number.isFinite(coords.bottom)) return false;
        if (coords.top === 0 && coords.bottom === 0) return false;

        const vv = window.visualViewport;
        const nav = window.navigator || globalThis.navigator;
        const vkHeight = Number(nav?.virtualKeyboard?.boundingRect?.height || 0);
        const vvTop = Number(vv?.offsetTop || 0);
        const winHeight = Number(window.innerHeight || scroller.clientHeight || 0);
        const vvHeight = Number(vv?.height || winHeight || 0);
        const visibleTop = vvTop;
        const visibleBottom = vkHeight > 0
            ? Math.min(vvTop + vvHeight, Math.max(120, winHeight - vkHeight))
            : (vvTop + vvHeight);

        const header = document.querySelector('header');
        const headerRect = (header && header.offsetParent !== null) ? header.getBoundingClientRect() : null;
        const headerBottom = (headerRect && headerRect.height > 0 && headerRect.bottom > visibleTop)
            ? Math.min(headerRect.bottom, visibleTop + headerRect.height + 16)
            : 0;
        const safeTop = Math.max(visibleTop, headerBottom);
        const usableHeight = visibleBottom - safeTop;
        if (usableHeight < 96) return false;

        const isPlacement = reason === 'keyboard-open' || reason === 'tap';
        const bottomThreshold = Math.min(72, Math.max(48, Math.round(usableHeight * 0.16)));
        const targetBottom = isPlacement
            ? Math.min(92, Math.max(64, Math.round(usableHeight * 0.22)))
            : Math.min(76, Math.max(56, Math.round(usableHeight * 0.18)));
        const topThreshold = Math.min(44, Math.max(20, Math.round(usableHeight * 0.1)));
        const targetTop = Math.min(68, Math.max(36, Math.round(usableHeight * 0.16)));

        let delta = 0;
        if (coords.bottom > visibleBottom - bottomThreshold) {
            const desiredDown = coords.bottom - (visibleBottom - targetBottom);
            const maxDown = Math.max(0, coords.top - (safeTop + 12));
            delta = Math.min(desiredDown, maxDown);
        } else if (coords.top < safeTop + topThreshold) {
            delta = -((safeTop + targetTop) - coords.top);
        } else if (alignEndVoid && (scroller.scrollTop > 0 || vvTop > 0)) {
            const cardRect = view.dom.getBoundingClientRect();
            const voidBelowCard = visibleBottom - cardRect.bottom;
            const caretRoom = (visibleBottom - targetBottom) - coords.bottom;
            if (voidBelowCard > 20 && caretRoom > 8) {
                delta = -Math.min(voidBelowCard, caretRoom);
            }
        }

        if (Math.abs(delta) <= 2) return false;
        const prevScrollTop = scroller.scrollTop;
        const nextScrollTop = Math.max(0, Math.round(prevScrollTop + delta));
        if (Math.abs(nextScrollTop - prevScrollTop) > 1) {
            scroller.scrollTop = nextScrollTop;
        }
        const actualDelta = scroller.scrollTop - prevScrollTop;
        const remainingDelta = delta - actualDelta;
        let pannedVisualViewport = false;
        const isPageScroll = scroller === document.scrollingElement || scroller === document.documentElement;
        if (Math.abs(remainingDelta) > 4 && isPageScroll) {
            pannedVisualViewport = this.panMobileVisualViewport(scroller, remainingDelta, {
                vvTop,
                vvHeight,
                winHeight,
                visibleTop,
                visibleBottom,
            });
        }
        return Math.abs(actualDelta) > 1 || pannedVisualViewport;
    }

    /**
     * 源码 textarea 的高度由内容撑开（与渲染卡片一样交给外层滚动层滚动）。
     * 固定高度会让源码模式自己滚、渲染模式外层滚，两套几何：长文章下源码区
     * 停在屏幕上、内部出滚动条，切换时视线还会被重置到顶部。
     *
     * 「先归零再量」会让 textarea 在这一瞬塌到 CSS 的 min-height（约一屏），
     * 外层滚动容器的 scrollHeight 跟着塌、浏览器把 scrollTop 钳到 0；高度写回后
     * scrollTop 不会自动还原——这就是「在文章底部输入一个字，视线飞到文顶、
     * 光标却留在原处」。量高前后保住外层滚动位置，归零才只是量高手段、不泄漏
     * 到视线。所有调用点（input / resize / 切换 / 恢复循环）共用这一层保护。
     */
    autosizeSourceTextarea(textarea = this.getSourceTextarea(), { preserveScrollTop = true } = {}) {
        if (!textarea) return;
        if (this._sourceAutosizeRaf) {
            if (typeof cancelAnimationFrame === 'function') {
                cancelAnimationFrame(this._sourceAutosizeRaf);
            }
            this._sourceAutosizeRaf = null;
        }
        const length = textarea.value.length;
        const width = textarea.clientWidth;
        const prevLength = textarea._lastAutosizeLength ?? -1;
        const prevWidth = textarea._lastAutosizeWidth ?? -1;
        textarea._lastAutosizeLength = length;
        textarea._lastAutosizeWidth = width;
        // 增字直出快路径：文本没变短且容器宽度没变时不需要先 height:auto 塌陷重排，
        // 只有在确实溢出当前盒高时直接拉高到 scrollHeight，零闪烁、少一次同步回流。
        if (preserveScrollTop && length >= prevLength && width === prevWidth && textarea.style.height) {
            if (textarea.scrollHeight > textarea.clientHeight) {
                textarea.style.height = `${Math.max(1, textarea.scrollHeight)}px`;
            }
            return;
        }
        // 容器必须在归零**之前**取：塌陷后 .vditor-wysiwyg 的
        // scrollHeight - clientHeight 会 <= 1，getScrollContainer() 会误判成整页滚动。
        const scroller = preserveScrollTop ? this.getScrollContainer() : null;
        const savedScrollTop = scroller ? scroller.scrollTop : null;
        // 先归零再量：留着上一次的 height 时 scrollHeight 会被旧高度钳住。
        textarea.style.height = 'auto';
        const nextHeight = Math.max(1, textarea.scrollHeight);
        textarea.style.height = `${nextHeight}px`;
        if (scroller && savedScrollTop !== null && scroller.scrollTop !== savedScrollTop) {
            scroller.scrollTop = savedScrollTop;
        }
    }

    scheduleSourceTextareaAutosize(textarea = this.getSourceTextarea(), options = {}) {
        if (!textarea) return;
        if (typeof requestAnimationFrame !== 'function') {
            this.autosizeSourceTextarea(textarea, options);
            return;
        }
        if (this._sourceAutosizeRaf) return;
        this._sourceAutosizeRaf = requestAnimationFrame(() => {
            this._sourceAutosizeRaf = null;
            if (!this.sourceMode) return;
            this.autosizeSourceTextarea(textarea, options);
        });
    }

    /**
     * 视线位置在两个编辑面之间按**比例**传递（两边总高不同，像素值不可移植）。
     *
     * 必须走 getScrollContainer() 而不是死盯 this.scroller：桌面在
     * .vditor-wysiwyg 内滚，移动端（ios-theme）是整页滚——那时 .vditor-wysiwyg
     * 的 scrollHeight == clientHeight（max 0），只读它会让移动端每次切换都回到
     * 顶部（真机实测 page.scrollTop 23863 → 0）。
     */
    getScrollFraction() {
        const scroller = this.getScrollContainer();
        if (!scroller) return 0;
        const max = scroller.scrollHeight - scroller.clientHeight;
        if (max <= 0) return 0;
        return Math.max(0, Math.min(1, scroller.scrollTop / max));
    }

    applyScrollFraction(fraction) {
        const scroller = this.getScrollContainer();
        if (!scroller || !Number.isFinite(Number(fraction))) return;
        const max = scroller.scrollHeight - scroller.clientHeight;
        scroller.scrollTop = Math.max(0, Math.min(1, Number(fraction))) * max;
    }

    /**
     * 切换编辑面后把视线按比例放回原位。
     *
     * 不能只写一次：两个面的总高不同（源码是纯文本、渲染有代码块/图片/标题的
     * 额外高度），而且渲染侧的 NodeView 与图片是**异步撑高**的——一次 rAF 时
     * scrollHeight 还没稳定，算出来的落点会偏。
     *
     * 但逐帧重写 scrollTop 有个必须防住的副作用：用户在这几帧里自己滚了，就会被
     * 我们拽回去（真机踩过：滚到底后约 0.7s 弹回原位）。所以每一帧先核对
     * 「当前 scrollTop 是否还是我们上一次写下去的值」，只要对不上就说明有人
     * （用户）动了滚动，立刻放弃剩余帧。
     *
     * 循环的作废用世代号而不是 cancelAnimationFrame：再次切换时旧循环下一帧自己
     * 退出即可，少一个全局依赖（jsdom 测试环境普遍只补了 requestAnimationFrame）。
     */
    restoreScrollFraction(fraction, { frames = 10 } = {}) {
        const token = (this._scrollRestoreToken = (this._scrollRestoreToken || 0) + 1);
        let lastHeight = -1;
        let stable = 0;
        let remaining = frames;
        let hydrationWait = 90;
        let lastWritten = null;
        const step = () => {
            if (this._scrollRestoreToken !== token) return;
            if (!this.editor || this.editor.isDestroyed || !this.ready) return;
            const scroller = this.getScrollContainer();
            if (!scroller) return;
            // 用户在我们两次写之间自己滚了：让位，不再覆盖。
            if (lastWritten !== null && Math.abs(scroller.scrollTop - lastWritten) > 1) return;
            if (this.sourceMode) this.autosizeSourceTextarea();
            this.applyScrollFraction(fraction);
            lastWritten = scroller.scrollTop;
            const height = scroller.scrollHeight;
            if (this._pendingHydration && hydrationWait > 0) {
                hydrationWait -= 1;
                stable = 0;
                lastHeight = height;
                requestAnimationFrame(step);
                return;
            }
            stable = height === lastHeight ? stable + 1 : 0;
            lastHeight = height;
            remaining -= 1;
            if (stable >= 2 || remaining <= 0) return;
            requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
    }

    setSourceMode(enabled) {
        if (Boolean(enabled) === this.sourceMode) return;
        this.flushPendingHydration();
        // 进源码模式前先把挂起的输入结清：textarea 显示的必须是含最后几次
        // 按键的正文，否则用户在源码里会看到「少一截」的内容并把它存回去。
        // **必须在置 sourceMode 之前**——getValue 在源码模式下读的是 textarea
        // 或 _lastValue，反过来就结清不到最新文档。
        if (enabled) this.flushPendingInput();
        // 切换前的两个锚点：光标（Markdown 偏移，两个编辑面的公共坐标系）与
        // 视线比例。光标可信时以光标为准（它会把自己滚进视野），否则退回比例。
        const caretOffset = this.getCaretMarkdownOffset();
        const scrollFraction = this.getScrollFraction();
        this.sourceMode = Boolean(enabled);
        // 显隐由这一个类名决定（styles.css 的 .is-source-mode 规则，藏的是卡片
        // `.tiptap`，滚动层本身保持可见）。不要再写行内 display：渲染层
        // `.typora-editor-shell .vditor-wysiwyg` 带 `display: block !important`，
        // 行内样式对它必输，实测会导致源码模式「点了没反应」。
        this.container.classList.toggle('is-source-mode', this.sourceMode);
        let textarea = this.getSourceTextarea();
        if (this.sourceMode) {
            if (!textarea) {
                textarea = document.createElement('textarea');
                textarea.className = 'tiptap-source-textarea';
                textarea.setAttribute('aria-label', 'Markdown source');
                // 挂进滚动层，和卡片 `.tiptap` 同级：同一套百分比基准、同一个
                // 滚动容器，切换时 scrollTop 才有意义（挂在 shell 上会各滚各的）。
                this.scroller.appendChild(textarea);
                textarea.addEventListener('input', () => {
                    this.notifyEditorValueChanged(textarea.value);
                    this.scheduleSourceTextareaAutosize(textarea);
                    this.trackSourceCaret(textarea);
                    if (!this._inSourceHistoryCommand) {
                        this._sourceUndoCount += 1;
                        this._sourceRedoCount = 0;
                        this.notifyHistoryStateChanged();
                    }
                });
                // 光标移动不产生 input：键盘、鼠标点选、程序化选区都要单独跟。
                ['keyup', 'click', 'select', 'focus'].forEach(eventName => {
                    textarea.addEventListener(eventName, () => this.trackSourceCaret(textarea));
                });
                // 源码模式下的 /file 命令（与旧 handleSourceFileCommand 对齐）。
                textarea.addEventListener('keydown', (event) => {
                    this.fileCommand?.handleSourceKeydown(event);
                });
                // 换宽会改折行数 → 内容高度变；不重新量的话底部会被裁掉一截。
                this._sourceResizeHandler = () => {
                    if (!this.sourceMode) return;
                    this.scheduleSourceTextareaAutosize();
                };
                window.addEventListener('resize', this._sourceResizeHandler);
                // 键盘开/收（visualViewport resize）：浏览器对聚焦的「内容等高
                // textarea」做键盘滚动时对准的是元素盒——元素顶就是文档顶，真机
                // 表现为「源码模式关键盘，视线飞到最上面、光标留在原处」。等键盘
                // 动画与几何落定（300ms，与目录跳转的移动端等待同值）后按光标
                // 带状归位：光标本就在可见带内时是 no-op，只在视线被滚飞时纠正，
                // 光标与视线重新统一。textarea 失焦（键盘因点到别处而收）不抢：
                // 那次滚动的落点是用户自己选的。
                this._sourceViewportHandler = () => {
                    if (!this.sourceMode) return;
                    const focused = this.getSourceTextarea();
                    if (!focused || document.activeElement !== focused) return;
                    setTimeout(() => {
                        const current = this.getSourceTextarea();
                        if (!this.sourceMode || !current || document.activeElement !== current) return;
                        if (this.editor?.isDestroyed) return;
                        this.scrollTextareaSelectionIntoView(current);
                    }, 300);
                };
                window.visualViewport?.addEventListener('resize', this._sourceViewportHandler);
            }
            textarea.value = this._lastValue;
            this.autosizeSourceTextarea(textarea);
            this._sourceUndoCount = 0;
            this._sourceRedoCount = 0;
        } else if (textarea) {
            const nextValue = textarea.value;
            this.setValue(nextValue, false, { forceChunked: false });
        }
        this.restoreCaretAfterModeSwitch(caretOffset, scrollFraction);
        this.notifyHistoryStateChanged(true);
    }

    /**
     * 切换后把光标与视线放回原位。
     *
     * 光标恢复必须在**布局稳定之后**做：源码侧 textarea 的高度是异步撑开的、
     * 渲染侧代码块 NodeView 与图片也是异步撑高的，过早量会把落点算偏。
     * 收敛期间先按滚动比例兜住视线（避免布局稳定前那一两帧看起来「跳到顶部」），
     * 稳定后交给光标（它会把自己滚进视野，比比例更准）。
     */
    restoreCaretAfterModeSwitch(caretOffset, scrollFraction) {
        if (caretOffset === null || caretOffset === undefined) {
            this.restoreScrollFraction(scrollFraction);
            return;
        }
        const token = (this._scrollRestoreToken = (this._scrollRestoreToken || 0) + 1);
        let remaining = 10;
        let hydrationWait = 90;
        let lastHeight = -1;
        let stable = 0;
        const step = () => {
            if (this._scrollRestoreToken !== token) return;
            if (!this.editor || this.editor.isDestroyed || !this.ready) return;
            const scroller = this.getScrollContainer();
            if (!scroller) return;
            if (this.sourceMode) this.autosizeSourceTextarea();
            this.applyScrollFraction(scrollFraction);
            const height = scroller.scrollHeight;
            if (this._pendingHydration && hydrationWait > 0) {
                hydrationWait -= 1;
                stable = 0;
                lastHeight = height;
                requestAnimationFrame(step);
                return;
            }
            stable = height === lastHeight ? stable + 1 : 0;
            lastHeight = height;
            remaining -= 1;
            if (!(stable >= 2 || remaining <= 0)) {
                requestAnimationFrame(step);
                return;
            }
            try {
                this.setCaretAtMarkdownOffset(caretOffset);
            } catch (_error) {
                // 光标恢复是尽力而为，绝不打断切换。
            }
        };
        requestAnimationFrame(step);
    }

    /* ---------------- 选区（对齐旧 WYSIWYG 行为：无纯文本偏移） ---------------- */

    get selectionStart() {
        return 0;
    }

    get selectionEnd() {
        return 0;
    }

    setSelectionRange(start, end = start) {
        this.flushPendingHydration();
        if (start == null || !Number.isFinite(Number(start))) {
            this.focus();
            return;
        }
        const fromOffset = Math.max(0, Number(start));
        const toOffset = Number.isFinite(Number(end)) ? Math.max(0, Number(end)) : fromOffset;
        if (this.sourceMode) {
            const textarea = this.getSourceTextarea();
            if (!textarea) return;
            const max = textarea.value.length;
            textarea.focus({ preventScroll: true });
            textarea.setSelectionRange(Math.min(fromOffset, max), Math.min(toOffset, max));
            this.trackSourceCaret(textarea);
            return;
        }
        if (!this.ready) {
            this.whenReady().then(() => this.setSelectionRange(fromOffset, toOffset)).catch(() => {});
            return;
        }
        if (!this.editor || this.editor.isDestroyed) return;
        if (fromOffset === toOffset) {
            this.setCaretAtMarkdownOffset(fromOffset, { scrollIntoView: true, focus: true });
            return;
        }
        const TextSelection = globalThis.DumbPadTiptap?.PM?.state?.TextSelection;
        if (!TextSelection) {
            this.focus();
            return;
        }
        const maxPos = this.editor.state.doc.content.size;
        const fromPos = Math.max(0, Math.min(this.mapMarkdownOffsetToPos(fromOffset), maxPos));
        const toPos = Math.max(0, Math.min(this.mapMarkdownOffsetToPos(toOffset), maxPos));
        try {
            const tr = this.editor.state.tr.setSelection(
                TextSelection.create(this.editor.state.doc, fromPos, toPos)
            );
            this.editor.view.dispatch(tr);
            this.focus({ preventScroll: true });
        } catch (_err) {
            this.setCaretAtMarkdownOffset(fromOffset, { scrollIntoView: true, focus: true });
        }
    }

    /* ---------------- 大纲与导航 ---------------- */

    generateToC(markdown = undefined) {
        // 目录按「当前正文」派生。_lastValue 由每次变更通知写入（含挂起窗口
        // 里最新的那一次 flush），它没有时才回落到实时序列化。
        const value = markdown === undefined
            ? (this._lastValue || (this.ready ? this.getValue() : ''))
            : markdown;
        const index = buildMarkdownHeadingIndex(value);
        this.headingLineBySlug = index.headingLineBySlug;
        this.headingIds = index.headingIds;
        this.syncRenderedHeadingIds(index.toc);
        return index.toc;
    }

    syncRenderedHeadingIds(toc = []) {
        // id 以 PM 节点 Decoration 渲染（HeadingAnchor 扩展）：直接改 PM
        // 管辖 DOM 的属性会被 DOMObserver 在重绘时抹掉。meta 事务不含步骤，
        // 不进撤销历史、docChanged=false 不会触发保存。id 与上次相同则跳过
        // 派发（app.js 的滚动高亮每帧都会调用本方法，必须幂等）。
        const ids = toc.map(entry => (entry?.id ? entry.id : ''));
        const next = ids.join('\u0001');
        if (next === this._lastHeadingAnchorIds) return;
        // ready 之前只排队、**不写幂等守卫**：守卫先写上的话，后续（create
        // 之后才跑的）updateToC 的 sync 会被它挡住不再派发，标题 id 迟迟落不进
        // DOM，目录的标记扫描整段落空（warm 启动路径下 selectNotepad 的 rAF
        // 跑在 create 之前，是稳定复现入口）。排队去重防每帧重复排队。
        if (!this.ready) {
            if (this._headingAnchorQueued) return;
            this._headingAnchorQueued = true;
            this.whenReady().then(() => {
                this._headingAnchorQueued = false;
                this._lastHeadingAnchorIds = null;
                this.syncRenderedHeadingIds(toc);
            }).catch(() => {});
            return;
        }
        this._lastHeadingAnchorIds = next;
        this.editor.view.dispatch(this.editor.state.tr.setMeta(headingAnchorPluginKey, ids));
    }

    setCoauthorDecorations(cfg) {
        if (!this.ready || !this.editor?.view) {
            this._pendingCoauthorDecorations = cfg;
            if (!this._coauthorDecoQueued) {
                this._coauthorDecoQueued = true;
                this.whenReady().then(() => {
                    this._coauthorDecoQueued = false;
                    if (this._pendingCoauthorDecorations !== undefined) {
                        const pending = this._pendingCoauthorDecorations;
                        this._pendingCoauthorDecorations = undefined;
                        this.setCoauthorDecorations(pending);
                    }
                }).catch(() => {});
            }
            return;
        }
        this.editor.view.dispatch(this.editor.state.tr.setMeta(coauthorDecoPluginKey, cfg || null));
    }

    jumpToCoauthorRange(snippet) {
        this.flushPendingHydration();
        if (!this.ready || !this.editor?.view || !snippet) return false;
        const index = collectTextSegments(this.editor.state.doc);
        const range = findSnippetPmRange(index, snippet);
        if (!range) return false;
        try {
            const domAt = this.editor.view.domAtPos(range.from);
            const targetEl = domAt?.node?.nodeType === 1 ? domAt.node : domAt?.node?.parentElement;
            if (targetEl && typeof targetEl.scrollIntoView === 'function') {
                targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
            this.editor.view.dispatch(this.editor.state.tr.setMeta(jumpTargetPluginKey, { from: range.from }));
            setTimeout(() => {
                if (this.editor?.view) {
                    this.editor.view.dispatch(this.editor.state.tr.setMeta(jumpTargetPluginKey, null));
                }
            }, 1400);
            return true;
        } catch (_err) {
            return false;
        }
    }

    scrollToHeadingId(id, { flash = false } = {}) {
        this.flushPendingHydration();
        if (!id) return false;
        if (this.headingIds.length === 0 && this._lastValue) {
            this.generateToC(this._lastValue);
        }
        const heading = this.container.querySelector(`.tiptap h1[id="${CSS.escape(id)}"], .tiptap h2[id="${CSS.escape(id)}"], .tiptap h3[id="${CSS.escape(id)}"], .tiptap h4[id="${CSS.escape(id)}"], .tiptap h5[id="${CSS.escape(id)}"], .tiptap h6[id="${CSS.escape(id)}"]`);
        if (!heading) return false;
        this.scrollRenderedElementIntoView(heading, { flash });
        return true;
    }

    scrollToLine(index, keyword, { flash = false } = {}) {
        this.flushPendingHydration();
        if (this.headingLineBySlug.size === 0 && this._lastValue) {
            this.generateToC(this._lastValue);
        }
        const line = Math.max(0, Number(index) || 0);
        let anchorId = null;
        for (const [slug, line] of this.headingLineBySlug.entries()) {
            if (line <= index) anchorId = slug;
        }
        if (anchorId && this.scrollToHeadingId(anchorId, { flash })) {
            if (keyword) this.jumpToKeyword(keyword);
            return true;
        }
        return false;
    }

    scrollRenderedElementIntoView(target, { flash = false } = {}) {
        if (!target) return;
        this.cancelScrollRestoreSettle();
        // 与旧 vditor 适配器同机制：手算偏移后在真正承载滚动的容器上
        // scrollTo。不能用 target.scrollIntoView({smooth})——它会被点击
        // 流程里紧随其后的其他滚动/焦点处理取消（实测跳转后 scrollTop
        // 纹丝不动），而旧实现自算偏移量不受影响。桌面端在
        // .vditor-wysiwyg 内滚动；移动端（ios-theme）整页滚动。
        const scroller = this.getScrollContainer();
        const isPageScroll = scroller === document.scrollingElement
            || scroller === document.documentElement;
        const viewTop = isPageScroll ? 0 : scroller.getBoundingClientRect().top;
        const targetRect = target.getBoundingClientRect();
        const nextTop = scroller.scrollTop + targetRect.top - viewTop - Math.max(24, scroller.clientHeight * 0.18);
        scroller.scrollTo({ top: Math.max(0, nextTop), behavior: 'smooth' });
        if (flash) this.flashJumpTarget(target);
    }

    // 落点闪光以 PM Decoration（JumpTargetHighlight 扩展）渲染。不能像旧编辑器
    // 那样给目标元素加 is-jump-target 类：编辑模式下那是写进 PM 管辖 DOM 的
    // 外来属性，DOMObserver 会在重绘时抹掉（实测从未露面）。
    flashJumpTarget(target) {
        const view = this.editor?.view;
        if (!view || !target || !target.isConnected) return;
        try {
            const from = view.posAtDOM(target, 0);
            view.dispatch(view.state.tr.setMeta(jumpTargetPluginKey, { from }));
            clearTimeout(this.jumpTargetClearTimer);
            this.jumpTargetClearTimer = setTimeout(() => {
                const currentView = this.editor?.view;
                if (currentView) currentView.dispatch(currentView.state.tr.setMeta(jumpTargetPluginKey, null));
            }, 2200);
        } catch (_error) {
            // 目标不在视图内（如源码模式）：只滚动，不闪光。
        }
    }

    getScrollContainer() {
        const wysiwyg = this.scroller || this.container.querySelector('.vditor-wysiwyg');
        if (wysiwyg && wysiwyg.scrollHeight - wysiwyg.clientHeight > 1) return wysiwyg;
        return document.scrollingElement || document.documentElement;
    }

    // Jump to a precise hit in the rendered document. `keywords` is an array
    // (multi-keyword search) or a single string; `hitIndex` is the global
    // occurrence index across ALL keywords in document order — the server
    // (server/search/matcher.js) counts source hits with the same semantics,
    // so rendered plain text aligns with the search result rows.
    // Jump to a precise hit in the rendered document. `keywords` is an array
    // (multi-keyword search) or a single string; `hitIndex` is the global
    // occurrence index across ALL keywords in document order — the server
    // (server/search/matcher.js) counts source hits with the same semantics,
    // so rendered plain text aligns with the search result rows. On success
    // the word and its enclosing block are highlighted through PM decorations
    // (SearchHitHighlight extension), which survive the editor's node rebuilds.
    jumpToKeyword(keywords, hitIndex = 0) {
        this.flushPendingHydration();
        const list = (Array.isArray(keywords) ? keywords : [keywords])
            .map(keyword => String(keyword || '').trim().toLowerCase())
            .filter(Boolean);
        if (list.length === 0) return false;
        const root = this.container.querySelector('.tiptap');
        if (!root) return false;
        const targetIndex = Math.max(0, Number(hitIndex) || 0);
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        let globalIndex = 0;
        let lastHit = null;
        // 落地：把命中位置交给 SearchHitHighlight 扩展（PM Decoration）。
        // 词级 + 命中所在块的高亮都由 PM 在重绘时自行维护——这个编辑器的
        // 块节点会被周期性重建，任何注入 DOM 的高亮（span 或类名）都活不
        // 过一轮重绘，Decoration 是唯一能存活的形态。4.2s 后发 clear meta
        // 摘除；期间的 docChanged 事务经 mapping 跟随内容。
        const landHit = (textNode, at, length) => {
            const anchor = textNode.parentElement;
            const view = this.editor?.view;
            if (view && anchor && root.contains(anchor)) {
                try {
                    const from = view.posAtDOM(textNode, at);
                    view.dispatch(view.state.tr.setMeta(searchHitPluginKey, { from, to: from + length }));
                    clearTimeout(this.searchHitClearTimer);
                    this.searchHitClearTimer = setTimeout(() => {
                        const currentView = this.editor?.view;
                        if (currentView) currentView.dispatch(currentView.state.tr.setMeta(searchHitPluginKey, null));
                    }, 4200);
                } catch (_error) {
                    // posAtDOM 失败（节点不在视图内）：退化为仅滚动。
                }
            }
            const blockEl = anchor ? anchor.closest('p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, td, th') : null;
            // 与旧实现一致：滚动统一走 scrollRenderedElementIntoView
            // （scrollIntoView 会被同一点击流程内的其他滚动取消）。
            const scrollEl = blockEl || anchor;
            if (scrollEl) this.scrollRenderedElementIntoView(scrollEl);
        };
        while (node) {
            const value = node.nodeValue || '';
            const lower = value.toLowerCase();
            const hits = [];
            for (const keyword of list) {
                let at = lower.indexOf(keyword);
                while (at >= 0) {
                    hits.push([at, keyword.length]);
                    at = lower.indexOf(keyword, at + Math.max(keyword.length, 1));
                }
            }
            hits.sort((left, right) => left[0] - right[0]);
            for (const [at, length] of hits) {
                // Leftover marks from a previous (not yet expired) jump must
                // not shift the occurrence counting against server-side hits.
                if (node.parentElement?.closest?.('.search-hit-inline, .article-search-hit')) break;
                if (globalIndex === targetIndex) {
                    landHit(node, at, length);
                    return true;
                }
                lastHit = { node, at, length };
                globalIndex += 1;
            }
            node = walker.nextNode();
        }
        // Hit index beyond the rendered hits falls back to the closest one so
        // the jump still lands somewhere useful instead of nowhere.
        if (lastHit) {
            landHit(lastHit.node, lastHit.at, lastHit.length);
            return true;
        }
        return false;
    }

    /* ---------------- 资产 ---------------- */

    setAssetMaxFileBytes(value) {
        this.assetMaxFileBytes = value;
        // /file 控制器可能已创建 AssetApiClient：同步限额。
        this.assetApi?.setMaxFileBytes?.(value);
    }

    insertArticleAssetReference(asset) {
        if (!asset || !this.editor || this.editor.isDestroyed) return false;
        const kindHint = String(asset.kind || '').toLowerCase();
        const name = String(asset.name || asset.filename || '');
        const type = String(asset.type || '');
        const previewUrl = String(asset.previewUrl || asset.url || '');
        const originalUrl = String(asset.originalUrl || asset.url || '');
        const downloadUrl = String(asset.downloadUrl || asset.originalUrl || asset.url || '');

        const isImage = kindHint === 'image'
            || (!kindHint && (isImageFile({ type }) || /\.(png|jpe?g|gif|webp|svg|avif)$/i.test(previewUrl || name)));
        const fileProbe = { name, type };
        let markdown = '';
        if (isImage && previewUrl) {
            markdown = buildArticleImageMarkdown({ ...asset, name: name || '图片', previewUrl });
        } else if (isVideoFile(fileProbe) && originalUrl) {
            markdown = buildArticleMediaMarkdown({ ...asset, name: name || '视频', originalUrl }, 'video');
        } else if (isAudioFile(fileProbe) && originalUrl) {
            markdown = buildArticleMediaMarkdown({ ...asset, name: name || '音频', originalUrl }, 'audio');
        } else if (downloadUrl) {
            markdown = buildArticleFileMarkdown({ ...asset, name: name || '文件', downloadUrl, originalUrl });
        }
        if (!markdown) return false;

        if (this.sourceMode) {
            const textarea = this.getSourceTextarea();
            if (!textarea) return false;
            const start = Number(textarea.selectionStart || 0);
            const end = Number(textarea.selectionEnd || start);
            textarea.setRangeText(markdown, start, end, 'end');
            this.notifyEditorValueChanged(textarea.value);
            this.autosizeSourceTextarea(textarea);
            return true;
        }
        this.editor.commands.insertContentAt(this.editor.state.selection.from, markdown);
        this.notifyEditorValueChanged(this.getValue());
        return true;
    }

    /* Mermaid 图表由代码块 NodeView 负责渲染与显隐（managers/tiptap-code-block-view.js）。
     * 可编辑状态的变化不产事务，所以切换阅读模式后必须显式通知一次，让 NodeView
     * 重新判定「光标是否还在块内」——否则带着光标进阅读模式会停在源码视图。 */
    notifyMermaidModeChange() {
        // 构造器必须取自 document 所属的那个 window：只把 global.window 挂上、没挂
        // global.CustomEvent 的 jsdom 宿主里，裸 `new CustomEvent()` 会解析到 Node 自带的
        // 实现，jsdom 的 dispatchEvent 直接拒收（"parameter 1 is not of type 'Event'"）。
        const CustomEventCtor = (globalThis.window || globalThis).CustomEvent;
        document.dispatchEvent(new CustomEventCtor('dumbpad-mermaid-refresh'));
    }

    destroy() {
        this.cancelPendingHydration();
        this.cancelScrollRestoreSettle();
        this.discardPendingInput();
        try { this._hydrationInputGuardsCleanup?.(); } catch (_err) {}
        this._hydrationInputGuardsCleanup = null;
        this.editor?.destroy?.();
    }
}
