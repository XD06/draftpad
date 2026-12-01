/**
 * 移动端 / PWA 阅读模式顶部阅读进度条：只绑定渲染后的正文节点 `.reading-content`
 * 计算 contain 口径进度（头部补偿不随 Headroom 隐藏动画跳变），并支持短内容隐藏/比例兜底。
 */

const clamp01 = (value) => Math.min(1, Math.max(0, value));

/**
 * 按 contain 口径计算 `.reading-content` 的阅读进度（0..1）。
 *
 * - 顶部到达阅读起始基准线（`top - headerOffset === 0`）时为 0%
 * - 底部到达视口底沿（`bottom === viewportHeight`）时为 100%
 * - 中间线性插值并钳制在 `[0, 1]`
 * - 当 `height <= viewportHeight`（或可滚动余量不足 `minScrollableDelta`）时判定为短内容：
 *   默认隐藏；开启 `showShortContent` 后完全可见返回 100%，部分可见按可见高度占比计算，不可见返回 0%。
 */
export function computeContainReadingProgress({
    top = 0,
    bottom,
    height = 0,
    viewportHeight = 0,
    headerOffset = 0,
    showShortContent = false,
    minScrollableDelta = 1,
} = {}) {
    if (!Number.isFinite(viewportHeight) || viewportHeight <= 0 || !Number.isFinite(height) || height <= 0) {
        return { visible: false, progress: 0, percent: 0, isShortContent: true };
    }

    const safeHeaderOffset = Number.isFinite(headerOffset)
        ? Math.min(Math.max(0, headerOffset), Math.max(0, viewportHeight - 1))
        : 0;
    const safeTop = Number.isFinite(top) ? top : 0;
    const safeBottom = Number.isFinite(bottom) ? bottom : safeTop + height;
    const visibleSpan = Math.max(1, viewportHeight - safeHeaderOffset);
    const scrollableDistance = height - visibleSpan;
    const isShortContent = height <= viewportHeight || scrollableDistance <= Math.max(0, minScrollableDelta);

    if (isShortContent) {
        if (!showShortContent) {
            return { visible: false, progress: 0, percent: 0, isShortContent: true };
        }
        const visibleTop = Math.max(safeTop, safeHeaderOffset);
        const visibleBottom = Math.min(safeBottom, viewportHeight);
        const visibleHeight = Math.max(0, visibleBottom - visibleTop);
        const rawRatio = visibleHeight <= 0
            ? 0
            : (visibleHeight >= height - 0.5 ? 1 : visibleHeight / height);
        const progress = clamp01(rawRatio);
        return {
            visible: true,
            progress,
            percent: Math.round(progress * 100),
            isShortContent: true,
        };
    }

    const scrolled = safeHeaderOffset - safeTop;
    const progress = clamp01(scrolled / scrollableDistance);
    return {
        visible: true,
        progress,
        percent: Math.round(progress * 100),
        isShortContent: false,
    };
}

/**
 * 读取固定头部的静态布局底边偏移，忽略 Headroom 隐藏时施加的 CSS transform，
 * 确保 `scrollY > 96` 收起头部期间进度基准线不会发生向下跳变。
 */
export function resolveStaticHeaderOffset(
    doc = typeof document !== 'undefined' ? document : null,
    win = typeof window !== 'undefined' ? window : null
) {
    if (!doc || typeof doc.querySelector !== 'function') return 0;
    const header = doc.querySelector('header');
    if (!header) return 0;

    if (win && typeof win.getComputedStyle === 'function') {
        const style = win.getComputedStyle(header);
        if (!style || style.display === 'none' || style.visibility === 'hidden') return 0;
        if (style.position !== 'fixed' && style.position !== 'sticky') return 0;
    }

    const offsetHeight = Number(header.offsetHeight);
    if (!Number.isFinite(offsetHeight) || offsetHeight <= 0) return 0;
    const offsetTop = Number(header.offsetTop);
    return Math.max(0, (Number.isFinite(offsetTop) ? offsetTop : 0) + offsetHeight);
}

/** 判断节点及其祖先链是否处于可见渲染状态（排除 `#boot-preview[hidden]`、源码模式、工作区隐藏）。 */
function isElementVisibleForReading(el, win) {
    let cursor = el;
    while (cursor && cursor.nodeType === 1) {
        if (cursor.hidden) return false;
        if (cursor.classList?.contains('is-source-mode')) return false;
        if (cursor.style?.display === 'none') return false;
        if (win && typeof win.getComputedStyle === 'function') {
            const style = win.getComputedStyle(cursor);
            if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
        }
        cursor = cursor.parentElement;
    }
    return true;
}

/** 返回当前处于显示态的文章正文根元素 `.reading-content`（冷启动预渲染或实时 Tiptap 正文）。 */
export function resolveActiveReadingContent(
    doc = typeof document !== 'undefined' ? document : null,
    win = typeof window !== 'undefined' ? window : null,
    selector = '.reading-content'
) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;
    const candidates = doc.querySelectorAll(selector);
    for (const el of candidates) {
        if (!el || typeof el.getBoundingClientRect !== 'function') continue;
        if (!isElementVisibleForReading(el, win)) continue;
        return el;
    }
    return null;
}

export class MobileReadingProgressController {
    constructor({
        documentRef = typeof document !== 'undefined' ? document : null,
        windowRef = typeof window !== 'undefined' ? window : null,
        barSelector = '#reading-progress-bar',
        fillSelector = '.reading-progress-fill',
        contentSelector = '.reading-content',
        mobileBreakpoint = 767,
        showShortContent = false,
        minScrollableDelta = 24,
        isEnabled = () => false,
    } = {}) {
        this.documentRef = documentRef;
        this.windowRef = windowRef;
        this.barSelector = barSelector;
        this.fillSelector = fillSelector;
        this.contentSelector = contentSelector;
        this.mobileBreakpoint = mobileBreakpoint;
        this.showShortContent = Boolean(showShortContent);
        this.minScrollableDelta = minScrollableDelta;
        this.isEnabled = isEnabled;

        this.rafId = null;
        this.initialized = false;
        this.destroyed = false;
        this.observedContentEl = null;
        this.resizeObserver = null;

        this._onScrollOrResize = () => this.scheduleSync();
        this._onCaptureScroll = (event) => {
            const target = event?.target;
            if (!target || target === this.documentRef) return;
            if (typeof target.closest === 'function' && target.closest('.hybrid-editor, .boot-preview, .editor-main')) {
                this.scheduleSync();
            }
        };
    }

    isMobileViewport() {
        const win = this.windowRef;
        if (!win) return false;
        if (typeof win.matchMedia === 'function') {
            return Boolean(win.matchMedia(`(max-width: ${this.mobileBreakpoint}px)`).matches);
        }
        return Number(win.innerWidth) > 0 && Number(win.innerWidth) <= this.mobileBreakpoint;
    }

    init() {
        if (this.initialized || this.destroyed || !this.documentRef || !this.windowRef) return;
        this.initialized = true;
        this.windowRef.addEventListener('scroll', this._onScrollOrResize, { passive: true });
        this.windowRef.addEventListener('resize', this._onScrollOrResize, { passive: true });
        this.windowRef.visualViewport?.addEventListener('resize', this._onScrollOrResize, { passive: true });
        this.documentRef.addEventListener('scroll', this._onCaptureScroll, { passive: true, capture: true });

        if (typeof this.windowRef.ResizeObserver === 'function') {
            this.resizeObserver = new this.windowRef.ResizeObserver(() => this.scheduleSync());
        }
        this.syncNow();
    }

    _updateObserver(contentEl) {
        if (!this.resizeObserver || this.observedContentEl === contentEl) return;
        this.resizeObserver.disconnect();
        this.observedContentEl = contentEl || null;
        if (contentEl) {
            this.resizeObserver.observe(contentEl);
        }
    }

    _applyBarState(bar, fill, visible, progress, percent) {
        if (!bar) return;
        bar.hidden = !visible;
        if (visible) {
            bar.style.setProperty('--reading-progress', progress.toFixed(4));
            bar.dataset.progress = String(percent);
            if (fill) {
                fill.style.transform = `scaleX(${progress.toFixed(4)})`;
            }
        } else {
            bar.style.setProperty('--reading-progress', '0');
            delete bar.dataset.progress;
            if (fill) {
                fill.style.transform = 'scaleX(0)';
            }
        }
    }

    syncNow() {
        if (this.destroyed || !this.documentRef || !this.windowRef) {
            return { visible: false, progress: 0, percent: 0, isShortContent: true };
        }
        const bar = this.documentRef.querySelector(this.barSelector);
        const fill = bar ? bar.querySelector(this.fillSelector) : null;

        if (!this.isMobileViewport() || !this.isEnabled()) {
            this._updateObserver(null);
            this._applyBarState(bar, fill, false, 0, 0);
            return { visible: false, progress: 0, percent: 0, isShortContent: true };
        }

        const contentEl = resolveActiveReadingContent(this.documentRef, this.windowRef, this.contentSelector);
        if (!contentEl) {
            this._updateObserver(null);
            this._applyBarState(bar, fill, false, 0, 0);
            return { visible: false, progress: 0, percent: 0, isShortContent: true };
        }

        this._updateObserver(contentEl);
        const rect = contentEl.getBoundingClientRect();
        const viewportHeight = Number(this.windowRef.innerHeight) || Number(this.documentRef.documentElement?.clientHeight) || 0;
        const headerOffset = resolveStaticHeaderOffset(this.documentRef, this.windowRef);
        const result = computeContainReadingProgress({
            top: rect.top,
            bottom: rect.bottom,
            height: rect.height,
            viewportHeight,
            headerOffset,
            showShortContent: this.showShortContent,
            minScrollableDelta: this.minScrollableDelta,
        });

        this._applyBarState(bar, fill, result.visible, result.progress, result.percent);
        return result;
    }

    scheduleSync() {
        if (this.destroyed || this.rafId !== null) return;
        const raf = this.windowRef?.requestAnimationFrame;
        if (typeof raf === 'function') {
            this.rafId = raf(() => {
                this.rafId = null;
                this.syncNow();
            });
        } else {
            this.syncNow();
        }
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        if (this.rafId !== null && typeof this.windowRef?.cancelAnimationFrame === 'function') {
            this.windowRef.cancelAnimationFrame(this.rafId);
        }
        this.rafId = null;
        this.windowRef?.removeEventListener('scroll', this._onScrollOrResize);
        this.windowRef?.removeEventListener('resize', this._onScrollOrResize);
        this.windowRef?.visualViewport?.removeEventListener('resize', this._onScrollOrResize);
        this.documentRef?.removeEventListener('scroll', this._onCaptureScroll, { capture: true });
        this.resizeObserver?.disconnect();
        this.resizeObserver = null;
        this.observedContentEl = null;
    }
}
