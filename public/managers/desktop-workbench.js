/**
 * 桌面与平板工作台布局协调器：管理三栏折叠、拖拽调宽、断点档位（PC / 平板横竖屏 / 手机保留），
 * 并在大屏与手机断点之间安全重排、无损归位既有头部与悬浮功能按钮节点（单实例不克隆）。
 */

export const DESKTOP_LAYOUT_STORAGE_KEY = 'dumbpad_desktop_layout_v1';
export const DESKTOP_MIN_WIDTH = 768;
export const DESKTOP_DRAWER_MAX_WIDTH = 980;
export const DESKTOP_AUTO_COLLAPSE_RIGHT_PX = 1140;

export const DEFAULT_DESKTOP_LAYOUT = Object.freeze({
    leftCollapsed: false,
    rightCollapsed: false,
    leftWidth: 256,
    rightWidth: 252
});

export const LEFT_WIDTH_RANGE = Object.freeze({ min: 180, max: 420 });
export const RIGHT_WIDTH_RANGE = Object.freeze({ min: 190, max: 420 });
export const MIN_CENTER_PANE_WIDTH = 380;

export function clampSidebarWidth(value, range = LEFT_WIDTH_RANGE) {
    const num = Number(value);
    if (!Number.isFinite(num)) return range.min;
    return Math.min(range.max, Math.max(range.min, Math.round(num)));
}

export function normalizeDesktopLayout(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
        leftCollapsed: Boolean(src.leftCollapsed),
        rightCollapsed: Boolean(src.rightCollapsed),
        leftWidth: src.leftWidth === undefined
            ? DEFAULT_DESKTOP_LAYOUT.leftWidth
            : clampSidebarWidth(src.leftWidth, LEFT_WIDTH_RANGE),
        rightWidth: src.rightWidth === undefined
            ? DEFAULT_DESKTOP_LAYOUT.rightWidth
            : clampSidebarWidth(src.rightWidth, RIGHT_WIDTH_RANGE)
    };
}

export function readStoredDesktopLayout(storage = globalThis.localStorage) {
    try {
        const raw = storage?.getItem?.(DESKTOP_LAYOUT_STORAGE_KEY);
        if (!raw) return { ...DEFAULT_DESKTOP_LAYOUT };
        return normalizeDesktopLayout(JSON.parse(raw));
    } catch (_err) {
        return { ...DEFAULT_DESKTOP_LAYOUT };
    }
}

export function writeStoredDesktopLayout(layout, storage = globalThis.localStorage) {
    const normalized = normalizeDesktopLayout(layout);
    try {
        storage?.setItem?.(DESKTOP_LAYOUT_STORAGE_KEY, JSON.stringify(normalized));
    } catch (_err) {
        // Ignore storage quota or private-mode errors.
    }
    return normalized;
}

export function resolveViewportTier(width) {
    const w = Number(width);
    if (!Number.isFinite(w) || w < DESKTOP_MIN_WIDTH) return 'mobile';
    if (w <= DESKTOP_DRAWER_MAX_WIDTH) return 'tablet-drawer';
    return 'desktop';
}

export function computeEffectivePaneWidths({ viewportWidth, leftWidth, rightWidth, leftCollapsed, rightCollapsed }) {
    const railW = 44;
    const vw = Number(viewportWidth) || 1280;
    const avail = Math.max(MIN_CENTER_PANE_WIDTH, vw - railW);
    let lw = leftCollapsed ? 0 : clampSidebarWidth(leftWidth, LEFT_WIDTH_RANGE);
    let rw = rightCollapsed ? 0 : clampSidebarWidth(rightWidth, RIGHT_WIDTH_RANGE);

    const overflow = lw + rw + MIN_CENTER_PANE_WIDTH - avail;
    if (overflow > 0) {
        if (!rightCollapsed && rw > RIGHT_WIDTH_RANGE.min) {
            const cutR = Math.min(overflow, rw - RIGHT_WIDTH_RANGE.min);
            rw -= cutR;
        }
        const remOverflow = lw + rw + MIN_CENTER_PANE_WIDTH - avail;
        if (remOverflow > 0 && !leftCollapsed && lw > LEFT_WIDTH_RANGE.min) {
            const cutL = Math.min(remOverflow, lw - LEFT_WIDTH_RANGE.min);
            lw -= cutL;
        }
    }
    return {
        leftWidth: lw || clampSidebarWidth(leftWidth, LEFT_WIDTH_RANGE),
        rightWidth: rw || clampSidebarWidth(rightWidth, RIGHT_WIDTH_RANGE)
    };
}

export class DesktopWorkbenchCoordinator {
    constructor({
        document: doc = globalThis.document,
        window: win = globalThis.window,
        storage = globalThis.localStorage,
        onWorkspaceSelect = null,
        onRightSidebarOpen = null,
        onSidebarStateChange = null,
        onWorkspaceLayoutChange = null,
        onViewportTierChange = null
    } = {}) {
        this.doc = doc;
        this.win = win;
        this.storage = storage;
        this.onWorkspaceSelect = onWorkspaceSelect;
        this.onRightSidebarOpen = onRightSidebarOpen;
        this.onSidebarStateChange = onSidebarStateChange;
        this.onWorkspaceLayoutChange = onWorkspaceLayoutChange;
        this.onViewportTierChange = onViewportTierChange;

        this.layout = readStoredDesktopLayout(this.storage);
        this.workspace = 'editor';
        this.unifiedWorkspaces = true;
        this.tier = resolveViewportTier(this.win?.innerWidth ?? 1280);
        this.narrowAutoOverrideRight = null; // boolean | null inside 981..1139px
        this.workspaceRightOverrides = { today: null, thoughts: null };
        this.tabletDrawerOpen = { left: false, right: false };
        this.slotsMounted = false;
        this.slotAnchors = new Map();
        this.dragState = null;
        this.initialized = false;
        this._cleanups = [];
    }

    isActive() {
        if (this.tier === 'mobile') return false;
        return this.unifiedWorkspaces || this.workspace === 'editor';
    }

    isDrawerTier() {
        return this.tier === 'tablet-drawer';
    }

    isDesktopSplitTier() {
        return this.tier === 'desktop';
    }

    isNarrowAutoCollapseRange() {
        const vw = this.win?.innerWidth ?? 1280;
        return vw >= (DESKTOP_DRAWER_MAX_WIDTH + 1) && vw < DESKTOP_AUTO_COLLAPSE_RIGHT_PX;
    }

    getEffectiveCollapsedState() {
        if (!this.isActive()) {
            return { leftCollapsed: false, rightCollapsed: false };
        }
        if (this.isDrawerTier()) {
            return {
                leftCollapsed: !this.tabletDrawerOpen.left,
                rightCollapsed: !this.tabletDrawerOpen.right
            };
        }
        const leftCollapsed = Boolean(this.layout.leftCollapsed);
        let rightCollapsed = this.workspace === 'editor'
            ? Boolean(this.layout.rightCollapsed)
            : (this.workspaceRightOverrides[this.workspace] === null ? true : !this.workspaceRightOverrides[this.workspace]);
        if (this.isNarrowAutoCollapseRange()) {
            rightCollapsed = this.narrowAutoOverrideRight === null ? true : !this.narrowAutoOverrideRight;
        }
        return { leftCollapsed, rightCollapsed };
    }

    init() {
        if (this.initialized || !this.doc) return this;
        this.initialized = true;

        this.refs = {
            root: this.doc.documentElement,
            body: this.doc.body,
            rail: this.doc.getElementById('desktop-rail'),
            railTop: this.doc.getElementById('desktop-rail-top'),
            railBottom: this.doc.getElementById('desktop-rail-bottom'),
            railEditorBtn: this.doc.getElementById('rail-workspace-editor'),
            leftHeaderActions: this.doc.getElementById('desktop-left-header-actions'),
            centerColumn: this.doc.getElementById('desktop-center-column'),
            centerTopbar: this.doc.getElementById('desktop-center-topbar'),
            topbarTitleSlot: this.doc.getElementById('desktop-topbar-title-slot'),
            topbarDocActions: this.doc.getElementById('desktop-topbar-doc-actions'),
            scrollSlot: this.doc.getElementById('desktop-scroll-slot'),
            sidebarLeft: this.doc.getElementById('sidebar-left'),
            sidebarRight: this.doc.getElementById('sidebar-right'),
            sidebarOverlay: this.doc.getElementById('sidebar-overlay'),
            resizerLeft: this.doc.getElementById('desktop-resizer-left'),
            resizerRight: this.doc.getElementById('desktop-resizer-right'),
            toggleLeftBtn: this.doc.getElementById('toggle-sidebar-left'),
            toggleRightBtn: this.doc.getElementById('toggle-sidebar-right'),
            mainLayout: this.doc.querySelector('main.three-column-layout'),
            leftWsHeading: this.doc.getElementById('desktop-left-ws-heading'),
            rightWsHeading: this.doc.getElementById('desktop-right-ws-heading'),
            draftsLeftPanel: this.doc.getElementById('workbench-drafts-left-panel'),
            thoughtsLeftPanel: this.doc.getElementById('workbench-thoughts-left-panel'),
            draftsRightPanel: this.doc.getElementById('workbench-drafts-right-panel'),
            thoughtsRightPanel: this.doc.getElementById('workbench-thoughts-right-panel'),
            thoughtsComposerSlot: this.doc.getElementById('desktop-thoughts-composer-slot')
        };

        this.bindEvents();
        this.syncViewport(true);
        this.syncWorkspace(this.workspace);
        if (this.win?.requestAnimationFrame) {
            this.win.requestAnimationFrame(() => {
                if (this.isActive()) this.refs.body?.classList.add('desktop-workbench-ready');
            });
        } else if (this.isActive()) {
            this.refs.body?.classList.add('desktop-workbench-ready');
        }
        return this;
    }

    bindEvents() {
        const {
            railEditorBtn, toggleLeftBtn, toggleRightBtn,
            resizerLeft, resizerRight, sidebarOverlay
        } = this.refs;

        const addListener = (target, type, handler, opts) => {
            if (!target?.addEventListener) return;
            target.addEventListener(type, handler, opts);
            this._cleanups.push(() => target.removeEventListener(type, handler, opts));
        };

        addListener(railEditorBtn, 'click', () => {
            this.onWorkspaceSelect?.('editor');
        });
        addListener(toggleLeftBtn, 'click', () => {
            this.toggleLeftSidebar();
        });
        addListener(toggleRightBtn, 'click', () => {
            this.toggleRightSidebar();
        });
        addListener(sidebarOverlay, 'click', () => {
            if (this.isDrawerTier()) {
                this.closeDrawers();
            }
        });

        addListener(resizerLeft, 'pointerdown', (e) => this.startResize('left', e));
        addListener(resizerRight, 'pointerdown', (e) => this.startResize('right', e));
        addListener(resizerLeft, 'dblclick', () => this.resetPaneWidth('left'));
        addListener(resizerRight, 'dblclick', () => this.resetPaneWidth('right'));
        for (const [resizer, side] of [[resizerLeft, 'left'], [resizerRight, 'right']]) {
            if (!resizer) continue;
            resizer.setAttribute('role', 'separator');
            resizer.setAttribute('aria-orientation', 'vertical');
            resizer.setAttribute('title', '拖拽调整宽度，双击恢复默认');
            if (!resizer.hasAttribute('tabindex')) resizer.setAttribute('tabindex', '0');
            addListener(resizer, 'keydown', (e) => {
                if (!this.isDesktopSplitTier()) return;
                const step = e.shiftKey ? 32 : 12;
                if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                    e.preventDefault();
                    const isLeft = side === 'left';
                    const sign = (e.key === 'ArrowRight' ? 1 : -1) * (isLeft ? 1 : -1);
                    const range = isLeft ? LEFT_WIDTH_RANGE : RIGHT_WIDTH_RANGE;
                    const cur = isLeft ? this.layout.leftWidth : this.layout.rightWidth;
                    const next = clampSidebarWidth(cur + sign * step, range);
                    if (isLeft) this.layout.leftWidth = next;
                    else this.layout.rightWidth = next;
                    writeStoredDesktopLayout(this.layout, this.storage);
                    this.applyLayoutState();
                    this.onWorkspaceLayoutChange?.(this.workspace);
                } else if (e.key === 'Home' || e.key === 'Enter') {
                    e.preventDefault();
                    this.resetPaneWidth(side);
                }
            });
        }

        addListener(this.doc, 'keydown', (e) => {
            if (!this.isActive() || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
            if (this.doc.querySelector('.modal.visible, .command-palette-overlay.active, .intelligence-modal-overlay.is-open, .dp-intel-backdrop.is-open, #modal-overlay.open, #universal-confirmation-modal.visible')) {
                return;
            }
            if (e.code === 'BracketLeft' || e.key === '[') {
                e.preventDefault();
                this.toggleLeftSidebar();
            } else if (e.code === 'BracketRight' || e.key === ']') {
                e.preventDefault();
                this.toggleRightSidebar();
            }
        });

        let resizeRaf = 0;
        addListener(this.win, 'resize', () => {
            if (resizeRaf) this.win.cancelAnimationFrame?.(resizeRaf);
            const run = () => {
                resizeRaf = 0;
                this.syncViewport(false);
            };
            if (this.win.requestAnimationFrame) {
                resizeRaf = this.win.requestAnimationFrame(run);
            } else {
                run();
            }
        });
    }

    /**
     * 通过 Comment 锚点记录并无损移动已有 DOM 节点，切回移动断点时能按原本 DOM 次序精确归位。
     */
    moveElementToSlot(elementId, targetContainer, { insertBeforeId = null } = {}) {
        const el = this.doc.getElementById(elementId);
        if (!el || !targetContainer) return;

        if (!this.slotAnchors.has(elementId)) {
            const pre = this.win?.__dumbpadPrehydratedSlots?.[elementId];
            if (pre && pre.el === el && pre.anchor?.parentNode) {
                this.slotAnchors.set(elementId, { el, anchor: pre.anchor });
            } else {
                const parent = el.parentNode;
                if (!parent) return;
                const anchor = this.doc.createComment(`workbench-slot:${elementId}`);
                parent.insertBefore(anchor, el);
                this.slotAnchors.set(elementId, { el, anchor });
            }
        }

        const beforeNode = insertBeforeId ? this.doc.getElementById(insertBeforeId) : null;
        if (beforeNode && beforeNode.parentNode === targetContainer) {
            if (el.nextSibling !== beforeNode || el.parentNode !== targetContainer) {
                targetContainer.insertBefore(el, beforeNode);
            }
        } else if (el.parentNode !== targetContainer) {
            targetContainer.appendChild(el);
        }
    }

    restoreAllSlots() {
        for (const [id, entry] of this.slotAnchors.entries()) {
            const { el, anchor } = entry;
            if (anchor.parentNode) {
                anchor.parentNode.insertBefore(el, anchor);
                anchor.parentNode.removeChild(anchor);
            }
            this.slotAnchors.delete(id);
        }
    }

    mountDesktopSlots() {
        if (this.slotsMounted) return;
        const {
            railTop, railBottom, leftHeaderActions,
            topbarTitleSlot, topbarDocActions, scrollSlot
        } = this.refs;

        // 左极窄竖轨（工作区切换 + 全局工具）
        this.moveElementToSlot('toggle-today-drafts', railTop);
        this.moveElementToSlot('toggle-thoughts', railTop);
        this.moveElementToSlot('toggle-plan', railTop);
        this.moveElementToSlot('toggle-reflections', railTop);

        this.moveElementToSlot('clipboard-import-trigger', railBottom);
        this.moveElementToSlot('toggle-reminders', railBottom);
        this.moveElementToSlot('global-search-toggle', railBottom);
        this.moveElementToSlot('settings-button', railBottom);

        // 左栏顶部标题条右侧：搜索文章在左，新建文章靠最右（与思源/常见目录栏手势一致）
        this.moveElementToSlot('new-notepad-header', leftHeaderActions);

        // 中栏独立顶栏：文档标题 + 编辑器核心动作
        this.moveElementToSlot('header-title', topbarTitleSlot);
        this.moveElementToSlot('toggle-source-mode', topbarDocActions);
        this.moveElementToSlot('toggle-reading-mode', topbarDocActions);
        this.moveElementToSlot('copy-all', topbarDocActions);
        this.moveElementToSlot('copy-link', topbarDocActions);
        this.moveElementToSlot('download-notepad-header', topbarDocActions);

        // 编辑器画布右下角直达底/顶按钮
        this.moveElementToSlot('scroll-helper', scrollSlot);

        // 全工作区统一中栏视图 + Thoughts 筛选与顶部直写栏（移动端 <=767px 无损回位）
        this.moveElementToSlot('thoughts-view', this.refs.centerColumn);
        this.moveElementToSlot('today-drafts-view', this.refs.centerColumn);
        this.moveElementToSlot('thoughts-header-actions', this.refs.thoughtsLeftPanel);
        this.moveElementToSlot('quick-add-bar', this.refs.thoughtsComposerSlot);

        if (this.win?.__dumbpadPrehydratedSlots) {
            delete this.win.__dumbpadPrehydratedSlots;
        }
        this.slotsMounted = true;
    }

    unmountDesktopSlots() {
        if (!this.slotsMounted) return;
        this.restoreAllSlots();
        this.slotsMounted = false;
    }

    syncViewport(initial = false) {
        const vw = this.win?.innerWidth ?? 1280;
        const prevTier = this.tier;
        const nextTier = resolveViewportTier(vw);
        this.tier = nextTier;

        const { root, body, rail, centerTopbar, resizerLeft, resizerRight } = this.refs;
        const wasWideSplit = prevTier === 'desktop' && vw >= DESKTOP_AUTO_COLLAPSE_RIGHT_PX;

        if (!this.isNarrowAutoCollapseRange()) {
            this.narrowAutoOverrideRight = null;
        } else if (!initial && !wasWideSplit && prevTier !== 'desktop') {
            this.narrowAutoOverrideRight = null;
        }

        if (!this.isActive()) {
            this.closeDrawers({ force: true });
            this.unmountDesktopSlots();
            body.classList.remove('desktop-workbench-active', 'desktop-workbench-drawer', 'desktop-workbench-ready', 'desktop-resizing');
            root.removeAttribute('data-desktop-workbench');
            root.removeAttribute('data-desktop-left-collapsed');
            root.removeAttribute('data-desktop-right-collapsed');
            if (rail) rail.hidden = true;
            if (centerTopbar) centerTopbar.hidden = true;
            if (resizerLeft) resizerLeft.hidden = true;
            if (resizerRight) resizerRight.hidden = true;
            this.clearSidebarClasses();
            if (!initial && prevTier !== nextTier) {
                this.onViewportTierChange?.(nextTier, prevTier);
            }
            return;
        }

        if (prevTier === 'tablet-drawer' && nextTier === 'desktop') {
            this.closeDrawers({ force: true });
        }

        body.classList.add('desktop-workbench-active');
        body.classList.toggle('desktop-workbench-drawer', nextTier === 'tablet-drawer');
        root.setAttribute('data-desktop-workbench', nextTier);

        if (rail) rail.hidden = false;
        if (centerTopbar) centerTopbar.hidden = false;
        this.mountDesktopSlots();
        this.applyLayoutState();
        if (!initial && prevTier !== nextTier) {
            this.onViewportTierChange?.(nextTier, prevTier);
        }
    }

    clearSidebarClasses() {
        const { sidebarLeft, sidebarRight } = this.refs;
        sidebarLeft?.classList.remove('is-desktop-collapsed');
        sidebarRight?.classList.remove('is-desktop-collapsed');
    }

    applyLayoutState() {
        if (!this.isActive()) return;
        const {
            root, sidebarLeft, sidebarRight, resizerLeft, resizerRight,
            toggleLeftBtn, toggleRightBtn, body, sidebarOverlay
        } = this.refs;
        const { leftCollapsed, rightCollapsed } = this.getEffectiveCollapsedState();

        if (this.isDrawerTier()) {
            root.removeAttribute('data-desktop-left-collapsed');
            root.removeAttribute('data-desktop-right-collapsed');
            sidebarLeft?.classList.remove('is-desktop-collapsed');
            sidebarRight?.classList.remove('is-desktop-collapsed');
            sidebarLeft?.classList.toggle('visible', this.tabletDrawerOpen.left);
            sidebarRight?.classList.toggle('visible', this.tabletDrawerOpen.right);
            const anyDrawerOpen = this.tabletDrawerOpen.left || this.tabletDrawerOpen.right;
            sidebarOverlay?.classList.toggle('visible', anyDrawerOpen);
            body.classList.toggle('mobile-sidebar-open', this.tabletDrawerOpen.left);
            if (resizerLeft) resizerLeft.hidden = true;
            if (resizerRight) resizerRight.hidden = true;
        } else {
            const vw = this.win?.innerWidth ?? 1280;
            const widths = computeEffectivePaneWidths({
                viewportWidth: vw,
                leftWidth: this.layout.leftWidth,
                rightWidth: this.layout.rightWidth,
                leftCollapsed,
                rightCollapsed
            });
            root.style.setProperty('--desktop-left-w', `${widths.leftWidth}px`);
            root.style.setProperty('--desktop-right-w', `${widths.rightWidth}px`);
            root.setAttribute('data-desktop-left-collapsed', String(leftCollapsed));
            root.setAttribute('data-desktop-right-collapsed', String(rightCollapsed));

            sidebarLeft?.classList.toggle('is-desktop-collapsed', leftCollapsed);
            sidebarRight?.classList.toggle('is-desktop-collapsed', rightCollapsed);
            sidebarLeft?.setAttribute('aria-hidden', String(leftCollapsed));
            sidebarRight?.setAttribute('aria-hidden', String(rightCollapsed));

            if (resizerLeft) resizerLeft.hidden = leftCollapsed;
            if (resizerRight) resizerRight.hidden = rightCollapsed;
        }

        toggleLeftBtn?.setAttribute('aria-expanded', String(!leftCollapsed));
        toggleLeftBtn?.classList.toggle('is-panel-open', !leftCollapsed);
        toggleRightBtn?.setAttribute('aria-expanded', String(!rightCollapsed));
        toggleRightBtn?.classList.toggle('is-panel-open', !rightCollapsed);

        this.onSidebarStateChange?.({ tier: this.tier, leftCollapsed, rightCollapsed });
    }

    blurIfInside(panelEl) {
        const active = this.doc?.activeElement;
        if (active && panelEl?.contains(active)) {
            active.blur?.();
        }
    }

    toggleLeftSidebar(forceOpen = null) {
        if (!this.isActive()) return false;
        if (this.isDrawerTier()) {
            const next = typeof forceOpen === 'boolean' ? forceOpen : !this.tabletDrawerOpen.left;
            if (!next) this.blurIfInside(this.refs.sidebarLeft);
            this.tabletDrawerOpen.left = next;
            if (next) this.tabletDrawerOpen.right = false;
            this.applyLayoutState();
            return next;
        }

        const nextCollapsed = typeof forceOpen === 'boolean' ? !forceOpen : !this.layout.leftCollapsed;
        if (nextCollapsed) this.blurIfInside(this.refs.sidebarLeft);
        this.layout.leftCollapsed = nextCollapsed;
        writeStoredDesktopLayout(this.layout, this.storage);
        this.applyLayoutState();
        this.notifyWorkspaceLayoutSettled();
        return !nextCollapsed;
    }

    toggleRightSidebar(forceOpen = null) {
        if (!this.isActive()) return false;
        let opening = false;

        if (this.isDrawerTier()) {
            const next = typeof forceOpen === 'boolean' ? forceOpen : !this.tabletDrawerOpen.right;
            if (!next) this.blurIfInside(this.refs.sidebarRight);
            this.tabletDrawerOpen.right = next;
            if (next) this.tabletDrawerOpen.left = false;
            opening = next;
            this.applyLayoutState();
        } else if (this.isNarrowAutoCollapseRange()) {
            const currentlyOpen = !this.getEffectiveCollapsedState().rightCollapsed;
            opening = typeof forceOpen === 'boolean' ? forceOpen : !currentlyOpen;
            if (!opening) this.blurIfInside(this.refs.sidebarRight);
            this.narrowAutoOverrideRight = opening;
            this.applyLayoutState();
        } else if (this.workspace !== 'editor') {
            const currentlyOpen = !this.getEffectiveCollapsedState().rightCollapsed;
            opening = typeof forceOpen === 'boolean' ? forceOpen : !currentlyOpen;
            if (!opening) this.blurIfInside(this.refs.sidebarRight);
            this.workspaceRightOverrides[this.workspace] = opening;
            this.applyLayoutState();
        } else {
            const nextCollapsed = typeof forceOpen === 'boolean' ? !forceOpen : !this.layout.rightCollapsed;
            opening = !nextCollapsed;
            if (nextCollapsed) this.blurIfInside(this.refs.sidebarRight);
            this.layout.rightCollapsed = nextCollapsed;
            writeStoredDesktopLayout(this.layout, this.storage);
            this.applyLayoutState();
        }

        if (opening) {
            this.onRightSidebarOpen?.();
        }
        this.notifyWorkspaceLayoutSettled();
        return opening;
    }

    closeDrawers({ force = false } = {}) {
        if (!force && !this.isDrawerTier()) return;
        this.blurIfInside(this.refs.sidebarLeft);
        this.blurIfInside(this.refs.sidebarRight);
        this.tabletDrawerOpen.left = false;
        this.tabletDrawerOpen.right = false;
        this.refs.sidebarLeft?.classList.remove('visible');
        this.refs.sidebarRight?.classList.remove('visible');
        this.refs.sidebarOverlay?.classList.remove('visible');
        this.refs.body?.classList.remove('mobile-sidebar-open');
        if (this.isDrawerTier()) {
            this.applyLayoutState();
        }
    }

    syncDrawerCloseFromDom() {
        if (!this.isDrawerTier()) return;
        const leftVis = Boolean(this.refs.sidebarLeft?.classList.contains('visible'));
        const rightVis = Boolean(this.refs.sidebarRight?.classList.contains('visible'));
        this.tabletDrawerOpen.left = leftVis;
        this.tabletDrawerOpen.right = rightVis;
        this.refs.toggleLeftBtn?.setAttribute('aria-expanded', String(leftVis));
        this.refs.toggleLeftBtn?.classList.toggle('is-panel-open', leftVis);
        this.refs.toggleRightBtn?.setAttribute('aria-expanded', String(rightVis));
        this.refs.toggleRightBtn?.classList.toggle('is-panel-open', rightVis);
    }

    startResize(side, event) {
        if (!this.isDesktopSplitTier() || event.button !== 0) return;
        event.preventDefault();
        const isLeft = side === 'left';
        const resizer = isLeft ? this.refs.resizerLeft : this.refs.resizerRight;
        const startX = event.clientX;
        const startWidth = isLeft ? this.layout.leftWidth : this.layout.rightWidth;
        const range = isLeft ? LEFT_WIDTH_RANGE : RIGHT_WIDTH_RANGE;
        const { body, root } = this.refs;

        this.dragState = { side, startX, startWidth };
        body.classList.add('desktop-resizing');
        resizer?.classList.add('is-dragging');
        resizer?.setPointerCapture?.(event.pointerId);

        let pendingWidth = null;
        let moveRafId = 0;
        const applyPendingWidth = () => {
            moveRafId = 0;
            if (pendingWidth === null) return;
            if (isLeft) {
                this.layout.leftWidth = pendingWidth;
                root.style.setProperty('--desktop-left-w', `${pendingWidth}px`);
            } else {
                this.layout.rightWidth = pendingWidth;
                root.style.setProperty('--desktop-right-w', `${pendingWidth}px`);
            }
        };

        const onMove = (moveEvt) => {
            if (!this.dragState) return;
            const delta = isLeft ? (moveEvt.clientX - startX) : (startX - moveEvt.clientX);
            const rawTarget = clampSidebarWidth(startWidth + delta, range);
            const { rightCollapsed, leftCollapsed } = this.getEffectiveCollapsedState();
            const vw = this.win?.innerWidth ?? 1280;
            const oppWidth = isLeft
                ? (rightCollapsed ? 0 : this.layout.rightWidth)
                : (leftCollapsed ? 0 : this.layout.leftWidth);
            const maxByCenter = Math.max(range.min, vw - 44 - oppWidth - MIN_CENTER_PANE_WIDTH);
            pendingWidth = Math.min(rawTarget, maxByCenter);

            if (this.win?.requestAnimationFrame) {
                if (!moveRafId) moveRafId = this.win.requestAnimationFrame(applyPendingWidth);
            } else {
                applyPendingWidth();
            }
        };

        const finish = () => {
            if (moveRafId) {
                this.win?.cancelAnimationFrame?.(moveRafId);
                moveRafId = 0;
            }
            if (pendingWidth !== null) applyPendingWidth();
            pendingWidth = null;
            this.dragState = null;
            body.classList.remove('desktop-resizing');
            resizer?.classList.remove('is-dragging');
            this.win.removeEventListener('pointermove', onMove);
            this.win.removeEventListener('pointerup', finish);
            this.win.removeEventListener('pointercancel', finish);
            writeStoredDesktopLayout(this.layout, this.storage);
            this.onWorkspaceLayoutChange?.(this.workspace);
        };

        this.win.addEventListener('pointermove', onMove);
        this.win.addEventListener('pointerup', finish);
        this.win.addEventListener('pointercancel', finish);
    }

    resetPaneWidth(side) {
        if (!this.isDesktopSplitTier()) return;
        if (side === 'left') {
            this.layout.leftWidth = DEFAULT_DESKTOP_LAYOUT.leftWidth;
        } else {
            this.layout.rightWidth = DEFAULT_DESKTOP_LAYOUT.rightWidth;
        }
        writeStoredDesktopLayout(this.layout, this.storage);
        this.applyLayoutState();
        this.onWorkspaceLayoutChange?.(this.workspace);
    }

    notifyWorkspaceLayoutSettled() {
        if (!this.onWorkspaceLayoutChange) return;
        this.win?.requestAnimationFrame?.(() => this.onWorkspaceLayoutChange?.(this.workspace));
        clearTimeout(this._layoutSettleTimer);
        const reduced = Boolean(this.win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
        this._layoutSettleTimer = setTimeout(() => {
            this.onWorkspaceLayoutChange?.(this.workspace);
        }, reduced ? 20 : 210);
    }

    syncWorkspace(workspace = 'editor') {
        this.workspace = workspace || 'editor';
        if (!this.doc) return;
        const isEditor = this.workspace === 'editor';
        const isToday = this.workspace === 'today';
        const isThoughts = this.workspace === 'thoughts';
        this.refs.body?.setAttribute('data-desktop-workspace', this.workspace);
        this.refs.railEditorBtn?.classList.toggle('active', isEditor);
        this.refs.railEditorBtn?.classList.toggle('is-active', isEditor);
        this.refs.railEditorBtn?.setAttribute('aria-current', isEditor ? 'page' : 'false');

        const {
            leftWsHeading, rightWsHeading,
            draftsLeftPanel, thoughtsLeftPanel,
            draftsRightPanel, thoughtsRightPanel
        } = this.refs;
        if (leftWsHeading) {
            leftWsHeading.hidden = isEditor;
            leftWsHeading.textContent = isToday ? '即时草稿' : (isThoughts ? '筛选与标签' : '');
        }
        if (rightWsHeading) {
            rightWsHeading.hidden = isEditor;
            rightWsHeading.textContent = isToday ? '今日概览' : (isThoughts ? 'Thoughts 概览' : '');
        }
        if (draftsLeftPanel) draftsLeftPanel.hidden = !isToday;
        if (thoughtsLeftPanel) thoughtsLeftPanel.hidden = !isThoughts;
        if (draftsRightPanel) draftsRightPanel.hidden = !isToday;
        if (thoughtsRightPanel) thoughtsRightPanel.hidden = !isThoughts;

        this.syncViewport(false);
    }

    destroy() {
        for (const fn of this._cleanups) fn();
        this._cleanups = [];
        this.refs?.body?.classList.remove('desktop-workbench-ready');
        this.unmountDesktopSlots();
        this.initialized = false;
    }
}
