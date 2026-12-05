/**
 * DumbPad 静态资源渲染态 HTML 快照缓存：仅保存只读预渲染结构用于 0ms 首帧呈现，
 * 与本地同步真值（dumbpad_startup_cache_v1）物理隔离，签名严格一致才展示。
 */
export const RENDERED_SNAPSHOT_STORAGE_KEY = 'dumbpad_rendered_html_v1';
export const RENDERED_SNAPSHOT_VERSION = 2;
export const MAX_CACHED_ARTICLES = 8;
export const MAX_SINGLE_HTML_CHARS = 250000;
export const MAX_TOTAL_HTML_CHARS = 650000;
export const FULL_SNAPSHOT_BLOCK_LIMIT = 75;
export const FULL_SNAPSHOT_CHAR_HINT = 110000;

const WINDOW_MIN_BLOCKS = 28;
const WINDOW_MAX_BLOCKS = 56;
const WINDOW_FALLBACK_BLOCKS = 45;

const TRANSIENT_SELECTOR = [
    '.ProseMirror-gapcursor',
    '.tiptap-upload-placeholder',
    '.tiptap-selection-menu',
    'script',
    'iframe',
    'object',
    'embed',
    'link',
    'meta',
].join(', ');

function isSafeMermaidSvgStyle(styleEl) {
    if (!styleEl || !styleEl.closest || !styleEl.closest('.dumbpad-mermaid-render svg')) {
        return false;
    }
    const css = String(styleEl.textContent || '');
    if (!css) return true;
    return !/<\/style|@import|expression\s*\(|javascript:/i.test(css);
}

function resolveCurrentTheme(doc = globalThis.document) {
    return doc?.documentElement?.getAttribute?.('data-theme') === 'dark' ? 'dark' : 'light';
}

function resolveCurrentAccent(storage = globalThis.localStorage) {
    try {
        const raw = storage?.getItem?.('dumbpad_settings');
        const parsed = raw ? JSON.parse(raw) : null;
        const accent = parsed?.appearance?.accent;
        if (typeof accent === 'string' && accent.trim()) return accent.trim();
    } catch (_error) {}
    return 'default';
}

function hasBrokenMermaidSvgHtml(html) {
    const str = String(html || '');
    return /dumbpad-mermaid-render/i.test(str) && /<svg\b/i.test(str) && !/<style\b/i.test(str);
}

const TRANSIENT_CLASSES = [
    'ProseMirror-selectednode',
    'ProseMirror-focused',
    'article-jump-flash',
    'article-jump-target',
    'search-hit-highlight',
    'search-hit-block',
    'is-mermaid-editing',
];

const UNSAFE_URL_RE = /^\s*(?:javascript|vbscript|data:text\/html)/i;

/**
 * 与 index.html 内联脚本逐字节一致的轻量签名函数（长度 + UTF-16 FNV-1a）。
 * 原文改一字即失效并自动回退，保证绝不渲染过期或错位快照。
 */
export function computeContentSignature(content = '') {
    const str = String(content ?? '');
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i += 1) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return `${str.length}:${(h >>> 0).toString(16)}`;
}

function syncClonedCheckboxes(liveRoot, cloneRoot) {
    const liveInputs = liveRoot?.querySelectorAll
        ? Array.from(liveRoot.querySelectorAll('input[type="checkbox"]'))
        : [];
    const cloneInputs = cloneRoot?.querySelectorAll
        ? Array.from(cloneRoot.querySelectorAll('input[type="checkbox"]'))
        : [];

    cloneInputs.forEach((input, index) => {
        const liveInput = liveInputs[index];
        const taskLi = input.closest?.('li[data-type="taskItem"]');
        const isChecked = liveInput
            ? Boolean(liveInput.checked)
            : taskLi?.dataset?.checked === 'true';
        const isDoing = !isChecked && (
            Boolean(liveInput?.indeterminate) || taskLi?.dataset?.doing === 'true'
        );
        if (isChecked) input.setAttribute('checked', '');
        else input.removeAttribute('checked');
        input.setAttribute('disabled', '');
        if (taskLi) {
            taskLi.dataset.checked = isChecked ? 'true' : 'false';
            taskLi.dataset.doing = isDoing ? 'true' : 'false';
        }
    });
}

function sanitizeClonedContainer(container) {
    if (!container) return '';
    container.querySelectorAll?.(TRANSIENT_SELECTOR).forEach((el) => el.remove());
    // 剥离正文/外源 <style>，仅保留 Mermaid 渲染 <svg> 内部的局部样式（否则节点与连线缺 fill:none 会整块变黑）。
    container.querySelectorAll?.('style').forEach((styleEl) => {
        if (!isSafeMermaidSvgStyle(styleEl)) styleEl.remove();
    });

    const elements = container.querySelectorAll ? Array.from(container.querySelectorAll('*')) : [];
    for (const el of elements) {
        for (const cls of TRANSIENT_CLASSES) {
            el.classList?.remove(cls);
        }
        if (el.hasAttribute?.('contenteditable')) {
            el.removeAttribute('contenteditable');
        }
        const attrs = el.attributes ? Array.from(el.attributes) : [];
        for (const attr of attrs) {
            const name = attr.name.toLowerCase();
            if (name.startsWith('on')) {
                el.removeAttribute(attr.name);
            } else if ((name === 'href' || name === 'src') && UNSAFE_URL_RE.test(attr.value || '')) {
                el.removeAttribute(attr.name);
            }
        }
    }

    return container.innerHTML || '';
}

function resolveViewportBand(editorDomRoot, scroller) {
    const doc = editorDomRoot?.ownerDocument || globalThis.document;
    const isWholePage = !scroller
        || scroller === doc?.scrollingElement
        || scroller === doc?.documentElement
        || scroller === doc?.body;
    let viewTop = 0;
    let viewBottom = Number(globalThis.window?.innerHeight || doc?.documentElement?.clientHeight || 800);
    if (!isWholePage && typeof scroller?.getBoundingClientRect === 'function') {
        const sRect = scroller.getBoundingClientRect();
        if (sRect && sRect.height > 0) {
            viewTop = sRect.top;
            viewBottom = sRect.bottom;
        }
    }
    const viewH = Math.max(300, viewBottom - viewTop);
    return {
        bandTop: viewTop - viewH * 1.5,
        bandBottom: viewBottom + viewH * 2.0,
    };
}

function computeWindowRange(editorDomRoot, children, options = {}) {
    const total = children.length;
    if (total === 0) return { startIdx: 0, endIdx: -1, topSpacerPx: 0, bottomSpacerPx: 0 };

    const maxBlocks = Math.max(1, Math.min(total, Number(options.maxBlocks) || WINDOW_MAX_BLOCKS));
    const minBlocks = Math.max(1, Math.min(maxBlocks, Number(options.minBlocks) || WINDOW_MIN_BLOCKS));

    const rootRect = typeof editorDomRoot.getBoundingClientRect === 'function'
        ? editorDomRoot.getBoundingClientRect()
        : null;
    const hasLayout = Boolean(rootRect && rootRect.height > 0);
    if (!hasLayout) {
        const endIdx = Math.min(total - 1, Math.min(maxBlocks, WINDOW_FALLBACK_BLOCKS) - 1);
        return { startIdx: 0, endIdx, topSpacerPx: 0, bottomSpacerPx: 0 };
    }

    const { bandTop, bandBottom } = resolveViewportBand(editorDomRoot, options.scroller || null);
    let low = 0;
    let high = total - 1;
    while (low < high) {
        const mid = (low + high) >> 1;
        const rect = children[mid].getBoundingClientRect();
        if (rect.bottom >= bandTop) high = mid;
        else low = mid + 1;
    }

    let firstIdx = low;
    let lastIdx = low;
    for (let i = low; i < total; i += 1) {
        const rect = children[i].getBoundingClientRect();
        lastIdx = i;
        if (rect.top > bandBottom && (i - firstIdx + 1) >= minBlocks) break;
    }

    let startIdx = firstIdx;
    let endIdx = lastIdx;
    if (endIdx - startIdx + 1 > maxBlocks) {
        const center = Math.floor((firstIdx + lastIdx) / 2);
        startIdx = Math.max(0, center - Math.floor(maxBlocks / 2));
        endIdx = Math.min(total - 1, startIdx + maxBlocks - 1);
    } else if (endIdx - startIdx + 1 < minBlocks) {
        const missing = minBlocks - (endIdx - startIdx + 1);
        const expandBefore = Math.floor(missing / 2);
        startIdx = Math.max(0, startIdx - expandBefore);
        endIdx = Math.min(total - 1, startIdx + minBlocks - 1);
        if (endIdx - startIdx + 1 < minBlocks) {
            startIdx = Math.max(0, endIdx - minBlocks + 1);
        }
    }

    // Preserve `:is(ul, ol) + ...` sibling margin semantics across slice boundary.
    if (startIdx > 0 && /^(?:UL|OL)$/i.test(children[startIdx - 1]?.tagName || '')) {
        startIdx -= 1;
        if (endIdx - startIdx + 1 > maxBlocks && endIdx > startIdx) {
            endIdx -= 1;
        }
    }

    const cs = typeof globalThis.getComputedStyle === 'function' ? globalThis.getComputedStyle(editorDomRoot) : null;
    const padTop = parseFloat(cs?.paddingTop) || 0;
    const padBot = parseFloat(cs?.paddingBottom) || 0;
    const contentTop = rootRect.top + padTop;
    const contentBottom = rootRect.bottom - padBot;

    let topSpacerPx = 0;
    if (startIdx > 0) {
        const firstEl = children[startIdx];
        const firstRect = firstEl.getBoundingClientRect();
        const firstStyle = typeof globalThis.getComputedStyle === 'function' ? globalThis.getComputedStyle(firstEl) : null;
        const mTop = parseFloat(firstStyle?.marginTop) || 0;
        topSpacerPx = Math.max(0, Math.round(firstRect.top - contentTop - mTop));
    }

    let bottomSpacerPx = 0;
    if (endIdx < total - 1) {
        const lastEl = children[endIdx];
        const lastRect = lastEl.getBoundingClientRect();
        const lastStyle = typeof globalThis.getComputedStyle === 'function' ? globalThis.getComputedStyle(lastEl) : null;
        const mBot = parseFloat(lastStyle?.marginBottom) || 0;
        bottomSpacerPx = Math.max(0, Math.round(contentBottom - lastRect.bottom - mBot));
    }

    return { startIdx, endIdx, topSpacerPx, bottomSpacerPx };
}

function createSpacerElement(doc, kind, heightPx) {
    const spacer = doc.createElement('div');
    spacer.className = 'boot-preview-spacer';
    spacer.setAttribute('data-boot-spacer', kind);
    spacer.setAttribute('aria-hidden', 'true');
    spacer.style.cssText = `height:${heightPx}px;pointer-events:none;`;
    return spacer;
}

function buildWindowedSnapshot(editorDomRoot, children, options = {}) {
    const doc = editorDomRoot.ownerDocument || globalThis.document;
    if (!doc) return null;

    const tryPass = (rangeOpts) => {
        const { startIdx, endIdx, topSpacerPx, bottomSpacerPx } = computeWindowRange(editorDomRoot, children, rangeOpts);
        if (endIdx < startIdx) return null;
        const container = doc.createElement('div');
        if (topSpacerPx > 0) {
            container.appendChild(createSpacerElement(doc, 'top', topSpacerPx));
        }
        for (let i = startIdx; i <= endIdx; i += 1) {
            const origChild = children[i];
            const clonedChild = origChild.cloneNode(true);
            syncClonedCheckboxes(origChild, clonedChild);
            container.appendChild(clonedChild);
        }
        if (bottomSpacerPx > 0) {
            container.appendChild(createSpacerElement(doc, 'bottom', bottomSpacerPx));
        }
        const html = sanitizeClonedContainer(container);
        return { html, blockOffset: startIdx };
    };

    const firstPass = tryPass(options);
    if (!firstPass) return null;
    if (firstPass.html.length <= MAX_SINGLE_HTML_CHARS) {
        return firstPass;
    }

    const secondPass = tryPass({ ...options, minBlocks: 8, maxBlocks: 16 });
    if (secondPass && secondPass.html.length <= MAX_SINGLE_HTML_CHARS) {
        return secondPass;
    }
    return null;
}

/**
 * 克隆编辑器 DOM 并剥离瞬态选区类、可编辑属性与危险节点，保留空行
 * ProseMirror-trailingBreak（维持段落高度不塌陷）及三态待办勾选状态。
 * 长文章自动切换为视口窗口切片 + 上下高度占位，避免全量克隆卡顿与 250K 截断。
 */
export function serializeEditorRenderedSnapshot(editorDomRoot, options = {}) {
    if (!editorDomRoot || typeof editorDomRoot.cloneNode !== 'function') return null;
    const children = Array.from(editorDomRoot.children || []);
    const approxHtmlChars = children.length > FULL_SNAPSHOT_BLOCK_LIMIT
        ? FULL_SNAPSHOT_CHAR_HINT + 1
        : (editorDomRoot.innerHTML?.length || 0);

    if (children.length > FULL_SNAPSHOT_BLOCK_LIMIT
        || (children.length > 1 && approxHtmlChars > FULL_SNAPSHOT_CHAR_HINT)) {
        return buildWindowedSnapshot(editorDomRoot, children, options);
    }

    const clone = editorDomRoot.cloneNode(true);
    syncClonedCheckboxes(editorDomRoot, clone);
    const html = sanitizeClonedContainer(clone);
    if (html.length > MAX_SINGLE_HTML_CHARS) {
        if (children.length > 1) {
            return buildWindowedSnapshot(editorDomRoot, children, options);
        }
        return null;
    }
    return { html, blockOffset: 0 };
}

export function serializeEditorRenderedHtml(editorDomRoot, options = {}) {
    const snap = serializeEditorRenderedSnapshot(editorDomRoot, options);
    return snap ? snap.html : null;
}

function readStore(storage) {
    if (!storage || typeof storage.getItem !== 'function') return null;
    try {
        const raw = storage.getItem(RENDERED_SNAPSHOT_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || parsed.version !== RENDERED_SNAPSHOT_VERSION || typeof parsed.entries !== 'object') {
            return null;
        }
        return {
            version: RENDERED_SNAPSHOT_VERSION,
            order: Array.isArray(parsed.order) ? parsed.order.filter(Boolean) : [],
            entries: parsed.entries || {},
        };
    } catch (_error) {
        return null;
    }
}

function writeStore(storage, store) {
    if (!storage || typeof storage.setItem !== 'function') return false;
    const totalChars = (target) =>
        Object.values(target.entries).reduce((sum, item) => sum + String(item?.html || '').length, 0);

    while (store.order.length > MAX_CACHED_ARTICLES || totalChars(store) > MAX_TOTAL_HTML_CHARS) {
        const evicted = store.order.pop();
        if (!evicted) break;
        delete store.entries[evicted];
    }

    const attempt = (target) => {
        try {
            storage.setItem(RENDERED_SNAPSHOT_STORAGE_KEY, JSON.stringify(target));
            return true;
        } catch (_error) {
            return false;
        }
    };

    if (attempt(store)) return true;
    while (store.order.length > 1) {
        const evicted = store.order.pop();
        if (evicted) delete store.entries[evicted];
        if (attempt(store)) return true;
    }
    return false;
}

export function saveRenderedSnapshot(notepadId, markdownContent, editorDomRoot, storage = globalThis.localStorage, options = {}) {
    if (!notepadId || !editorDomRoot) return false;
    const snap = serializeEditorRenderedSnapshot(editorDomRoot, options);
    if (!snap || snap.html === null || hasBrokenMermaidSvgHtml(snap.html)) return false;
    const sig = computeContentSignature(markdownContent);
    const theme = resolveCurrentTheme(editorDomRoot.ownerDocument || globalThis.document);
    const accent = resolveCurrentAccent(storage);
    const store = readStore(storage) || { version: RENDERED_SNAPSHOT_VERSION, order: [], entries: {} };
    store.entries[notepadId] = {
        sig,
        html: snap.html,
        blockOffset: Number(snap.blockOffset) || 0,
        theme,
        accent,
        savedAt: Date.now(),
    };
    store.order = [notepadId, ...store.order.filter((id) => id !== notepadId)];
    return writeStore(storage, store);
}

export function loadRenderedSnapshot(notepadId, expectedContent, storage = globalThis.localStorage) {
    if (!notepadId) return null;
    const store = readStore(storage);
    const entry = store?.entries?.[notepadId];
    if (!entry || typeof entry.html !== 'string') return null;
    if (hasBrokenMermaidSvgHtml(entry.html)) return null;
    const currentTheme = resolveCurrentTheme();
    if (entry.theme && entry.theme !== currentTheme) return null;
    const currentAccent = resolveCurrentAccent(storage);
    if (entry.accent && entry.accent !== currentAccent) return null;
    const expectedSig = computeContentSignature(expectedContent);
    if (entry.sig !== expectedSig) return null;
    return {
        html: entry.html,
        sig: entry.sig,
        theme: entry.theme || currentTheme,
        blockOffset: Number(entry.blockOffset) || 0,
    };
}

export function removeRenderedSnapshot(notepadId, storage = globalThis.localStorage) {
    if (!notepadId) return false;
    const store = readStore(storage);
    if (!store || !store.entries[notepadId]) return false;
    delete store.entries[notepadId];
    store.order = store.order.filter((id) => id !== notepadId);
    return writeStore(storage, store);
}
