/**
 * 文章图片/附件交互层（Tiptap）：图片尺寸菜单（窄/中/宽/自适应）、下载原图、
 * 查看大图 lightbox、删除图片、指针拖拽换位，以及附件链接菜单（下载/删除）。
 * 宽度与类名以 PM 节点 Decoration 应用（不改 DOM、不改存储形态），动作全部走
 * 框架命令（setNodeMarkup / delete / insert），菜单 DOM 挂在插件 view 上，点击
 * 走 view.dom 的 DOM 监听；禁止回到 Markdown 源码做字符串手术 + setValue 全量重刷。
 */
import { Extension, Image, PM, getMarkRange } from './tiptap-runtime.js';
import {
    ARTICLE_FILE_TITLE_PREFIX,
    COMPACT_ARTICLE_IMAGE_WIDTH,
    formatFileSize,
} from './article-file-command.js';
import { AssetApiClient } from './asset-api-client.js';
import { openAttachmentRenamePopover } from './attachment-rename-dialog.js';
import { getFileCategory, FILE_CATEGORIES } from './file-type-icons.js';
import {
    clearTouchPointerActivity,
    isTouchInteraction,
    markTouchPointerActivity,
    preserveViewportScroll,
    releaseEditorFocus,
    settleEditorFocusAfterAction,
} from './tiptap-pointer-focus.js';

const { Plugin, PluginKey } = PM.state;
const { Decoration, DecorationSet } = PM.view;

const ASSET_URL_RE = /\/api\/assets\/([a-f0-9-]{16,64})\/(?:preview|original)(?:$|[?#])/i;
const ASSET_DOWNLOAD_URL_RE = /\/api\/assets\/[a-f0-9-]{16,64}\/download(?:$|[?#])/i;
const CANVAS_PREVIEW_URL_RE = /\/api\/canvases\/([A-Za-z0-9_-]+)\/preview(?:$|[?#])/i;
const CANVAS_TITLE_RE = /(?:^|[\s;])dumbpad-canvas=([A-Za-z0-9_-]+)/i;
const IMAGE_WIDTH_RE = /dumbpad-width=(\d{2,4})/;
const COMPACT_IMAGE_MAX_WIDTH = 180;
const MIN_IMAGE_WIDTH = 120;
const MIN_IMAGE_MAX_WIDTH = 240;
const IMAGE_QUICK_DELETE_SVG = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18"></path><path d="m6 6 12 12"></path></svg>';
const imagePosResolverByEl = new WeakMap();

export function isCompactArticleImageWidth(width) {
    const value = Number(width) || 0;
    return value > 0 && value <= COMPACT_IMAGE_MAX_WIDTH;
}
const DRAG_THRESHOLD_PX = 6;
// 拖拽结束后的 click 抑制、触屏点按后的 click 抑制（与旧编辑器同值）。
const DRAG_CLICK_GUARD_MS = 250;
const TAP_CLICK_GUARD_MS = 450;
// 图表灯箱的缩放参数。
// 打开时永远是「适应屏幕」= 整图可见（用户明确要的默认态），再靠工具条手动
// 放大；所以下限就是 fit，不会出现「比整图还小」的无意义缩放。
const LIGHTBOX_ZOOM_STEP = 1.3;
const LIGHTBOX_MAX_ZOOM = 4;
// 两节点小图按 fit 会被吹到 6 倍，封顶 2.2×。
const LIGHTBOX_FIT_ZOOM_MAX = 2.2;

/**
 * 读 `<svg viewBox="x y w h">` 里的宽高。走属性解析而不是 `viewBox.baseVal`：
 * 后者在 jsdom 里没有实现，而这条路径必须能在纯 DOM 环境里被测到。
 */
export function readViewBoxSize(svg) {
    const raw = String(svg?.getAttribute?.('viewBox') || '').trim();
    if (!raw) return null;
    const parts = raw.split(/[\s,]+/).map(Number);
    if (parts.length !== 4 || !parts.every((value) => Number.isFinite(value))) return null;
    if (!(parts[2] > 0) || !(parts[3] > 0)) return null;
    return { width: parts[2], height: parts[3] };
}

export const articleImageDecorationKey = new PluginKey('dumbpadArticleImageDecorations');
export const articleImageInteractionKey = new PluginKey('dumbpadArticleImageInteractions');

/**
 * 灯箱是「文章级」的单例入口：图片与 mermaid 图表共用同一套蒙层 / 工具条 /
 * 关闭语义，不各自复制一份 UI。当前活跃的编辑器 view 在构造时登记进来，
 * 代码块 NodeView 这类拿不到 view 的地方通过 openArticleLightbox() 调它。
 */
let activeArticleLightbox = null;

/** 打开文章灯箱。payload 见 ArticleImageInteractionView#openMediaLightbox。 */
export function openArticleLightbox(payload) {
    if (!activeArticleLightbox) return false;
    activeArticleLightbox.openMediaLightbox(payload);
    return true;
}

/** title="dumbpad-width=N" → N（0 表示自适应，与旧 getArticleImageWidth 一致）。 */
export function readImageWidth(title) {
    const match = String(title || '').match(IMAGE_WIDTH_RE);
    return match ? Number(match[1]) : 0;
}

/** 从画布节点属性提取画布 ID（支持 title="dumbpad-canvas=<id>" 或 src="/api/canvases/<id>/preview"）。 */
export function extractCanvasIdFromAttrs(attrs) {
    if (!attrs || typeof attrs !== 'object') return '';
    const titleMatch = String(attrs.title || '').match(CANVAS_TITLE_RE);
    if (titleMatch) return titleMatch[1];
    const srcMatch = String(attrs.src || '').match(CANVAS_PREVIEW_URL_RE);
    return srcMatch ? srcMatch[1] : '';
}

/** 从画布预览图提取画布 ID（支持 title="dumbpad-canvas=<id>" 或 src="/api/canvases/<id>/preview"）。 */
export function extractCanvasIdFromImage(image) {
    if (!image?.getAttribute) return '';
    return extractCanvasIdFromAttrs({
        title: image.getAttribute('title'),
        src: image.getAttribute('src')
    });
}

/** 图片 src → 资产 id（旧 getArticleAssetId 的 URL 分支）。 */
export function articleAssetIdFromSource(source) {
    const match = String(source || '').match(ASSET_URL_RE);
    return match ? match[1] : '';
}

/** 旧 isLegacyArticleImage：Base64 内联图片没有资产 id，走 src 自身。 */
export function isLegacyArticleImageSource(source) {
    return /^data:image\//i.test(String(source || ''));
}

/** 旧 decorateArticleImages 的准入判定：只有资产图片（含遗留 Base64）参与装饰与交互。 */
export function isArticleAssetImageSource(source) {
    return Boolean(articleAssetIdFromSource(source)) || isLegacyArticleImageSource(source);
}

/**
 * 附件链接判定：title 以 dumbpad-file=1 开头（/file 与设置里插入的形态），或 href 就是
 * 资产下载 URL（更早的旧数据、或 title 丢失的形态）。命中就走「菜单」，不跟随链接——
 * 附件的 /download 一旦被当成普通链接打开，就直接触发下载了。
 */
export function isArticleFileLink(link) {
    if (!link?.getAttribute) return false;
    if (String(link.getAttribute('title') || '').startsWith(ARTICLE_FILE_TITLE_PREFIX)) return true;
    return ASSET_DOWNLOAD_URL_RE.test(String(link.getAttribute('href') || ''));
}

/**
 * 文章附件胶囊 → 方案 A 浮层的附件描述对象（与设置列表 / Thought 卡同一形态）。
 * title 里的 size / type / name 是插入时写下的元数据（article-file-command.js:93-104）。
 */
export function describeArticleFileLink(link) {
    const href = String(link?.getAttribute?.('href') || '');
    const title = String(link?.getAttribute?.('title') || '');
    const read = (key) => {
        const match = title.match(new RegExp(`(?:^|;)${key}=([^;]*)`));
        if (!match) return '';
        try {
            return decodeURIComponent(match[1]);
        } catch {
            return match[1];
        }
    };
    const label = String(link?.textContent || '').replace(/^\s*\u{1F4CE}\s*/u, '').trim();
    const name = read('name') || (label.includes(' · ') ? label.slice(0, label.lastIndexOf(' · ')).trim() : label) || '附件';
    const idMatch = href.match(/\/api\/assets\/([a-f0-9-]{16,64})\/(?:preview|original|download)(?:$|[?#])/i);
    const id = idMatch ? idMatch[1] : articleAssetIdFromSource(href);
    return {
        id,
        name,
        type: read('type'),
        size: Number(read('size')) || 0,
        originalUrl: id ? `/api/assets/${id}/original` : href,
        downloadUrl: id ? `/api/assets/${id}/download` : href,
    };
}

/**
 * 解析期归一化：旧附件 label 以「📎 」开头（图标已改由 CSS 提供），载入时把这段
 * 装饰前缀从渲染 DOM 的文本节点里去掉，避免出现「主题图标 + 📎」双图标。
 * 只动第一个文本节点，不 flatten 链接内部的其他元素。
 */
export function stripLegacyFileLabelEmoji(element) {
    element.querySelectorAll('a[href]').forEach((link) => {
        if (!isArticleFileLink(link)) return;
        const first = link.firstChild;
        if (!first || first.nodeType !== 3) return;
        const stripped = String(first.nodeValue || '').replace(/^\s*\u{1F4CE}\s*/u, '');
        if (stripped !== first.nodeValue) first.nodeValue = stripped;
    });
}

/** 元素矩形：方法缺失或返回 undefined 时都当作「拿不到」（无布局环境）。 */
function blockRect(element) {
    const rect = element?.getBoundingClientRect?.();
    return rect && typeof rect.top === 'number' ? rect : null;
}

/** 图片 Decoration：资产图片由 DumbPadImage NodeView 自管卡片结构与尺寸类，避免与外框样式冲突。 */
export function buildArticleImageDecorations(state) {
    return DecorationSet.empty;
}

/**
 * 构建资产图片 NodeView：
 * - 外层 `.dumbpad-image-card` 在「小图」(<=180px) 时以精致圆角方卡并排呈现；
 * - 编辑态右上角带轻盈 `×` 快捷删除按钮（阅读态通过 CSS 隐藏）；
 * - 非资产外链图保留裸 `<img>`，维持既有测试契约。
 */
function createArticleImageNodeView({ node, view, getPos }) {
    const initialCanvasId = extractCanvasIdFromAttrs(node.attrs);
    if (initialCanvasId) {
        const card = document.createElement('div');
        card.className = 'dumbpad-canvas-card';
        card.setAttribute('contenteditable', 'false');
        card.setAttribute('role', 'button');
        card.setAttribute('tabindex', '0');

        const header = document.createElement('div');
        header.className = 'dumbpad-canvas-card-header';

        const headerLeft = document.createElement('div');
        headerLeft.className = 'dumbpad-canvas-card-meta';
        headerLeft.innerHTML = `
            <span class="dumbpad-canvas-card-icon" aria-hidden="true">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <rect x="3" y="3" width="18" height="14" rx="2.5"></rect>
                    <path d="M8 21h8"></path>
                    <path d="M12 17v4"></path>
                    <path d="m7.5 11.5 3-3 2.5 2.5 3.5-3.5"></path>
                </svg>
            </span>
            <span class="dumbpad-canvas-card-badge">画布</span>
            <span class="dumbpad-canvas-card-title"></span>
        `;
        const titleSpan = headerLeft.querySelector('.dumbpad-canvas-card-title');

        const headerRight = document.createElement('div');
        headerRight.className = 'dumbpad-canvas-card-actions';

        const openHint = document.createElement('span');
        openHint.className = 'dumbpad-canvas-card-open-hint';
        openHint.textContent = '点击编辑 ↗';

        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.className = 'dumbpad-canvas-card-delete';
        deleteBtn.setAttribute('aria-label', '移除画布卡片');
        deleteBtn.setAttribute('title', '从文章中移除画布卡片');
        deleteBtn.innerHTML = IMAGE_QUICK_DELETE_SVG;

        const stopDeleteDown = (event) => {
            event.preventDefault();
            event.stopPropagation();
        };
        deleteBtn.addEventListener('pointerdown', stopDeleteDown);
        deleteBtn.addEventListener('mousedown', stopDeleteDown);
        deleteBtn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (!view?.editable) return;
            const pos = typeof getPos === 'function' ? getPos() : null;
            if (typeof pos !== 'number' || pos < 0) return;
            const liveNode = view.state.doc.nodeAt(pos);
            if (!liveNode || liveNode.type.name !== 'image') return;
            preserveViewportScroll(view, () => {
                view.dispatch(view.state.tr.delete(pos, pos + liveNode.nodeSize));
            });
            settleEditorFocusAfterAction(view, { keepFocusOnDesktop: true, clearDomSelection: true, event });
            window.toaster?.show?.('已从文章移除画布引用', 'info', false, 1500);
        });

        headerRight.append(openHint, deleteBtn);
        header.append(headerLeft, headerRight);

        const stage = document.createElement('div');
        stage.className = 'dumbpad-canvas-card-stage';

        const img = document.createElement('img');
        img.className = 'dumbpad-canvas-card-img';
        img.draggable = false;
        img.loading = 'lazy';
        img.decoding = 'async';
        stage.appendChild(img);

        card.append(header, stage);

        let currentCanvasId = initialCanvasId;
        const syncCanvasCard = (currentNode) => {
            currentCanvasId = extractCanvasIdFromAttrs(currentNode.attrs);
            const label = String(currentNode.attrs.alt || '未命名画布').trim() || '未命名画布';
            card.dataset.canvasId = currentCanvasId;
            card.setAttribute('aria-label', `打开画布：${label}`);
            titleSpan.textContent = label;
            if (currentNode.attrs.src) img.setAttribute('src', currentNode.attrs.src);
            else img.removeAttribute('src');
            img.setAttribute('alt', label);
            if (currentNode.attrs.title != null) img.setAttribute('title', currentNode.attrs.title);
            else img.removeAttribute('title');
        };
        syncCanvasCard(node);

        const triggerOpen = (event) => {
            if (event.target?.closest?.('.dumbpad-canvas-card-delete')) return;
            event.preventDefault();
            event.stopPropagation();
            if (!currentCanvasId) return;
            window.dispatchEvent(new CustomEvent('dumbpad:open-canvas', {
                detail: { canvasId: currentCanvasId, fromArticle: true }
            }));
        };
        card.addEventListener('click', triggerOpen);
        card.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
                triggerOpen(event);
            }
        });

        return {
            dom: card,
            stopEvent: (event) => Boolean(event?.target?.closest?.('.dumbpad-canvas-card-delete')),
            update(updatedNode) {
                if (updatedNode.type !== node.type) return false;
                if (!extractCanvasIdFromAttrs(updatedNode.attrs)) return false;
                syncCanvasCard(updatedNode);
                return true;
            },
        };
    }

    if (!isArticleAssetImageSource(node.attrs.src)) {
        const img = document.createElement('img');
        const syncExternal = (currentNode) => {
            if (currentNode.attrs.src) img.setAttribute('src', currentNode.attrs.src);
            else img.removeAttribute('src');
            if (currentNode.attrs.alt != null) img.setAttribute('alt', currentNode.attrs.alt);
            else img.removeAttribute('alt');
            if (currentNode.attrs.title != null) img.setAttribute('title', currentNode.attrs.title);
            else img.removeAttribute('title');
            img.draggable = false;
        };
        syncExternal(node);
        return {
            dom: img,
            update(updatedNode) {
                if (updatedNode.type !== node.type) return false;
                if (isArticleAssetImageSource(updatedNode.attrs.src)) return false;
                syncExternal(updatedNode);
                return true;
            },
        };
    }

    const card = document.createElement('div');
    card.className = 'dumbpad-image-card';

    const img = document.createElement('img');
    img.className = 'dumbpad-article-image';
    img.draggable = false;

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'dumbpad-image-quick-delete';
    deleteBtn.setAttribute('contenteditable', 'false');
    deleteBtn.setAttribute('aria-label', '删除图片');
    deleteBtn.setAttribute('title', '删除图片');
    deleteBtn.innerHTML = IMAGE_QUICK_DELETE_SVG;

    const stopQuickDeleteDown = (event) => {
        if (event.type === 'pointerdown') {
            if (event.pointerType === 'mouse') clearTouchPointerActivity();
            else if (event.pointerType) markTouchPointerActivity();
        }
        event.preventDefault();
        event.stopPropagation();
    };
    deleteBtn.addEventListener('pointerdown', stopQuickDeleteDown);
    deleteBtn.addEventListener('mousedown', stopQuickDeleteDown);
    deleteBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!view?.editable) return;
        if (event.pointerType === 'mouse') clearTouchPointerActivity();
        else if (event.pointerType) markTouchPointerActivity();
        const pos = typeof getPos === 'function' ? getPos() : null;
        if (typeof pos !== 'number' || pos < 0) return;
        const liveNode = view.state.doc.nodeAt(pos);
        if (!liveNode || liveNode.type.name !== 'image') return;
        preserveViewportScroll(view, () => {
            view.dispatch(view.state.tr.delete(pos, pos + liveNode.nodeSize));
        });
        settleEditorFocusAfterAction(view, { keepFocusOnDesktop: true, clearDomSelection: true, event });
        window.toaster?.show?.('已删除图片', 'info', false, 1500);
    });

    card.append(img, deleteBtn);
    imagePosResolverByEl.set(card, getPos);
    imagePosResolverByEl.set(img, getPos);

    const syncAssetImage = (currentNode) => {
        if (currentNode.attrs.src) img.setAttribute('src', currentNode.attrs.src);
        else img.removeAttribute('src');
        img.setAttribute('alt', currentNode.attrs.alt ?? '');
        if (currentNode.attrs.title != null) img.setAttribute('title', currentNode.attrs.title);
        else img.removeAttribute('title');

        const width = readImageWidth(currentNode.attrs.title);
        const compact = isCompactArticleImageWidth(width);
        card.classList.toggle('is-compact', compact);
        card.dataset.imageSize = compact ? 'compact' : (width ? 'sized' : 'auto');
        if (width) {
            img.style.width = `${width}px`;
        } else {
            img.style.removeProperty('width');
        }
    };

    syncAssetImage(node);

    return {
        dom: card,
        update(updatedNode) {
            if (updatedNode.type !== node.type) return false;
            if (!isArticleAssetImageSource(updatedNode.attrs.src)) return false;
            syncAssetImage(updatedNode);
            return true;
        },
        stopEvent(event) {
            return Boolean(event?.target?.closest?.('.dumbpad-image-quick-delete'));
        },
        ignoreMutation(mutation) {
            return mutation.target === card || mutation.target === deleteBtn || deleteBtn.contains(mutation.target);
        },
        destroy() {
            imagePosResolverByEl.delete(card);
            imagePosResolverByEl.delete(img);
        },
    };
}

/**
 * 图片节点：
 * - 不作为原生 draggable（HTML5 拖拽在触屏不可用，且与 contenteditable 选区
 *   模型冲突）。换位统一由插件 view 的指针流程完成，落到单个框架事务。
 * - `allowBase64`：旧笔记里的内联 Base64 图片必须继续可读（内核默认
 *   `allowBase64: false`，`img[src^="data:"]` 会被 schema 直接丢掉，等于静默
 *   删除用户内容）。
 * - markdown 序列化：内核自带的 image 序列化不回 `closeBlock`，块级图片后面
 *   的下一个块会粘在图片 markdown 后面（`![图](url)\n\n段落` → `![图](url)段落`，
 *   重新解析后图文合并）。这里逐字节复刻内核实现并补上块分隔。
 */
export const DumbPadImage = Image.configure({ allowBase64: true }).extend({
    draggable: false,

    addNodeView() {
        return ({ node, view, getPos }) => createArticleImageNodeView({ node, view, getPos });
    },

    addStorage() {
        return {
            markdown: {
                serialize(state, node) {
                    const src = String(node.attrs.src || '').replace(/[()]/g, '\\$&');
                    const alt = state.esc(String(node.attrs.alt || ''));
                    const title = node.attrs.title
                        ? ` "${String(node.attrs.title).replace(/"/g, '\\"')}"`
                        : '';
                    state.write(`![${alt}](${src}${title})`);
                    state.closeBlock(node);
                },
            },
        };
    },
});

/**
 * 附件链接：给 link mark 加一个只渲染不存储的全局属性——title 以
 * dumbpad-file=1 开头时在 <a> 上输出 dumbpad-article-file 类（styles.css 的
 * 附件胶囊样式与点击菜单都依赖该类）。属性本身不进 markdown 序列化。
 */
export const DumbPadArticleFileLink = Extension.create({
    name: 'dumbpadArticleFileLink',

    addGlobalAttributes() {
        return [
            {
                types: ['link'],
                attributes: {
                    articleFileClass: {
                        default: null,
                        parseHTML: (element) => {
                            if (!isArticleFileLink(element)) return null;
                            const title = element.getAttribute('title') || '';
                            const href = element.getAttribute('href') || '';
                            const typeMatch = title.match(/(?:^|;)type=([^;]+)/);
                            const nameMatch = title.match(/(?:^|;)name=([^;]+)/);
                            const mimeType = typeMatch ? decodeURIComponent(typeMatch[1]) : '';
                            let name = nameMatch ? decodeURIComponent(nameMatch[1]) : '';
                            if (!name) {
                                const text = (element.textContent || '').replace(/^\s*\u{1F4CE}\s*/u, '').trim();
                                name = text.includes(' · ') ? text.slice(0, text.lastIndexOf(' · ')).trim() : text;
                            }
                            const cat = getFileCategory(name || href, mimeType);
                            return cat.id;
                        },
                        // 与 isArticleFileLink 同一套判定：title 标了附件，或 href 就是资产
                        // 下载 URL（旧数据 / title 丢失的形态）都要拿到 chip 样式与 download。
                        renderHTML: (attributes) => {
                            const title = String(attributes.title || '');
                            const href = String(attributes.href || '');
                            const isFile = title.startsWith(ARTICLE_FILE_TITLE_PREFIX)
                                || ASSET_DOWNLOAD_URL_RE.test(href);
                            if (!isFile) return {};

                            const catId = attributes.articleFileClass;
                            let cat = (catId && FILE_CATEGORIES[catId]) ? FILE_CATEGORIES[catId] : null;
                            if (!cat) {
                                const typeMatch = title.match(/(?:^|;)type=([^;]+)/);
                                const nameMatch = title.match(/(?:^|;)name=([^;]+)/);
                                const mimeType = typeMatch ? decodeURIComponent(typeMatch[1]) : '';
                                const name = nameMatch ? decodeURIComponent(nameMatch[1]) : '';
                                cat = getFileCategory(name || href, mimeType);
                            }

                            return {
                                class: 'dumbpad-article-file',
                                download: '',
                                'data-file-category': cat.id,
                                style: `--file-theme: ${cat.color};`,
                            };
                        },
                    },
                },
            },
        ];
    },

    // 解析期归一化挂在这里（Extension 的 storage.markdown.parse 同样被
    // tiptap-markdown 的解析器收集，与 tiptap-extensions.js 的 updateDOM 同机制）：
    // 旧附件 label 的「📎 」前缀在载入时去掉，图标统一由 CSS 提供。
    addStorage() {
        return {
            markdown: {
                parse: {
                    updateDOM: (element) => stripLegacyFileLabelEmoji(element),
                },
            },
        };
    },
});

export const TiptapImageInteractions = Extension.create({
    name: 'tiptapImageInteractions',

    addProseMirrorPlugins() {
        return [
            new Plugin({
                key: articleImageDecorationKey,
                props: {
                    decorations: (state) => buildArticleImageDecorations(state),
                },
            }),
            new Plugin({
                key: articleImageInteractionKey,
                view: (editorView) => new ArticleImageInteractionView(editorView),
            }),
        ];
    },
});

/** 尺寸菜单/lightbox/附件菜单的 DOM 生命周期与交互。 */
class ArticleImageInteractionView {
    constructor(view) {
        this.view = view;
        this.activeImage = null;
        this.activeFileLink = null;
        this.drag = null;
        this.tap = null;
        this.fileTap = null;
        this.lastDragAt = 0;
        this.lastTapAt = 0;
        this.lastFileTapAt = 0;

        this.sizeMenu = this.buildSizeMenu();
        this.lightbox = this.buildLightbox();
        this.fileMenu = this.buildFileMenu();
        this.lightboxBlobUrl = '';
        this.lightboxSvgBox = null;
        this.lightboxZoom = 1;
        this.lightboxOffset = { x: 0, y: 0 };
        this.lightboxPointers = new Map();
        this.lightboxPinch = null;
        this.lightboxLastTap = null;
        // 转屏/改窗口后「适应屏幕」的倍数会变：把当前缩放重新夹进新区间，
        // 否则横屏打开、竖屏看会停在旧倍数上（图要么出框要么缩成一条）。
        this.handleLightboxResize = () => {
            if (this.lightbox.hidden || !this.lightboxSvgBox) return;
            const { min, max } = this.lightboxZoomRange();
            this.lightboxZoom = Math.min(max, Math.max(min, this.lightboxZoom || 1));
            this.applyLightboxTransform();
        };
        window.addEventListener('resize', this.handleLightboxResize);
        window.addEventListener('orientationchange', this.handleLightboxResize);
        // 图表 NodeView 拿不到 view，靠这个单例入口复用同一个灯箱。
        activeArticleLightbox = this;

        this.handleClick = (event) => this.onClick(event);
        this.handleDblClick = (event) => this.onDblClick(event);
        this.handlePointerDown = (event) => this.onPointerDown(event);
        this.handlePointerMove = (event) => this.onPointerMove(event);
        this.handlePointerUp = (event) => this.onPointerUp(event);
        // <img> 的原生拖拽默认开启（schema 的 draggable:false 只关掉 PM 自己的
        // 节点拖拽），会把内容拖出编辑器或触发 drop 插入。与旧
        // bindArticleImageDragging 一致：拦掉原生拖拽，换位交给指针流程。
        this.handleDragStart = (event) => {
            if (!this.view.editable) return;
            const image = event.target?.closest?.('img');
            if (image && isArticleAssetImageSource(image.getAttribute('src'))) {
                event.preventDefault();
                return;
            }
            // 附件链接同理：原生拖拽会把它当文本拖走并触发 drop 插入。
            const fileLink = event.target?.closest?.('a[href]');
            if (fileLink && isArticleFileLink(fileLink)) event.preventDefault();
        };
        // 点编辑器其他位置/其他面板时收起浮层（旧 ensureArticleImageSizeMenu /
        // ensureArticleFileMenu 的 document 级 mousedown 兜底）。触发元素自身
        // 例外：触屏点按会在 pointerup 之后补发兼容 mousedown，否则刚打开的菜单
        // 会被同一次点按立刻关掉。
        this.handleDocumentMousedown = (event) => {
            if (!this.sizeMenu.hidden
                && !this.sizeMenu.contains(event.target)
                && event.target !== this.activeImage) {
                this.hideSizeMenu();
            }
            if (!this.fileMenu.hidden
                && !this.fileMenu.contains(event.target)
                && event.target !== this.activeFileLink) {
                this.hideFileMenu();
            }
        };
        this.handleDocumentPointerDown = (event) => {
            if (event.pointerType === 'mouse' || !event.pointerType) return;
            markTouchPointerActivity();
            if (!this.sizeMenu.hidden
                && !this.sizeMenu.contains(event.target)
                && event.target !== this.activeImage) {
                this.hideSizeMenu();
            }
            if (!this.fileMenu.hidden
                && !this.fileMenu.contains(event.target)
                && event.target !== this.activeFileLink) {
                this.hideFileMenu();
            }
        };
        this.handleDocumentKeydown = (event) => {
            if (event.key !== 'Escape') return;
            if (!this.lightbox.hidden) {
                event.preventDefault();
                event.stopPropagation();
                this.closeLightbox();
                return;
            }
            if (!this.sizeMenu.hidden) {
                event.preventDefault();
                event.stopPropagation();
                this.hideSizeMenu();
                return;
            }
            if (!this.fileMenu.hidden) {
                event.preventDefault();
                event.stopPropagation();
                this.hideFileMenu();
            }
        };
        // 软键盘开合与滚动重算位置：菜单是 fixed 定位，键盘或页面滚动时
        // 按锚元素重新夹取位置，避免浮层停在原地与目标图片/附件脱节。
        this.handleViewportResize = () => {
            if (!this.sizeMenu.hidden && this.activeImage?.isConnected) {
                this.positionMenuUnderElement(this.sizeMenu, this.activeImage, 210);
            }
            if (!this.fileMenu.hidden && this.activeFileLink?.isConnected) {
                this.positionMenuUnderElement(this.fileMenu, this.activeFileLink, 68);
            }
        };
        this.handleScroll = () => this.handleViewportResize();
        window.visualViewport?.addEventListener('resize', this.handleViewportResize);
        window.visualViewport?.addEventListener('scroll', this.handleScroll);
        window.addEventListener('resize', this.handleViewportResize, { passive: true });
        window.addEventListener('scroll', this.handleScroll, { capture: true, passive: true });

        // 与旧 bindArticleImageInteractions 同机制：直接在 view.dom 挂 DOM 监听。
        // 不用 PM 的 handleClick prop——它依赖 PM 鼠标管线（posAtCoords /
        // view.mouseDown 状态机），无布局环境不可靠。
        // click 挂在**捕获阶段**：抢在同节点其它冒泡监听（选区菜单等）之前拿到这次点击，
        // 并对附件/裸链做 preventDefault + stopPropagation。注意这**不足以**对付 Tiptap 的
        // Link 扩展：它的 PM handleClick 由 prosemirror-view 在 mouseup 里派发，早于 click
        // 事件本身，任何 click 阶段的拦截都追不上，只能通过关掉 openOnClick 解决
        // （见 public/tiptap-editor.js 的 StarterKit 配置）。
        view.dom.addEventListener('click', this.handleClick, true);
        view.dom.addEventListener('dblclick', this.handleDblClick, true);
        view.dom.addEventListener('pointerdown', this.handlePointerDown);
        view.dom.addEventListener('pointermove', this.handlePointerMove);
        view.dom.addEventListener('pointerup', this.handlePointerUp);
        view.dom.addEventListener('pointercancel', this.handlePointerUp);
        view.dom.addEventListener('dragstart', this.handleDragStart);
        document.addEventListener('keydown', this.handleDocumentKeydown);
        document.addEventListener('mousedown', this.handleDocumentMousedown);
        document.addEventListener('pointerdown', this.handleDocumentPointerDown);
    }

    /** 源码模式：编辑器 DOM 仍在（只是 display:none），菜单必须自己收起。 */
    isSourceMode() {
        return this.view.dom.closest?.('.typora-editor-shell')?.classList.contains('is-source-mode') === true;
    }

    /** 每次状态更新后清理失效浮层：目标元素被重绘/切笔记后菜单不能留在屏幕上。 */
    update() {
        if (!this.sizeMenu.hidden && (!this.activeImage?.isConnected || this.isSourceMode())) {
            this.hideSizeMenu();
        }
        if (!this.fileMenu.hidden && (!this.activeFileLink?.isConnected || this.isSourceMode())) {
            this.hideFileMenu();
        }
    }

    /* ---------------- DOM 构建（沿用旧编辑器的类名与结构，CSS 零改动） ---------------- */

    buildSizeMenu() {
        const menu = document.createElement('div');
        menu.className = 'article-image-size-menu';
        menu.hidden = true;
        menu.innerHTML = `
            <button type="button" data-image-width="${COMPACT_ARTICLE_IMAGE_WIDTH}" title="小图">小图</button>
            <button type="button" data-image-width="360" title="窄">窄</button>
            <button type="button" data-image-width="720" title="中">中</button>
            <button type="button" data-image-width="1080" title="宽">宽</button>
            <button type="button" data-image-width="0" title="自适应">自适应</button>
            <span class="article-image-size-menu-divider" aria-hidden="true"></span>
            <a class="article-image-download" data-image-download download title="下载原图" aria-label="下载原图">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"></path><path d="m7 10 5 5 5-5"></path><path d="M5 21h14"></path></svg>
            </a>
            <button type="button" class="article-image-fullscreen" data-image-fullscreen title="查看大图" aria-label="查看大图">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3H3v5"></path><path d="M16 3h5v5"></path><path d="M21 16v5h-5"></path><path d="M3 16v5h5"></path></svg>
            </button>
            <button type="button" class="article-image-rename" data-image-rename title="重命名图片 / 描述" aria-label="重命名图片 / 描述">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"></path></svg>
            </button>
            <button type="button" class="article-image-delete" data-image-delete title="删除图片" aria-label="删除图片">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"></path><path d="M8 6V4h8v2"></path><path d="M19 6l-1 14H6L5 6"></path><path d="M10 11v5"></path><path d="M14 11v5"></path></svg>
            </button>
        `;
        // 菜单内的按下不能让编辑器失焦（否则桌面选区/图片节点状态丢失）。
        menu.addEventListener('pointerdown', (event) => {
            if (event.pointerType === 'mouse') clearTouchPointerActivity();
            else if (event.pointerType) markTouchPointerActivity();
        });
        menu.addEventListener('mousedown', (event) => event.preventDefault());
        menu.addEventListener('click', (event) => {
            if (event.pointerType === 'mouse') clearTouchPointerActivity();
            else if (event.pointerType) markTouchPointerActivity();
            if (event.target.closest('[data-image-fullscreen]')) {
                const image = this.activeImage;
                if (!image) return;
                this.hideSizeMenu();
                this.openLightbox(image);
                return;
            }
            if (event.target.closest('[data-image-rename]')) {
                this.renameImage();
                return;
            }
            if (event.target.closest('[data-image-delete]')) {
                this.deleteImage();
                return;
            }
            const button = event.target.closest('[data-image-width]');
            if (!button) return;
            this.setImageWidth(Number(button.dataset.imageWidth || 0));
        });
        document.body.appendChild(menu);
        return menu;
    }

    buildLightbox() {
        const lightbox = document.createElement('div');
        lightbox.className = 'article-image-lightbox';
        lightbox.hidden = true;
        lightbox.tabIndex = -1;
        lightbox.setAttribute('role', 'dialog');
        lightbox.setAttribute('aria-modal', 'true');
        lightbox.setAttribute('aria-label', '文章图片预览');
        lightbox.innerHTML = `
            <div class="article-image-lightbox-bar">
                <span class="article-image-lightbox-name"></span>
                <div class="article-image-lightbox-zoom" hidden role="group" aria-label="图表缩放">
                    <button type="button" data-zoom="out" title="缩小" aria-label="缩小">−</button>
                    <span class="article-image-lightbox-pct" aria-live="polite">100%</span>
                    <button type="button" data-zoom="in" title="放大" aria-label="放大">＋</button>
                    <button type="button" data-zoom="fit" title="适应屏幕" aria-label="适应屏幕">适应</button>
                </div>
                <a class="article-image-lightbox-download" download title="下载原图" aria-label="下载原图">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"></path><path d="m7 10 5 5 5-5"></path><path d="M5 21h14"></path></svg>
                </a>
                <button type="button" class="article-image-lightbox-close" title="关闭" aria-label="关闭图片预览">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18"></path><path d="m6 6 12 12"></path></svg>
                </button>
            </div>
            <div class="article-image-lightbox-stage">
                <img class="article-image-lightbox-image" alt="">
                <div class="article-image-lightbox-svg" hidden>
                    <div class="article-image-lightbox-canvas"></div>
                </div>
            </div>
        `;
        lightbox.addEventListener('click', (event) => {
            if (event.target === lightbox) this.closeLightbox();
        });
        lightbox.querySelector('.article-image-lightbox-close').addEventListener('click', () => this.closeLightbox());
        lightbox.querySelector('.article-image-lightbox-zoom').addEventListener('click', (event) => {
            const button = event.target.closest('[data-zoom]');
            if (!button) return;
            const action = button.dataset.zoom;
            if (action === 'fit') this.resetLightboxZoom();
            else if (action === 'in') this.zoomLightboxBy(LIGHTBOX_ZOOM_STEP);
            else if (action === 'out') this.zoomLightboxBy(1 / LIGHTBOX_ZOOM_STEP);
        });
        this.bindLightboxGestures(lightbox);
        document.body.appendChild(lightbox);
        return lightbox;
    }

    buildFileMenu() {
        const menu = document.createElement('div');
        menu.className = 'article-file-menu';
        menu.hidden = true;
        menu.setAttribute('role', 'toolbar');
        menu.setAttribute('aria-label', '附件操作');
        menu.innerHTML = `
            <button type="button" class="article-file-download" data-file-view title="浏览 / 编辑附件" aria-label="浏览 / 编辑附件">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>
            </button>
            <button type="button" class="article-file-rename" data-file-rename title="重命名附件" aria-label="重命名附件">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"></path></svg>
            </button>
            <a class="article-file-download" data-file-download download title="下载附件" aria-label="下载附件">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"></path><path d="m7 10 5 5 5-5"></path><path d="M5 21h14"></path></svg>
            </a>
            <button type="button" class="article-file-delete" data-file-delete title="删除附件" aria-label="删除附件">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"></path><path d="M8 6V4h8v2"></path><path d="M19 6l-1 14H6L5 6"></path><path d="M10 11v5"></path><path d="M14 11v5"></path></svg>
            </button>
        `;
        menu.addEventListener('pointerdown', (event) => {
            if (event.pointerType === 'mouse') clearTouchPointerActivity();
            else if (event.pointerType) markTouchPointerActivity();
        });
        menu.addEventListener('mousedown', (event) => event.preventDefault());
        menu.addEventListener('click', (event) => {
            if (event.pointerType === 'mouse') clearTouchPointerActivity();
            else if (event.pointerType) markTouchPointerActivity();
            if (event.target.closest('[data-file-view]')) {
                const link = this.activeFileLink;
                this.hideFileMenu();
                if (link && typeof window.openAttachmentViewer === 'function') {
                    window.openAttachmentViewer(describeArticleFileLink(link), link);
                }
                return;
            }
            if (event.target.closest('[data-file-rename]')) {
                this.renameFileLink();
                return;
            }
            if (!event.target.closest('[data-file-delete]')) return;
            this.deleteFileLink(event);
        });
        document.body.appendChild(menu);
        return menu;
    }

    /* ---------------- 位置解析 ---------------- */

    /** 渲染元素 → 图片节点位置（优先 NodeView getPos，兜底 posAtDOM，不猜文本）。 */
    imagePos(element) {
        if (!element?.isConnected) return null;
        const card = element.closest?.('.dumbpad-image-card') || element;
        const resolver = imagePosResolverByEl.get(element) || imagePosResolverByEl.get(card);
        if (typeof resolver === 'function') {
            try {
                const pos = resolver();
                if (typeof pos === 'number' && pos >= 0) {
                    const node = this.view.state.doc.nodeAt(pos);
                    if (node && node.type.name === 'image') return pos;
                }
            } catch (_error) {
                // 回退到 posAtDOM
            }
        }
        try {
            const pos = this.view.posAtDOM(card, 0);
            const doc = this.view.state.doc;
            for (const candidate of [pos, pos - 1]) {
                if (candidate >= 0 && candidate < doc.content.size) {
                    const node = doc.nodeAt(candidate);
                    if (node && node.type.name === 'image') return candidate;
                }
            }
            return null;
        } catch (_error) {
            // 无布局环境或元素已被重绘替换：动作放弃，不猜位置。
            return null;
        }
    }

    /** 顶层独占块的图片（旧 getArticleImageBlock）：嵌套在列表/表格里不参与拖拽。 */
    isStandaloneImage(pos) {
        const $pos = this.view.state.doc.resolve(pos);
        return $pos.depth === 0 && $pos.nodeAfter?.type.name === 'image';
    }

    /**
     * 渲染元素 → 链接文本范围（旧 deleteArticleFile 的框架版）。以渲染元素自身的
     * DOM 范围为准：链接只有一个字符、或紧邻另一个属性不同的链接时，`pos+1` 可能
     * 落在邻居的 mark 上，mark 反查会命中错误的那一个（只作为兜底）。
     */
    linkRange(element) {
        try {
            const doc = this.view.state.doc;
            const start = this.view.posAtDOM(element, 0);
            const end = this.view.posAtDOM(element, element.childNodes.length);
            if (end > start && end <= doc.content.size) return { from: start, to: end };
            const linkType = this.view.state.schema.marks.link;
            for (const candidate of [Math.min(start + 1, doc.content.size), start]) {
                const range = getMarkRange(doc.resolve(candidate), linkType);
                if (range) return range;
            }
            return null;
        } catch (_error) {
            return null;
        }
    }

    /** 指针位置 → 目标块的落点（顶层块边界 + 上下半区）。 */
    resolveDropTarget(event) {
        const blocks = Array.from(this.view.dom.children || []);
        if (!blocks.length) return null;
        const hit = this.topLevelBlockElement(event);
        if (hit) {
            const rect = blockRect(hit);
            if (hit.classList?.contains?.('dumbpad-image-card') && hit.classList?.contains?.('is-compact')) {
                const after = rect?.width ? event.clientX > rect.left + rect.width / 2 : false;
                return {
                    ...this.dropTargetFor(hit, after ? 'after' : 'before'),
                    inlineTile: true,
                };
            }
            // 与旧 getArticleImageDropTarget 一致：拿不到高度时算「插入到块之前」。
            const after = rect?.height ? event.clientY > rect.top + rect.height / 2 : false;
            return this.dropTargetFor(hit, after ? 'after' : 'before');
        }
        // 指针不在任何顶层块内（文末空白、容器内边距、浮动 UI 上）：按旧
        // getArticleImageDropTarget 的兜底判定首/末块或垂直最近的块，否则把图片
        // 拖到文末会静默变成 no-op。
        const first = blocks[0];
        const last = blocks[blocks.length - 1];
        const firstRect = blockRect(first);
        const lastRect = blockRect(last);
        if (firstRect && event.clientY <= firstRect.top) return this.dropTargetFor(first, 'before');
        if (lastRect && event.clientY >= lastRect.bottom) return this.dropTargetFor(last, 'after');
        let nearest = first;
        let nearestDistance = Infinity;
        for (const block of blocks) {
            const rect = blockRect(block);
            if (!rect) continue;
            const distance = Math.abs(event.clientY - (rect.top + rect.height / 2));
            if (distance < nearestDistance) {
                nearest = block;
                nearestDistance = distance;
            }
        }
        const nearestRect = blockRect(nearest);
        const afterNearest = nearestRect?.height ? event.clientY > nearestRect.top + nearestRect.height / 2 : true;
        return this.dropTargetFor(nearest, afterNearest ? 'after' : 'before');
    }

    /**
     * 顶层块 DOM + 前/后 → 文档落点。按 doc 子节点顺序用 `nodeDOM` 身份比对定位
     * ——不能用 `posAtDOM(block, 0)`：它对非叶子块返回的是「块内容起点」（起点 + 1），
     * 空段落会解析成 null（拖拽静默失效），非空段落会算成块内位置（插入时把段落切开）。
     */
    dropTargetFor(block, placement) {
        const doc = this.view.state.doc;
        let pos = 0;
        for (let index = 0; index < doc.childCount; index += 1) {
            const node = doc.child(index);
            if (this.view.nodeDOM(pos) === block) {
                return {
                    pos: placement === 'after' ? pos + node.nodeSize : pos,
                    element: block,
                    placement,
                };
            }
            pos += node.nodeSize;
        }
        return null;
    }

    topLevelBlockElement(event) {
        const fromPoint = typeof document.elementFromPoint === 'function'
            ? document.elementFromPoint(event.clientX, event.clientY)
            : null;
        let element = fromPoint;
        while (element && element.parentElement !== this.view.dom) element = element.parentElement;
        return element?.parentElement === this.view.dom ? element : null;
    }

    /* ---------------- 图片尺寸菜单 ---------------- */

    maxImageWidth() {
        // 与旧 setArticleImageWidth 一致：内容区宽度兜底到视口宽度。
        const rootWidth = Number(this.view.dom.clientWidth || 0);
        return Math.max(MIN_IMAGE_MAX_WIDTH, Math.floor(rootWidth || window.innerWidth - 48));
    }

    openSizeMenu(image) {
        const pos = this.imagePos(image);
        if (pos === null) return;
        this.activeImage = image;
        const node = this.view.state.doc.nodeAt(pos);
        const currentWidth = readImageWidth(node?.attrs?.title ?? image.getAttribute('title'));
        this.sizeMenu.querySelectorAll('[data-image-width]').forEach((btn) => {
            const btnWidth = Number(btn.dataset.imageWidth || 0);
            const isActive = (btnWidth === COMPACT_ARTICLE_IMAGE_WIDTH && isCompactArticleImageWidth(currentWidth))
                || (btnWidth === currentWidth);
            btn.classList.toggle('is-active', isActive);
            btn.setAttribute('aria-pressed', String(isActive));
        });
        const assetId = articleAssetIdFromSource(image.getAttribute('src'));
        const download = this.sizeMenu.querySelector('[data-image-download]');
        download.href = assetId
            ? `/api/assets/${assetId}/download`
            : (image.getAttribute('src') || '');
        download.download = image.getAttribute('alt') || '图片';
        // **必须先显示再定位**：`[hidden]` 是 `display: none`，隐藏状态下
        // offsetWidth/offsetHeight 恒为 0，定位会退回写死的 fallbackWidth
        // （210），而实际宽度 283——居中公式 (rect.width - menuWidth) / 2
        // 少算 73px，菜单就偏右 37px。用户看到的现象是「第一次点击偏移、
        // 再点一次才居中」：第二次点按时菜单已经可见，量得到真实宽度。
        // 同一任务内紧接着写 left/top 不会闪烁——布局与绘制都在任务结束后。
        this.sizeMenu.hidden = false;
        this.positionMenuUnderElement(this.sizeMenu, image, 210);
    }

    hideSizeMenu() {
        this.sizeMenu.hidden = true;
        this.activeImage = null;
    }

    /** 四档宽度：窄/中/宽写 title="dumbpad-width=N"，自适应清空 title。 */
    setImageWidth(requestedWidth) {
        const image = this.activeImage;
        const pos = image ? this.imagePos(image) : null;
        // 菜单先收起：图片元素已被重绘/切走时位置反查会失败，早退不能把浮层留在屏幕上。
        this.hideSizeMenu();
        if (pos === null) return;
        const node = this.view.state.doc.nodeAt(pos);
        if (!node || node.type.name !== 'image') return;
        const maxWidth = this.maxImageWidth();
        const width = requestedWidth
            ? Math.min(Math.max(MIN_IMAGE_WIDTH, requestedWidth), maxWidth)
            : 0;
        const attrs = { ...node.attrs, title: width ? `dumbpad-width=${width}` : null };
        preserveViewportScroll(this.view, () => {
            this.view.dispatch(this.view.state.tr.setNodeMarkup(pos, undefined, attrs));
        });
        if (isTouchInteraction(this.view)) {
            releaseEditorFocus(this.view);
        }
    }

    deleteImage() {
        const image = this.activeImage;
        const pos = image ? this.imagePos(image) : null;
        this.hideSizeMenu();
        if (pos === null) return;
        const node = this.view.state.doc.nodeAt(pos);
        if (!node) return;
        preserveViewportScroll(this.view, () => {
            this.view.dispatch(this.view.state.tr.delete(pos, pos + node.nodeSize));
        });
        settleEditorFocusAfterAction(this.view, { keepFocusOnDesktop: true, clearDomSelection: true });
        window.toaster?.show?.('已删除图片', 'info', false, 1500);
    }

    async renameImage() {
        const image = this.activeImage;
        const pos = image ? this.imagePos(image) : null;
        const anchorRect = image?.getBoundingClientRect?.() || null;
        this.hideSizeMenu();
        if (pos === null) return;
        const node = this.view.state.doc.nodeAt(pos);
        if (!node || node.type.name !== 'image') return;
        const src = String(node.attrs.src || '');
        const assetId = articleAssetIdFromSource(src);
        const currentName = String(node.attrs.alt || '图片');

        let nextName = currentName;
        const dialogResult = await openAttachmentRenamePopover({
            anchorEl: image,
            anchorRect,
            align: 'center',
            currentName,
            kind: 'image',
            mimeType: 'image/*',
            title: assetId ? '重命名图片' : '编辑图片名称',
            showSyncOption: Boolean(assetId),
            defaultSync: Boolean(assetId),
            trigger: image,
            onConfirm: async ({ name, syncReferences }) => {
                if (assetId && syncReferences) {
                    const serverResult = typeof window.dumbpadRenameAsset === 'function'
                        ? await window.dumbpadRenameAsset({
                            assetId,
                            currentName,
                            kind: 'image',
                            mimeType: 'image/*',
                            nextName: name,
                            syncReferences: true,
                        })
                        : await new AssetApiClient().renameAsset(assetId, name, { syncReferences: true });
                    nextName = serverResult?.asset?.name || name;
                    return serverResult;
                }
                nextName = name;
                return { name };
            },
        });

        if (!dialogResult) return;
        // 服务端同步如果已把当前文章重新加载到位，文档中该节点 alt 已是新值，跳过重复写入。
        const currentDoc = this.view.state.doc;
        let targetPos = null;
        let targetNode = null;
        if (pos >= 0 && pos < currentDoc.content.size) {
            const atOld = currentDoc.nodeAt(pos);
            if (atOld?.type.name === 'image' && atOld.attrs.src === src) {
                targetPos = pos;
                targetNode = atOld;
            }
        }
        let didRename = false;
        if (targetNode && targetNode.attrs.alt !== nextName) {
            preserveViewportScroll(this.view, () => {
                this.view.dispatch(this.view.state.tr.setNodeMarkup(targetPos, undefined, {
                    ...targetNode.attrs,
                    alt: nextName,
                }));
            });
            didRename = true;
        }
        settleEditorFocusAfterAction(this.view, { keepFocusOnDesktop: true, clearDomSelection: true });
        if (didRename || nextName !== currentName) {
            window.toaster?.show?.('图片已重命名', 'success', false, 1600);
        }
    }

    /* ---------------- 阅读模式 lightbox ---------------- */

    openLightbox(image) {
        const src = image.getAttribute('src') || '';
        const assetId = articleAssetIdFromSource(src);
        this.openMediaLightbox({
            name: image.getAttribute('alt') || '图片',
            src: assetId ? `/api/assets/${assetId}/original` : src,
            downloadUrl: assetId ? `/api/assets/${assetId}/download` : src,
            trigger: image,
        });
    }

    /**
     * 灯箱的通用入口。图片走 `<img>`，图表走内联 `<svg>` 节点：
     * mermaid 用 `<foreignObject>` 画节点文字，转成 `data:image/svg+xml` 塞进
     * `<img>` 会让文字整片消失，所以只能把 svg 节点本身挂进来（克隆一份，
     * 原图不动）。两条路共用同一个蒙层、同一套「名称 / 下载 / 关闭」工具条。
     */
    openMediaLightbox(payload) {
        const {
            name = '图片',
            src = '',
            svg = null,
            downloadUrl = '',
            downloadName = '',
            trigger = null,
        } = payload || {};
        const imageEl = this.lightbox.querySelector('.article-image-lightbox-image');
        const svgEl = this.lightbox.querySelector('.article-image-lightbox-svg');
        const download = this.lightbox.querySelector('.article-image-lightbox-download');
        this.releaseLightboxBlob();

        this.lightbox.hidden = false;
        document.body.classList.add('article-image-lightbox-open');
        this.lightbox.querySelector('.article-image-lightbox-name').textContent = name;

        if (svg) {
            imageEl.hidden = true;
            imageEl.removeAttribute('src');
            imageEl.alt = '';
            this.mountLightboxCanvas(svg);
            svgEl.hidden = false;
            this.lightbox.querySelector('.article-image-lightbox-zoom').hidden = false;
            // 视口尺寸要等元素上屏才量得到，所以「适应屏幕」放在挂载之后跑。
            this.resetLightboxZoom();
            const blobUrl = this.createSvgBlobUrl(svg);
            if (blobUrl) {
                download.href = blobUrl;
                download.download = downloadName || `${name}.svg`;
            } else {
                download.href = downloadUrl || '#';
                download.download = downloadName || `${name}.svg`;
            }
        } else {
            svgEl.hidden = true;
            // 只清画布内容：整块 replaceChildren 会把画布元素本身也删掉，
            // 之后切回图表 / 关闭时就找不到挂载点了。
            this.lightbox.querySelector('.article-image-lightbox-canvas').replaceChildren();
            this.lightbox.querySelector('.article-image-lightbox-zoom').hidden = true;
            this.lightboxSvgBox = null;
            imageEl.hidden = false;
            imageEl.alt = name;
            imageEl.src = src;
            download.href = downloadUrl || src;
            download.download = downloadName || name;
        }

        this.lightboxTrigger = trigger;
        this.lightbox.querySelector('.article-image-lightbox-close').focus?.({ preventScroll: true });
    }

    /* ---------------- 图表灯箱：适应屏幕 + 手动缩放 + 拖动 ---------------- */

    /**
     * 把 svg 挂进灯箱画布。
     *
     * 画布按 svg 的 viewBox 尺寸铺开（+ 内边距），缩放/平移全部由画布上的
     * transform 完成——这样「初始整图可见」和「放大后仍是矢量」可以同时成立。
     * mermaid 写在行内的 max-width 必须去掉，否则它会把画布内容锁在原始像素。
     */
    mountLightboxCanvas(svg) {
        const canvas = this.lightbox.querySelector('.article-image-lightbox-canvas');
        const clone = svg.cloneNode(true);
        clone.removeAttribute('style');
        const box = readViewBoxSize(clone) || { width: 0, height: 0 };
        this.lightboxSvgBox = box.width > 0 && box.height > 0 ? box : null;

        if (this.lightboxSvgBox) {
            clone.setAttribute('width', String(Math.round(box.width)));
            clone.setAttribute('height', String(Math.round(box.height)));
            canvas.style.width = `${Math.round(box.width)}px`;
            canvas.style.height = `${Math.round(box.height)}px`;
        } else {
            clone.setAttribute('width', '100%');
            clone.removeAttribute('height');
            canvas.style.width = '';
            canvas.style.height = '';
        }
        canvas.replaceChildren(clone);
        this.lightboxZoom = 1;
        this.lightboxOffset = { x: 0, y: 0 };
        this.lightboxPointers?.clear?.();
        this.lightboxDrag = null;
        this.lightboxPinch = null;
        this.lightboxLastTap = null;
    }

    lightboxViewport() {
        const viewport = this.lightbox.querySelector('.article-image-lightbox-svg');
        return {
            element: viewport,
            width: Number(viewport.clientWidth) || 0,
            height: Number(viewport.clientHeight) || 0,
        };
    }

    /** 画布在 zoom=1 时的外框尺寸（含内边距）。 */
    lightboxCanvasSize() {
        const canvas = this.lightbox.querySelector('.article-image-lightbox-canvas');
        return {
            width: Number(canvas.offsetWidth) || 0,
            height: Number(canvas.offsetHeight) || 0,
        };
    }

    /** 让整张图刚好放进视口的缩放倍数；小图封顶 2.2×，别把两节点图吹成卡通。 */
    computeLightboxFitZoom() {
        const view = this.lightboxViewport();
        const canvas = this.lightboxCanvasSize();
        if (!view.width || !view.height || !canvas.width || !canvas.height) return 1;
        return Math.min(
            view.width / canvas.width,
            view.height / canvas.height,
            LIGHTBOX_FIT_ZOOM_MAX,
        );
    }

    /**
     * 把当前缩放/平移写回画布。平移做了夹取：
     * 画布比视口小的那个轴一律居中，比视口大的轴限制在 [视口-画布, 0]，
     * 图不会被拖到完全看不见。
     */
    applyLightboxTransform() {
        const canvas = this.lightbox.querySelector('.article-image-lightbox-canvas');
        const view = this.lightboxViewport();
        const size = this.lightboxCanvasSize();
        const zoom = this.lightboxZoom || 1;
        const scaledWidth = size.width * zoom;
        const scaledHeight = size.height * zoom;

        let { x, y } = this.lightboxOffset;
        x = scaledWidth <= view.width
            ? (view.width - scaledWidth) / 2
            : Math.min(0, Math.max(view.width - scaledWidth, x));
        y = scaledHeight <= view.height
            ? (view.height - scaledHeight) / 2
            : Math.min(0, Math.max(view.height - scaledHeight, y));
        this.lightboxOffset = { x, y };

        canvas.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
        const pct = this.lightbox.querySelector('.article-image-lightbox-pct');
        if (pct) pct.textContent = `${Math.round(zoom * 100)}%`;
    }

    /** 缩放上下限：不能比「适应屏幕」更小（再小没意义），最大 4×（且至少是 fit 的 3 倍）。 */
    lightboxZoomRange() {
        const fit = this.computeLightboxFitZoom();
        return { min: fit, max: Math.max(LIGHTBOX_MAX_ZOOM, fit * 3) };
    }

    setLightboxZoom(zoom) {
        const { min, max } = this.lightboxZoomRange();
        this.lightboxZoom = Math.min(max, Math.max(min, zoom));
        this.applyLightboxTransform();
    }

    zoomLightboxBy(factor) {
        this.setLightboxZoom((this.lightboxZoom || 1) * factor);
    }

    /** 「适应」：回到整图可见并居中。 */
    resetLightboxZoom() {
        if (!this.lightboxSvgBox) return;
        this.lightboxZoom = this.computeLightboxFitZoom();
        this.lightboxOffset = { x: 0, y: 0 };
        this.applyLightboxTransform();
    }

    /** 以视口内某一点为锚点缩放（双指捏合 / 滚轮 / 双击均走同一公式，锚点下内容不飘移）。 */
    setLightboxZoomAt(zoom, anchorX, anchorY) {
        const { min, max } = this.lightboxZoomRange();
        const prevZoom = this.lightboxZoom || 1;
        const nextZoom = Math.min(max, Math.max(min, zoom));
        const contentX = (anchorX - this.lightboxOffset.x) / prevZoom;
        const contentY = (anchorY - this.lightboxOffset.y) / prevZoom;
        this.lightboxZoom = nextZoom;
        this.lightboxOffset = {
            x: anchorX - contentX * nextZoom,
            y: anchorY - contentY * nextZoom,
        };
        this.applyLightboxTransform();
    }

    /**
     * 单指拖动平移 + 双指捏合缩放（含锚点跟手与抬一指平滑接管）+ 双击切换放大/适应 + 滚轮缩放。
     * pointerdown 用 setPointerCapture 抓住多根指针，防止手指滑出视口丢失；
     * 拦截多指 touchmove 与 iOS Safari gesture* 事件，防止 PWA 误触发整页缩放。
     */
    bindLightboxGestures(lightbox) {
        const viewport = lightbox.querySelector('.article-image-lightbox-svg');
        this.lightboxDrag = null;
        this.lightboxPinch = null;
        this.lightboxPointers = new Map();

        const getPinchMetrics = () => {
            const pts = Array.from(this.lightboxPointers.values());
            if (pts.length < 2) return null;
            const [p1, p2] = pts;
            const rect = viewport.getBoundingClientRect();
            const dist = Math.max(1, Math.hypot(p2.x - p1.x, p2.y - p1.y));
            const midX = (p1.x + p2.x) / 2 - rect.left;
            const midY = (p1.y + p2.y) / 2 - rect.top;
            return { dist, midX, midY };
        };

        const startPinch = () => {
            const metrics = getPinchMetrics();
            if (!metrics) return;
            const zoom = this.lightboxZoom || 1;
            this.lightboxDrag = null;
            this.lightboxPinch = {
                startDist: metrics.dist,
                startZoom: zoom,
                contentX: (metrics.midX - this.lightboxOffset.x) / zoom,
                contentY: (metrics.midY - this.lightboxOffset.y) / zoom,
            };
        };

        this.handleLightboxPointerDown = (event) => {
            if (lightbox.hidden || !this.lightboxSvgBox) return;
            if (event.pointerType === 'mouse' && event.button !== undefined && event.button !== 0) return;
            this.lightboxPointers.set(event.pointerId, {
                x: event.clientX,
                y: event.clientY,
                startX: event.clientX,
                startY: event.clientY,
                moved: false,
                pointerType: event.pointerType || 'mouse',
            });
            try {
                viewport.setPointerCapture?.(event.pointerId);
            } catch (_error) {
                // 合成事件忽略捕获异常
            }

            if (this.lightboxPointers.size >= 2) {
                this.lightboxLastTap = null;
                startPinch();
                return;
            }

            this.lightboxPinch = null;
            this.lightboxDrag = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                origin: { ...this.lightboxOffset },
            };
        };

        this.handleLightboxPointerMove = (event) => {
            if (lightbox.hidden || !this.lightboxSvgBox) return;
            const tracked = this.lightboxPointers.get(event.pointerId);
            if (tracked) {
                tracked.x = event.clientX;
                tracked.y = event.clientY;
                if (Math.hypot(event.clientX - tracked.startX, event.clientY - tracked.startY) > 6) {
                    tracked.moved = true;
                }
            }

            if (this.lightboxPointers.size >= 2) {
                event.preventDefault();
                if (!this.lightboxPinch) startPinch();
                const pinch = this.lightboxPinch;
                const metrics = getPinchMetrics();
                if (!pinch || !metrics) return;
                const { min, max } = this.lightboxZoomRange();
                const nextZoom = Math.min(max, Math.max(min, pinch.startZoom * (metrics.dist / pinch.startDist)));
                this.lightboxZoom = nextZoom;
                this.lightboxOffset = {
                    x: metrics.midX - pinch.contentX * nextZoom,
                    y: metrics.midY - pinch.contentY * nextZoom,
                };
                this.applyLightboxTransform();
                return;
            }

            const drag = this.lightboxDrag;
            if (!drag || drag.pointerId !== event.pointerId) return;
            event.preventDefault();
            this.lightboxOffset = {
                x: drag.origin.x + (event.clientX - drag.startX),
                y: drag.origin.y + (event.clientY - drag.startY),
            };
            this.applyLightboxTransform();
        };

        this.handleLightboxPointerUp = (event) => {
            const ended = this.lightboxPointers.get(event.pointerId);
            const wasPinching = Boolean(this.lightboxPinch);
            this.lightboxPointers.delete(event.pointerId);
            try {
                viewport.releasePointerCapture?.(event.pointerId);
            } catch (_error) {
                // 忽略释放失败
            }

            if (this.lightboxPointers.size >= 2) {
                startPinch();
                return;
            }
            if (this.lightboxPointers.size === 1) {
                // 双指松开其中一指：平滑交接给剩余手指继续单指平移，不跳位
                this.lightboxPinch = null;
                const [[remainingId, remainingPt]] = Array.from(this.lightboxPointers.entries());
                this.lightboxDrag = {
                    pointerId: remainingId,
                    startX: remainingPt.x,
                    startY: remainingPt.y,
                    origin: { ...this.lightboxOffset },
                };
                return;
            }

            this.lightboxPinch = null;
            this.lightboxDrag = null;

            // 触屏双击：在「适应屏幕」与 2× 之间切换（以落点为中心缩放）
            if (!wasPinching && event.type === 'pointerup' && ended && !ended.moved && ended.pointerType !== 'mouse') {
                const now = Date.now();
                const prev = this.lightboxLastTap;
                if (prev && (now - prev.time) < 320 && Math.hypot(event.clientX - prev.x, event.clientY - prev.y) < 28) {
                    this.lightboxLastTap = null;
                    const fit = this.computeLightboxFitZoom();
                    if ((this.lightboxZoom || fit) > fit * 1.15) {
                        this.resetLightboxZoom();
                    } else {
                        const rect = viewport.getBoundingClientRect();
                        this.setLightboxZoomAt(Math.max(fit * 2, 1.5), event.clientX - rect.left, event.clientY - rect.top);
                    }
                } else {
                    this.lightboxLastTap = { time: now, x: event.clientX, y: event.clientY };
                }
            }
        };

        this.handleLightboxWheel = (event) => {
            if (lightbox.hidden || !this.lightboxSvgBox) return;
            event.preventDefault();
            const rect = viewport.getBoundingClientRect();
            const factor = event.deltaY < 0 ? LIGHTBOX_ZOOM_STEP : 1 / LIGHTBOX_ZOOM_STEP;
            this.setLightboxZoomAt((this.lightboxZoom || 1) * factor, event.clientX - rect.left, event.clientY - rect.top);
        };

        // 防止部分移动端浏览器 / iOS PWA 在双指捏合时把事件劫持为整页缩放
        this.handleLightboxTouchMove = (event) => {
            if (lightbox.hidden || !this.lightboxSvgBox) return;
            if (event.touches && event.touches.length >= 2) {
                event.preventDefault();
            }
        };
        this.handleLightboxGesturePrevent = (event) => {
            if (lightbox.hidden || !this.lightboxSvgBox) return;
            event.preventDefault();
        };

        viewport.addEventListener('pointerdown', this.handleLightboxPointerDown);
        viewport.addEventListener('pointermove', this.handleLightboxPointerMove);
        viewport.addEventListener('pointerup', this.handleLightboxPointerUp);
        viewport.addEventListener('pointercancel', this.handleLightboxPointerUp);
        viewport.addEventListener('wheel', this.handleLightboxWheel, { passive: false });
        viewport.addEventListener('touchmove', this.handleLightboxTouchMove, { passive: false });
        viewport.addEventListener('gesturestart', this.handleLightboxGesturePrevent, { passive: false });
        viewport.addEventListener('gesturechange', this.handleLightboxGesturePrevent, { passive: false });
    }

    /** 图表另存为 .svg：把当前 svg 序列化成 blob，关闭时统一回收。 */
    createSvgBlobUrl(svg) {
        if (typeof URL?.createObjectURL !== 'function' || typeof Blob !== 'function') return '';
        try {
            const markup = new XMLSerializer().serializeToString(svg);
            const blob = new Blob([markup], { type: 'image/svg+xml;charset=utf-8' });
            this.lightboxBlobUrl = URL.createObjectURL(blob);
            return this.lightboxBlobUrl;
        } catch (_error) {
            return '';
        }
    }

    releaseLightboxBlob() {
        if (!this.lightboxBlobUrl) return;
        try {
            URL.revokeObjectURL(this.lightboxBlobUrl);
        } catch (_error) {
            // 回收失败不影响关闭流程。
        }
        this.lightboxBlobUrl = '';
    }

    closeLightbox() {
        if (this.lightbox.hidden) return;
        this.lightbox.hidden = true;
        document.body.classList.remove('article-image-lightbox-open');
        this.releaseLightboxBlob();
        this.lightboxSvgBox = null;
        this.lightboxDrag = null;
        this.lightboxPinch = null;
        this.lightboxLastTap = null;
        this.lightboxPointers?.clear?.();
        this.lightbox.querySelector('.article-image-lightbox-canvas').replaceChildren();
        if (!isTouchInteraction(this.view) || !this.view.dom.contains(this.lightboxTrigger)) {
            this.lightboxTrigger?.focus?.({ preventScroll: true });
        }
        this.lightboxTrigger = null;
    }

    /* ---------------- 附件链接菜单 ---------------- */

    openFileMenu(link) {
        if (!link?.isConnected || !this.view.editable) return;
        this.activeFileLink = link;
        const download = this.fileMenu.querySelector('[data-file-download]');
        download.href = link.getAttribute('href') || '';
        download.download = String(link.textContent || '附件').replace(/^📎\s*/, '').split('·')[0].trim() || '附件';
        // 与图片尺寸菜单同一个坑：隐藏时量不到真实宽度，先显示再定位。
        this.fileMenu.hidden = false;
        this.positionMenuUnderElement(this.fileMenu, link, 68);
    }

    hideFileMenu() {
        this.fileMenu.hidden = true;
        this.activeFileLink = null;
    }

    deleteFileLink(event = null) {
        const link = this.activeFileLink;
        const range = link?.isConnected ? this.linkRange(link) : null;
        // 菜单先收起：链接已被重绘/切走时范围反查会失败，早退不能把浮层留在屏幕上。
        this.hideFileMenu();
        if (!range) return;
        preserveViewportScroll(this.view, () => {
            this.view.dispatch(this.view.state.tr.delete(range.from, range.to));
        });
        settleEditorFocusAfterAction(this.view, { keepFocusOnDesktop: true, clearDomSelection: true, event });
        window.toaster?.show?.('已删除附件', 'info', false, 1500);
    }

    async renameFileLink() {
        const link = this.activeFileLink;
        const range = link?.isConnected ? this.linkRange(link) : null;
        const desc = link ? describeArticleFileLink(link) : null;
        const rawHref = String(link?.getAttribute?.('href') || '');
        const rawTitle = String(link?.getAttribute?.('title') || '');
        const hadSizeSuffix = / · \d+(?:\.\d+)? (?:B|KB|MB)$/.test(String(link?.textContent || '').trim());
        const anchorRect = link?.getBoundingClientRect?.() || null;
        this.hideFileMenu();
        if (!range || !desc) return;

        let finalName = desc.name;
        let finalType = desc.type || 'application/octet-stream';
        const assetId = desc.id;

        const dialogResult = await openAttachmentRenamePopover({
            anchorEl: link,
            anchorRect,
            currentName: desc.name,
            kind: 'file',
            mimeType: desc.type || '',
            title: '重命名附件',
            showSyncOption: Boolean(assetId),
            defaultSync: Boolean(assetId),
            trigger: link,
            onConfirm: async ({ name, syncReferences }) => {
                if (assetId && syncReferences) {
                    const serverResult = typeof window.dumbpadRenameAsset === 'function'
                        ? await window.dumbpadRenameAsset({
                            assetId,
                            currentName: desc.name,
                            kind: 'file',
                            mimeType: desc.type || '',
                            nextName: name,
                            syncReferences: true,
                        })
                        : await new AssetApiClient().renameAsset(assetId, name, { syncReferences: true });
                    finalName = serverResult?.asset?.name || name;
                    finalType = serverResult?.asset?.type || finalType;
                    return serverResult;
                }
                finalName = name;
                return { name };
            },
        });

        if (!dialogResult) return;

        const state = this.view.state;
        const linkType = state.schema.marks.link;
        if (!linkType) return;

        // 定位仍带有同一链接 mark 的文本区间（若服务端同步已刷新整文且文案已更新则跳过）。
        let targetRange = null;
        let existingMark = null;
        state.doc.nodesBetween(0, state.doc.content.size, (node, pos) => {
            if (targetRange || !node.isText) return;
            const mark = node.marks.find(m => m.type === linkType && String(m.attrs.href || '') === rawHref);
            if (!mark) return;
            if (pos <= range.from && pos + node.nodeSize >= range.to) {
                targetRange = { from: pos, to: pos + node.nodeSize };
                existingMark = mark;
                return;
            }
            if (String(mark.attrs.title || '') === rawTitle) {
                targetRange = { from: pos, to: pos + node.nodeSize };
                existingMark = mark;
            }
        });

        if (targetRange && existingMark) {
            const size = Math.max(0, Number(desc.size) || 0);
            const nextLabel = (size > 0 || hadSizeSuffix)
                ? `${finalName} · ${formatFileSize(size)}`
                : finalName;
            const safeType = encodeURIComponent(String(finalType).trim().slice(0, 120));
            const safeName = encodeURIComponent(String(finalName).trim().slice(0, 120));
            const nextTitle = (rawTitle.startsWith(ARTICLE_FILE_TITLE_PREFIX) || !rawTitle)
                ? `${ARTICLE_FILE_TITLE_PREFIX};size=${size};type=${safeType};name=${safeName}`
                : rawTitle;
            const cat = getFileCategory(finalName, finalType);
            const nextMark = linkType.create({
                ...existingMark.attrs,
                title: nextTitle,
                articleFileClass: cat.id,
            });
            const currentText = state.doc.textBetween(targetRange.from, targetRange.to);
            let didRename = false;
            if (currentText !== nextLabel || existingMark.attrs.title !== nextTitle) {
                preserveViewportScroll(this.view, () => {
                    const tr = state.tr.replaceWith(
                        targetRange.from,
                        targetRange.to,
                        state.schema.text(nextLabel, [nextMark])
                    );
                    this.view.dispatch(tr);
                });
                didRename = true;
            }
            settleEditorFocusAfterAction(this.view, { keepFocusOnDesktop: true, clearDomSelection: true });
            if (didRename || finalName !== desc.name) {
                window.toaster?.show?.('附件已重命名', 'success', false, 1600);
            }
            return;
        }
        settleEditorFocusAfterAction(this.view, { keepFocusOnDesktop: true, clearDomSelection: true });
    }

    /* ---------------- 定位 ---------------- */

    /**
     * 可见视口：软键盘只缩 visualViewport（iOS 的 innerHeight 不随键盘变），
     * 菜单按布局视口夹取会落到「键盘后面」——真机上就是「菜单不见了」。
     */
    visibleViewportSize() {
        const viewport = window.visualViewport;
        return {
            width: Number(viewport?.width || window.innerWidth || 0),
            height: Number(viewport?.height || window.innerHeight || 0),
        };
    }

    positionMenuUnderElement(menu, element, fallbackWidth) {
        const rect = typeof element.getBoundingClientRect === 'function' ? element.getBoundingClientRect() : null;
        const menuWidth = menu.offsetWidth || fallbackWidth;
        const menuHeight = menu.offsetHeight || 40;
        const viewport = this.visibleViewportSize();
        const centeredLeft = rect ? rect.left + (rect.width - menuWidth) / 2 : 0;
        const below = rect ? rect.bottom + 8 : 8;
        menu.style.left = `${Math.max(10, Math.min(viewport.width - menuWidth - 10, centeredLeft))}px`;
        menu.style.top = `${Math.max(10, Math.min(viewport.height - menuHeight - 10, below))}px`;
    }

    /* ---------------- 点击 ---------------- */

    /**
     * 编辑模式的裸 URL：只有「链接文本就是 URL」的链接才点开，判定与旧 Vditor 的
     * bindArticleLinkInteractions 一致。Tiptap 的 Link 扩展不再代劳——openOnClick 已在
     * public/tiptap-editor.js 关掉（它的 PM handleClick 在 mouseup 阶段派发，DOM 层面拦不
     * 住），所以这里补回基线行为；`[文字](url)` 在编辑模式仍然不打开。
     */
    openBareLink(event, link) {
        const href = String(link.getAttribute('href') || '');
        if (!/^(https?:)?\/\//i.test(href)) return false;
        const text = String(link.textContent || '').trim();
        if (text !== href && text !== href.replace(/\/$/, '')) return false;
        // 正在选中这条链接时不打开：拖选收尾的那一次点击不该变成跳转。
        const selection = window.getSelection?.();
        if (selection && !selection.isCollapsed && selection.rangeCount > 0
            && selection.containsNode(link, true)) return false;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        window.open(href, '_blank', 'noopener');
        return true;
    }

    onDblClick(event) {
        const image = event.target?.closest?.('img');
        if (!image || !this.view.dom.contains(image)) return;
        if (!isArticleAssetImageSource(image.getAttribute('src'))) return;
        event.preventDefault();
        event.stopPropagation();
        this.hideSizeMenu();
        this.openLightbox(image);
    }

    onClick(event) {
        if (event.target?.closest?.('.dumbpad-image-quick-delete')) return;
        if (Date.now() - this.lastDragAt < DRAG_CLICK_GUARD_MS) return;
        const target = event.target;
        const link = target?.closest?.('a[href]');
        // 阅读模式（!view.editable）整段跳过：附件与链接都交给浏览器原生行为。
        if (link && this.view.dom.contains(link) && this.view.editable) {
            if (isArticleFileLink(link)) {
                // 附件只弹菜单，这里的 preventDefault 是给浏览器原生激活兜底。
                // 真正造成「点击即下载」的是 Tiptap Link 的 PM handleClick：它在
                // mouseup 阶段就 window.open 了 /download，任何 click 阶段（含捕获）的
                // 拦截都晚于它，只能靠关掉 openOnClick 解决（见 public/tiptap-editor.js）。
                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                if (Date.now() - this.lastFileTapAt < TAP_CLICK_GUARD_MS) return;
                this.hideSizeMenu();
                this.openFileMenu(link);
                return;
            }
            if (!this.isSourceMode() && this.openBareLink(event, link)) return;
        }
        const image = target?.closest?.('img');
        if (!image || !this.view.dom.contains(image)) return;
        // 画布卡片 NodeView 自己监听 click，此处直接放行避免重复派发 dumbpad:open-canvas。
        if (image.closest?.('.dumbpad-canvas-card')) return;
        const canvasId = extractCanvasIdFromImage(image);
        if (canvasId) {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation?.();
            window.dispatchEvent(new CustomEvent('dumbpad:open-canvas', {
                detail: { canvasId, fromArticle: true }
            }));
            return;
        }
        if (!isArticleAssetImageSource(image.getAttribute('src'))) return;
        // 触屏点按已在 pointerup 处理（preventDefault 的 pointerdown 不产生 click）。
        if (Date.now() - this.lastTapAt < TAP_CLICK_GUARD_MS) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        if (!this.view.editable) {
            this.hideSizeMenu();
            this.openLightbox(image);
            return;
        }
        this.openSizeMenu(image);
    }

    /* ---------------- 指针拖拽换位 ---------------- */

    onPointerDown(event) {
        if (!this.view.editable) return;
        if (event.target?.closest?.('.dumbpad-image-quick-delete')) return;
        if (event.pointerType === 'mouse') {
            clearTouchPointerActivity();
            if (event.button !== 0) return;
        } else if (event.pointerType) {
            markTouchPointerActivity();
        }
        const fileLink = event.target?.closest?.('a[href]');
        if (fileLink && this.view.dom.contains(fileLink) && isArticleFileLink(fileLink)) {
            if (event.pointerType && event.pointerType !== 'mouse') {
                event.preventDefault();
                releaseEditorFocus(this.view);
                this.fileTap = { link: fileLink, pointerId: event.pointerId };
            }
            return;
        }
        const image = event.target?.closest?.('img');
        if (!image || !this.view.dom.contains(image)) return;
        if (!isArticleAssetImageSource(image.getAttribute('src'))) return;
        const pos = this.imagePos(image);
        const standalone = pos !== null && this.isStandaloneImage(pos);
        // 触屏按下 contenteditable 内的元素会让浏览器移动选区并弹出键盘，
        // 即使用户只想调尺寸/拖拽（与旧 bindArticleImageDragging 一致）。
        // 所有资产图片都要拦——嵌套在列表里的图片点它同样不能把焦点交给
        // 编辑器，并立即释放此前保留的旧焦点（防止长文末尾点图拉回文首旧光标）。
        if (event.pointerType !== 'mouse') {
            event.preventDefault();
            releaseEditorFocus(this.view);
        }
        if (!standalone) {
            // 非顶层独立图片（列表/引用内）不参与拖拽，但触屏点按仍要在
            // pointerup 弹尺寸菜单，记一个轻量点按状态。
            if (event.pointerType !== 'mouse') {
                this.tap = { image, pointerId: event.pointerId };
                image.setPointerCapture?.(event.pointerId);
            }
            return;
        }
        this.drag = {
            image,
            pointerId: event.pointerId,
            pointerType: event.pointerType,
            startX: event.clientX,
            startY: event.clientY,
            active: false,
            drop: null,
        };
        image.setPointerCapture?.(event.pointerId);
    }

    onPointerMove(event) {
        const drag = this.drag;
        if (!drag || drag.pointerId !== event.pointerId) return;
        if (!drag.active && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < DRAG_THRESHOLD_PX) return;
        if (!drag.active) {
            drag.active = true;
            this.hideSizeMenu();
            this.hideFileMenu();
            drag.image.classList.add('is-article-image-dragging');
            drag.image.closest?.('.dumbpad-image-card')?.classList.add('is-article-image-dragging');
            this.view.dom.classList.add('is-article-image-drop-target');
        }
        if (this.imagePos(drag.image) === null) {
            this.cancelDrag();
            return;
        }
        event.preventDefault();
        drag.drop = this.resolveDropTarget(event);
        this.showDropCaret(drag.drop);
    }

    onPointerUp(event) {
        const fileTap = this.fileTap;
        if (fileTap && fileTap.pointerId === event.pointerId) {
            this.fileTap = null;
            if (event.type === 'pointercancel') return;
            event.preventDefault();
            event.stopPropagation();
            this.lastFileTapAt = Date.now();
            releaseEditorFocus(this.view);
            this.hideSizeMenu();
            this.openFileMenu(fileTap.link);
            return;
        }
        const drag = this.drag;
        if (!drag) {
            // 嵌套图片的触屏点按（无拖拽状态）：与顶层独立图片同为
            // pointerup 弹菜单，lastTapAt 让随后补发的兼容事件不再重复进 onClick。
            const tap = this.tap;
            if (!tap || tap.pointerId !== event.pointerId) return;
            this.tap = null;
            tap.image.releasePointerCapture?.(event.pointerId);
            if (event.type === 'pointercancel') return;
            event.preventDefault();
            event.stopPropagation();
            this.lastTapAt = Date.now();
            this.releaseStolenFocus();
            this.openSizeMenu(tap.image);
            return;
        }
        if (drag.pointerId !== event.pointerId) return;
        this.drag = null;
        drag.image.classList.remove('is-article-image-dragging');
        drag.image.closest?.('.dumbpad-image-card')?.classList.remove('is-article-image-dragging');
        this.view.dom.classList.remove('is-article-image-drop-target');
        this.hideDropCaret();
        drag.image.releasePointerCapture?.(event.pointerId);
        if (!drag.active) {
            if (drag.pointerType !== 'mouse') {
                event.preventDefault();
                event.stopPropagation();
                this.lastTapAt = Date.now();
                this.releaseStolenFocus();
                this.openSizeMenu(drag.image);
            }
            return;
        }
        event.preventDefault();
        this.lastDragAt = Date.now();
        this.moveImage(drag);
    }

    /**
     * 触屏点按图片统一释放编辑器焦点（包含「之前停在顶部编辑、滑下来点图」的
     * 既有焦点与触屏默认行为偷来的焦点），防止键盘弹出或把视线拽回旧光标。
     */
    releaseStolenFocus() {
        releaseEditorFocus(this.view);
        setTimeout(() => {
            if (this.view.hasFocus() && isTouchInteraction(this.view)) {
                releaseEditorFocus(this.view);
            }
        }, 0);
    }

    cancelDrag() {
        const drag = this.drag;
        if (!drag) return;
        this.drag = null;
        drag.image.classList.remove('is-article-image-dragging');
        drag.image.closest?.('.dumbpad-image-card')?.classList.remove('is-article-image-dragging');
        this.view.dom.classList.remove('is-article-image-drop-target');
        this.hideDropCaret();
    }

    /** 换位 = 单个框架事务（delete + insert），进撤销历史并自然触发保存。 */
    moveImage(drag) {
        const pos = this.imagePos(drag.image);
        if (pos === null || !drag.drop) return;
        const node = this.view.state.doc.nodeAt(pos);
        if (!node || node.type.name !== 'image') return;
        const target = drag.drop.pos;
        if (target >= pos && target <= pos + node.nodeSize) return;
        const tr = this.view.state.tr.delete(pos, pos + node.nodeSize);
        tr.insert(tr.mapping.map(target), node);
        this.view.dispatch(tr.scrollIntoView());
    }

    ensureDropCaret() {
        if (!this.dropCaret) {
            // 复用时间标记的落点竖线样式，不新增 CSS。
            this.dropCaret = document.createElement('div');
            this.dropCaret.className = 'time-marker-drop-caret is-block-drop-caret';
            this.dropCaret.hidden = true;
            document.body.appendChild(this.dropCaret);
        }
        return this.dropCaret;
    }

    showDropCaret(drop) {
        if (!drop?.element) {
            this.hideDropCaret();
            return;
        }
        const caret = this.ensureDropCaret();
        const blockRect = drop.element.getBoundingClientRect();
        if (drop.inlineTile) {
            caret.classList.remove('is-block-drop-caret');
            caret.style.left = `${Math.round(drop.placement === 'before' ? blockRect.left - 5 : blockRect.right + 3)}px`;
            caret.style.top = `${Math.round(blockRect.top + 4)}px`;
            caret.style.width = '2px';
            caret.style.height = `${Math.max(24, Math.round(blockRect.height - 8))}px`;
            caret.hidden = false;
            return;
        }
        caret.classList.add('is-block-drop-caret');
        const rootRect = this.view.dom.getBoundingClientRect();
        caret.style.left = `${Math.round(rootRect.left)}px`;
        caret.style.top = `${Math.round(drop.placement === 'before' ? blockRect.top - 1 : blockRect.bottom - 1)}px`;
        caret.style.width = `${Math.max(24, Math.round(rootRect.width))}px`;
        caret.style.height = '';
        caret.hidden = false;
    }

    hideDropCaret() {
        if (this.dropCaret) this.dropCaret.hidden = true;
    }

    /* ---------------- 生命周期 ---------------- */

    destroy() {
        this.cancelDrag();
        this.releaseLightboxBlob();
        window.removeEventListener('resize', this.handleLightboxResize);
        window.removeEventListener('orientationchange', this.handleLightboxResize);
        if (activeArticleLightbox === this) activeArticleLightbox = null;
        this.view.dom.removeEventListener('click', this.handleClick, true);
        this.view.dom.removeEventListener('dblclick', this.handleDblClick, true);
        this.view.dom.removeEventListener('dragstart', this.handleDragStart);
        this.view.dom.removeEventListener('pointerdown', this.handlePointerDown);
        this.view.dom.removeEventListener('pointermove', this.handlePointerMove);
        this.view.dom.removeEventListener('pointerup', this.handlePointerUp);
        this.view.dom.removeEventListener('pointercancel', this.handlePointerUp);
        document.removeEventListener('keydown', this.handleDocumentKeydown);
        document.removeEventListener('mousedown', this.handleDocumentMousedown);
        document.removeEventListener('pointerdown', this.handleDocumentPointerDown);
        window.visualViewport?.removeEventListener('resize', this.handleViewportResize);
        window.visualViewport?.removeEventListener('scroll', this.handleScroll);
        window.removeEventListener('resize', this.handleViewportResize);
        window.removeEventListener('scroll', this.handleScroll, { capture: true });
        document.body.classList.remove('article-image-lightbox-open');
        this.sizeMenu.remove();
        this.lightbox.remove();
        this.fileMenu.remove();
        this.dropCaret?.remove();
    }
}
