/**
 * 文章标题索引与目录结构扫描助手。
 * 提供 Markdown 标题索引解析、侧栏子条目（批注/高亮/划线/列表项）收集，
 * 以及基于顶层块锚点的滚动位置采集与精确恢复。
 */
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

function slugify(text, seen) {
    const base = String(text || '')
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, '')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-') || 'section';
    const count = seen.get(base) || 0;
    seen.set(base, count + 1);
    return count ? `${base}-${count}` : base;
}

/**
 * Build the canonical heading lookup used by the editor and its table of contents.
 * The parser intentionally preserves the editor's existing ATX-only semantics.
 * 围栏代码块（``` / ~~~）内的行不算标题——否则代码示例里的 "# 注释" 会
 * 混进目录。闭合围栏遵循 CommonMark：同字符、长度不小于开启行、不得再
 * 带围栏字符（允许尾随空格）。
 */
export function buildMarkdownHeadingIndex(markdown = '') {
    const seen = new Map();
    const headingLineBySlug = new Map();
    const headingIds = [];
    let fenceMarker = null;
    let fenceLength = 0;
    const toc = String(markdown || '')
        .split('\n')
        .map((line, index) => {
            const fence = line.match(FENCE_RE);
            if (fenceMarker) {
                // 闭合围栏：同字符、长度不小于开启行，其余部分不得再含围栏字符
                if (fence && fence[1][0] === fenceMarker && fence[1].length >= fenceLength
                    && !line.trim().slice(fence[1].length).includes(fenceMarker)) {
                    fenceMarker = null;
                }
                return null;
            }
            if (fence) {
                fenceMarker = fence[1][0];
                fenceLength = fence[1].length;
                return null;
            }
            const match = line.match(HEADING_RE);
            if (!match) return null;
            const text = match[2].replace(/<\/?center>/gi, '').replace(/[`*_~[\]()]/g, '').trim();
            const id = slugify(text, seen);
            headingLineBySlug.set(id, index);
            headingIds[index] = id;
            return { id, text, level: match[1].length, line: index };
        })
        .filter(Boolean);

    return { toc, headingLineBySlug, headingIds };
}

const TOC_MARK_SELECTOR = 'mark, .md-mark, u, [data-draw], .has-annotation, [data-note]';

/**
 * 收集各标题区段内的划线/高亮/批注元素与顶层列表条目，供文章目录作为子条目
 * 展示（两类条目按文档序混排在同一条流里——app.js 的每节预算与滚动跟随都按
 * 这条流的先后工作，分两次收集再拼接会打乱「探针线之上最近条目」的判定）。
 * 单次 DOM 顺序遍历：遇到带 data-heading-id 的标题就切换当前分组，命中装饰
 * 元素就归类（加粗不进目录——调研类文章的加粗动辄几十处，会淹没标题层级；
 * 且加粗常被当普通强调使用，不像批注/高亮/划线那样自带「值得回头定位」语义）。
 * 已收录元素的嵌套后代跳过，避免同一段文字重复出现。
 *
 * 列表条目只收「直接父 ul/ol 的父级恰为 root」的 li——嵌套子列表、引用块和
 * 表格里的列表由此天然排除（它们的 ul/ol 不在 root 之下），清单型长文的目录
 * 条目数才有界（每节预算与「+N」折叠在 app.js）。条目片段取「自身文字」：
 * 递归拼接文本但跳过嵌套 UL/OL 子树与 taskItem 的 LABEL 复选框，父条目不会
 * 把子列表的文字全部拖进片段；空白条目（刚新建、还没写字）不占目录行。
 * 已收录的 li 不进标记的嵌套去重集——任务项里的内嵌高亮/批注仍各自成条目。
 *
 * 分组依据是标题上的 data-heading-id（HeadingAnchor 的 Decoration）。这些 id
 * 与目录扫描之间存在异步窗口（syncRenderedHeadingIds 在编辑器 ready 之前只会
 * 排队），此时全部标记会落进 '__preamble__' 组——合并目标组必须**就地补建**，
 * 否则 `groups.get(toc[0].id)` 拿不到组、整批标记被静默丢弃（warm 启动路径
 * 标记不进目录的根因之一）。没有标题的分组（文首片段）并入第一个标题。
 */
export function collectTocSectionEntries(toc, root = document.querySelector('.vditor-wysiwyg .vditor-reset')) {
    const groups = new Map();
    if (!root || !toc.length) return groups;
    const classify = (el) => {
        if (el.matches('.has-annotation, [data-note]')) return { type: 'note', badge: 'N', typeLabel: '批注' };
        if (el.matches('mark, .md-mark')) return { type: 'highlight', badge: 'H', typeLabel: '高亮' };
        return { type: 'underline', badge: 'U', typeLabel: '划线' };
    };
    const fit = (snippet) => (snippet.length > 26 ? `${snippet.slice(0, 26)}…` : snippet);
    // 仅顶层列表的 li：父级必须是直接挂在 root 下的 ul/ol。taskList 由 NodeView
    // 渲染出 li[data-type=taskItem][data-checked]，有序序号优先取 li[value]，
    // 否则 ol[start] + 在父列表中的位置（目录徽标显示真实序号，跳步号一眼可辨）。
    const listEntryOf = (node) => {
        if (node.tagName !== 'LI') return null;
        const list = node.parentElement;
        if (!list || (list.tagName !== 'UL' && list.tagName !== 'OL')) return null;
        if (list.parentElement !== root) return null;
        if (list.matches('ul[data-type="taskList"]')) {
            return { listType: 'task', typeLabel: '待办', badge: node.dataset.checked === 'true' ? '✓' : '•' };
        }
        if (list.tagName === 'OL') {
            const valueAttr = node.getAttribute('value');
            const explicit = valueAttr === null ? NaN : Number(valueAttr);
            const startAttr = Number(list.getAttribute('start'));
            const ordinal = Number.isFinite(explicit)
                ? explicit
                : (Number.isFinite(startAttr) ? startAttr : 1) + Array.prototype.indexOf.call(list.children, node);
            return { listType: 'ordered', typeLabel: '有序项', badge: String(ordinal) };
        }
        return { listType: 'bullet', typeLabel: '无序项', badge: '•' };
    };
    const ownText = (node) => {
        let out = '';
        const visit = (el) => {
            for (const child of el.childNodes) {
                if (child.nodeType === 3) out += child.nodeValue;
                else if (child.nodeType === 1 && !/^(UL|OL|LABEL)$/.test(child.tagName)) visit(child);
            }
        };
        visit(node);
        return out.replace(/\s+/g, ' ').trim();
    };
    const accepted = new Set();
    let currentGroupId = '__preamble__';
    groups.set(currentGroupId, []);
    const candidates = root.querySelectorAll('h1, h2, h3, h4, h5, h6, li, mark, .md-mark, u, [data-draw], .has-annotation, [data-note]');
    for (let i = 0; i < candidates.length; i += 1) {
        const node = candidates[i];
        if (/^H[1-6]$/.test(node.tagName) && node.dataset.headingId) {
            currentGroupId = node.dataset.headingId;
            if (!groups.has(currentGroupId)) groups.set(currentGroupId, []);
            continue;
        }
        const listInfo = listEntryOf(node);
        if (listInfo) {
            const snippet = ownText(node);
            if (!snippet) continue;
            if (!groups.has(currentGroupId)) groups.set(currentGroupId, []);
            groups.get(currentGroupId).push({ el: node, kind: 'list', ...listInfo, snippet: fit(snippet) });
            continue;
        }
        if (!node.matches(TOC_MARK_SELECTOR)) continue;
        let nested = false;
        let ancestor = node.parentElement;
        while (ancestor && ancestor !== root) {
            if (accepted.has(ancestor)) { nested = true; break; }
            ancestor = ancestor.parentElement;
        }
        if (nested) continue;
        const snippet = String(node.textContent || '').replace(/\s+/g, ' ').trim();
        if (!snippet) continue;
        accepted.add(node);
        if (!groups.has(currentGroupId)) groups.set(currentGroupId, []);
        const info = classify(node);
        groups.get(currentGroupId).push({
            el: node,
            kind: 'mark',
            ...info,
            snippet: fit(snippet)
        });
    }
    // 没有标题的分组（文首片段）并入第一个标题，避免出现孤儿条目。
    const preamble = groups.get('__preamble__');
    if (preamble?.length && toc.length) {
        const firstId = toc[0].id;
        if (!groups.has(firstId)) groups.set(firstId, []);
        groups.get(firstId).unshift(...preamble);
    }
    groups.delete('__preamble__');
    return groups;
}

/**
 * 计算目录滚动高亮判定的视口探针 Y 坐标（视口坐标系，与跳转落点 18% 锚点对齐）：
 * 桌面端使用 `.vditor-wysiwyg` 内滚视口，移动端整页滚动时必须使用 `window`
 * 视口（viewTop = 0, viewHeight = innerHeight）——若继续读未固定高度容器的
 * `getBoundingClientRect().top`，`-window.scrollY` 会在不等式两侧抵消导致高亮死锁。
 */
export function computeTocProbeLine({
    isPageScroll = false,
    scrollerTop = 0,
    scrollerHeight = 0,
    viewportHeight = 0,
} = {}) {
    const validScroller = !isPageScroll && Number.isFinite(scrollerHeight) && scrollerHeight > 0;
    const viewTop = validScroller ? (Number(scrollerTop) || 0) : 0;
    const viewHeight = validScroller
        ? Number(scrollerHeight)
        : Math.max(0, Number(viewportHeight) || 0);
    return viewTop + Math.max(24, viewHeight * 0.18) + 2;
}

/**
 * 计算让当前高亮目录条目保持在 `#article-toc-list` 可视区内的目标 `scrollTop`。
 * 无需滚动（列表未溢出、尚未显示或条目已处于舒适区内）时返回 `null`，避免
 * 打断用户手动浏览目录。
 */
export function computeTocListScrollTop({
    itemTop = 0,
    itemHeight = 0,
    scrollTop = 0,
    clientHeight = 0,
    scrollHeight = 0,
    mode = 'nearest',
} = {}) {
    const viewH = Number(clientHeight);
    const totalH = Number(scrollHeight);
    if (!Number.isFinite(viewH) || viewH <= 0 || !Number.isFinite(totalH) || totalH <= viewH + 1) {
        return null;
    }
    const top = Number(itemTop);
    const height = Math.max(0, Number(itemHeight) || 0);
    const curScroll = Math.max(0, Number(scrollTop) || 0);
    if (!Number.isFinite(top)) return null;

    const maxScroll = Math.max(0, totalH - viewH);
    const clampScroll = (val) => Math.max(0, Math.min(maxScroll, Math.round(val)));

    if (mode === 'center') {
        const centered = clampScroll(top - (viewH - height) * 0.35);
        return Math.abs(centered - curScroll) <= 1 ? null : centered;
    }

    const bottom = top + height;
    const pad = Math.min(56, Math.max(12, Math.round(viewH * 0.16)));
    const safeTop = curScroll + pad;
    const safeBottom = curScroll + viewH - pad;

    if (top >= safeTop && bottom <= safeBottom) {
        return null;
    }
    // 跨幅跳出可视区外时居中定位；顺滑逐步滚动时贴舒适带边界跟随
    if (bottom < curScroll || top > curScroll + viewH) {
        const centered = clampScroll(top - (viewH - height) * 0.35);
        return Math.abs(centered - curScroll) <= 1 ? null : centered;
    }
    if (bottom > safeBottom) {
        const next = clampScroll(bottom - viewH + pad);
        return Math.abs(next - curScroll) <= 1 ? null : next;
    }
    const next = clampScroll(top - pad);
    return Math.abs(next - curScroll) <= 1 ? null : next;
}

/**
 * 计算长文阅读进度百分比（0..100 整数）；当文档总可滚距离不超过阈值（默认 24px，
 * 即一屏以内短文）时返回 null，避免短文界面出现无意义的 0% 徽标。
 */
export function computeReadingProgress({
    scrollTop = 0,
    scrollHeight = 0,
    clientHeight = 0,
    minScrollableDelta = 24
} = {}) {
    const total = Number(scrollHeight) - Number(clientHeight);
    if (!Number.isFinite(total) || total <= minScrollableDelta) return null;
    const rawOffset = Number(scrollTop);
    const offset = Number.isFinite(rawOffset) ? Math.max(0, rawOffset) : 0;
    return Math.max(0, Math.min(100, Math.round((offset / total) * 100)));
}

function isWholePageScroller(scroller) {
    const doc = scroller?.ownerDocument || globalThis.document;
    return Boolean(scroller && doc && (scroller === doc.scrollingElement || scroller === doc.documentElement || scroller === doc.body));
}

function normalizeAnchorSample(text) {
    return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 48);
}

/**
 * 采集阅读/编辑位置的精确滚动快照：同时记录原始像素 `scrollTop`、底/顶边界状态、
 * 滚动百分比，以及视口顶缘命中的正文顶层块锚点（块索引、标签、首段文本指纹与块内偏移）。
 * 当切回文章遇到 Mermaid/图片异步撑高或栏宽变化时，可先靠块锚点回落到同一文字行。
 */
export function captureScrollAnchor(root, scroller) {
    if (!scroller) {
        return { scrollTop: 0, scrollRatio: 0, atTop: true, atBottom: false, contentWidth: 0, scrollHeight: 0, anchor: null };
    }
    const scrollTop = Math.max(0, Number(scroller.scrollTop) || 0);
    const scrollHeight = Math.max(0, Number(scroller.scrollHeight) || 0);
    const clientHeight = Math.max(0, Number(scroller.clientHeight) || 0);
    const maxScroll = Math.max(0, scrollHeight - clientHeight);
    const atTop = scrollTop <= 2;
    const atBottom = maxScroll > 4 && (maxScroll - scrollTop) <= 2;
    const scrollRatio = maxScroll > 0 ? Math.max(0, Math.min(1, scrollTop / maxScroll)) : 0;
    const contentWidth = Math.round(Number(root?.clientWidth) || 0);

    if (atTop || !root || typeof root.getBoundingClientRect !== 'function' || typeof scroller.getBoundingClientRect !== 'function') {
        return { scrollTop, scrollRatio, atTop, atBottom, contentWidth, scrollHeight, anchor: null };
    }

    const rootRect = root.getBoundingClientRect();
    if (!rootRect || rootRect.height <= 0) {
        return { scrollTop, scrollRatio, atTop, atBottom, contentWidth, scrollHeight, anchor: null };
    }

    const viewTop = isWholePageScroller(scroller) ? 0 : scroller.getBoundingClientRect().top;
    const rawChildren = Array.from(root.children || []);
    const blockOffset = Number(root?.dataset?.bootBlockOffset) || 0;
    let targetEl = null;
    let targetIndex = -1;
    let targetRect = null;
    let visibleIdx = 0;

    for (let i = 0; i < rawChildren.length; i += 1) {
        const child = rawChildren[i];
        if (!child || typeof child.getBoundingClientRect !== 'function') continue;
        if (child.hasAttribute?.('data-boot-spacer')) continue;
        const rect = child.getBoundingClientRect();
        if (rect.height <= 0 && rect.width <= 0) {
            visibleIdx += 1;
            continue;
        }
        targetEl = child;
        targetIndex = visibleIdx + blockOffset;
        targetRect = rect;
        if (rect.bottom > viewTop + 1) break;
        visibleIdx += 1;
    }

    if (!targetEl || !targetRect) {
        return { scrollTop, scrollRatio, atTop, atBottom, contentWidth, scrollHeight, anchor: null };
    }

    const offsetInBlockPx = viewTop - targetRect.top;
    const offsetInBlockRatio = targetRect.height > 1
        ? Math.max(0, Math.min(1, offsetInBlockPx / targetRect.height))
        : 0;

    return {
        scrollTop,
        scrollRatio,
        atTop,
        atBottom,
        contentWidth,
        scrollHeight,
        anchor: {
            blockIndex: targetIndex,
            tag: targetEl.tagName,
            textSample: normalizeAnchorSample(targetEl.textContent),
            blockHeight: Math.round(targetRect.height * 100) / 100,
            offsetInBlockPx: Math.round(offsetInBlockPx * 100) / 100,
            offsetInBlockRatio: Math.round(offsetInBlockRatio * 10000) / 10000,
        },
    };
}

function findMatchingAnchorBlock(children, anchor) {
    if (!anchor || !Array.isArray(children) || children.length === 0) return null;
    const sample = anchor.textSample || '';
    const samplePrefix = sample.slice(0, 20);
    const matches = (el) => {
        if (!el || el.tagName !== anchor.tag) return false;
        if (!sample) return true;
        const liveSample = normalizeAnchorSample(el.textContent);
        return liveSample === sample || (samplePrefix.length >= 4 && liveSample.startsWith(samplePrefix));
    };

    if (anchor.blockIndex >= 0 && anchor.blockIndex < children.length && matches(children[anchor.blockIndex])) {
        return children[anchor.blockIndex];
    }
    const maxOffset = Math.min(6, children.length);
    for (let delta = 1; delta <= maxOffset; delta += 1) {
        if (anchor.blockIndex + delta < children.length && matches(children[anchor.blockIndex + delta])) {
            return children[anchor.blockIndex + delta];
        }
        if (anchor.blockIndex - delta >= 0 && matches(children[anchor.blockIndex - delta])) {
            return children[anchor.blockIndex - delta];
        }
    }
    return null;
}

/**
 * 依据保存的滚动快照（优先顶层块锚点，其次保存像素 / 比例）解析当前布局下应当滚动到的目标 `scrollTop`。
 * 在无真实布局环境（如 jsdom）下透明退回保存的 `scrollTop`，不破坏现有单测桩。
 */
export function resolveAnchoredScrollTop(root, scroller, snapshot = {}) {
    if (!snapshot) return 0;
    const rawScrollTop = Number(snapshot.scrollTop);
    const fallbackScrollTop = Number.isFinite(rawScrollTop) ? Math.max(0, rawScrollTop) : 0;
    if (snapshot.atTop === true || fallbackScrollTop === 0) return 0;
    if (!scroller) return fallbackScrollTop;

    const scrollHeight = Number(scroller.scrollHeight) || 0;
    const clientHeight = Number(scroller.clientHeight) || 0;
    const maxScroll = Math.max(0, scrollHeight - clientHeight);
    if (maxScroll <= 1) {
        return fallbackScrollTop;
    }
    if (snapshot.atBottom === true) return maxScroll;

    const anchor = snapshot.anchor;
    const rootRect = root && typeof root.getBoundingClientRect === 'function' ? root.getBoundingClientRect() : null;
    if (anchor && root && rootRect && rootRect.height > 0 && typeof scroller.getBoundingClientRect === 'function') {
        const blockOffset = Number(root?.dataset?.bootBlockOffset) || 0;
        const children = Array.from(root.children || []).filter((el) => !el?.hasAttribute?.('data-boot-spacer'));
        const localAnchor = blockOffset > 0
            ? { ...anchor, blockIndex: anchor.blockIndex - blockOffset }
            : anchor;
        const matchEl = findMatchingAnchorBlock(children, localAnchor);
        if (matchEl && typeof matchEl.getBoundingClientRect === 'function') {
            const liveRect = matchEl.getBoundingClientRect();
            if (liveRect && liveRect.height > 0) {
                const heightChanged = Math.abs(liveRect.height - (Number(anchor.blockHeight) || 0)) > 3;
                const offsetInBlock = heightChanged
                    ? Math.max(0, Math.min(liveRect.height, (Number(anchor.offsetInBlockRatio) || 0) * liveRect.height))
                    : Number(anchor.offsetInBlockPx || 0);
                const viewTop = isWholePageScroller(scroller) ? 0 : scroller.getBoundingClientRect().top;
                const currentTop = Math.max(0, Number(scroller.scrollTop) || 0);
                const target = currentTop + (liveRect.top + offsetInBlock) - viewTop;
                return Math.max(0, Math.min(maxScroll, Math.round(target)));
            }
        }
    }

    return Math.max(0, Math.min(maxScroll, Math.round(fallbackScrollTop)));
}
