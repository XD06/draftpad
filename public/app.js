/**
 * Coordinates article editing, local snapshots and remote synchronization.
 * Editing statistics remain independent of content versions and conflict handling.
 * Updates the article footer from server-confirmed metadata.
 */
import { WSClient } from './managers/ws-client.js';
import { ToastManager } from './managers/toaster.js';
import StorageManager from './managers/storage.js';
import SettingsManager from './managers/settings.js';
import { applyAppearanceSettings } from './managers/appearance-presets.js';
import NoteSyncController from './managers/note-sync-controller.js';
import { WorkspaceRouter } from './managers/workspace-router.js';
import {
    createEditorPerformanceMonitor,
    isEditorPerformanceEnabled
} from './managers/editor-performance.js';
import {
    getStartupNotepadId,
    renderSidebar,
    renderRecentFiles,
    renderCanvasSidebarList,
    setSidebarFilterProvider,
    trackRecentFile,
    updateSidebarSelection
} from './sidebar.js';
import { ArticleMetaFooter } from './managers/article-meta-footer.js';
import {
    collectTocSectionEntries,
    computeReadingProgress,
    computeTocProbeLine,
    computeTocListScrollTop,
    captureScrollAnchor,
    resolveAnchoredScrollTop
} from './managers/heading-index.js';
import { MobileReadingProgressController } from './managers/reading-progress.js';
import { applyFloatingActionsVisibility } from './managers/floating-actions-config.js';
import { deriveArticleTitle, DEFAULT_NOTEPAD_NAME_RE } from './managers/article-title.js';
import {
    computeContentSignature,
    loadRenderedSnapshot,
    saveRenderedSnapshot,
    removeRenderedSnapshot
} from './managers/rendered-snapshot-cache.js';

// Global 401 handler: any /api 401 means the PIN session is gone — redirect to login.
// This catches the case where the cookie expires while the app is open (the SW
// may serve a cached shell, but the next API call will 401 and we must leave).
(() => {
    const originalFetch = window.fetch;
    let redirecting = false;
    window.fetch = function(input, init) {
        return originalFetch.call(this, input, init).then(response => {
            if (response.status === 401 && !redirecting) {
                const url = typeof input === 'string' ? input : (input && input.url) || '';
                if (url.includes('/api/')) {
                    redirecting = true;
                    const redirect = encodeURIComponent(window.location.pathname + window.location.search + window.location.hash);
                    window.location.href = '/login?redirect=' + redirect;
                }
            }
            return response;
        });
    };
})();

// Track the visual viewport so the mobile app shell can detect the virtual
// keyboard reliably on both iOS (where only visualViewport shrinks) and Android
// (via interactive-widget=resizes-visual, plus per-orientation baseline fallback).
(function () {
    const vv = window.visualViewport;
    if (!vv) return;
    let baselineWidth = Math.round(vv.width || window.innerWidth || 0);
    let baselineHeight = Math.round(Math.max(window.innerHeight || 0, vv.height || 0));
    const isEditableFocused = () => {
        const el = document.activeElement;
        return Boolean(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable));
    };
    const applyViewportHeight = () => {
        const scale = Number(vv.scale || 1);
        const curWidth = Math.round(vv.width || window.innerWidth || 0);
        const curVvh = Math.round(vv.height || 0);
        const curInnerHeight = Math.round(window.innerHeight || 0);
        const vkHeight = Math.round(Number(window.navigator?.virtualKeyboard?.boundingRect?.height || 0));
        if (Math.abs(curWidth - baselineWidth) > 24) {
            baselineWidth = curWidth;
            baselineHeight = Math.max(curInnerHeight, curVvh);
        } else if (!isEditableFocused() || Math.max(curInnerHeight, curVvh) > baselineHeight) {
            baselineHeight = Math.max(curInnerHeight, curVvh);
        } else if (vkHeight === 0 && Math.abs(curInnerHeight - curVvh) <= 24 && (baselineHeight - curVvh) <= 150) {
            // 移动端系统返回收起键盘不一定会 blur；若之前工具栏显隐推高了 baselineHeight，
            // 视觉与布局视口差归零时重校基准，避免 html.keyboard-open 卡死隐藏悬浮按钮。
            baselineHeight = Math.max(curInnerHeight, curVvh);
        }
        const rawDelta = scale > 1.05
            ? 0
            : Math.max(
                vkHeight,
                curInnerHeight - curVvh,
                isEditableFocused() ? baselineHeight - curVvh : 0
            );
        const keyboardOpen = rawDelta > 120;
        const keyboardHeight = keyboardOpen ? Math.max(0, Math.round(rawDelta)) : 0;
        document.documentElement.style.setProperty('--dumbpad-vvh', `${curVvh}px`);
        document.documentElement.style.setProperty('--dumbpad-keyboard-height', `${keyboardHeight}px`);
        document.documentElement.classList.toggle('keyboard-open', keyboardOpen);
    };
    vv.addEventListener('resize', applyViewportHeight);
    vv.addEventListener('scroll', applyViewportHeight);
    window.addEventListener('resize', applyViewportHeight);
    window.addEventListener('pageshow', applyViewportHeight);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            baselineHeight = Math.max(Math.round(window.innerHeight || 0), Math.round(vv.height || 0));
            applyViewportHeight();
        }
    });
    document.addEventListener('focusin', () => setTimeout(applyViewportHeight, 60), true);
    document.addEventListener('focusout', () => setTimeout(applyViewportHeight, 80), true);
    applyViewportHeight();
})();

document.addEventListener('DOMContentLoaded', async () => {
    const DEBUG = false;
    const THEME_KEY = 'dumbpad_theme';
    // 与 index.html 内联脚本同一套色值：Edge/Chrome Android 读取 theme-color
    // meta 给状态栏着色，主题切换时必须同步。
    const THEME_COLOR_BY_MODE = { light: '#f2f2f7', dark: '#1c1c1e' };
    const syncThemeColorMeta = (theme) => {
        const color = THEME_COLOR_BY_MODE[theme] || THEME_COLOR_BY_MODE.light;
        document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => {
            meta.setAttribute('content', color);
        });
        const statusMeta = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
        if (statusMeta) {
            statusMeta.setAttribute('content', theme === 'dark' ? 'black-translucent' : 'default');
        }
    };
    // 源码模式开关状态（布尔值）。与主题、阅读模式一样放在 localStorage，
    // 刷新/重开 PWA 后保持用户上次的选择。
    const SOURCE_MODE_KEY = 'dumbpad_source_mode';
    let editorPerformanceDiagnostics = null;
    const publishEditorPerformanceDiagnostics = summary => {
        if (!editorPerformanceDiagnostics) return;
        editorPerformanceDiagnostics.textContent = JSON.stringify(summary);
    };
    const editorPerformanceMonitor = createEditorPerformanceMonitor({
        enabled: isEditorPerformanceEnabled(window.location.search),
        onSummaryChange: publishEditorPerformanceDiagnostics
    });
    let editorPerformanceSwitchToken = null;
    if (editorPerformanceMonitor.enabled) {
        editorPerformanceDiagnostics = document.createElement('output');
        editorPerformanceDiagnostics.id = 'editor-performance-diagnostics';
        editorPerformanceDiagnostics.hidden = true;
        editorPerformanceDiagnostics.setAttribute('aria-hidden', 'true');
        editorPerformanceDiagnostics.setAttribute('data-readonly-diagnostics', 'editor-performance');
        document.body.appendChild(editorPerformanceDiagnostics);
        publishEditorPerformanceDiagnostics(editorPerformanceMonitor.summary());
        window.__dumbpadEditorPerformance = Object.freeze({
            reset: () => editorPerformanceMonitor.reset(),
            summary: () => editorPerformanceMonitor.summary()
        });
    }
    const markEditorPerformanceContent = token => {
        if (!editorPerformanceMonitor.enabled || token === null || token === undefined) return;
        requestAnimationFrame(() => editorPerformanceMonitor.markFirstContent(token));
        // Completion belongs to the selection trace, even when two articles
        // have identical (including empty) Markdown and setValue is skipped.
        editorPerformanceMonitor.scheduleFinish(token, 260);
    };
    let appSettings = {};
    let isApplyingRemoteUpdate = false;
    let hasUnsavedChanges = false;
    let editorInstance = null;
    let editorLoader = null;
    let pendingEditorValue = '';
    let renderedEditorNotepadId = null;
    let renderedEditorContent = null;
    let runtimeConfig = {};

    // Instant boot editor — a plain <textarea> the user can type into while the
    // heavy rich editor engine downloads and initializes. The `editor` proxy
    // transparently reads/writes it when the rich editor isn't ready yet, so the
    // rest of the app keeps using `editor.value` / `editor.focus()` unchanged.
    const bootEditor = document.getElementById('boot-editor');
    const bootPreview = document.getElementById('boot-preview');
    const bootPreviewScroller = document.getElementById('boot-preview-scroller');
    const bootPreviewContent = document.getElementById('boot-preview-content');
    let bootEditorActive = false;
    let bootEditorWired = false;
    let bootPreviewActive = Boolean(bootPreview && !bootPreview.hidden);

    // Article record watermark (创建/更新/修改次数): a detached overlay on
    // .editor-main, deliberately outside the Vditor scroll container so it can
    // never shift article layout, scroll geometry, or the boot handoff. It
    // tracks the card's bottom edge and is clipped until the reader gets there.
    const articleMetaFooter = new ArticleMetaFooter({
        host: document.getElementById('editor-main'),
        // 卡片本体：旧 vditor 是 pre.vditor-reset，Tiptap 适配器是
        // div.tiptap.vditor-reset（白底/圆角/边框都在它身上），两者都是
        // .vditor-wysiwyg 下第一个 .vditor-reset，用类选择器同时命中。
        // 源码模式下卡片被 .is-source-mode 藏掉（rect 塌到 0），此时可见的
        // 「卡片」是同一滚动层里的源码 textarea——不切过去，水印会跳到顶部。
        getCard: () => {
            if (bootPreviewActive && bootPreview && !bootPreview.hidden) {
                return bootPreview.querySelector('.vditor-wysiwyg .vditor-reset') || null;
            }
            const shell = document.getElementById('hybrid-editor');
            if (shell?.classList.contains('is-source-mode')) {
                return shell.querySelector('.tiptap-source-textarea');
            }
            return shell?.querySelector('.vditor-wysiwyg .vditor-reset') || null;
        }
    });
    articleMetaFooter.attach();

    const editor = {
        get value() {
            if (editorInstance) {
                // 输入上报是尾随合并的（见 tiptap-editor.js 的 INPUT_NOTIFY_DELAY_MS）：
                // 任何「读当前值」都必须先结清挂起的变更，否则保存/切文会拿到
                // 少最后一两次按键的正文。
                editorInstance.flushPendingInput?.();
                return editorInstance.getValue();
            }
            if (bootEditorActive && bootEditor) return bootEditor.value;
            return pendingEditorValue;
        },
        set value(val) {
            pendingEditorValue = val || '';
            if (editorInstance) editorInstance.setValue(pendingEditorValue, false);
            else if (bootEditorActive && bootEditor) bootEditor.value = pendingEditorValue;
            renderedEditorNotepadId = currentNotepadId;
            renderedEditorContent = pendingEditorValue;
        },
        // Like `value = ...`, but keeps the caret where the user is typing when the
        // new content arrives from a background sync/merge (issue #5). Falls back
        // to a plain assignment when the editor isn't focused.
        applyRemoteValue(val) {
            pendingEditorValue = val || '';
            if (editorInstance) {
                editorInstance.setValuePreservingCaret(pendingEditorValue, false);
            } else if (bootEditorActive && bootEditor) {
                const focused = document.activeElement === bootEditor;
                const start = bootEditor.selectionStart;
                const end = bootEditor.selectionEnd;
                bootEditor.value = pendingEditorValue;
                if (focused) {
                    const max = bootEditor.value.length;
                    bootEditor.setSelectionRange(Math.min(start, max), Math.min(end, max));
                }
            }
            renderedEditorNotepadId = currentNotepadId;
            renderedEditorContent = pendingEditorValue;
        },
        focus: () => (editorInstance ? editorInstance.focus() : (bootEditorActive ? bootEditor?.focus() : undefined)),
        get selectionStart() {
            if (editorInstance) return editorInstance.selectionStart || 0;
            return bootEditorActive && bootEditor ? bootEditor.selectionStart : 0;
        },
        get selectionEnd() {
            if (editorInstance) return editorInstance.selectionEnd || 0;
            return bootEditorActive && bootEditor ? bootEditor.selectionEnd : 0;
        },
        setSelectionRange: (start, end) => (editorInstance ? editorInstance.setSelectionRange(start, end) : (bootEditorActive ? bootEditor?.setSelectionRange(start, end) : undefined)),
        addEventListener: (...args) => editorInstance?.addEventListener(...args),
        removeEventListener: (...args) => editorInstance?.removeEventListener(...args),
        setReadingMode: (enabled) => editorInstance?.setReadingMode(enabled),
        get isReadingMode() { return editorInstance?.isReadingMode || false; },
        // 源码模式：把整篇 Markdown 原文放进 textarea 直接改，切回时重新解析渲染。
        // 适配器里早已实现（setSourceMode，含 /file 命令与光标快照），这里只补代理。
        setSourceMode: (enabled) => editorInstance?.setSourceMode?.(enabled),
        get isSourceMode() { return editorInstance?.sourceMode || false; },
        undo: () => editorInstance?.undo?.() || false,
        redo: () => editorInstance?.redo?.() || false,
        getHistoryState: () => editorInstance?.getHistoryState?.() || { canUndo: false, canRedo: false }
    };

    /** 移动端编辑态顶栏「撤销 / 重做」按钮的可用态同步（栈空置灰禁用）。 */
    function updateMobileHistoryUi(state = editor.getHistoryState()) {
        const undoBtn = document.getElementById('mobile-undo-btn');
        const redoBtn = document.getElementById('mobile-redo-btn');
        if (!undoBtn && !redoBtn) return;
        const canUndo = Boolean(state?.canUndo);
        const canRedo = Boolean(state?.canRedo);
        if (undoBtn) {
            undoBtn.disabled = !canUndo;
            undoBtn.setAttribute('aria-disabled', String(!canUndo));
        }
        if (redoBtn) {
            redoBtn.disabled = !canRedo;
            redoBtn.setAttribute('aria-disabled', String(!canRedo));
        }
    }

    (function bindMobileHeaderHistoryButtons() {
        const undoBtn = document.getElementById('mobile-undo-btn');
        const redoBtn = document.getElementById('mobile-redo-btn');
        const keepFocus = (event) => {
            event.preventDefault();
        };
        if (undoBtn) {
            undoBtn.addEventListener('pointerdown', keepFocus);
            undoBtn.addEventListener('mousedown', keepFocus);
            undoBtn.addEventListener('click', () => {
                if (undoBtn.disabled) return;
                editor.undo();
                updateMobileHistoryUi();
            });
        }
        if (redoBtn) {
            redoBtn.addEventListener('pointerdown', keepFocus);
            redoBtn.addEventListener('mousedown', keepFocus);
            redoBtn.addEventListener('click', () => {
                if (redoBtn.disabled) return;
                editor.redo();
                updateMobileHistoryUi();
            });
        }
        updateMobileHistoryUi({ canUndo: false, canRedo: false });
    })();

    /**
     * 源码模式悬浮按钮的视觉态（active / aria-pressed / 提示文案）。
     * 与按钮一起定义在前部：ensureEditor 的恢复回调与后段接线都要用它。
     */
    function updateSourceModeUi() {
        const button = document.getElementById('toggle-source-mode');
        if (!button) return;
        const active = Boolean(editorInstance?.sourceMode);
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
        button.setAttribute('aria-label', active ? '切换回渲染模式' : '切换到 Markdown 源码模式');
        button.setAttribute('data-tooltip', active ? '渲染模式' : '源码模式');
        readingProgressController?.scheduleSync();
    }

    /**
     * 启动时恢复上次的源码模式（`dumbpad_source_mode`）。
     * 由 ensureEditor 的 whenReady 回调调用——那时正文已经灌进编辑器，
     * textarea 才不会拿到空值。定义在这个位置（而不是后段接线区）是刻意的：
     * ensureEditor 在本文件里更早就可能被调用，函数放在使用点之前最稳。
     * 只切视图、不写回存储（persist=false），读到 true 才动作。
     */
    function restoreSourceModeIfRequested() {
        if (!editorInstance || editorInstance.sourceMode) return;
        if (storageManager.load(SOURCE_MODE_KEY) !== true) return;
        if (applySourceMode) {
            applySourceMode(true);
            return;
        }
        // 钩子还没注册（addEventListeners 尚未跑到）：直接切适配器。
        // 启动恢复只关心「进源码视图」，不需要阅读模式互斥与目录重建
        // （那时目录还没渲染过）。
        editorInstance.setSourceMode(true);
        updateSourceModeUi();
    }

    /**
     * 源码视图切换的实现与阅读模式/目录重建耦合，必须留在 `addEventListeners`
     * 作用域里（那边能拿到 `updateReadingMode` / `updateToC`）。
     * 这里只放一个后段注册进来的钩子：按钮点击时调用它，避免在文件前部
     * 直接引用后段才声明的函数（那会抛 `setSourceMode is not defined`——
     * 本轮真机踩过，表现为「点了完全没反应」）。
     */
    let applySourceMode = null;

    /**
     * 切换源码视图。编辑器是懒加载的：首次点击时它可能还没创建，
     * 旧实现直接 `return`，用户看到的就是「点了没反应」——所以这里要
     * 先等编辑器就绪再切，而不是静默放弃。
     */
    async function toggleSourceMode() {
        const wanted = !(editorInstance?.sourceMode === true);
        if (!editorInstance) {
            // 编辑器还没创建：等它加载完（ensureEditor 内部会复用同一个 Promise）。
            // 失败时必须给用户一个明确的反馈——不然又是一次「点了没反应」。
            try {
                await ensureEditor();
            } catch (_error) {
                toaster.show('源码模式不可用：编辑器尚未加载完成', 'error', false, 3200);
                return;
            }
        }
        if (!editorInstance) {
            toaster.show('源码模式不可用：编辑器尚未加载完成', 'error', false, 3200);
            return;
        }
        if (!applySourceMode) return;
        applySourceMode(wanted);
    }


    function updateBootEditorOverflow() {
        if (!bootEditor) return;
        if (bootEditor.value.length > 4000 || bootEditor.scrollHeight > bootEditor.clientHeight) {
            bootEditor.dataset.overflowing = 'true';
        } else {
            delete bootEditor.dataset.overflowing;
        }
    }

    function wireBootEditor() {
        if (bootEditorWired || !bootEditor) return;
        bootEditorWired = true;
        // Mirror the rich editor's input handler so typing is saved identically.
        bootEditor.addEventListener('input', () => {
            const value = bootEditor.value;
            pendingEditorValue = value || '';
            updateBootEditorOverflow();
            if (isApplyingRemoteUpdate) return;
            hasUnsavedChanges = true;
            editorRevision += 1;
            debouncedSave(value);
            debouncedUpdateToC();
        });
    }

    function activateBootEditor() {
        // Only bridge plain editing: skip when the rich editor already exists, or
        // when reading mode needs rendered Markdown (read localStorage directly so
        // this stays correct even before the reading-mode toggle is initialized).
        if (!bootEditor || editorInstance) return false;
        if (isReadingMode || localStorage.getItem('dumbpad_reading_mode') === 'true') return false;
        wireBootEditor();
        bootEditorActive = true;
        if (bootEditor.value !== (pendingEditorValue || '')) bootEditor.value = pendingEditorValue || '';
        bootEditor.hidden = false;
        updateBootEditorOverflow();
        return true;
    }

    function deactivateBootEditor() {
        bootEditorActive = false;
        if (bootEditor) {
            bootEditor.hidden = true;
            delete bootEditor.dataset.overflowing;
        }
    }

    const isMobilePageScrollViewport = () => Boolean(window.matchMedia?.('(max-width: 767px)')?.matches);

    function deactivateBootPreview() {
        bootPreviewActive = false;
        if (!bootPreview) return;
        bootPreview.hidden = true;
        bootPreview.className = 'boot-preview';
        if (bootPreviewScroller) bootPreviewScroller.className = 'boot-preview-scroller';
        if (bootPreviewContent) {
            bootPreviewContent.className = 'boot-preview-content';
            bootPreviewContent.innerHTML = '';
            delete bootPreviewContent.dataset.bootBlockOffset;
        }
        delete bootPreview.dataset.prehydratedNotepadId;
        delete bootPreview.dataset.prehydratedSig;
    }

    function activateBootPreview(notepadId, content) {
        if (!bootPreview || !bootPreviewScroller || !bootPreviewContent || editorInstance) return false;
        if (storageManager.load(SOURCE_MODE_KEY) === true) return false;
        const expectedSig = computeContentSignature(content || '');
        const reading = Boolean(isReadingMode || localStorage.getItem('dumbpad_reading_mode') === 'true');
        if (!bootPreview.hidden
            && bootPreview.dataset.prehydratedNotepadId === notepadId
            && bootPreview.dataset.prehydratedSig === expectedSig) {
            bootPreviewActive = true;
            bootPreview.className = `hybrid-editor typora-editor-shell vditor boot-preview${reading ? ' is-reading-mode' : ''}`;
            bootPreviewScroller.className = 'vditor-wysiwyg';
            bootPreviewContent.className = 'tiptap ProseMirror vditor-reset reading-content';
            if (bootEditor) bootEditor.hidden = true;
            bootEditorActive = false;
            if (isMobilePageScrollViewport() && window.scrollY < 2) {
                const savedScrollTop = Number(loadCaretPositions()[notepadId]?.scrollTop) || 0;
                if (savedScrollTop > 0) window.scrollTo(0, savedScrollTop);
            }
            return true;
        }
        const snap = loadRenderedSnapshot(notepadId, content || '');
        if (!snap || (content && !snap.html)) return false;
        bootPreview.className = `hybrid-editor typora-editor-shell vditor boot-preview${reading ? ' is-reading-mode' : ''}`;
        bootPreviewScroller.className = 'vditor-wysiwyg';
        bootPreviewContent.className = 'tiptap ProseMirror vditor-reset reading-content';
        bootPreviewContent.innerHTML = snap.html.replace(/<script\b[\s\S]*?<\/script>/gi, '');
        bootPreviewContent.querySelectorAll('li[data-doing="true"] input[type="checkbox"]').forEach((cb) => {
            if (!cb.checked) cb.indeterminate = true;
        });
        bootPreview.hidden = false;
        bootPreview.dataset.prehydratedNotepadId = notepadId;
        bootPreview.dataset.prehydratedSig = snap.sig;
        if (Number(snap.blockOffset) > 0) {
            bootPreviewContent.dataset.bootBlockOffset = String(Number(snap.blockOffset));
        } else {
            delete bootPreviewContent.dataset.bootBlockOffset;
        }
        bootPreviewActive = true;
        deactivateBootEditor();
        const savedCaret = loadCaretPositions()[notepadId];
        if (savedCaret) {
            const targetScroller = isMobilePageScrollViewport()
                ? (document.scrollingElement || document.documentElement)
                : bootPreviewScroller;
            const resolvedTop = resolveAnchoredScrollTop(bootPreviewContent, targetScroller, savedCaret);
            if (resolvedTop > 0) {
                if (isMobilePageScrollViewport()) {
                    requestAnimationFrame(() => window.scrollTo(0, resolveAnchoredScrollTop(bootPreviewContent, document.scrollingElement || document.documentElement, savedCaret)));
                } else {
                    bootPreviewScroller.scrollTop = resolvedTop;
                    requestAnimationFrame(() => {
                        if (bootPreviewActive && bootPreviewScroller) {
                            bootPreviewScroller.scrollTop = resolveAnchoredScrollTop(bootPreviewContent, bootPreviewScroller, savedCaret);
                        }
                    });
                }
            }
        }
        return true;
    }

    function persistCurrentRenderedSnapshot() {
        if (!editorInstance || editorInstance.sourceMode) return false;
        if (editorInstance.hasPendingHydration?.()) return false;
        if (!currentNotepadId || renderedEditorNotepadId !== currentNotepadId) return false;
        const root = editorInstance.editor?.view?.dom;
        if (!root) return false;
        editorInstance.flushPendingInput?.();
        const snapshotSource = typeof renderedEditorContent === 'string'
            ? renderedEditorContent
            : editor.value;
        const scroller = isMobilePageScrollViewport()
            ? (document.scrollingElement || document.documentElement)
            : (editorInstance.scroller || null);
        return saveRenderedSnapshot(currentNotepadId, snapshotSource, root, undefined, { scroller });
    }

    // Reveal the editing area, preferring the isomorphic rendered preview while
    // the rich editor loads, falling back to the boot textarea when needed.
    function showEditingSurface() {
        const emptyState = document.getElementById('empty-state');
        const hybridEditor = document.getElementById('hybrid-editor');
        if (emptyState) emptyState.style.display = 'none';
        if (editorInstance) {
            deactivateBootPreview();
            deactivateBootEditor();
            if (hybridEditor) hybridEditor.style.display = 'block';
            readingProgressController?.scheduleSync();
            return;
        }
        if (activateBootPreview(currentNotepadId, pendingEditorValue)) {
            if (hybridEditor) hybridEditor.style.display = 'none';
            readingProgressController?.scheduleSync();
            return;
        }
        deactivateBootPreview();
        if (hybridEditor) hybridEditor.style.display = 'block';
        const hasLocalContentFallback = Boolean(
            getCachedNote(currentNotepadId)
            || pendingEditorValue
            || bootEditor?.value
        );
        if (hasLocalContentFallback) {
            activateBootEditor();
        } else {
            deactivateBootEditor();
            void ensureEditor().catch(() => {});
        }
        readingProgressController?.scheduleSync();
    }

    const themeToggle = document.getElementById('theme-toggle');
    const copyAllBtn = document.getElementById('copy-all');
    const scrollBtn = document.getElementById('scroll-helper');
    const floatingActions = document.querySelector('.floating-actions');
    const toaster = new ToastManager(document.getElementById('toast-container'));
    window.toaster = toaster;
    // 方案 A 附件浮层按需懒加载：启动期仅挂载同步代理入口（保证 thoughts.js 的
    // `typeof window.openAttachmentViewer === 'function'` 契约立即成立），首次点击
    // 附件或打开附件管理面板时再拉取 attachment-viewer-modal.js + preview.js（~75KB）。
    let attachmentViewerModPromise = null;
    const ensureAttachmentViewerMod = () => {
        if (!attachmentViewerModPromise) {
            attachmentViewerModPromise = import('./managers/attachment-viewer-modal.js').then((mod) => {
                mod.installAttachmentViewerModal();
                return mod;
            }).catch((err) => {
                attachmentViewerModPromise = null;
                throw err;
            });
        }
        return attachmentViewerModPromise;
    };
    window.openAttachmentViewer = (attachment, trigger) => {
        void ensureAttachmentViewerMod().then(() => {
            window.__dumbpadAttachmentViewer?.openAttachmentViewer?.(attachment, trigger);
        }).catch(() => {
            toaster.show('附件预览加载失败，请重试', 'error', false, 3000);
        });
    };
    const copyLinkBtn = document.getElementById('copy-link');
    const newNotepadBtn = document.getElementById('new-notepad');
    const renameNotepadBtn = document.getElementById('rename-notepad');
    const downloadNotepadBtn = document.getElementById('download-notepad');
    const printNotepadBtn = document.getElementById('print-notepad');
    const previewMarkdownBtn = document.getElementById('preview-markdown');
    const deleteNotepadBtn = document.getElementById('delete-notepad');
    const newNotepadSidebarBtn = document.getElementById('new-notepad-sidebar');
    const newNotepadHeaderBtn = document.getElementById('new-notepad-header');
    const downloadNotepadHeaderBtn = document.getElementById('download-notepad-header');
    const printNotepadHeaderBtn = document.getElementById('print-notepad-header');
    const renameModal = document.getElementById('rename-modal');
    const deleteModal = document.getElementById('delete-modal');
    const renameInput = document.getElementById('rename-input');
    const renameCancel = document.getElementById('rename-cancel');
    const renameConfirm = document.getElementById('rename-confirm');
    const deleteCancel = document.getElementById('delete-cancel');
    const deleteConfirm = document.getElementById('delete-confirm');
    const tooltips = document.querySelectorAll('[data-tooltip]');
    const downloadModal = document.getElementById('download-modal');
    const downloadTxt = document.getElementById('download-txt');
    const downloadMd = document.getElementById('download-md');
    const downloadZip = document.getElementById('download-zip');
    const downloadCancel = document.getElementById('download-cancel');
    const downloadClose = document.getElementById('download-close');
    const settingsButton = document.getElementById('settings-button');
    const settingsModal = document.getElementById('settings-modal');
    const settingsCancel = document.getElementById('settings-cancel');
    const settingsSave = document.getElementById('settings-save');
    const settingsReset = document.getElementById('settings-reset');
    const settingsInputAutoSaveStatusInterval = document.getElementById('autosave-status-interval-input');
    const settingsConflictSection = document.getElementById('settings-conflict-section');
    const settingsSyncSummary = document.getElementById('settings-sync-summary');
    const settingsConflictMessage = document.getElementById('settings-conflict-message');
    const settingsConflictResolver = document.getElementById('settings-conflict-resolver');
    const settingsConflictContent = document.getElementById('settings-conflict-content');
    const settingsLocalVersion = document.getElementById('settings-local-version');
    const settingsServerVersion = document.getElementById('settings-server-version');
    const settingsCacheTime = document.getElementById('settings-cache-time');
    const settingsDirtyNotes = document.getElementById('settings-dirty-notes');
    const settingsRetryLocalSync = document.getElementById('settings-retry-local-sync');
    const settingsCopyLocalContent = document.getElementById('settings-copy-local-content');
    const settingsDiscardLocalContent = document.getElementById('settings-discard-local-content');
    const settingsDataCloudSubtitle = document.getElementById('settings-data-cloud-subtitle');
    const settingsCloudStatus = document.getElementById('settings-cloud-status');
    const settingsSpaceList = document.getElementById('settings-space-list');
    const settingsSourceDataDir = document.getElementById('settings-source-data-dir');
    const settingsTargetPrefix = document.getElementById('settings-target-prefix');
    const settingsBackupPrefix = document.getElementById('settings-backup-prefix');
    const settingsConfirmPrefix = document.getElementById('settings-confirm-prefix');
    const settingsCloudResult = document.getElementById('settings-cloud-result');
    const settingsCloudRefresh = document.getElementById('settings-cloud-refresh');
    const settingsCloudInventory = document.getElementById('settings-cloud-inventory');
    const settingsImportDryRun = document.getElementById('settings-import-dry-run');
    const settingsImportRun = document.getElementById('settings-import-run');
    const settingsBackupDryRun = document.getElementById('settings-backup-dry-run');
    const settingsBackupRun = document.getElementById('settings-backup-run');
    const settingsDeleteDryRun = document.getElementById('settings-delete-dry-run');
    const settingsDeleteRun = document.getElementById('settings-delete-run');
    const settingsLocalOverwriteCloudDryRun = document.getElementById('settings-local-overwrite-cloud-dry-run');
    const settingsLocalOverwriteCloud = document.getElementById('settings-local-overwrite-cloud');
    const settingsCloudOverwriteLocalDryRun = document.getElementById('settings-cloud-overwrite-local-dry-run');
    const settingsCloudOverwriteLocal = document.getElementById('settings-cloud-overwrite-local');
    const settingsAutoSyncStatus = document.getElementById('settings-auto-sync-status');
    const settingsTrashRefresh = document.getElementById('settings-trash-refresh');
    const settingsTrashList = document.getElementById('settings-trash-list');
    const settingsTrashEmpty = document.getElementById('settings-trash-empty');
    const settingsAssetsRefresh = document.getElementById('settings-assets-refresh');
    const settingsAssetsList = document.getElementById('settings-assets-list');
    const settingsAssetsToolbar = document.getElementById('settings-assets-toolbar');
    const settingsAssetsSelectAll = document.getElementById('settings-assets-select-all');
    const settingsAssetsSelectedCount = document.getElementById('settings-assets-selected-count');
    const settingsAssetsDeleteSelected = document.getElementById('settings-assets-delete-selected');
    const settingsNavSyncBadge = document.getElementById('settings-nav-sync-badge');
    const settingsNavAssetsCount = document.getElementById('settings-nav-assets-count');
    const settingsNavTrashCount = document.getElementById('settings-nav-trash-count');
    const settingsStatTotalNotes = document.getElementById('settings-stat-total-notes');
    const settingsStatTotalEdits = document.getElementById('settings-stat-total-edits');
    const settingsStatActiveDays = document.getElementById('settings-stat-active-days');
    const settingsStatRecentNotes = document.getElementById('settings-stat-recent-notes');
    const settingsHeatmapHeadline = document.getElementById('settings-heatmap-headline');
    const settingsHeatmapMonths = document.getElementById('settings-heatmap-months');
    const settingsHeatmapGrid = document.getElementById('settings-heatmap-grid');
    const settingsHeatmapScroll = document.getElementById('settings-heatmap-scroll');
    const settingsHeatmapCaption = document.getElementById('settings-heatmap-caption');
    const settingsHeatmapPopover = document.getElementById('settings-heatmap-popover');
    const settingsHeatmapPopoverDate = document.getElementById('settings-heatmap-popover-date');
    const settingsHeatmapPopoverDetail = document.getElementById('settings-heatmap-popover-detail');
    let selectedHeatmapCell = null;
    let defaultHeatmapCaptionText = '';
    let currentSettingsTab = 'overview';
    let currentSettingsHeatmapMode = 'all';
    const selectedAssetIds = new Set();
    // Cache the latest asset metadata by id so the "插入" action can reference an
    // existing asset (no re-upload, no duplicate copy) without another request.
    const assetItemsById = new Map();
    const startupSyncStatus = document.getElementById('startup-sync-status');

    let saveTimeout;
    let saveRetryTimeout;
    // 输入停止多久后才真正同步（本地缓存每击即写，POST 只在静默后发生）。
    const NOTE_SAVE_DEBOUNCE_MS = 2000;
    const MIN_AUTO_SAVE_INTERVAL_MS = 3000;
    // 未命名文章（名字仍是 Notepad N 占位符）的标题自动跟随：输入停止后按内容
    // 推导临时标题（最高级标题 > 首句截断，见 managers/article-title.js）并静默
    // 重命名；用户手动重命名成功即永久退出跟随（renameNotepad 里清记录）。
    const AUTO_TITLE_DEBOUNCE_MS = 600;
    let autoTitleTimeout = null;
    /** notepadId → 最近一次自动设置的标题；用于区分「自动跟随」与「手动命名」。 */
    const autoTitleNames = new Map();
    // Monotonically increasing local edit revision.  Retry callbacks capture
    // the revision they were created for and must never replay stale content
    // after the editor has changed.
    let editorRevision = 0;
    const saveNotesInFlight = new Map();
    const notepadCreationsInFlight = new Map();
    const pendingNoteSaveIds = new Set();

    function enqueueNotepadMutation(notepadId, task) {
        const queueKey = isValidNotepadId(notepadId) ? notepadId : currentNotepadId;
        const previous = saveNotesInFlight.get(queueKey) || Promise.resolve();
        const queued = previous.catch(() => undefined).then(() => task());
        saveNotesInFlight.set(queueKey, queued);
        queued.finally(() => {
            if (saveNotesInFlight.get(queueKey) === queued) {
                saveNotesInFlight.delete(queueKey);
            }
        });
        return queued;
    }

    function advanceLocalNotepadVersion(notepadId, version) {
        const nextVersion = Number(version);
        if (!isValidNotepadId(notepadId) || !Number.isFinite(nextVersion) || nextVersion < 1) return;
        confirmRemoteNoteVersion(notepadId, nextVersion);
        setCurrentNoteVersion(notepadId, nextVersion);
        const cached = getCachedNote(notepadId);
        if (!cached || cached.conflict || dirtyConflictNotepadIds.has(notepadId)) return;
        if (cached.dirty) {
            cacheDirtyNote(notepadId, cached.content || '', {
                version: nextVersion,
                baseContent: cached.baseContent
            });
        } else {
            cacheSyncedNote(notepadId, cached.content || '', { version: nextVersion });
        }
    }
    let noteConflictToastEl = null;
    let lastSaveTime = Date.now();
    const SAVE_INTERVAL = 2000;
    let readingProgressController = null;
    let currentNotepadId = 'default';
    let hasResolvedInitialNotepad = false;
    let editorNeedsReconcile = false;
    let editorNeedsListRefresh = false;
    let currentNoteVersion = null;
    let currentNotepads = []; 
    const remoteNoteStates = new Map();
    const noteLoadsInFlight = new Map();
    const CARET_POSITIONS_KEY = 'dumbpad_caret_positions_v1';
    let pendingCaretRestoreNotepadId = null;
    let scrollPositionSaveTimeout = null;
    const cancelScheduledScrollSave = () => {
        if (scrollPositionSaveTimeout !== null) {
            clearTimeout(scrollPositionSaveTimeout);
            scrollPositionSaveTimeout = null;
        }
    };
    let directorySearchQuery = '';
    let isInitialLoad = true;
    let notepadIdToDelete = null;
    let notepadIdToRename = null;
    let _siteTitle = 'DumbPad';
    let isReadingMode = false;
    const readingHeadroom = (() => {
        let lastY = 0;
        let downAcc = 0;
        let upAcc = 0;
        let guardUntil = 0;
        let lastTarget = null;

        const reset = ({ guardMs = 0 } = {}) => {
            document.body.classList.remove('reading-headroom-hidden');
            downAcc = 0;
            upAcc = 0;
            if (guardMs > 0) {
                guardUntil = Math.max(guardUntil, Date.now() + guardMs);
            }
        };

        const isEligible = () => isReadingMode
            && window.innerWidth <= 767
            && !document.body.classList.contains('thoughts-mode')
            && !document.body.classList.contains('today-drafts-mode')
            && !document.body.classList.contains('mobile-sidebar-open')
            && !document.body.classList.contains('fab-expanded')
            && !document.documentElement.classList.contains('keyboard-open')
            && !document.getElementById('sidebar-right')?.classList.contains('visible')
            && !document.querySelector('.modal.visible');

        const sync = (target) => {
            if (!target) return;
            const y = Math.max(0, target.scrollTop || 0);
            if (!isEligible()) {
                reset();
                lastTarget = target;
                lastY = y;
                return;
            }
            if (target !== lastTarget) {
                lastTarget = target;
                lastY = y;
                downAcc = 0;
                upAcc = 0;
                return;
            }
            if (Date.now() < guardUntil) {
                lastY = y;
                downAcc = 0;
                upAcc = 0;
                return;
            }
            if (y <= 64) {
                reset();
                lastY = y;
                return;
            }
            const dy = y - lastY;
            if (dy > 0) {
                upAcc = 0;
                downAcc += dy;
                if (y > 96 && downAcc >= 28) {
                    document.body.classList.add('reading-headroom-hidden');
                }
            } else if (dy < 0) {
                downAcc = 0;
                upAcc += -dy;
                if (upAcc >= 12) {
                    document.body.classList.remove('reading-headroom-hidden');
                }
            }
            lastY = y;
        };

        return { reset, sync };
    })();
    let startupSyncSnapshot = {
        state: 'idle',
        label: '同步状态',
        kind: 'idle'
    };

    let caretPositionsCache = null;
    function loadCaretPositions() {
        if (caretPositionsCache) return caretPositionsCache;
        try {
            if (window.__dumbpadBootCache?.carets && typeof window.__dumbpadBootCache.carets === 'object') {
                caretPositionsCache = window.__dumbpadBootCache.carets;
                delete window.__dumbpadBootCache.carets;
                return caretPositionsCache;
            }
            const value = JSON.parse(localStorage.getItem(CARET_POSITIONS_KEY) || '{}');
            caretPositionsCache = value && typeof value === 'object' ? value : {};
            return caretPositionsCache;
        } catch (_error) {
            caretPositionsCache = {};
            return caretPositionsCache;
        }
    }

    function saveEditorCaretForNotepad(notepadId, snapshot = null) {
        if (!notepadId || !snapshot) return;
        // 切去 Thought / 即时草稿后文章容器已隐藏（contentWidth === 0），
        // 此时绝不允许用归零后的快照覆盖文章真实的阅读与编辑位置。
        if (workspaceRouter?.activeWorkspace && workspaceRouter.activeWorkspace !== 'editor') return;
        if (snapshot.contentWidth === 0) return;
        try {
            const positions = loadCaretPositions();
            const entry = {
                mode: snapshot.mode === 'source' ? 'source' : 'wysiwyg',
                offset: Math.max(0, Number(snapshot.offset) || 0),
                visibleOffset: Math.max(0, Number(snapshot.visibleOffset) || 0),
                scrollTop: Math.max(0, Number(snapshot.scrollTop) || 0),
                updatedAt: Date.now()
            };
            if (Number.isFinite(Number(snapshot.scrollRatio))) {
                entry.scrollRatio = Math.max(0, Math.min(1, Number(snapshot.scrollRatio)));
            }
            if (typeof snapshot.atTop === 'boolean') entry.atTop = snapshot.atTop;
            if (typeof snapshot.atBottom === 'boolean') entry.atBottom = snapshot.atBottom;
            if (Number.isFinite(Number(snapshot.contentWidth))) entry.contentWidth = Number(snapshot.contentWidth);
            if (Number.isFinite(Number(snapshot.scrollHeight))) entry.scrollHeight = Number(snapshot.scrollHeight);
            if (snapshot.anchor && typeof snapshot.anchor === 'object') entry.anchor = snapshot.anchor;
            positions[notepadId] = entry;
            localStorage.setItem(CARET_POSITIONS_KEY, JSON.stringify(positions));
        } catch (_error) {
            // Caret recovery is best effort and must never interrupt editing.
        }
    }

    function updateSavedScrollTop(notepadId, scrollTop, anchorSnapshot = null) {
        if (!notepadId || !Number.isFinite(Number(scrollTop))) return;
        try {
            const positions = loadCaretPositions();
            const existing = positions[notepadId] && typeof positions[notepadId] === 'object'
                ? positions[notepadId]
                : {};
            const next = {
                mode: existing.mode === 'source' ? 'source' : 'wysiwyg',
                offset: Math.max(0, Number(existing.offset) || 0),
                visibleOffset: Math.max(0, Number(existing.visibleOffset) || 0),
                scrollTop: Math.max(0, Math.round(Number(scrollTop))),
                updatedAt: Date.now()
            };
            if (anchorSnapshot && typeof anchorSnapshot === 'object') {
                if (Number.isFinite(Number(anchorSnapshot.scrollRatio))) next.scrollRatio = anchorSnapshot.scrollRatio;
                if (typeof anchorSnapshot.atTop === 'boolean') next.atTop = anchorSnapshot.atTop;
                if (typeof anchorSnapshot.atBottom === 'boolean') next.atBottom = anchorSnapshot.atBottom;
                if (Number.isFinite(Number(anchorSnapshot.contentWidth))) next.contentWidth = anchorSnapshot.contentWidth;
                if (Number.isFinite(Number(anchorSnapshot.scrollHeight))) next.scrollHeight = anchorSnapshot.scrollHeight;
                if (anchorSnapshot.anchor && typeof anchorSnapshot.anchor === 'object') next.anchor = anchorSnapshot.anchor;
            }
            positions[notepadId] = next;
            localStorage.setItem(CARET_POSITIONS_KEY, JSON.stringify(positions));
        } catch (_error) {
            // Caret recovery is best effort and must never interrupt editing.
        }
    }

    function persistCurrentEditorScroll(notepadId = currentNotepadId) {
        if (!notepadId) return;
        // 仅在文章工作区真正可见时采写滚动位置：在 #today / #thoughts 下滚动或退出触发
        // pagehide / visibilitychange 时，文章容器已隐藏（scrollTop=0），不能覆盖已保存的位置。
        if (workspaceRouter?.activeWorkspace && workspaceRouter.activeWorkspace !== 'editor') return;
        if (document.body.classList.contains('canvas-active')) return;
        const editorViewEl = document.querySelector('main.three-column-layout');
        const editorMainEl = document.getElementById('editor-main');
        if ((editorViewEl && editorViewEl.style.display === 'none')
            || (editorMainEl && editorMainEl.style.display === 'none')) {
            return;
        }
        if (editorInstance && !bootPreviewActive) {
            if (editorInstance.isRestoringScroll?.()) return;
            saveEditorCaretForNotepad(notepadId, editorInstance.getPersistentCaretSnapshot?.());
            return;
        }
        let scrollTop = null;
        let anchorSnapshot = null;
        if (bootPreviewActive && bootPreview && !bootPreview.hidden) {
            const scroller = isMobilePageScrollViewport()
                ? (document.scrollingElement || document.documentElement)
                : bootPreviewScroller;
            scrollTop = scroller ? (scroller.scrollTop || 0) : 0;
            anchorSnapshot = scroller && bootPreviewContent
                ? captureScrollAnchor(bootPreviewContent, scroller)
                : null;
        } else if (bootEditorActive && bootEditor && !bootEditor.hidden) {
            scrollTop = bootEditor.scrollTop || 0;
        }
        if (scrollTop !== null) updateSavedScrollTop(notepadId, scrollTop, anchorSnapshot);
    }

    function resetActiveEditorScroll() {
        if (editorInstance?.resetScrollPosition) {
            editorInstance.resetScrollPosition();
            return;
        }
        if (bootPreviewActive && bootPreview && !bootPreview.hidden) {
            if (isMobilePageScrollViewport()) window.scrollTo(0, 0);
            else if (bootPreviewScroller) bootPreviewScroller.scrollTop = 0;
        } else if (bootEditorActive && bootEditor && !bootEditor.hidden) {
            bootEditor.scrollTop = 0;
        }
    }

    function restoreEditorCaretForNotepad(notepadId) {
        if (!notepadId) return false;
        const snapshot = loadCaretPositions()[notepadId];
        if (!snapshot) {
            pendingCaretRestoreNotepadId = null;
            if (!bootPreviewActive) resetActiveEditorScroll();
            return false;
        }
        if (!editorInstance || bootPreviewActive) {
            pendingCaretRestoreNotepadId = notepadId;
            return false;
        }
        pendingCaretRestoreNotepadId = null;
        return editorInstance.restorePersistentCaret(snapshot);
    }

    function createSaveId() {
        const randomPart = window.crypto?.randomUUID?.() || Math.random().toString(36).slice(2);
        return `${userId}-${Date.now()}-${randomPart}`;
    }

    function createClientNotepadId() {
        const uuid = window.crypto?.randomUUID?.();
        const randomPart = uuid ? uuid.slice(0, 8) : Math.random().toString(36).slice(2, 10);
        return `note-${Date.now()}-${randomPart}`;
    }

    function noteContentMatches(detail, localContent) {
        if (typeof detail.content === 'string') return detail.content === localContent;
        return false;
    }

    function setHeaderTitle(text) {
        const h1 = document.getElementById('header-title')?.querySelector('h1');
        if (h1) { h1.textContent = text; h1.title = text; }
    }

    function applyCurrentNotepadTitle() {
        if (workspaceRouter && workspaceRouter.activeWorkspace && workspaceRouter.activeWorkspace !== 'editor') {
            return;
        }
        const currentNotepad = currentNotepads.find(notepad => notepad.id === currentNotepadId);
        const name = currentNotepad?.name || _siteTitle || 'DumbPad';
        setHeaderTitle(name);
        const pageTitle = document.getElementById('page-title');
        if (pageTitle) pageTitle.textContent = currentNotepad ? `${name} - DumbPad` : name;
    }

    function applyWorkspaceHeaderTitle(workspace = 'editor') {
        if (workspace === 'today') {
            setHeaderTitle('即时草稿');
            const pageTitle = document.getElementById('page-title');
            if (pageTitle) pageTitle.textContent = '即时草稿 - DumbPad';
            return;
        }
        if (workspace === 'thoughts') {
            setHeaderTitle('Thoughts');
            const pageTitle = document.getElementById('page-title');
            if (pageTitle) pageTitle.textContent = 'Thoughts - DumbPad';
            return;
        }
        applyCurrentNotepadTitle();
    }

    function setStartupSyncStatus(state = 'idle', text = '') {
        if (!startupSyncStatus) return;
        const label = text || '同步状态';
        const kind = getStartupSyncKind(state, label);
        startupSyncSnapshot = { state, label, kind };
        startupSyncStatus.dataset.state = state;
        startupSyncStatus.dataset.kind = kind;
        startupSyncStatus.title = label;
        startupSyncStatus.setAttribute('aria-label', label);
        startupSyncStatus.setAttribute('role', 'button');
        startupSyncStatus.setAttribute('tabindex', state === 'idle' ? '-1' : '0');
        startupSyncStatus.innerHTML = `
            <span class="sync-status-icon" aria-hidden="true">${getStartupSyncIcon(kind)}</span>
            <span class="sync-status-text">${escapeHtml(label)}</span>
        `;
        if (settingsConflictSection && !settingsConflictSection.hidden) updateSettingsConflictSection();
    }

    function getStartupSyncKind(state, text = '') {
        if (state === 'synced') return 'synced';
        if (state === 'syncing') return 'syncing';
        if (state === 'error') return 'unsynced';
        if (state === 'cached') {
            return /未同步|本地已保留|保存失败|远端更新/.test(text) ? 'unsynced' : 'cached';
        }
        return 'idle';
    }

    function getStartupSyncIcon(kind) {
        if (kind === 'unsynced') {
            return `
                <svg viewBox="0 0 24 24" focusable="false">
                    <path d="M7.2 17.5H6a4 4 0 0 1-.5-8 6.2 6.2 0 0 1 11.8-1.7A4.8 4.8 0 0 1 18.2 17" />
                    <path d="M15.5 15.5 20 20" />
                    <path d="M20 15.5 15.5 20" />
                </svg>
            `;
        }
        return `
            <svg viewBox="0 0 24 24" focusable="false">
                <path d="M7 18h10.5a4.5 4.5 0 0 0 .7-8.95 6.25 6.25 0 0 0-12.15 1.4A3.85 3.85 0 0 0 7 18Z" />
            </svg>
        `;
    }

    const storageManager = new StorageManager();
    const noteSyncController = new NoteSyncController({ storageManager });
    let settingsDataPanel = null;
    let settingsDataPanelLoader = null;
    const ensureSettingsDataPanel = () => {
        if (settingsDataPanel) return Promise.resolve(settingsDataPanel);
        if (!settingsDataPanelLoader) {
            settingsDataPanelLoader = import('./managers/settings-data-panel.js')
                .then(({ default: SettingsDataPanel }) => {
                    settingsDataPanel = new SettingsDataPanel({ requestJSON: fetchJSON });
                    return settingsDataPanel;
                })
                .catch((error) => {
                    settingsDataPanelLoader = null;
                    throw error;
                });
        }
        return settingsDataPanelLoader;
    };
    let settingsAssetApi = null;
    let settingsAssetApiLoader = null;
    const ensureSettingsAssetApi = () => {
        if (settingsAssetApi) return Promise.resolve(settingsAssetApi);
        if (!settingsAssetApiLoader) {
            settingsAssetApiLoader = import('./managers/asset-api-client.js')
                .then(({ AssetApiClient }) => {
                    settingsAssetApi = new AssetApiClient();
                    return settingsAssetApi;
                })
                .catch((error) => {
                    settingsAssetApiLoader = null;
                    throw error;
                });
        }
        return settingsAssetApiLoader;
    };
    let attachmentRenameMod = null;
    let attachmentRenameModLoader = null;
    const ensureAttachmentRenameMod = () => {
        if (attachmentRenameMod) return Promise.resolve(attachmentRenameMod);
        if (!attachmentRenameModLoader) {
            attachmentRenameModLoader = import('./managers/attachment-rename-dialog.js')
                .then((mod) => {
                    attachmentRenameMod = mod;
                    return mod;
                })
                .catch((error) => {
                    attachmentRenameModLoader = null;
                    throw error;
                });
        }
        return attachmentRenameModLoader;
    };
    let fileTypeIconsModLoader = null;
    const ensureFileTypeIconsMod = () => {
        if (!fileTypeIconsModLoader) {
            fileTypeIconsModLoader = import('./managers/file-type-icons.js').catch((error) => {
                fileTypeIconsModLoader = null;
                throw error;
            });
        }
        return fileTypeIconsModLoader;
    };
    let desktopWorkbench = null;
    let desktopWorkbenchLoader = null;
    let clipboardImportCoordinator = null;
    let clipboardImportLoader = null;
    let openCommandSearch = null;
    let commandSearchLoader = null;
    let markedLoader = null;
    let currentTheme = storageManager.load(THEME_KEY);
    const settingsManager = new SettingsManager(storageManager, applySettings);
    let confirmationManagerInstance = null;
    let confirmationManagerLoader = null;
    const confirmationManager = {
        async show(options) {
            if (!confirmationManagerInstance) {
                confirmationManagerLoader ||= import('./managers/confirmation.js')
                    .then(({ default: ConfirmationManager }) => {
                        confirmationManagerInstance = new ConfirmationManager();
                        return confirmationManagerInstance;
                    })
                    .catch((error) => {
                        confirmationManagerLoader = null;
                        throw error;
                    });
                await confirmationManagerLoader;
            }
            return confirmationManagerInstance.show(options);
        },
        close() {
            confirmationManagerInstance?.close?.();
        }
    };
    window.confirmationManager = confirmationManager;
    let undoSnackbarInstance = null;
    let undoSnackbarLoader = null;
    let listDeleteMotionMod = null;
    let listDeleteMotionLoader = null;
    const ensureUndoSnackbar = () => {
        if (undoSnackbarInstance) return Promise.resolve(undoSnackbarInstance);
        undoSnackbarLoader ||= import('./managers/undo-snackbar.js')
            .then(({ UndoSnackbarManager }) => {
                undoSnackbarInstance = new UndoSnackbarManager();
                return undoSnackbarInstance;
            })
            .catch((error) => {
                undoSnackbarLoader = null;
                throw error;
            });
        return undoSnackbarLoader;
    };
    const ensureListDeleteMotion = () => {
        if (listDeleteMotionMod) return Promise.resolve(listDeleteMotionMod);
        listDeleteMotionLoader ||= import('./managers/list-delete-motion.js')
            .then((mod) => {
                listDeleteMotionMod = mod;
                return mod;
            })
            .catch((error) => {
                listDeleteMotionLoader = null;
                throw error;
            });
        return listDeleteMotionLoader;
    };
    const undoSnackbar = {
        show(options) {
            if (undoSnackbarInstance) return undoSnackbarInstance.show(options);
            return ensureUndoSnackbar().then((instance) => instance.show(options));
        },
        dismiss(options) {
            undoSnackbarInstance?.dismiss?.(options);
        }
    };
    const exitingNotepads = new Map();
    const restoringNotepadIds = new Set();
    let cachedTrashCount = 0;

    function adjustTrashCount(delta = 0) {
        cachedTrashCount = Math.max(0, cachedTrashCount + Number(delta || 0));
        if (settingsNavTrashCount) {
            settingsNavTrashCount.textContent = String(cachedTrashCount);
            settingsNavTrashCount.hidden = cachedTrashCount === 0;
        }
    }

    async function restoreTrashItemSilently(trashId) {
        const response = await fetchWithPin(`/api/trash/${encodeURIComponent(trashId)}/restore`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
            throw new Error(payload?.error || 'Restore failed');
        }
        return payload;
    }
    let thoughtsManager = null;
    let thoughtsManagerLoader = null;
    let instantDraftsManager = null;
    let instantDraftsManagerLoader = null;
    let workspaceRouter = null;

    function scheduleIdleTask(callback) {
        if ('requestIdleCallback' in window) {
            window.requestIdleCallback(callback, { timeout: 2500 });
            return;
        }
        setTimeout(callback, 600);
    }

    function ensureThoughtsManager() {
        if (!thoughtsManagerLoader) {
            thoughtsManagerLoader = import('./managers/thoughts.js')
                .then(({ ThoughtsManager }) => {
                    thoughtsManager = new ThoughtsManager({
                        toaster,
                        confirmationManager,
                        undoSnackbar,
                        adjustTrashCount,
                        restoreTrashItemSilently,
                        navigateWorkspace: workspace => workspaceRouter?.navigate(workspace),
                        openThoughtsInspector: () => desktopWorkbench?.toggleRightSidebar(true),
                        openNotepadCitation: async ({ source } = {}) => {
                            const notepadId = String(source?.id || '').trim();
                            if (!notepadId) return false;
                            if (!findNotepadByIdOrName(currentNotepads, notepadId)) {
                                await loadNotepads({ loadCurrentNote: false });
                            }
                            if (!findNotepadByIdOrName(currentNotepads, notepadId)) return false;
                            await workspaceRouter?.navigate('editor');
                            await selectNotepad(notepadId);
                            return true;
                        }
                    });
                    thoughtsManager.app.openSearch = () => openCommandSearch?.();
                    return thoughtsManager;
                })
                .catch((error) => {
                    thoughtsManagerLoader = null;
                    console.warn('Failed to load thoughts manager:', error);
                    toaster.show('Thoughts 加载失败，请重试', 'error', false, 4000);
                    throw error;
                });
        }
        return thoughtsManagerLoader;
    }

    function ensureInstantDraftsManager() {
        if (!instantDraftsManagerLoader) {
            instantDraftsManagerLoader = import('./managers/today-drafts/today-drafts-manager.js')
                .then(({ InstantDraftsManager }) => {
                    instantDraftsManager = new InstantDraftsManager({
                        toaster,
                        confirmationManager,
                        undoSnackbar,
                        adjustTrashCount,
                        restoreTrashItemSilently,
                        onMoveToThought: async draft => {
                            const manager = await ensureThoughtsManager();
                            const moved = manager.createInstantDraftThought(draft.text);
                            if (!moved) return false;
                            await workspaceRouter?.navigate('thoughts');
                            return true;
                        },
                        // 「转为文章」：新建一篇 Notepad（正文 = 草稿文本）并切到编辑器。
                        // 与剪贴板导入的 article 目标同一路径，保证行为一致。
                        onMoveToArticle: async draft => {
                            await workspaceRouter?.navigate('editor');
                            return createNotepad({ content: draft.text, throwOnError: true });
                        }
                    });
                    return instantDraftsManager;
                })
                .catch(error => {
                    instantDraftsManagerLoader = null;
                    console.warn('Failed to load instant drafts:', error);
                    toaster.show('即时草稿加载失败，请重试', 'error', false, 4000);
                    throw error;
                });
        }
        return instantDraftsManagerLoader;
    }

    // Global search jumps into the short-lived workspaces. Both managers are
    // lazy-loaded, so reveal by id goes through their ensure helpers; the
    // reveal implementations live inside the managers (they own the loading,
    // filtering and rendering state needed to make the target visible).
    async function revealThoughtFromSearch(id, keywords) {
        const manager = await ensureThoughtsManager();
        const list = (Array.isArray(keywords) ? keywords : []).filter(Boolean);
        try {
            await manager.revealThoughtById(id, { keywords: list });
        } catch (error) {
            console.warn('Failed to reveal thought from search:', error);
            // The manager already distinguishes "gone" / "load failed" /
            // "cannot locate"; surface that instead of one vague message.
            toaster.show(error?.message || '未能定位该 Thought', 'error');
        }
    }

    async function revealInstantDraftFromSearch(id) {
        await workspaceRouter?.navigate('today');
        const manager = await ensureInstantDraftsManager();
        try {
            await manager.revealDraftById(id);
        } catch (error) {
            console.warn('Failed to reveal instant draft from search:', error);
            toaster.show('未能定位该草稿', 'error');
        }
    }

    // marked 15 no longer sanitizes; copy-all / print feed its output into
    // innerHTML / document.write, so every render passes the sanitizer first.
    let markdownSanitizerLoader = null;

    async function renderMarkdown(markdown) {
        markedLoader ||= import('/js/marked/marked.esm.js');
        markdownSanitizerLoader ||= import('./managers/markdown-html-sanitizer.js');
        const [{ marked }, { sanitizeHtml }] = await Promise.all([markedLoader, markdownSanitizerLoader]);
        return sanitizeHtml(marked.parse(markdown || ''));
    }
    
    // Stub PreviewManager since Vditor handles rendering
    const previewManager = { 
        getPreviewMode: () => false, 
        updatePreviewIfActive: () => {}, 
        updateHighlightTheme: () => {}, 
        updatePreviewStyles: () => {}, 
        toggleMarkdownPreview: () => {}, 
        clearPreview: () => {}, 
        addEventListeners: () => {},
        addCopyLangButtonsToCodeBlocks: () => {},
        initializeMarkdown: () => Promise.resolve(),
        preparePrintContent: async () => ({ formattedContent: await renderMarkdown(editor.value), mainStyles: '', previewStyles: '', highlightStyles: '', printStyles: '' })
    };

    // Stable per-browser user ID for own-update filtering. Persisting it means
    // multiple tabs / the PWA of the same browser are recognised as the same
    // origin instead of being treated as concurrent "other devices".
    const userId = (() => {
        const key = 'dumbpad_device_id_v1';
        try {
            const existing = localStorage.getItem(key);
            if (existing) return existing;
            const generated = window.crypto?.randomUUID?.() || Math.random().toString(36).substring(2, 15);
            localStorage.setItem(key, generated);
            return generated;
        } catch {
            return Math.random().toString(36).substring(2, 15);
        }
    })();
    window.userId = userId; 
    const wsClient = new WSClient({ debug: DEBUG });
    let wsHasConnectedOnce = false;
    window.addEventListener('online', () => {
        wsClient.connect();
        loadNotepads({ loadCurrentNote: false, silent: true })
            .then(() => reconcileCurrentNote('online', { force: true }))
            .then(syncCurrentDirtyNote)
            .catch(err => {
            console.warn('Error syncing after reconnect:', err);
        });
    });
    window.addEventListener('offline', () => wsClient.close());
    window.addEventListener('ws_connected', () => {
        const isReconnect = wsHasConnectedOnce;
        wsHasConnectedOnce = true;
        // 冷启动首次建连与 initializeApp 并发，此时由 loadNotepads/router.init 负责首屏拉取；
        // 若在 #today / #thoughts 期间发生断线重连，则先打脏标记，切回文章工作区时立刻核对远端版本，
        // 彻底避免因错过广播停留在旧版本而触发 409 冲突。
        if (!isReconnect && isInitialLoad) return;
        if ((workspaceRouter?.activeWorkspace ?? 'editor') !== 'editor') {
            editorNeedsReconcile = true;
            editorNeedsListRefresh = true;
            return;
        }
        if (isReconnect) {
            void loadNotepads({ loadCurrentNote: false, silent: true })
                .then(() => reconcileCurrentNote('ws_connected', { force: true }))
                .catch(() => {});
            return;
        }
        void reconcileCurrentNote('ws_connected', { force: true });
    });
    // 若远端在用户停留文章页、尚未唤醒 Thoughts/Today 管理器前推送了更新，
    // 及时按需唤醒对应管理器拉取最新数据，避免漏收同步事件且无需启动即重加载 28 个模块。
    window.addEventListener('instant_drafts_update', () => {
        if (!instantDraftsManager) void ensureInstantDraftsManager().catch(() => {});
    });
    window.addEventListener('thoughts_update', () => {
        if (!thoughtsManager) void ensureThoughtsManager().catch(() => {});
    });
    window.addEventListener('proposals_update', () => {
        if (!coauthorManager) {
            void ensureCoauthorManager().then(m => m.refreshProposals()).catch(() => {});
        }
    });
    window.addEventListener('dumbpad:open-keypoint-dialog', (event) => {
        if (!coauthorManager) {
            const quote = event.detail?.quote;
            void ensureCoauthorManager().then(m => {
                if (currentNotepadId) void m.onNoteOpened(currentNotepadId);
                if (quote) m.openKeypointDialog(quote);
            }).catch(() => {});
        }
    });
    window.addEventListener('dumbpad:ask-article-ai', (event) => {
        if (!coauthorManager) {
            const quote = event.detail?.quote || '';
            void ensureCoauthorManager().then(m => {
                if (currentNotepadId) void m.onNoteOpened(currentNotepadId);
                void m.openArticleAiWithQuote(quote);
            }).catch(() => {});
        }
    });
    window.addEventListener('dumbpad:open-doc-menu', (event) => {
        if (!coauthorManager) {
            const detail = event.detail || {};
            void ensureCoauthorManager().then(m => {
                if (currentNotepadId) m.currentNoteId = currentNotepadId;
                if (detail.noteId) m.openDocMenu(detail.noteId, detail.rect, 'sidebar');
            }).catch(() => {});
        }
    });
    window.addEventListener('dumbpad:open-project-picker', (event) => {
        if (!coauthorManager) {
            const detail = event.detail || {};
            void ensureCoauthorManager().then(m => {
                if (detail.kind && detail.id) m.openProjectPicker(detail);
            }).catch(() => {});
        }
    });
    document.getElementById('coauthor-doc-menu-btn')?.addEventListener('click', (event) => {
        if (!coauthorManager && currentNotepadId) {
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            void ensureCoauthorManager().then(m => {
                m.currentNoteId = currentNotepadId;
                m.openDocMenu(currentNotepadId, rect);
            }).catch(() => {});
        }
    });

    window.addEventListener('notes_update', (event) => {
        const detail = event.detail || {};
        const remoteVersion = Number(detail.version);
        const isSavedUpdate = Number.isFinite(remoteVersion);
        if (detail.notepadId !== currentNotepadId) {
            // Remember invalidations even when another article is open. The
            // cached body must not look fresh when returning within ten seconds.
            if (isSavedUpdate) confirmRemoteNoteVersion(detail.notepadId, remoteVersion);
            return;
        }
        if (isSavedUpdate) {
            confirmRemoteNoteVersion(currentNotepadId, remoteVersion);
            applyNoteEditStats(currentNotepadId, detail);
            if (detail.userId !== userId) {
                coauthorManager?.refreshCurrentNoteSidecar(currentNotepadId);
            }
        }
        const isOwnAck = detail.userId === userId || (detail.saveId && pendingNoteSaveIds.has(detail.saveId));
        if (detail.saveId) pendingNoteSaveIds.delete(detail.saveId);
        if (isOwnAck) {
            if (isSavedUpdate) {
                setCurrentNoteVersion(currentNotepadId, remoteVersion);
                if (noteContentMatches(detail, editor.value)) {
                    hasUnsavedChanges = false;
                    cacheSyncedNote(currentNotepadId, editor.value, { version: remoteVersion });
                    dirtyConflictNotepadIds.delete(currentNotepadId);
                    hideNoteConflictToast();
                    setStartupSyncStatus('synced', '已同步');
                }
            }
            return;
        }

        if (!isSavedUpdate) {
            return;
        }

        if (hasUnsavedChanges) {
            if (noteContentMatches(detail, editor.value)) {
                hasUnsavedChanges = false;
                setCurrentNoteVersion(currentNotepadId, remoteVersion);
                touchNotepadUpdatedAt(currentNotepadId, detail.updatedAt);
                cacheSyncedNote(currentNotepadId, editor.value, { version: remoteVersion });
                dirtyConflictNotepadIds.delete(currentNotepadId);
                hideNoteConflictToast();
                setStartupSyncStatus('synced', '已同步');
                return;
            }
            // Try a local three-way merge before warning: disjoint edits are
            // merged silently so a routine two-device session does not surface
            // a scary conflict toast that the 409 path would auto-resolve later.
            const remoteContent = typeof detail.content === 'string' ? detail.content : null;
            const cachedNote = getCachedNote(currentNotepadId);
            const merge = remoteContent === null
                ? { ok: false, reason: 'missing_remote' }
                : noteSyncController.mergeContents({
                    base: cachedNote?.baseContent,
                    local: editor.value,
                    remote: remoteContent
                });
            if (merge.ok) {
                setCurrentNoteVersion(currentNotepadId, remoteVersion);
                touchNotepadUpdatedAt(currentNotepadId, detail.updatedAt);
                dirtyConflictNotepadIds.delete(currentNotepadId);
                hideNoteConflictToast();
                if (merge.content === remoteContent) {
                    isApplyingRemoteUpdate = true;
                    editor.applyRemoteValue(merge.content);
                    isApplyingRemoteUpdate = false;
                    hasUnsavedChanges = false;
                    cacheSyncedNote(currentNotepadId, merge.content, { version: remoteVersion });
                    setStartupSyncStatus('synced', '已同步');
                    debouncedUpdateToC();
                    return;
                }
                editorRevision += 1;
                const mergedRevision = editorRevision;
                const mergedNotepadId = currentNotepadId;
                isApplyingRemoteUpdate = true;
                editor.applyRemoteValue(merge.content);
                isApplyingRemoteUpdate = false;
                hasUnsavedChanges = true;
                cacheDirtyNote(mergedNotepadId, merge.content, {
                    version: remoteVersion,
                    baseContent: remoteContent
                });
                setStartupSyncStatus('syncing', '已自动合并，正在同步');
                debouncedUpdateToC();
                setTimeout(() => {
                    saveNotes(merge.content, true, false, 0, mergedNotepadId, mergedRevision);
                }, 0);
                return;
            }
            dirtyConflictNotepadIds.add(currentNotepadId);
            cacheConflictNote(currentNotepadId, editor.value, {
                localVersion: currentNoteVersion,
                remoteVersion,
                remoteContent: remoteContent ?? undefined,
                conflictReason: merge.reason || 'overlap'
            });
            setStartupSyncStatus('error', '有远端更新，本地已保留');
            showNoteConflictToast('warning', 7000);
            updateConflictIndicators();
            return;
        }

        if ((workspaceRouter?.activeWorkspace ?? 'editor') !== 'editor') {
            editorNeedsReconcile = true;
        }
        isApplyingRemoteUpdate = true;
        editor.applyRemoteValue(detail.content || '');
        isApplyingRemoteUpdate = false;
        setCurrentNoteVersion(currentNotepadId, remoteVersion);
        touchNotepadUpdatedAt(currentNotepadId, detail.updatedAt);
        cacheSyncedNote(currentNotepadId, detail.content || '', { version: remoteVersion });
        dirtyConflictNotepadIds.delete(currentNotepadId);
        setStartupSyncStatus('synced', '已同步');
        updateConflictIndicators();
        debouncedUpdateToC();
    });

        window.addEventListener('notepad_change', (event) => {
        const detail = event?.detail || {};
        if (detail.action === 'delete' && detail.notepadId
            && (exitingNotepads.has(detail.notepadId) || restoringNotepadIds.has(detail.notepadId))) {
            return;
        }
        loadNotepads({ loadCurrentNote: false, silent: true })
            .then(() => reconcileCurrentNote('notepad_change', { force: true }))
            .catch(err => console.warn('Error syncing after notepad change:', err));
    });

    /* ===== Lazy Excalidraw Canvas Integration (zero static import on article cold start) ===== */
    let currentCanvases = [];
    let canvasesLoadedOnce = false;
    let canvasApiClientPromise = null;
    let canvasManagerPromise = null;
    let canvasManager = null;
    let activeCanvasId = null;
    let canvasReturnArticleState = null;
    let newItemPopoverEl = null;
    let newItemPopoverOpen = false;
    let canvasPickerBackdropEl = null;
    const exitingCanvases = new Set();

    function ensureCanvasStylesheet() {
        const link = document.getElementById('canvas-stylesheet');
        if (link && link.media !== 'all') {
            link.media = 'all';
        }
    }

    function activateSidebarTab(target) {
        const tabDirectory = document.getElementById('tab-directory');
        const tabRecent = document.getElementById('tab-recent');
        const tabCanvases = document.getElementById('tab-canvases');
        const directoryTree = document.getElementById('directory-tree');
        const recentFilesMobile = document.getElementById('recent-files-panel');
        const canvasesPanel = document.getElementById('canvases-list-panel');

        tabDirectory?.classList.toggle('active', target === 'directory');
        tabRecent?.classList.toggle('active', target === 'recent');
        tabCanvases?.classList.toggle('active', target === 'canvases');
        directoryTree?.classList.toggle('active', target === 'directory');
        recentFilesMobile?.classList.toggle('active', target === 'recent');
        canvasesPanel?.classList.toggle('active', target === 'canvases');
        const orgFilters = document.getElementById('directory-org-filters');
        if (orgFilters) orgFilters.hidden = target !== 'directory';
        if (target === 'canvases') {
            ensureCanvasStylesheet();
            void loadCanvasesList();
        }
    }

    let coauthorManager = null;
    let coauthorManagerPromise = null;

    function ensureCoauthorManager() {
        if (coauthorManager) return Promise.resolve(coauthorManager);
        if (!coauthorManagerPromise) {
            coauthorManagerPromise = import('./managers/coauthor-manager.js').then(({ CoauthorManager }) => {
                coauthorManager = new CoauthorManager({
                    getCurrentNotepad: () => findNotepadByIdOrName(currentNotepads, currentNotepadId) || null,
                    getAllNotepads: () => currentNotepads,
                    getEditor: () => editorInstance,
                    getCurrentNoteText: () => editor?.value || '',
                    getLastToc: () => lastGeneratedToc,
                    onNoteMutated: async (noteId) => {
                        if (!noteId || noteId !== currentNotepadId) return;
                        const data = await fetchNoteData(noteId, { silent: true });
                        if (!data || currentNotepadId !== noteId) return;
                        const content = data.content || '';
                        isApplyingRemoteUpdate = true;
                        editor.applyRemoteValue(content);
                        isApplyingRemoteUpdate = false;
                        hasUnsavedChanges = false;
                        setCurrentNoteVersion(noteId, data.version || 1);
                        applyNoteEditStats(noteId, data);
                        cacheSyncedNote(noteId, content, { version: data.version || 1 });
                        debouncedUpdateToC();
                    },
                    onNotepadsRefresh: async () => {
                        await loadNotepads({ loadCurrentNote: false, silent: true });
                    },
                    onOrgFilterChange: () => {
                        renderSidebar(currentNotepads, currentNotepadId, selectNotepad, deleteNotepadById, renameNotepadById, toggleNotepadPin, directorySearchQuery);
                    },
                    onOpenNotepad: async (noteId) => {
                        if (!noteId) return;
                        await selectNotepad(noteId);
                    },
                    onStyleChanged: (nextStyle) => {
                        const saved = settingsManager.getSettings() || settingsManager.defaultSettings();
                        saved.aiMarkStyle = nextStyle;
                        storageManager.save(settingsManager.SETTINGS_KEY, saved);
                        if (settingsManager.settingsAiMarkStyle) {
                            settingsManager.settingsAiMarkStyle.value = nextStyle;
                        }
                    },
                    onJumpToHeading: (slug) => {
                        if (slug) editorInstance?.scrollToHeadingId?.(slug, { flash: true });
                    },
                    onTogglePin: toggleNotepadPin,
                    onRenameNotepad: renameNotepadById,
                    onDeleteNotepad: deleteNotepadById,
                    onCopyLink: () => copyLinkBtn?.click(),
                    getActiveSectionSlug: () => {
                        const activeToc = document.querySelector('#article-toc-list .toc-item.active[data-heading-id]');
                        return activeToc?.dataset?.headingId || '';
                    },
                    onEnsureRightPanelOpen: () => {
                        if (desktopWorkbench?.isActive?.()) {
                            desktopWorkbench.toggleRightSidebar(true);
                        } else {
                            setArticleTocDrawerVisible(true);
                        }
                    },
                    onOpenThought: async (thoughtId = '') => {
                        try {
                            const manager = await ensureThoughtsManager();
                            await workspaceRouter?.navigate('thoughts');
                            if (thoughtId) {
                                await manager?.revealThoughtById?.(thoughtId);
                            }
                        } catch (_error) {
                            // ensureThoughtsManager already surfaces errors
                        }
                    },
                    toaster
                });
                setSidebarFilterProvider((list) => (coauthorManager ? coauthorManager.getSidebarFilterResult(list) : null));
                return coauthorManager;
            }).catch((err) => {
                coauthorManagerPromise = null;
                throw err;
            });
        }
        return coauthorManagerPromise;
    }

    function ensureCanvasApiClient() {
        if (!canvasApiClientPromise) {
            canvasApiClientPromise = import('./managers/canvas-api-client.js').catch((err) => {
                canvasApiClientPromise = null;
                throw err;
            });
        }
        return canvasApiClientPromise;
    }

    function ensureCanvasManager() {
        ensureCanvasStylesheet();
        if (canvasManager) return Promise.resolve(canvasManager);
        if (!canvasManagerPromise) {
            canvasManagerPromise = import('./managers/canvas-manager.js').then(({ createCanvasManager }) => {
                const container = document.getElementById('canvas-main');
                canvasManager = createCanvasManager({
                    container,
                    onBack: (returnCtx) => {
                        void exitCanvasToEditor({ returnTo: returnCtx });
                    },
                    onCanvasMetaUpdated: (updatedMeta) => {
                        if (!updatedMeta?.id) return;
                        const idx = currentCanvases.findIndex(item => item.id === updatedMeta.id);
                        if (idx >= 0) currentCanvases[idx] = updatedMeta;
                        else currentCanvases.unshift(updatedMeta);
                        renderCanvasesSidebar();
                        refreshEmbeddedCanvasPreviewImages(updatedMeta.id, updatedMeta.previewUpdatedAt || updatedMeta.updatedAt || Date.now());
                    },
                    onToast: (msg, type) => {
                        toaster.show(msg, type || 'info', false, 2000);
                    }
                });
                return canvasManager;
            }).catch((err) => {
                canvasManagerPromise = null;
                throw err;
            });
        }
        return canvasManagerPromise;
    }

    function refreshEmbeddedCanvasPreviewImages(canvasId, stamp) {
        if (!canvasId) return;
        const encoded = encodeURIComponent(canvasId);
        const expectedPrefix = `/api/canvases/${encoded}/preview`;
        document.querySelectorAll('#hybrid-editor img, #boot-preview img').forEach((img) => {
            const rawSrc = img.getAttribute('src') || '';
            const rawTitle = img.getAttribute('title') || '';
            if (rawSrc.startsWith(expectedPrefix) || rawTitle.includes(`dumbpad-canvas=${canvasId}`)) {
                img.src = `${expectedPrefix}?v=${Number(stamp) || Date.now()}`;
            }
        });
    }

    async function loadCanvasesList({ force = false } = {}) {
        if (canvasesLoadedOnce && !force) {
            renderCanvasesSidebar();
            return currentCanvases;
        }
        try {
            const api = await ensureCanvasApiClient();
            const list = await api.listCanvases();
            currentCanvases = Array.isArray(list) ? list : [];
            canvasesLoadedOnce = true;
            renderCanvasesSidebar();
            return currentCanvases;
        } catch (err) {
            console.warn('[canvas] failed to load canvases list:', err);
            return currentCanvases;
        }
    }

    function renderCanvasesSidebar() {
        renderCanvasSidebarList(currentCanvases, activeCanvasId, {
            onSelect: (id) => {
                if (!id) return;
                closeMobileSidebar();
                desktopWorkbench?.closeDrawers?.();
                void openCanvasById(id, { returnTo: null, updateHash: true });
            },
            onCreate: () => {
                closeMobileSidebar();
                void createNewCanvas({ template: 'blank' });
            },
            onPin: async (id, pinned) => {
                try {
                    const api = await ensureCanvasApiClient();
                    const res = await api.patchCanvas(id, { pinned });
                    if (res?.canvas) {
                        const idx = currentCanvases.findIndex(item => item.id === id);
                        if (idx >= 0) currentCanvases[idx] = res.canvas;
                        currentCanvases.sort((a, b) => {
                            const ap = a.pinned ? 1 : 0;
                            const bp = b.pinned ? 1 : 0;
                            if (ap !== bp) return bp - ap;
                            if (ap) return (b.pinnedAt || 0) - (a.pinnedAt || 0);
                            return (b.updatedAt || 0) - (a.updatedAt || 0);
                        });
                        renderCanvasesSidebar();
                        toaster.show(pinned ? '已置顶画布' : '已取消置顶', 'success', false, 1400);
                    }
                } catch (err) {
                    toaster.show(err.message || '置顶失败', 'error', false, 2200);
                }
            },
            onRename: async (id) => {
                const target = currentCanvases.find(item => item.id === id);
                if (!target) return;
                const nextName = window.prompt('重命名画布', target.name || '未命名画布');
                if (!nextName || !nextName.trim() || nextName.trim() === target.name) return;
                try {
                    const api = await ensureCanvasApiClient();
                    const res = await api.patchCanvas(id, { name: nextName.trim() });
                    if (res?.canvas) {
                        const idx = currentCanvases.findIndex(item => item.id === id);
                        if (idx >= 0) currentCanvases[idx] = res.canvas;
                        renderCanvasesSidebar();
                        toaster.show('画布已重命名', 'success', false, 1500);
                    }
                } catch (err) {
                    toaster.show(err.message || '重命名失败', 'error', false, 2200);
                }
            },
            onDelete: (id, cardEl) => {
                void deleteCanvasWithUndo(id, cardEl);
            }
        }, directorySearchQuery);
    }

    async function deleteCanvasWithUndo(id, cardEl = null) {
        const snapshot = currentCanvases.find(item => item.id === id);
        if (!snapshot) return;
        const wasActive = activeCanvasId === id;
        exitingCanvases.add(id);

        if (wasActive) {
            await closeCanvasSurface({ skipFlush: true, updateHash: true });
        }

        const motion = listDeleteMotionMod || await ensureListDeleteMotion().catch(() => null);
        if (cardEl && motion && typeof cardEl.animate === 'function' && !motion.prefersReducedMotion()) {
            try {
                const ctl = motion.animateItemExit(cardEl, { duration: 190 });
                await ctl?.finished;
            } catch {}
        }

        currentCanvases = currentCanvases.filter(item => item.id !== id);
        renderCanvasesSidebar();
        adjustTrashCount(1);

        const entry = {
            canvas: snapshot,
            trashId: null,
            deletePromise: null
        };

        void undoSnackbar.show({
            scope: 'canvases',
            item: entry,
            formatMessage: (count, latest) => {
                if (count > 1) return `已删除 ${count} 个画布`;
                const raw = String(latest?.canvas?.name || '画布').trim();
                const snippet = raw.length > 12 ? `${raw.slice(0, 12)}…` : raw;
                return `已删除画布「${snippet}」`;
            },
            onUndo: async (entries) => {
                const api = await ensureCanvasApiClient();
                for (const item of entries) {
                    if (item.deletePromise) await item.deletePromise;
                    if (!item.trashId) continue;
                    try {
                        const restored = await api.restoreCanvasFromTrash(item.trashId);
                        if (restored?.restored?.item) {
                            currentCanvases.unshift(restored.restored.item);
                        }
                        adjustTrashCount(-1);
                    } catch (err) {
                        toaster.show(err.message || '恢复画布失败', 'error', false, 2200);
                    }
                }
                renderCanvasesSidebar();
            }
        });

        entry.deletePromise = (async () => {
            try {
                const api = await ensureCanvasApiClient();
                const res = await api.deleteCanvas(id);
                entry.trashId = res?.trashId || null;
            } catch (err) {
                console.error('[canvas] delete failed:', err);
                adjustTrashCount(-1);
                if (!currentCanvases.some(c => c.id === id)) {
                    currentCanvases.unshift(snapshot);
                }
                renderCanvasesSidebar();
                toaster.show(err.message || '删除画布失败', 'error', false, 2200);
            } finally {
                exitingCanvases.delete(id);
            }
        })();
    }

    async function createNewCanvas({ template = 'blank', name = '', openAfterCreate = true, returnTo = null } = {}) {
        ensureCanvasStylesheet();
        try {
            const api = await ensureCanvasApiClient();
            const created = await api.createCanvas({ template, ...(name ? { name } : {}) });
            if (created?.canvas) {
                currentCanvases = [created.canvas, ...currentCanvases.filter(c => c.id !== created.canvas.id)];
                canvasesLoadedOnce = true;
                renderCanvasesSidebar();
                if (openAfterCreate) {
                    await openCanvasById(created.canvas.id, { returnTo, updateHash: true });
                }
                return created.canvas;
            }
        } catch (err) {
            toaster.show(err.message || '创建画布失败', 'error', false, 2400);
        }
        return null;
    }

    function captureArticleReturnAnchor() {
        if (!isValidNotepadId(currentNotepadId) || document.body.classList.contains('canvas-active')) {
            return null;
        }
        flushPendingNoteSave();
        persistCurrentEditorScroll(currentNotepadId);
        persistCurrentRenderedSnapshot();
        noteSyncController.flushPendingCacheWrite();
        return {
            type: 'article',
            notepadId: currentNotepadId
        };
    }

    async function openCanvasById(canvasId, { returnTo = null, updateHash = true } = {}) {
        const cleanId = String(canvasId || '').trim();
        if (!cleanId) return false;
        ensureCanvasStylesheet();

        if (!document.body.classList.contains('canvas-active')) {
            if (returnTo && returnTo.type === 'article') {
                canvasReturnArticleState = captureArticleReturnAnchor() || returnTo;
            } else {
                // Always flush article scroll/edits before hiding #editor-main
                if ((workspaceRouter?.activeWorkspace ?? 'editor') === 'editor' && activeNotepadLoaded && isValidNotepadId(currentNotepadId)) {
                    flushPendingNoteSave();
                    persistCurrentEditorScroll(currentNotepadId);
                    persistCurrentRenderedSnapshot();
                    noteSyncController.flushPendingCacheWrite();
                }
                canvasReturnArticleState = returnTo;
            }
        }

        const targetHash = `#canvas/${encodeURIComponent(cleanId)}`;
        if (updateHash && window.location.hash !== targetHash) {
            window.location.hash = targetHash;
        }

        // Ensure editor shell is visible when jumping from Thoughts / Instant Drafts
        if (workspaceRouter && workspaceRouter.activeWorkspace !== 'editor') {
            await workspaceRouter.syncFromLocation({ force: true });
        }

        activeCanvasId = cleanId;
        const canvasMainEl = document.getElementById('canvas-main');
        document.body.classList.add('canvas-active');
        document.documentElement.removeAttribute('data-initial-canvas');
        if (canvasMainEl) canvasMainEl.hidden = false;
        closeMobileSidebar();
        desktopWorkbench?.closeDrawers?.();
        activateSidebarTab('canvases');
        renderCanvasesSidebar();

        const manager = await ensureCanvasManager();
        return manager.open(cleanId, { returnTo: canvasReturnArticleState });
    }

    async function closeCanvasSurface({ skipFlush = false, updateHash = false } = {}) {
        const wasCanvas = document.body.classList.contains('canvas-active') || Boolean(activeCanvasId);
        const closingId = activeCanvasId;
        const closingMeta = canvasManager?.getActiveMeta?.();
        if (canvasManager) {
            await canvasManager.close({ skipFlush });
        }
        activeCanvasId = null;
        document.body.classList.remove('canvas-active');
        document.documentElement.removeAttribute('data-initial-canvas');
        const canvasMainEl = document.getElementById('canvas-main');
        if (canvasMainEl) canvasMainEl.hidden = true;
        if (wasCanvas && closingId) {
            refreshEmbeddedCanvasPreviewImages(closingId, closingMeta?.previewUpdatedAt || Date.now());
        }
        if (updateHash && window.location.hash.startsWith('#canvas/')) {
            window.location.hash = '#editor';
        }
        renderCanvasesSidebar();
    }

    async function exitCanvasToEditor({ returnTo = null } = {}) {
        const targetReturn = returnTo || canvasReturnArticleState;
        canvasReturnArticleState = null;
        await closeCanvasSurface({ skipFlush: false, updateHash: true });
        if (document.getElementById('tab-canvases')?.classList.contains('active')) {
            activateSidebarTab('directory');
        }
        if (targetReturn?.type === 'article' && targetReturn.notepadId) {
            if (currentNotepadId !== targetReturn.notepadId || !activeNotepadLoaded) {
                await selectNotepad(targetReturn.notepadId);
            } else {
                requestAnimationFrame(() => {
                    restoreEditorCaretForNotepad(targetReturn.notepadId);
                });
            }
        } else if (!activeNotepadLoaded) {
            await openEditorView();
        }
    }

    async function handleCanvasHashRoute(hash, workspace) {
        if (workspace !== 'editor' || !String(hash || '').startsWith('#canvas/')) {
            const wasCanvas = document.body.classList.contains('canvas-active') || Boolean(activeCanvasId);
            if (wasCanvas) {
                await closeCanvasSurface({ skipFlush: false, updateHash: false });
                if (workspace === 'editor') {
                    if (document.getElementById('tab-canvases')?.classList.contains('active')) {
                        activateSidebarTab('directory');
                    }
                    if (!activeNotepadLoaded) {
                        await openEditorView();
                    }
                }
            }
            return;
        }
        const rawId = decodeURIComponent(String(hash).slice('#canvas/'.length)).trim();
        if (!rawId) {
            await closeCanvasSurface({ skipFlush: false, updateHash: true });
            return;
        }
        if (activeCanvasId === rawId && canvasManager?.isMounted?.()) return;
        await openCanvasById(rawId, { returnTo: canvasReturnArticleState, updateHash: false });
    }

    function closeNewItemPopover() {
        if (!newItemPopoverEl || !newItemPopoverOpen) return;
        newItemPopoverOpen = false;
        newItemPopoverEl.classList.remove('is-open');
        newItemPopoverEl.setAttribute('aria-hidden', 'true');
        newNotepadHeaderBtn?.setAttribute('aria-expanded', 'false');
    }

    function ensureNewItemPopover() {
        if (newItemPopoverEl) return newItemPopoverEl;
        ensureCanvasStylesheet();
        const el = document.createElement('div');
        el.id = 'new-item-popover';
        el.className = 'new-item-popover';
        el.setAttribute('role', 'menu');
        el.setAttribute('aria-hidden', 'true');
        el.innerHTML = `
            <button type="button" class="new-item-popover-option" data-new-item-kind="article" role="menuitem">
                <span class="new-item-popover-icon is-article" aria-hidden="true">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                        <polyline points="14 2 14 8 20 8"></polyline>
                        <line x1="8" y1="13" x2="16" y2="13"></line>
                        <line x1="8" y1="17" x2="13" y2="17"></line>
                    </svg>
                </span>
                <span class="new-item-popover-copy">
                    <span class="new-item-popover-title">新建文章</span>
                    <span class="new-item-popover-desc">Markdown 文本笔记</span>
                </span>
            </button>
            <button type="button" class="new-item-popover-option" data-new-item-kind="canvas" role="menuitem">
                <span class="new-item-popover-icon is-canvas" aria-hidden="true">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <rect x="3" y="3" width="18" height="14" rx="2.5"></rect>
                        <path d="M8 21h8"></path>
                        <path d="M12 17v4"></path>
                        <path d="m7.5 11.5 3-3 2.5 2.5 3.5-3.5"></path>
                    </svg>
                </span>
                <span class="new-item-popover-copy">
                    <span class="new-item-popover-title">新建画布</span>
                    <span class="new-item-popover-desc">白板 / 流程图 / 思维导图</span>
                </span>
            </button>
        `;
        el.addEventListener('click', (event) => {
            const option = event.target.closest('[data-new-item-kind]');
            if (!option) return;
            const kind = option.dataset.newItemKind;
            closeNewItemPopover();
            if (kind === 'article') {
                if (document.getElementById('tab-canvases')?.classList.contains('active')) {
                    activateSidebarTab('directory');
                }
                if (document.body.classList.contains('canvas-active')) {
                    void closeCanvasSurface({ skipFlush: false, updateHash: true }).then(() => createNotepad());
                } else {
                    void createNotepad();
                }
            } else if (kind === 'canvas') {
                void createNewCanvas({ template: 'blank' });
            }
        });
        document.body.appendChild(el);
        newItemPopoverEl = el;

        document.addEventListener('pointerdown', (event) => {
            if (!newItemPopoverOpen) return;
            if (newItemPopoverEl?.contains(event.target)) return;
            if (newNotepadHeaderBtn?.contains(event.target)) return;
            closeNewItemPopover();
        });
        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && newItemPopoverOpen) {
                closeNewItemPopover();
            }
        });
        return el;
    }

    function toggleNewItemPopover(anchorEl) {
        const pop = ensureNewItemPopover();
        if (newItemPopoverOpen) {
            closeNewItemPopover();
            return;
        }
        const rect = anchorEl.getBoundingClientRect();
        const popWidth = 224;
        const left = Math.max(8, Math.min(window.innerWidth - popWidth - 8, rect.left));
        const top = Math.min(window.innerHeight - 130, rect.bottom + 8);
        pop.style.left = `${Math.round(left)}px`;
        pop.style.top = `${Math.round(top)}px`;
        pop.classList.add('is-open');
        pop.setAttribute('aria-hidden', 'false');
        anchorEl.setAttribute('aria-expanded', 'true');
        newItemPopoverOpen = true;
    }

    function closeCanvasPicker() {
        if (canvasPickerBackdropEl) {
            canvasPickerBackdropEl.hidden = true;
        }
    }

    async function openCanvasSlashPicker({ insertCanvasEmbed }) {
        ensureCanvasStylesheet();
        if (!canvasPickerBackdropEl) {
            const backdrop = document.createElement('div');
            backdrop.id = 'canvas-picker-backdrop';
            backdrop.className = 'canvas-picker-backdrop';
            backdrop.hidden = true;
            backdrop.innerHTML = `
                <div class="canvas-picker-dialog" role="dialog" aria-modal="true" aria-label="插入画布">
                    <div class="canvas-picker-header">
                        <h3>插入画布</h3>
                        <button type="button" class="canvas-picker-close" aria-label="关闭">×</button>
                    </div>
                    <div class="canvas-picker-body">
                        <div class="canvas-picker-section-title">新建画布并插入</div>
                        <div class="canvas-picker-templates">
                            <button type="button" class="canvas-picker-template-btn" data-canvas-template="blank">
                                <span>空白画布</span>
                            </button>
                            <button type="button" class="canvas-picker-template-btn" data-canvas-template="flowchart">
                                <span>流程图</span>
                            </button>
                            <button type="button" class="canvas-picker-template-btn" data-canvas-template="mindmap">
                                <span>思维导图</span>
                            </button>
                        </div>
                        <div class="canvas-picker-section-title">或引用已有画布</div>
                        <div class="canvas-picker-existing-list" id="canvas-picker-existing-list"></div>
                    </div>
                </div>
            `;
            backdrop.addEventListener('click', (event) => {
                if (event.target === backdrop || event.target.closest('.canvas-picker-close')) {
                    closeCanvasPicker();
                }
            });
            document.body.appendChild(backdrop);
            canvasPickerBackdropEl = backdrop;
        }

        const listEl = canvasPickerBackdropEl.querySelector('#canvas-picker-existing-list');
        listEl.innerHTML = '<div style="font-size:12px;color:var(--text-muted,#64748b);padding:6px 0;">加载中…</div>';
        canvasPickerBackdropEl.hidden = false;

        const onActionClick = async (event) => {
            const tplBtn = event.target.closest('[data-canvas-template]');
            if (tplBtn) {
                const template = tplBtn.dataset.canvasTemplate || 'blank';
                closeCanvasPicker();
                const created = await createNewCanvas({ template, openAfterCreate: false });
                if (created) {
                    insertCanvasEmbed(created);
                    flushPendingNoteSave();
                    await openCanvasById(created.id, {
                        returnTo: { type: 'article', notepadId: currentNotepadId },
                        updateHash: true
                    });
                }
                return;
            }
            const existingBtn = event.target.closest('[data-pick-canvas-id]');
            if (existingBtn) {
                const pickedId = existingBtn.dataset.pickCanvasId;
                const picked = currentCanvases.find(c => c.id === pickedId);
                closeCanvasPicker();
                if (picked) {
                    insertCanvasEmbed(picked);
                    flushPendingNoteSave();
                }
            }
        };

        canvasPickerBackdropEl.onclick = onActionClick;
        const canvases = await loadCanvasesList({ force: true });
        if (!canvases.length) {
            listEl.innerHTML = '<div style="font-size:12px;color:var(--text-muted,#64748b);padding:4px 0;">暂无已有画布</div>';
        } else {
            listEl.innerHTML = canvases.slice(0, 12).map(item => `
                <button type="button" class="canvas-picker-existing-item" data-pick-canvas-id="${escapeHtml(item.id)}">
                    <span>${escapeHtml(item.name || '未命名画布')}</span>
                    <span style="font-size:11px;opacity:0.65;">${Number(item.elementCount) || 0} 元素</span>
                </button>
            `).join('');
        }
    }

    window.addEventListener('dumbpad:pick-canvas', (event) => {
        const detail = event?.detail || {};
        if (typeof detail.insertCanvasEmbed !== 'function') return;
        void openCanvasSlashPicker({ insertCanvasEmbed: detail.insertCanvasEmbed });
    });

    window.addEventListener('dumbpad:open-canvas', (event) => {
        const detail = event?.detail || {};
        if (!detail.canvasId) return;
        void openCanvasById(detail.canvasId, {
            returnTo: detail.fromArticle ? { type: 'article', notepadId: currentNotepadId } : null,
            updateHash: true
        });
    });

    let mermaidConvertInFlight = false;
    document.addEventListener('dumbpad-mermaid-to-canvas', async (event) => {
        const detail = event?.detail || {};
        const source = String(detail.source || '').trim();
        if (!source || mermaidConvertInFlight) return;
        const triggerBtn = detail.button || null;
        mermaidConvertInFlight = true;
        if (triggerBtn) triggerBtn.disabled = true;
        toaster.show('正在将 Mermaid 转为可编辑画布…', 'info', false, 2000);
        try {
            const currentNote = currentNotepads.find(n => n.id === currentNotepadId) || null;
            const [{ convertMermaidToCanvasPayload }, { createCanvas }] = await Promise.all([
                import('./managers/mermaid-to-canvas.js'),
                import('./managers/canvas-api-client.js')
            ]);
            const payload = await convertMermaidToCanvasPayload(source, {
                articleName: currentNote?.name || ''
            });
            const projects = Array.isArray(currentNote?.projects) ? currentNote.projects : [];
            const res = await createCanvas({
                ...payload,
                projects
            });
            const created = res?.canvas;
            if (!created?.id) throw new Error('创建画布失败');
            if (typeof detail.insertAfterBlock === 'function') {
                detail.insertAfterBlock(created);
                flushPendingNoteSave();
            }
            await loadCanvasesList({ force: true });
            toaster.show(`已转为可编辑画布「${created.name}」`, 'success', false, 2200);
            await openCanvasById(created.id, {
                returnTo: currentNotepadId ? { type: 'article', notepadId: currentNotepadId } : null,
                updateHash: true
            });
        } catch (err) {
            console.error('[mermaid-to-canvas] conversion failed:', err);
            toaster.show(err?.message || 'Mermaid 转换画布失败', 'error', false, 3200);
        } finally {
            mermaidConvertInFlight = false;
            if (triggerBtn) triggerBtn.disabled = false;
        }
    });

    window.addEventListener('canvas_change', (event) => {
        const detail = event?.detail || {};
        if (detail.action === 'delete' && detail.canvasId && exitingCanvases.has(detail.canvasId)) {
            return;
        }
        if (canvasesLoadedOnce || document.getElementById('tab-canvases')?.classList.contains('active')) {
            void loadCanvasesList({ force: true });
        }
        if (canvasManager) {
            void canvasManager.handleRemoteEvent({ type: 'canvas_change', ...detail });
        }
    });

    window.addEventListener('canvas_update', (event) => {
        const detail = event?.detail || {};
        if (detail.canvasId) {
            const idx = currentCanvases.findIndex(c => c.id === detail.canvasId);
            if (idx >= 0) {
                currentCanvases[idx] = {
                    ...currentCanvases[idx],
                    version: detail.version ?? currentCanvases[idx].version,
                    updatedAt: detail.updatedAt ?? currentCanvases[idx].updatedAt,
                    previewUpdatedAt: detail.previewUpdatedAt ?? currentCanvases[idx].previewUpdatedAt,
                    elementCount: detail.elementCount ?? currentCanvases[idx].elementCount,
                    name: detail.name ?? currentCanvases[idx].name
                };
                renderCanvasesSidebar();
            }
            refreshEmbeddedCanvasPreviewImages(detail.canvasId, detail.previewUpdatedAt || detail.updatedAt || Date.now());
        }
        if (canvasManager) {
            void canvasManager.handleRemoteEvent({ type: 'canvas_update', ...detail });
        }
    });

    async function fetchWithPin(url, options = {}, { silent = false } = {}) {
        options.credentials = 'same-origin';
        try {
            return await fetch(url, options); 
        } catch (error) {
            console.warn(error);
            const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
            if (!silent && !isHidden) {
                const rawMsg = error?.message || String(error);
                const friendlyMsg = /^(Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?)$/i.test(rawMsg.trim())
                    ? '网络连接中断，请检查网络后重试'
                    : rawMsg;
                toaster.show(friendlyMsg, "error", false, 3200);
            }
            throw error;
        }
    }

    async function fetchJSON(url, options = {}) {
        const response = await fetchWithPin(url, {
            ...options,
            headers: {
                'Content-Type': 'application/json',
                ...(options.headers || {})
            }
        });
        const text = await response.text();
        const payload = text ? JSON.parse(text) : {};
        if (!response.ok) throw new Error(payload.error || `Request failed: ${response.status}`);
        return payload;
    }

    function formatBytes(bytes = 0) {
        const size = Number(bytes) || 0;
        if (size < 1024) return `${size} B`;
        if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
        return `${(size / 1024 / 1024).toFixed(1)} MB`;
    }

    function setCloudBusy(isBusy) {
        [
            settingsCloudRefresh,
            settingsCloudInventory,
            settingsImportDryRun,
            settingsImportRun,
            settingsBackupDryRun,
            settingsBackupRun,
            settingsDeleteDryRun,
            settingsDeleteRun,
            settingsLocalOverwriteCloudDryRun,
            settingsLocalOverwriteCloud,
            settingsCloudOverwriteLocalDryRun,
            settingsCloudOverwriteLocal,
            settingsAutoSyncStatus
        ].forEach(button => {
            if (button) button.disabled = isBusy;
        });
    }

    function setCloudResult(data, label = '') {
        if (!settingsCloudResult) return;
        settingsCloudResult.textContent = label
            ? `${label}\n${JSON.stringify(data, null, 2)}`
            : JSON.stringify(data, null, 2);
    }

    function renderCloudStatus(status) {
        if (!settingsCloudStatus) return;
        const inventory = status.inventory || {};
        const isS3 = status.backend === 's3';
        const stats = isS3
            ? [
                ['当前来源', '云端 S3'],
                ['存储布局', status.layout || '-'],
                ['Bucket', status.s3?.bucket || '-'],
                ['应用根目录', status.s3?.spaceRoot || '-'],
                ['数据空间', status.s3?.prefix || '-'],
                ['对象数量', Number.isFinite(inventory.objectCount) ? inventory.objectCount : '-'],
                ['空间大小', Number.isFinite(inventory.totalBytes) ? formatBytes(inventory.totalBytes) : '-'],
                ['区域', status.s3?.region || '-'],
                ['本地目录', status.dataDir || '-']
            ]
            : [
                ['当前来源', '本地目录'],
                ['存储布局', status.layout || '-'],
                ['本地目录', status.dataDir || '-']
            ];
        settingsCloudStatus.innerHTML = stats.map(([label, value]) => `
            <div class="settings-cloud-stat">
                <span>${escapeHtml(label)}</span>
                <strong title="${escapeHtml(value)}">${escapeHtml(value)}</strong>
            </div>
        `).join('');
        const spacePanel = settingsSpaceList?.closest?.('.settings-space-panel');
        if (spacePanel) spacePanel.hidden = !isS3;
        if (settingsDataCloudSubtitle) {
            settingsDataCloudSubtitle.textContent = isS3
                ? '当前正在使用 S3 云端数据源。'
                : '当前使用本地目录存储，所有文章与记录直接保存在本机。';
        }
        if (settingsTargetPrefix && !settingsTargetPrefix.value) {
            settingsTargetPrefix.value = status.s3?.prefix || '';
        }
        if (settingsSourceDataDir && !settingsSourceDataDir.value) {
            settingsSourceDataDir.value = status.dataDir || '';
        }
        if (settingsBackupPrefix && !settingsBackupPrefix.value) {
            const prefix = status.s3?.prefix || 'dumbpad';
            const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
            settingsBackupPrefix.value = `${prefix}-backup-${stamp}`;
        }
    }

    function formatSpaceTime(value) {
        if (!value) return '-';
        const timestamp = new Date(value).getTime();
        return formatCacheTime(timestamp);
    }

    function renderSpaceList(data) {
        if (!settingsSpaceList) return;
        const spaces = Array.isArray(data?.spaces) ? data.spaces : [];
        const currentPrefix = data?.currentPrefix || '';
        if (data?.backend !== 's3') {
            settingsSpaceList.innerHTML = '<div class="settings-space-empty">当前使用本地 data，未连接云端数据空间。</div>';
            return;
        }
        if (spaces.length === 0) {
            settingsSpaceList.innerHTML = '<div class="settings-space-empty">当前 bucket 下没有可选择的数据空间。</div>';
            return;
        }

        settingsSpaceList.innerHTML = spaces.map(space => {
            const isActive = space.prefix === currentPrefix;
            const badges = [
                space.hasNotepads ? '文章' : '',
                space.hasThoughts ? 'Thought' : '',
                space.hasRelations ? '关联' : ''
            ].filter(Boolean);
            return `
                <button class="settings-space-item${isActive ? ' is-active' : ''}" type="button"
                    data-prefix="${escapeHtml(space.prefix)}" ${isActive ? 'disabled' : ''}>
                    <span class="settings-space-name">${escapeHtml(space.name || space.prefix)}</span>
                    <span class="settings-space-path">${escapeHtml(space.prefix)}</span>
                    <span class="settings-space-meta">
                        ${Number.isFinite(space.objectCount) ? `${space.objectCount} 对象` : '-'}
                        · ${Number.isFinite(space.totalBytes) ? formatBytes(space.totalBytes) : '-'}
                        · ${formatSpaceTime(space.lastModified)}
                    </span>
                    <span class="settings-space-badges">
                        ${badges.map(badge => `<span>${escapeHtml(badge)}</span>`).join('')}
                        ${space.layout === 'nested' ? '<span>新结构</span>' : '<span>旧路径</span>'}
                        ${isActive ? '<strong>当前使用</strong>' : '<em>点击切换</em>'}
                    </span>
                </button>
            `;
        }).join('');
    }

    async function refreshSpaceList() {
        if (!settingsSpaceList) return null;
        settingsSpaceList.innerHTML = '<div class="settings-space-empty">正在读取数据空间...</div>';
        const panel = await ensureSettingsDataPanel();
        const data = await panel.spaces();
        renderSpaceList(data);
        return data;
    }

    async function selectCloudSpace(prefix) {
        if (!prefix) return;
        const dirtyNotes = typeof getDirtyCachedNotes === 'function' ? getDirtyCachedNotes() : [];
        if (hasUnsavedChanges || dirtyNotes.length > 0) {
            toaster.show('检测到本地尚未同步的修改，切换前请注意先保存', 'info', false, 2800);
        }
        const confirmed = await confirmationManager.show({
            title: '切换云端数据空间',
            message: `将当前读写位置切换到「${prefix}」${(hasUnsavedChanges || dirtyNotes.length > 0) ? '（当前存在未同步内容，页面即将刷新）' : '。页面会刷新以重新加载该数据空间'}。`,
            confirmText: '切换并刷新',
            cancelText: '取消',
            confirmType: 'danger'
        });
        if (!confirmed) return;

        setCloudBusy(true);
        try {
            const panel = await ensureSettingsDataPanel();
            const result = await panel.selectSpace(prefix);
            setCloudResult(result, '数据空间已切换');
            toaster.show('数据空间已切换，正在刷新', 'success', false, 1200);
            setTimeout(() => window.location.reload(), 450);
        } catch (error) {
            toaster.show(error.message || '数据空间切换失败', 'error', false, 4000);
            setCloudResult({ error: error.message }, '切换失败');
        } finally {
            setCloudBusy(false);
        }
    }

    async function refreshCloudStatus(showToast = false) {
        if (!settingsCloudStatus) return;
        setCloudBusy(true);
        try {
            const panel = await ensureSettingsDataPanel();
            const status = await panel.status();
            renderCloudStatus(status);
            let spaces = null;
            if (status.backend === 's3') {
                spaces = await refreshSpaceList();
            } else {
                renderSpaceList({ backend: status.backend, spaces: [] });
            }
            setCloudResult({
                backend: status.backend,
                layout: status.layout,
                dataDir: status.dataDir,
                s3: status.s3,
                inventory: status.inventory,
                spaces
            }, '当前状态');
            if (showToast) toaster.show('云端状态已刷新', 'success');
        } catch (error) {
            toaster.show(error.message || '云端状态读取失败', 'error', false, 3000);
            setCloudResult({ error: error.message }, '读取失败');
        } finally {
            setCloudBusy(false);
        }
    }

    function cloudPayload({ dryRun = true } = {}) {
        return {
            sourceDataDir: settingsSourceDataDir?.value?.trim() || '',
            prefix: settingsTargetPrefix?.value?.trim() || '',
            backupPrefix: settingsBackupPrefix?.value?.trim() || '',
            confirmPrefix: settingsConfirmPrefix?.value?.trim() || '',
            confirmBackupPrefix: settingsConfirmPrefix?.value?.trim() || '',
            targetDataDir: settingsSourceDataDir?.value?.trim() || '',
            dryRun
        };
    }

    async function runCloudAction(action) {
        const payload = cloudPayload({ dryRun: !action.endsWith(':run') });
        const isDanger = action.endsWith(':run');
        if (isDanger) {
            // 备份落到非空 prefix 会覆盖既有对象，服务端要求确认值与备份目标一致；
            // 其余操作的确认值与源/目标 prefix 一致。
            const confirmHint = action.startsWith('backup')
                ? '即将执行备份。若备份目标 prefix 下已有对象（将被覆盖），确认 prefix 必须与备份目标 prefix 完全一致。'
                : `即将执行 ${action}。确认 prefix 必须与目标 prefix 完全一致。`;
            const confirmed = await confirmationManager.show({
                title: '确认云端操作',
                message: confirmHint,
                confirmText: '继续执行',
                cancelText: '取消',
                confirmType: 'danger'
            });
            if (!confirmed) return;
        }

        setCloudBusy(true);
        try {
            const panel = await ensureSettingsDataPanel();
            const result = await panel.runAction(action, payload);
            setCloudResult(result, '操作结果');
            toaster.show(payload.dryRun ? '预览完成' : '操作完成', 'success', false, 1800);
            await refreshCloudStatus(false);
        } catch (error) {
            toaster.show(error.message || '云端操作失败', 'error', false, 4000);
            setCloudResult({ error: error.message }, '操作失败');
        } finally {
            setCloudBusy(false);
        }
    }

    function summarizeCloudPreview(action, result) {
        if (action === 'local-overwrite-s3') {
            return [
                `目标 prefix：${result.prefix || '-'}`,
                `云端现有对象：${result.before?.objectCount ?? '-'}`,
                `将上传对象：${result.import?.uploaded ?? '-'}`,
                `备份 prefix：${result.backupPrefix || '-'}`
            ].join('\n');
        }
        if (action === 's3-overwrite-local') {
            return [
                `来源 prefix：${result.prefix || '-'}`,
                `云端对象：${result.inventory?.objectCount ?? '-'}`,
                `本地目录：${result.targetDataDir || '-'}`
            ].join('\n');
        }
        return '预览完成。';
    }

    async function runGuidedCloudAction(action, previewAction) {
        setCloudBusy(true);
        try {
            const panel = await ensureSettingsDataPanel();
            const previewPayload = cloudPayload({ dryRun: true });
            let preview;
            if (previewAction === 'local-overwrite-s3:dry-run') {
                preview = await panel.localOverwriteS3(previewPayload);
            } else if (previewAction === 's3-overwrite-local:dry-run') {
                preview = await panel.s3OverwriteLocal(previewPayload);
            }
            setCloudResult(preview, '执行前预览');

            const confirmed = await confirmationManager.show({
                title: '确认数据覆盖',
                message: `${summarizeCloudPreview(action.replace(':run', ''), preview)}\n\n确认后继续执行。`,
                confirmText: '确认执行',
                cancelText: '取消',
                confirmType: 'danger'
            });
            if (!confirmed) return;

            const runPayload = {
                ...cloudPayload({ dryRun: false }),
                confirmPrefix: previewPayload.prefix
            };
            const result = action === 'local-overwrite-s3:run'
                ? await panel.localOverwriteS3(runPayload)
                : await panel.s3OverwriteLocal(runPayload);
            setCloudResult(result, '操作结果');
            toaster.show('操作完成', 'success', false, 1800);
            await refreshCloudStatus(false);
        } catch (error) {
            toaster.show(error.message || '云端操作失败', 'error', false, 4000);
            setCloudResult({ error: error.message }, '操作失败');
        } finally {
            setCloudBusy(false);
        }
    }

    async function showAutoSyncStatus() {
        await refreshCloudStatus(false);
        setCloudResult({
            mode: 'auto-sync',
            note: '基础保存、启动缓存、WebSocket 更新和 AI 后台分析由应用自动处理。发生冲突时请先保留本地内容并查看同步状态；旧式强制覆盖入口已关闭。'
        }, '自动同步');
        toaster.show('自动同步状态已刷新', 'success', false, 1800);
    }

    function compactTrashThoughtTitle(title) {
        const text = String(title || '').replace(/\s+/g, ' ').trim();
        if (!text) return '未命名';
        const limit = 16;
        return text.length > limit ? `${text.slice(0, limit)}...` : text;
    }

    function renderTrashItems(items = []) {
        if (!settingsTrashList) return;
        const count = Array.isArray(items) ? items.length : 0;
        cachedTrashCount = count;
        if (settingsNavTrashCount) {
            settingsNavTrashCount.textContent = String(count);
            settingsNavTrashCount.hidden = count === 0;
        }
        if (!Array.isArray(items) || items.length === 0) {
            settingsTrashList.innerHTML = '<div class="settings-trash-empty">垃圾桶为空。</div>';
            if (settingsTrashEmpty) settingsTrashEmpty.disabled = true;
            return;
        }
        if (settingsTrashEmpty) settingsTrashEmpty.disabled = false;
        settingsTrashList.innerHTML = items.map(item => {
            const typeLabel = item.type === 'instant_draft'
                ? '即时草稿'
                : (item.type === 'canvas' ? '画布' : (item.type === 'thought' ? 'Thought' : '文章'));
            const displayTitle = item.type === 'thought' ? compactTrashThoughtTitle(item.title)
                : item.type === 'instant_draft' ? compactTrashThoughtTitle(item.title)
                    : (item.title || 'Untitled');
            const deletedAt = item.deletedAt ? formatCacheTime(item.deletedAt) : '-';
            return `
                <div class="settings-trash-item" data-trash-id="${escapeHtml(item.trashId)}">
                    <div class="settings-trash-main">
                        <div class="settings-trash-title">${escapeHtml(displayTitle)}</div>
                        <div class="settings-trash-meta">${typeLabel} · 删除于 ${escapeHtml(deletedAt)}</div>
                    </div>
                    <div class="settings-trash-actions">
                        <button type="button" data-trash-action="restore">恢复</button>
                        <button type="button" class="danger" data-trash-action="delete">永久删除</button>
                    </div>
                </div>
            `;
        }).join('');
    }

    async function refreshTrashList(showToast = false) {
        if (!settingsTrashList) return;
        settingsTrashList.innerHTML = '<div class="settings-trash-empty">正在读取垃圾桶...</div>';
        try {
            const panel = await ensureSettingsDataPanel();
            const data = await panel.trashList();
            renderTrashItems(data.items || []);
            if (showToast) toaster.show('垃圾桶已刷新', 'success', false, 1400);
        } catch (error) {
            settingsTrashList.innerHTML = `<div class="settings-trash-empty">读取失败：${escapeHtml(error.message || '未知错误')}</div>`;
            toaster.show(error.message || '垃圾桶读取失败', 'error', false, 2600);
        }
    }

    async function restoreTrashItem(trashId, triggerBtn = null) {
        if (triggerBtn) {
            if (triggerBtn.disabled) return;
            triggerBtn.disabled = true;
            triggerBtn.textContent = '恢复中…';
        }
        try {
            const panel = await ensureSettingsDataPanel();
            const result = await panel.restoreTrashItem(trashId);
            await refreshTrashList(false);
            if (result.restored?.type === 'notepad') {
                await loadNotepads({ loadCurrentNote: false });
            } else if (result.restored?.type === 'canvas') {
                await loadCanvasesList({ force: true });
            } else if (result.restored?.type === 'instant_draft') {
                await instantDraftsManager?.refreshWindowDrafts?.();
            } else if (thoughtsManager?.isActive) {
                await thoughtsManager.fetchThoughts();
            }
            toaster.show('已恢复至原工作区', 'success', false, 1800);
        } catch (error) {
            if (triggerBtn) {
                triggerBtn.disabled = false;
                triggerBtn.textContent = '恢复';
            }
            toaster.show(error?.message || '恢复失败，请重试', 'error', false, 2800);
        }
    }

    async function deleteTrashItemPermanently(trashId, triggerBtn = null) {
        const confirmed = await confirmationManager.show({
            title: '永久删除',
            message: '此操作会从垃圾桶中移除备份，无法再恢复。',
            confirmText: '永久删除',
            cancelText: '取消',
            confirmType: 'danger'
        });
        if (!confirmed) return;
        if (triggerBtn) triggerBtn.disabled = true;
        try {
            const panel = await ensureSettingsDataPanel();
            await panel.deleteTrashItem(trashId);
            await refreshTrashList(false);
            toaster.show('已永久删除', 'success', false, 1600);
        } catch (error) {
            if (triggerBtn) triggerBtn.disabled = false;
            toaster.show(error?.message || '永久删除失败', 'error', false, 2800);
        }
    }

    async function emptyTrash() {
        const countText = cachedTrashCount > 0 ? `共 ${cachedTrashCount} 项` : '全部';
        const confirmed = await confirmationManager.show({
            title: '清空垃圾桶',
            message: `将永久删除垃圾桶中的${countText}记录，删除后无法恢复。`,
            confirmText: cachedTrashCount > 0 ? `永久清空 (${cachedTrashCount})` : '清空',
            cancelText: '取消',
            confirmType: 'danger'
        });
        if (!confirmed) return;
        if (settingsTrashEmpty) settingsTrashEmpty.disabled = true;
        try {
            const panel = await ensureSettingsDataPanel();
            await panel.emptyTrash();
            await refreshTrashList(false);
            toaster.show('垃圾桶已清空', 'success', false, 1600);
        } catch (error) {
            if (settingsTrashEmpty) settingsTrashEmpty.disabled = false;
            toaster.show(error?.message || '清空垃圾桶失败', 'error', false, 2800);
        }
    }

    function formatAssetTimestamp(value) {
        const time = Number(value);
        if (!Number.isFinite(time) || time <= 0) return '未知时间';
        try {
            return new Date(time).toLocaleString();
        } catch {
            return '未知时间';
        }
    }

    function updateAssetSelectionUi() {
        if (!settingsAssetsToolbar) return;
        const items = settingsAssetsList ? settingsAssetsList.querySelectorAll('.settings-asset-item') : [];
        const total = items.length;
        let selectedVisible = 0;
        items.forEach(item => { if (selectedAssetIds.has(item.dataset.assetId)) selectedVisible += 1; });
        settingsAssetsToolbar.hidden = total === 0;
        if (settingsAssetsSelectedCount) settingsAssetsSelectedCount.textContent = `已选 ${selectedVisible} 项`;
        if (settingsAssetsDeleteSelected) {
            settingsAssetsDeleteSelected.disabled = selectedVisible === 0;
            settingsAssetsDeleteSelected.textContent = selectedVisible > 0 ? `删除选中 (${selectedVisible})` : '删除选中';
        }
        if (settingsAssetsSelectAll) {
            settingsAssetsSelectAll.checked = total > 0 && selectedVisible === total;
            settingsAssetsSelectAll.indeterminate = selectedVisible > 0 && selectedVisible < total;
        }
    }

    /**
     * 附件管理里的统一预览分流：
     * - text  → 方案 A 浮层（原地读/写 /content）
     * - image → app 已有的 thought-attachment-lightbox（下载 + 左右切换）
     * - media → 原生 <video>/<audio>（服务端已支持 inline + Range）
     * - pdf   → 浏览器内置 PDF viewer（零依赖；asset-routes 对 pdf 下发 inline）
     * - 其它 → 明确提示 + 保留「下载」，不假装能预览
     */
    async function openAssetPreview(asset, trigger) {
        const viewerMod = await ensureAttachmentViewerMod();
        const kind = viewerMod.classifyAsset(asset);
        if (kind === 'text') {
            if (typeof window.openAttachmentViewer === 'function') {
                window.openAttachmentViewer(asset, trigger);
            } else {
                toaster.show('附件预览未就绪，请刷新页面后重试', 'error', false, 3000);
            }
            return;
        }
        if (kind === 'image') {
            ensureThoughtsManager().then((manager) => {
                manager.openAttachmentLightbox({ attachments: [asset] }, asset.id, trigger);
            }).catch(() => toaster.show('图片预览加载失败，请重试', 'error', false, 3000));
            return;
        }
        if (kind === 'media' || kind === 'pdf') {
            viewerMod.openNativeAssetPreview(asset, kind, trigger);
            return;
        }
        toaster.show('该格式暂不支持在线预览，请点击「下载」查看', 'info', false, 3000);
    }

    function renderAssetItems(items = [], { renderAssetThumbHtml, classifyAsset } = {}) {
        if (!settingsAssetsList) return;
        const count = Array.isArray(items) ? items.length : 0;
        if (settingsNavAssetsCount) {
            settingsNavAssetsCount.textContent = String(count);
            settingsNavAssetsCount.hidden = count === 0;
        }
        assetItemsById.clear();
        (Array.isArray(items) ? items : []).forEach(item => {
            const id = String(item?.id || '');
            if (id) assetItemsById.set(id, item);
        });
        if (!Array.isArray(items) || items.length === 0) {
            settingsAssetsList.innerHTML = '<div class="settings-assets-empty">暂无附件。</div>';
            updateAssetSelectionUi();
            return;
        }
        settingsAssetsList.innerHTML = items.map(item => {
            const id = String(item.id || '');
            const name = escapeHtml(item.name || '未命名附件');
            const isImage = (item.kind || 'image') === 'image' && item.previewUrl;
            const typeLabel = escapeHtml(item.type || (item.kind === 'file' ? '文件' : '图片'));
            const meta = `${typeLabel} · ${escapeHtml(formatBytes(item.size))} · ${escapeHtml(formatAssetTimestamp(item.createdAt))}`;
            const thumb = renderAssetThumbHtml ? renderAssetThumbHtml(item) : '';
            const downloadUrl = escapeHtml(item.downloadUrl || item.originalUrl || '');
            const checked = selectedAssetIds.has(id) ? ' checked' : '';
            // 只有可直接预览的类型才给「点击预览」；其余明确提示，不再假装可编辑。
            const previewKind = classifyAsset ? classifyAsset(item) : 'unsupported';
            const previewable = previewKind !== 'unsupported';
            const previewHint = previewable ? '点击预览' : '该格式暂不支持在线预览，请下载后查看';
            const mask = previewable
                ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>'
                : '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3v12"></path><path d="m7 10 5 5 5-5"></path><path d="M5 21h14"></path></svg>';
            return `
                <div class="settings-asset-item${previewable ? '' : ' is-not-previewable'}" data-asset-id="${escapeHtml(id)}" data-preview-kind="${previewKind}">
                    <label class="settings-asset-select-wrap">
                        <input type="checkbox" class="settings-asset-select" data-asset-select aria-label="选择附件"${checked} />
                    </label>
                    <button type="button" class="settings-asset-preview" data-asset-action="view" title="${previewHint}" aria-label="${previewHint}：${name}">
                        ${thumb}
                        <span class="settings-asset-preview-mask" aria-hidden="true">${mask}</span>
                    </button>
                    <div class="settings-asset-info">
                        <div class="settings-asset-name" title="点击重命名：${name}" data-asset-action="rename" role="button" tabindex="0">${name}</div>
                        <div class="settings-asset-meta">${meta}</div>
                    </div>
                    <div class="settings-asset-actions">
                        <button type="button" class="settings-asset-insert" data-asset-action="insert">插入</button>
                        <a class="settings-asset-download" href="${downloadUrl}" download data-asset-action="download">下载</a>
                        <button type="button" class="danger" data-asset-action="delete">删除</button>
                    </div>
                </div>
            `;
        }).join('');
        updateAssetSelectionUi();
    }

    async function refreshAssetsList(showToast = false) {
        attachmentRenameMod?.closeActiveAttachmentRename?.();
        if (!settingsAssetsList) return;
        settingsAssetsList.innerHTML = '<div class="settings-assets-empty">正在读取附件...</div>';
        try {
            const [assetApi, iconsMod, viewerMod] = await Promise.all([
                ensureSettingsAssetApi(),
                ensureFileTypeIconsMod(),
                ensureAttachmentViewerMod(),
            ]);
            const assets = await assetApi.listAssets();
            const availableIds = new Set(assets.map(item => String(item.id || '')));
            [...selectedAssetIds].forEach(id => { if (!availableIds.has(id)) selectedAssetIds.delete(id); });
            renderAssetItems(assets, {
                renderAssetThumbHtml: iconsMod.renderAssetThumbHtml,
                classifyAsset: viewerMod.classifyAsset,
            });
            if (showToast) toaster.show('附件列表已刷新', 'success', false, 1400);
        } catch (error) {
            selectedAssetIds.clear();
            settingsAssetsList.innerHTML = `<div class="settings-assets-empty">读取失败：${escapeHtml(error.message || '未知错误')}</div>`;
            updateAssetSelectionUi();
            toaster.show(error.message || '附件读取失败', 'error', false, 2600);
        }
    }

    // Reference an existing (already-uploaded) asset in the current article,
    // the read side of #3: the settings asset manager shows every stored asset,
    // and "插入" drops a markdown reference at the caret instead of forcing a
    // duplicate re-upload through the normal image/file picker.
    function insertAssetIntoArticle(assetId) {
        const asset = assetItemsById.get(String(assetId || ''));
        if (!asset) {
            toaster.show('未找到附件，请刷新后重试', 'error', false, 2200);
            return;
        }
        if (!editorInstance || typeof editorInstance.insertArticleAssetReference !== 'function') {
            toaster.show('请先打开一篇文章再插入附件', 'error', false, 2600);
            return;
        }
        const inserted = editorInstance.insertArticleAssetReference(asset);
        if (!inserted) {
            toaster.show('当前编辑器暂时无法插入附件', 'error', false, 2600);
            return;
        }
        hideModal(settingsModal);
        toaster.show('已插入到当前文章', 'success', false, 1600);
    }

    async function renameAssetById({
        assetId,
        currentName = '',
        kind = 'file',
        mimeType = '',
        nextName = '',
        syncReferences = true
    }) {
        const id = String(assetId || '').trim();
        if (!id) throw new Error('附件缺少服务端 ID，无法重命名');

        if (syncReferences && hasUnsavedChanges && currentNotepadId && editorInstance) {
            editorInstance.flushPendingInput?.();
            if (saveTimeout) {
                clearTimeout(saveTimeout);
                saveTimeout = null;
            }
            const pendingContent = editor.value;
            if (pendingContent != null) {
                await saveNotes(pendingContent, true, false, 0, currentNotepadId, editorRevision).catch(() => {});
            }
        }

        const assetApi = await ensureSettingsAssetApi();
        const result = await assetApi.renameAsset(id, nextName, { syncReferences });
        if (result?.asset?.id) {
            assetItemsById.set(result.asset.id, result.asset);
        }

        if (settingsAssetsList && settingsModal?.classList.contains('visible')) {
            await refreshAssetsList(false);
        }

        if (syncReferences && Array.isArray(result?.updatedNoteIds)) {
            const noteVersionById = new Map(
                (Array.isArray(result.updatedNotes) ? result.updatedNotes : [])
                    .map(entry => [String(entry?.id || ''), Number(entry?.version)])
            );
            for (const noteId of result.updatedNoteIds) {
                const nextVersion = noteVersionById.get(String(noteId || ''));
                if (Number.isFinite(nextVersion) && nextVersion >= 1) {
                    confirmRemoteNoteVersion(noteId, nextVersion);
                }
                if (noteId === currentNotepadId) {
                    await loadNotes(currentNotepadId, { forceRemote: true, silent: true }).catch(() => {});
                }
            }
        }

        if (syncReferences && Array.isArray(result?.updatedThoughtIds) && result.updatedThoughtIds.length > 0 && thoughtsManager) {
            thoughtsManager.applyExternalAssetRename?.(result.asset, result.updatedThoughtIds);
        }

        if (result?.asset) {
            window.dispatchEvent(new CustomEvent('dumbpad:asset-renamed', {
                detail: {
                    asset: result.asset,
                    unchanged: Boolean(result.unchanged),
                    syncReferences,
                    updatedNoteIds: result.updatedNoteIds || [],
                    updatedThoughtIds: result.updatedThoughtIds || []
                }
            }));
        }

        return result;
    }

    async function promptRenameAsset(assetId, trigger = null) {
        const id = String(assetId || '');
        const asset = assetItemsById.get(id);
        if (!asset) {
            toaster.show('未找到附件，请刷新后重试', 'error', false, 2200);
            return null;
        }
        const escapedId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id.replace(/"/g, '\\"');
        const itemEl = settingsAssetsList?.querySelector?.(`.settings-asset-item[data-asset-id="${escapedId}"]`);
        const anchorEl = itemEl?.querySelector?.('.settings-asset-name') || trigger || itemEl;

        let outcome = null;
        const { openAttachmentRenamePopover } = await ensureAttachmentRenameMod();
        await openAttachmentRenamePopover({
            anchorEl,
            align: 'start',
            currentName: asset.name || '未命名附件',
            kind: asset.kind || 'image',
            mimeType: asset.type || '',
            title: '重命名附件',
            hint: 'Enter 保存 · 同步全部引用',
            showSyncOption: false,
            defaultSync: true,
            trigger: anchorEl,
            onConfirm: async ({ name }) => {
                outcome = await renameAssetById({
                    assetId: asset.id,
                    currentName: asset.name,
                    kind: asset.kind || 'image',
                    mimeType: asset.type || '',
                    nextName: name,
                    syncReferences: true
                });
                return outcome;
            }
        });
        if (outcome && !outcome.unchanged) {
            toaster.show('附件已重命名', 'success', false, 1800);
        }
        return outcome;
    }

    window.dumbpadRenameAsset = (options) => renameAssetById(options);

    async function deleteAssetPermanently(assetId) {
        const confirmed = await confirmationManager.show({
            title: '删除附件',
            message: '删除后附件将无法恢复，正文中引用该附件的链接会失效。',
            confirmText: '删除',
            cancelText: '取消',
            confirmType: 'danger'
        });
        if (!confirmed) return;
        try {
            const assetApi = await ensureSettingsAssetApi();
            await assetApi.deleteAsset(assetId);
            selectedAssetIds.delete(String(assetId || ''));
            await refreshAssetsList(false);
            toaster.show('附件已删除', 'success', false, 1600);
        } catch (error) {
            toaster.show(error.message || '删除附件失败', 'error', false, 2600);
        }
    }

    async function deleteSelectedAssets() {
        const ids = [...selectedAssetIds];
        if (ids.length === 0) return;
        const confirmed = await confirmationManager.show({
            title: '批量删除附件',
            message: `将删除选中的 ${ids.length} 个附件，删除后无法恢复，正文中引用它们的链接会失效。`,
            confirmText: `删除 ${ids.length} 项`,
            cancelText: '取消',
            confirmType: 'danger'
        });
        if (!confirmed) return;
        if (settingsAssetsDeleteSelected) settingsAssetsDeleteSelected.disabled = true;
        try {
            const assetApi = await ensureSettingsAssetApi();
            const result = await assetApi.deleteAssets(ids);
            selectedAssetIds.clear();
            await refreshAssetsList(false);
            const deletedCount = result.deleted.length;
            const missingCount = result.missing.length;
            if (missingCount > 0) {
                toaster.show(`已删除 ${deletedCount} 项，${missingCount} 项未找到`, 'success', false, 2600);
            } else {
                toaster.show(`已删除 ${deletedCount} 个附件`, 'success', false, 1800);
            }
        } catch (error) {
            toaster.show(error.message || '批量删除失败', 'error', false, 2600);
            updateAssetSelectionUi();
        }
    }

    async function syncShareThemeToServer(themeValue = currentTheme, appearanceValue = settingsManager.getSettings()?.appearance) {
        const resolvedTheme = themeValue === 'dark' ? 'dark' : 'light';
        const appearance = appearanceValue && typeof appearanceValue === 'object' ? appearanceValue : {};
        try {
            await fetchWithPin('/api/share/theme', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ theme: resolvedTheme, appearance }),
            }, { silent: true });
        } catch (_err) {
            // Best-effort sync for external share views; never block local UI or share copy.
        }
    }

    async function copyCurrentNotepadLink() {
        try {
            await syncShareThemeToServer();
            const response = await fetchWithPin(`/api/share/${currentNotepadId}`);
            if (!response.ok) throw new Error('Failed to generate share link');
            const data = await response.json();
            await navigator.clipboard.writeText(data.shareUrl);
            toaster.show('分享链接已复制', 'success');
        } catch (err) {
            console.error(err);
            toaster.show('复制分享链接失败', 'error');
        }
    }

    function updateUrlWithNotepad(notepadName) {
        if (!notepadName) return;
        const url = new URL(window.location);
        url.searchParams.set('id', notepadName);
        window.history.pushState({ notepadName }, '', url.toString());
    }

    function isValidNotepadId(id) {
        return typeof id === 'string' && id.trim() !== '' && id !== 'undefined' && id !== 'null';
    }

    function findNotepadByIdOrName(notepadsList, value) {
        if (!isValidNotepadId(value) || !Array.isArray(notepadsList)) return null;
        const normalizedValue = value.toLowerCase();
        return notepadsList.find(n => (
            isValidNotepadId(n?.id) &&
            (n.id === value || String(n.name || '').toLowerCase() === normalizedValue)
        )) || null;
    }

    function getFallbackNotepadId(notepadsList) {
        if (!Array.isArray(notepadsList)) return 'default';
        return notepadsList.find(n => isValidNotepadId(n?.id))?.id || 'default';
    }

    function loadStartupCache() {
        const cache = noteSyncController.loadStartupCache();
        if (!cache) return null;
        return {
            ...cache,
            notepads: cache.notepads.filter(notepad => isValidNotepadId(notepad?.id))
        };
    }

    function saveStartupCache(patch = {}) {
        return noteSyncController.saveStartupCache(patch);
    }

    function cacheNotepads(noteHistory, selectedId = currentNotepadId, { deferPersist = false } = {}) {
        if (!Array.isArray(currentNotepads) || currentNotepads.length === 0) return;
        noteSyncController.cacheNotepads({
            currentNotepadId: selectedId,
            noteHistory: isValidNotepadId(noteHistory) ? noteHistory : selectedId,
            notepads: currentNotepads,
            deferPersist
        });
    }

    function cacheNote(notepadId, content, options = {}) {
        if (!isValidNotepadId(notepadId)) return;
        noteSyncController.cacheNote(notepadId, content, options, { notepads: currentNotepads });
    }

    function cacheDirtyNote(notepadId, content, options = {}) {
        if (!isValidNotepadId(notepadId)) return;
        noteSyncController.cacheDirtyNote(notepadId, content, {
            ...options,
            notepads: currentNotepads
        });
    }

    function cacheSyncedNote(notepadId, content, options = {}) {
        if (!isValidNotepadId(notepadId)) return;
        noteSyncController.cacheSyncedNote(notepadId, content, {
            ...options,
            notepads: currentNotepads
        });
    }

    function cacheConflictNote(notepadId, content, options = {}) {
        if (!isValidNotepadId(notepadId)) return;
        noteSyncController.cacheConflictNote(notepadId, content, {
            ...options,
            notepads: currentNotepads
        });
    }

    function renderNotepadLists(selectedId = currentNotepadId, noteHistory = selectedId) {
        renderSidebar(currentNotepads, selectedId, selectNotepad, deleteNotepadById, renameNotepadById, toggleNotepadPin, directorySearchQuery);
        coauthorManager?.renderOrgFilters(currentNotepads);
        renderRecentFiles(selectedId, currentNotepads, selectNotepad, deleteNotepadById, renameNotepadById, toggleNotepadPin);
        cacheNotepads(noteHistory, selectedId);
        if (settingsModal?.classList.contains('visible')) {
            renderSettingsActivityStats();
        }
    }

    function getCachedNote(notepadId) {
        if (!isValidNotepadId(notepadId)) return null;
        return noteSyncController.getCachedNote(notepadId);
    }

    function getDirtyCachedNotes() {
        return noteSyncController.getDirtyCachedNotes({
            currentNotepads,
            conflictIds: dirtyConflictNotepadIds
        }).filter(note => isValidNotepadId(note.id));
    }

    function renderCachedNotepad(notepadId, content, { updateLocation = true } = {}) {
        if (!findNotepadByIdOrName(currentNotepads, notepadId)) return false;
        currentNotepadId = notepadId;
        const nextContent = content || '';
        isApplyingRemoteUpdate = true;
        const alreadyRendered = renderedEditorNotepadId === notepadId
            && renderedEditorContent === nextContent
            && pendingEditorValue === nextContent;
        if (!alreadyRendered) editor.value = nextContent;
        renderedEditorNotepadId = notepadId;
        renderedEditorContent = nextContent;
        markEditorPerformanceContent(editorPerformanceSwitchToken);
        isApplyingRemoteUpdate = false;
        const cachedNote = loadStartupCache()?.notes?.[notepadId];
        const noteIsDirty = !!cachedNote?.dirty;
        hasUnsavedChanges = noteIsDirty;
        if (Number.isFinite(Number(cachedNote?.version))) {
            // The cached version belongs to the cached body only. Do not copy
            // it into currentNotepads: that list was refreshed from the server
            // and is the source of truth for the remote version check.
            if (notepadId === currentNotepadId) currentNoteVersion = Number(cachedNote.version);
        } else if (notepadId === currentNotepadId) {
            // Unknown cached version: clear instead of keeping the previous
            // notepad's version, which would poison baseVersion on early saves.
            currentNoteVersion = null;
        }
        setStartupSyncStatus('cached', noteIsDirty ? '本地未同步' : '本地快照');

        showEditingSurface();
        restoreEditorCaretForNotepad(notepadId);
        // While the rich editor is still loading, the boot textarea is the
        // visible surface — approximate the saved reading position on it too,
        // so a refresh/PWA cold start reopens at (near) the last scroll offset
        // instead of the top. The exact position is re-applied at handoff via
        // pendingCaretRestoreNotepadId above.
        if (!editorInstance && bootEditorActive && bootEditor) {
            const snapshot = loadCaretPositions()[notepadId];
            if (snapshot && Number(snapshot.scrollTop) > 0) {
                requestAnimationFrame(() => {
                    if (!editorInstance && bootEditorActive && bootEditor) {
                        bootEditor.scrollTop = Number(snapshot.scrollTop) || 0;
                    }
                });
            }
        }

        const currentNotepad = currentNotepads.find(note => note.id === notepadId);
        if (currentNotepad) trackRecentFile(currentNotepad);
        updateSidebarSelection(notepadId);
        renderRecentFiles(notepadId, currentNotepads, selectNotepad, deleteNotepadById, renameNotepadById, toggleNotepadPin);
        const name = getCurrentNotepadName();
        if (updateLocation) updateUrlWithNotepad(name);
        applyCurrentNotepadTitle();
        updateArticleMeta();
        return true;
    }

    async function fetchNoteData(notepadId, { silent = false } = {}) {
        let response = null;
        const earlyFetches = typeof window !== 'undefined' ? window.__dumbpadBootFetches : null;
        if (earlyFetches) earlyFetches.initialNoteConsumed = true;
        const earlyNote = earlyFetches?.initialNote;
        if (earlyNote) {
            delete earlyFetches.initialNote;
            if (earlyNote.id === notepadId) {
                const pre = await earlyNote.promise;
                if (pre && pre.status === 401) {
                    const redirect = encodeURIComponent(window.location.pathname + window.location.search + window.location.hash);
                    window.location.href = '/login?redirect=' + redirect;
                    throw new Error('HTTP 401');
                }
                if (pre && pre.ok) response = pre;
            } else {
                earlyNote.promise?.then?.(res => res?.body?.cancel?.().catch(() => {})).catch(() => {});
            }
        }
        if (!response) {
            response = await fetchWithPin('/api/notes/' + encodeURIComponent(notepadId), {
                cache: 'no-store'
            }, { silent });
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        confirmRemoteNoteVersion(notepadId, data?.version);
        return data;
    }

    async function fetchNotepadMeta(notepadId, { silent = false } = {}) {
        const response = await fetchWithPin('/api/notepads/' + encodeURIComponent(notepadId), {
            cache: 'no-store'
        }, { silent });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        confirmRemoteNoteVersion(notepadId, data?.version);
        return data;
    }

    function getRemoteNoteState(notepadId) {
        return remoteNoteStates.get(notepadId) || null;
    }

    function confirmRemoteNoteVersion(notepadId, version) {
        if (!isValidNotepadId(notepadId)) return false;
        const nextVersion = Number(version);
        if (!Number.isFinite(nextVersion) || nextVersion < 1) return false;
        const previous = getRemoteNoteState(notepadId);
        if (Number.isFinite(Number(previous?.version)) && Number(previous.version) > nextVersion) return false;
        remoteNoteStates.set(notepadId, {
            version: nextVersion,
            checkedAt: Date.now(),
            status: 'confirmed'
        });
        if (notepadId === currentNotepadId && settingsConflictSection && !settingsConflictSection.hidden) {
            updateSettingsConflictSection();
        }
        return true;
    }

    function markRemoteNoteChecking(notepadId) {
        const previous = getRemoteNoteState(notepadId);
        remoteNoteStates.set(notepadId, {
            ...(previous || {}),
            status: 'checking'
        });
        if (notepadId === currentNotepadId && settingsConflictSection && !settingsConflictSection.hidden) {
            updateSettingsConflictSection();
        }
    }

    function markRemoteNoteCheckFailed(notepadId) {
        const previous = getRemoteNoteState(notepadId);
        remoteNoteStates.set(notepadId, {
            ...(previous || {}),
            status: 'error'
        });
        if (notepadId === currentNotepadId && settingsConflictSection && !settingsConflictSection.hidden) {
            updateSettingsConflictSection();
        }
    }

    const reconcileStates = new Map();
    const RECONCILE_MIN_INTERVAL_MS = 10000;

    function reconcileCurrentNote(reason = 'manual', { force = false } = {}) {
        const notepadId = currentNotepadId;
        if (!isValidNotepadId(notepadId) || !navigator.onLine) return Promise.resolve(false);
        const state = reconcileStates.get(notepadId) || { promise: null, lastSuccessAt: 0 };
        reconcileStates.set(notepadId, state);
        if (state.promise) return state.promise;
        const knownRemoteVersion = Number(getRemoteNoteState(notepadId)?.version);
        const localVersion = Number(currentNoteVersion);
        const hasKnownRemoteUpdate = Number.isFinite(knownRemoteVersion)
            && (!Number.isFinite(localVersion) || knownRemoteVersion > localVersion);
        if (!force && !hasKnownRemoteUpdate && state.lastSuccessAt > 0
            && Date.now() - state.lastSuccessAt < RECONCILE_MIN_INTERVAL_MS) {
            return Promise.resolve(false);
        }

        markRemoteNoteChecking(notepadId);
        const runPromise = (async () => {
            try {
                const pendingLoad = noteLoadsInFlight.get(notepadId);
                if (pendingLoad) await pendingLoad;
                if (currentNotepadId !== notepadId) return false;

                const remote = await fetchNotepadMeta(notepadId, { silent: true });
                if (currentNotepadId !== notepadId) return false;

                const remoteVersion = Number(remote?.version);
                const listed = findNotepadByIdOrName(currentNotepads, notepadId);
                if (listed && Number.isFinite(remoteVersion)
                    && remoteVersion >= Number(listed.version || 0)) {
                    Object.assign(listed, remote);
                    updateArticleMeta();
                }

                const localVersion = Number(currentNoteVersion);
                if (!Number.isFinite(remoteVersion)
                    || !Number.isFinite(localVersion)
                    || remoteVersion > localVersion) {
                    setStartupSyncStatus('syncing', '检查远端更新');
                    const loaded = await loadNotes(notepadId, { forceRemote: true, silent: true });
                    if (!loaded) {
                        if (currentNotepadId === notepadId) markRemoteNoteCheckFailed(notepadId);
                        return false;
                    }
                } else {
                    const cached = getCachedNote(notepadId);
                    if (!cached?.dirty && !cached?.conflict && !dirtyConflictNotepadIds.has(notepadId)) {
                        setStartupSyncStatus('synced', '已同步');
                    }
                }
                return true;
            } catch (error) {
                markRemoteNoteCheckFailed(notepadId);
                console.warn(`[sync] current note reconcile failed reason=${reason}:`, error);
                return false;
            }
        })();
        let trackedPromise;
        trackedPromise = runPromise.then(result => {
            state.lastSuccessAt = result ? Date.now() : 0;
            if (state.promise === trackedPromise) state.promise = null;
            return result;
        });
        state.promise = trackedPromise;
        return trackedPromise;
    }

    let notePrefetchRun = 0;
    const STARTUP_NOTE_PREFETCH_LIMIT = 3;
    async function prefetchNotepadNotes(preferredIds = []) {
        const runId = ++notePrefetchRun;
        const cached = loadStartupCache()?.notes || {};
        const preferred = preferredIds.filter(Boolean);
        const ids = [
            ...preferred,
            ...currentNotepads.map(note => note.id).filter(Boolean)
        ].filter((id, index, list) => (
            id !== currentNotepadId &&
            list.indexOf(id) === index &&
            !cached[id]?.dirty &&
            !cached[id]
        )).slice(0, STARTUP_NOTE_PREFETCH_LIMIT);
        const concurrency = 2;
        let cursor = 0;
        const worker = async () => {
            while (cursor < ids.length && runId === notePrefetchRun) {
                const id = ids[cursor++];
                try {
                    const data = await fetchNoteData(id, { silent: true });
                    const existing = getCachedNote(id);
                    if (!existing?.dirty) {
                        cacheSyncedNote(id, data.content || '', { version: data.version });
                    }
                } catch (error) {
                    console.info('[sync] note prefetch skipped notepadId=%s reason=%s', id, error.message);
                }
            }
        };
        await Promise.all(Array.from({ length: concurrency }, () => worker()));
    }

    function hydrateStartupCache() {
        const cache = loadStartupCache();
        if (!cache || cache.notepads.length === 0) return false;

        currentNotepads = cache.notepads;
        renderSidebar(currentNotepads, currentNotepadId, selectNotepad, deleteNotepadById, renameNotepadById, toggleNotepadPin, directorySearchQuery);

        const selectedId = handleQueryParameterSelection(currentNotepads, cache.currentNotepadId || cache.noteHistory);
        const note = selectedId ? cache.notes?.[selectedId] : null;
        if (!selectedId || !note) return false;
        hasResolvedInitialNotepad = true;
        if (note.conflict) {
            dirtyConflictNotepadIds.add(selectedId);
        }
        const prehydratedDirty = Boolean(
            bootEditor &&
            bootEditor.dataset.prehydratedNotepadId === selectedId &&
            bootEditor.dataset.prehydratedDirty === '1'
        );
        const initialContent = prehydratedDirty ? bootEditor.value : (note.content || '');
        const rendered = renderCachedNotepad(selectedId, initialContent);
        if (note.conflict) {
            updateConflictIndicators();
            showNoteConflictToast('warning', 7000);
        }
        if (prehydratedDirty) {
            hasUnsavedChanges = true;
            editorRevision += 1;
            debouncedSave(initialContent);
        }
        return rendered;
    }

    function escapeHtml(value = '') {
        return String(value).replace(/[&<>"']/g, char => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;'
        })[char]);
    }

    function getCurrentNotepad() {
        return currentNotepads.find(p => p.id === currentNotepadId) || currentNotepads[0] || { id: 'default', name: 'Default Notepad' };
    }

    function getCurrentNotepadName() {
        return getCurrentNotepad().name || 'Untitled';
    }

    // Feed the article meta watermark from the current notepad entry.
    function updateArticleMeta() {
        const notepad = currentNotepads.find(n => n.id === currentNotepadId);
        articleMetaFooter.setMeta({
            createdAt: Number(notepad?.createdAt) || 0,
            updatedAt: Number(notepad?.updatedAt) || 0,
            editCount: notepad?.editCount,
            editCountStartedAt: notepad?.editCountStartedAt
        });
    }

    // The server stamps updatedAt on every save; mirror it locally so the
    // watermark stays honest between list reloads.
    function touchNotepadUpdatedAt(notepadId, updatedAt) {
        const notepad = currentNotepads.find(n => n.id === notepadId);
        if (notepad) notepad.updatedAt = Number(updatedAt) > 0 ? Number(updatedAt) : Date.now();
        updateArticleMeta();
    }

    function applyNoteEditStats(notepadId, data) {
        const notepad = currentNotepads.find(note => note.id === notepadId);
        if (!notepad || Number(data.version) < Number(notepad.version || 1)) return;
        if (!Number.isSafeInteger(data.editCount) || data.editCount < 0) return;
        notepad.editCount = data.editCount;
        notepad.editCountStartedAt = data.editCountStartedAt;
        if (Number(data.updatedAt) > 0) notepad.updatedAt = Number(data.updatedAt);
        updateArticleMeta();
        if (settingsModal?.classList.contains('visible')) {
            renderSettingsActivityStats();
        }
    }

    function setCurrentNoteVersion(notepadId, version) {
        const nextVersion = Number(version);
        if (!Number.isFinite(nextVersion)) return;
        if (notepadId === currentNotepadId) currentNoteVersion = nextVersion;
        const notepad = currentNotepads.find(n => n.id === notepadId);
        if (notepad) notepad.version = nextVersion;
    }

    function showNoteConflictToast(type = 'error', timeoutMs = 7000) {
        if (settingsModal?.classList.contains('visible')) {
            return null;
        }
        if (noteConflictToastEl?.parentNode) return noteConflictToastEl;
        noteConflictToastEl = toaster.show('检测到同步冲突：点此查看差异并解决', type, true, timeoutMs);
        if (noteConflictToastEl) {
            noteConflictToastEl.style.cursor = 'pointer';
            noteConflictToastEl.addEventListener('click', () => {
                hideNoteConflictToast();
                openSettingsModal({ focusSyncPanel: true });
            }, { once: true });
        }
        return noteConflictToastEl;
    }

    function hideNoteConflictToast() {
        if (!noteConflictToastEl) return;
        toaster.hide(noteConflictToastEl);
        noteConflictToastEl = null;
    }

    function formatCacheTime(timestamp) {
        const value = Number(timestamp);
        if (!Number.isFinite(value) || value <= 0) return '-';
        try {
            return new Intl.DateTimeFormat('zh-CN', {
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit'
            }).format(new Date(value));
        } catch {
            return new Date(value).toLocaleString();
        }
    }

    function handleQueryParameterSelection(notepadsList, defaultId) {
        if (!Array.isArray(notepadsList) || notepadsList.length === 0) return null;

        if (!isInitialLoad && hasResolvedInitialNotepad) {
            return findNotepadByIdOrName(notepadsList, currentNotepadId)?.id
                || findNotepadByIdOrName(notepadsList, defaultId)?.id
                || getFallbackNotepadId(notepadsList);
        }

        const id = new URLSearchParams(window.location.search).get('id');
        if (isValidNotepadId(id)) {
            const found = findNotepadByIdOrName(notepadsList, id);
            if (found) return found.id;
            toaster.show(`Notepad '${id}' not found`, 'error');
        }

        const cachedCurrent = findNotepadByIdOrName(notepadsList, loadStartupCache()?.currentNotepadId);
        if (cachedCurrent) return cachedCurrent.id;

        return getStartupNotepadId(notepadsList) || getFallbackNotepadId(notepadsList);
    }

    async function loadNotepads({ loadCurrentNote = true, silent = false } = {}) {
        try {
            if (!navigator.onLine) {
                setStartupSyncStatus('error', '服务器不可用，本地可读');
                return;
            }
            setStartupSyncStatus('syncing', '同步中');
            let response = null;
            const earlyNotepads = window.__dumbpadBootFetches?.notepads;
            if (earlyNotepads) {
                delete window.__dumbpadBootFetches.notepads;
                const pre = await earlyNotepads;
                if (pre && pre.status === 401) {
                    const redirect = encodeURIComponent(window.location.pathname + window.location.search + window.location.hash);
                    window.location.href = '/login?redirect=' + redirect;
                    return;
                }
                if (pre && pre.ok) response = pre;
            }
            if (!response) {
                response = await fetchWithPin('/api/notepads', { cache: 'no-store' }, { silent });
            }
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            const serverNotepads = Array.isArray(data.notepads_list) ? data.notepads_list : [];
            const serverIds = new Set(serverNotepads.map(notepad => notepad.id));
            const pendingCreations = [];
            for (const pendingId of notepadCreationsInFlight.keys()) {
                if (!serverIds.has(pendingId)) {
                    const localEntry = currentNotepads.find(notepad => notepad.id === pendingId);
                    if (localEntry) pendingCreations.push(localEntry);
                }
            }
            currentNotepads = [...pendingCreations, ...serverNotepads];
            const listConfirmedAt = Date.now();
            currentNotepads.forEach(notepad => {
                if (confirmRemoteNoteVersion(notepad.id, notepad.version)) {
                    const st = reconcileStates.get(notepad.id) || { promise: null, lastSuccessAt: 0 };
                    st.lastSuccessAt = listConfirmedAt;
                    reconcileStates.set(notepad.id, st);
                }
            });
            renderSidebar(currentNotepads, currentNotepadId, selectNotepad, deleteNotepadById, renameNotepadById, toggleNotepadPin, directorySearchQuery);
            coauthorManager?.renderOrgFilters(currentNotepads);
            updateArticleMeta();
            
            currentNotepadId = handleQueryParameterSelection(currentNotepads, data['note_history']);
            if (isValidNotepadId(currentNotepadId)) hasResolvedInitialNotepad = true;
            cacheNotepads(data['note_history']);
            if (loadCurrentNote) {
                if (findNotepadByIdOrName(currentNotepads, currentNotepadId)) await selectNotepad(currentNotepadId, '', null, { preserveWorkspace: true });
                else currentNotepadId = await selectNextNotepad(false, { preserveWorkspace: true });
            } else if (findNotepadByIdOrName(currentNotepads, currentNotepadId)) {
                updateSidebarSelection(currentNotepadId);
                renderRecentFiles(currentNotepadId, currentNotepads, selectNotepad, deleteNotepadById, renameNotepadById, toggleNotepadPin);
            }
            if (typeof updateConflictIndicators === 'function') updateConflictIndicators();
        } catch (err) {
            console.warn('Error loading notepads:', err);
            setStartupSyncStatus('error', '服务器不可用，本地可读');
        }
    }

    const dirtyConflictNotepadIds = new Set();
    async function loadNotes(notepadId, {
        deferRemote = false,
        forceRemote = false,
        silent = false
    } = {}) {
        if (!findNotepadByIdOrName(currentNotepads, notepadId)) return;
        const cachedBeforeFetch = getCachedNote(notepadId);
        const renderedFromCache = Boolean(cachedBeforeFetch);
        if (renderedFromCache) {
            // Show cached content instantly (through the boot editor when the rich
            // editor isn't ready yet) instead of blocking on the editor engine.
            renderCachedNotepad(notepadId, cachedBeforeFetch.content || '', { updateLocation: false });
        }
        const pendingLoad = noteLoadsInFlight.get(notepadId);
        if (pendingLoad) {
            if (renderedFromCache && deferRemote) return true;
            return pendingLoad;
        }

        const refreshFromServer = async () => {
            try {
                if (!navigator.onLine) {
                    setStartupSyncStatus('error', '服务器不可用，本地可读');
                    return false;
                }
                if (currentNotepadId !== notepadId) return false;

                // Version-match short-circuit: the notepad list (freshly
                // fetched in loadNotepads) already carries each note's
                // version. When the local snapshot matches it and holds no
                // dirty/conflict state, the content is provably identical —
                // skip the S3 GET and the second full setValue parse. Fail
                // open on any unknown version. Later remote saves still
                // arrive live via the notes_update WS handler.
                const freshCached = getCachedNote(notepadId);
                const listed = findNotepadByIdOrName(currentNotepads, notepadId);
                const listedVersion = Number(listed?.version);
                const freshCachedVersion = Number(freshCached?.version);
                const knownRemoteVersion = Number(getRemoteNoteState(notepadId)?.version);
                if (!forceRemote && freshCached && !freshCached.dirty && !freshCached.conflict
                    && !dirtyConflictNotepadIds.has(notepadId)
                    && Number.isFinite(listedVersion) && Number.isFinite(freshCachedVersion)
                    && !(Number.isFinite(knownRemoteVersion) && knownRemoteVersion > freshCachedVersion)
                    && listedVersion === freshCachedVersion) {
                    const earlyFetches = typeof window !== 'undefined' ? window.__dumbpadBootFetches : null;
                    if (earlyFetches) {
                        earlyFetches.initialNoteConsumed = true;
                        if (earlyFetches.initialNote) {
                            const unusedNote = earlyFetches.initialNote;
                            delete earlyFetches.initialNote;
                            unusedNote.promise?.then?.(res => res?.body?.cancel?.().catch(() => {})).catch(() => {});
                        }
                    }
                    await ensureEditor();
                    setStartupSyncStatus('synced', '已同步');
                    return true;
                }
                const [data] = await Promise.all([
                    fetchNoteData(notepadId, { silent }),
                    ensureEditor(),
                ]);
                if (currentNotepadId !== notepadId) return false;
                applyNoteEditStats(notepadId, data);

                const cachedNote = getCachedNote(notepadId);
                if (cachedNote?.dirty && currentNotepadId === notepadId) {
                    currentNoteVersion = Number.isFinite(Number(cachedNote.version))
                        ? Number(cachedNote.version)
                        : null;
                    if (Number(data.version) > Number(cachedNote.version || 0)) {
                        if ((data.content || '') === (cachedNote.content || '')) {
                            dirtyConflictNotepadIds.delete(notepadId);
                            cacheSyncedNote(notepadId, cachedNote.content || '', { version: data.version });
                            setCurrentNoteVersion(notepadId, data.version);
                            hasUnsavedChanges = false;
                            hideNoteConflictToast();
                            setStartupSyncStatus('synced', '已同步');
                            return true;
                        }
                        if (typeof cachedNote.baseContent === 'string' && (data.content || '') === cachedNote.baseContent) {
                            dirtyConflictNotepadIds.delete(notepadId);
                            cacheDirtyNote(notepadId, cachedNote.content || '', {
                                version: data.version,
                                baseContent: cachedNote.baseContent
                            });
                            setCurrentNoteVersion(notepadId, data.version);
                            hideNoteConflictToast();
                            setStartupSyncStatus('cached', '本地未同步');
                            return true;
                        }
                        if (typeof noteSyncController !== 'undefined'
                            && typeof noteSyncController?.mergeContents === 'function'
                            && typeof cachedNote.baseContent === 'string') {
                            const remoteText = data.content || '';
                            const localText = cachedNote.content || '';
                            const merge = noteSyncController.mergeContents({
                                base: cachedNote.baseContent,
                                local: localText,
                                remote: remoteText
                            });
                            if (merge.ok) {
                                setCurrentNoteVersion(notepadId, data.version);
                                dirtyConflictNotepadIds.delete(notepadId);
                                hideNoteConflictToast();
                                if (merge.content === remoteText) {
                                    isApplyingRemoteUpdate = true;
                                    editor.applyRemoteValue(merge.content);
                                    isApplyingRemoteUpdate = false;
                                    hasUnsavedChanges = false;
                                    cacheSyncedNote(notepadId, merge.content, { version: data.version });
                                    setStartupSyncStatus('synced', '已同步');
                                    debouncedUpdateToC();
                                    return true;
                                }
                                if (merge.content !== localText && typeof editor.applyRemoteValue === 'function') {
                                    isApplyingRemoteUpdate = true;
                                    editor.applyRemoteValue(merge.content);
                                    isApplyingRemoteUpdate = false;
                                    debouncedUpdateToC();
                                }
                                hasUnsavedChanges = true;
                                cacheDirtyNote(notepadId, merge.content, {
                                    version: data.version,
                                    baseContent: remoteText
                                });
                                setStartupSyncStatus('syncing', '已自动合并，正在同步');
                                if (typeof saveNotes === 'function') {
                                    editorRevision += 1;
                                    const mergedRevision = editorRevision;
                                    setTimeout(() => {
                                        saveNotes(merge.content, true, false, 0, notepadId, mergedRevision);
                                    }, 0);
                                }
                                return true;
                            }
                        }
                        cacheConflictNote(notepadId, cachedNote.content || '', {
                            localVersion: cachedNote.version,
                            remoteVersion: data.version,
                            remoteContent: data.content || '',
                            conflictReason: typeof cachedNote.baseContent === 'string' ? 'overlap' : 'missing_base'
                        });
                        dirtyConflictNotepadIds.add(notepadId);
                        setStartupSyncStatus('error', '有远端更新，本地已保留');
                        if (typeof showNoteConflictToast === 'function') showNoteConflictToast('error', 7000);
                        if (typeof updateConflictIndicators === 'function') updateConflictIndicators();
                        return true;
                    }
                    dirtyConflictNotepadIds.delete(notepadId);
                    cacheDirtyNote(notepadId, cachedNote.content || '', { version: cachedNote.version });
                    setStartupSyncStatus('cached', '本地未同步');
                    if (typeof updateConflictIndicators === 'function') updateConflictIndicators();
                    return true;
                }

                const nextContent = data.content || '';
                const sameRenderedNote = renderedEditorNotepadId === notepadId;
                const alreadyRendered = sameRenderedNote
                    && renderedEditorContent === nextContent
                    && pendingEditorValue === nextContent;
                if (!alreadyRendered) {
                    if (sameRenderedNote && typeof editor.applyRemoteValue === 'function') {
                        isApplyingRemoteUpdate = true;
                        editor.applyRemoteValue(nextContent);
                        isApplyingRemoteUpdate = false;
                    } else {
                        editor.value = nextContent;
                    }
                    renderedEditorNotepadId = notepadId;
                    renderedEditorContent = nextContent;
                    // 远端内容真正写入编辑器：若有未完成的搜索跳转（或刚
                    // 成功但高亮被这次写入抹掉），在窗口内重放一次。
                    replaySearchJumpAfterContentWrite();
                    // 目录的标题条目来自 markdown 索引（不受影响），但片段
                    // 子条目扫描的是 DOM——「缓存先渲染、远端刷新随后改写」
                    // 流程里 updateToC 先于这次写入执行，收集到的是旧/空
                    // DOM，片段条目会丢失。写入后补一次重建（防抖）。
                    debouncedUpdateToC();
                }
                if (currentNotepadId !== notepadId) return false;
                const editorHasLiveFocus = Boolean(
                    editorInstance?.editorHasFocus?.()
                    || (editorInstance?.sourceMode && document.activeElement === editorInstance?.getSourceTextarea?.())
                    || (bootEditorActive && typeof bootEditor !== 'undefined' && bootEditor && document.activeElement === bootEditor)
                );
                if (!editorHasLiveFocus && !(sameRenderedNote && forceRemote)) {
                    restoreEditorCaretForNotepad(notepadId);
                }
                markEditorPerformanceContent(editorPerformanceSwitchToken);
                hasUnsavedChanges = false;
                dirtyConflictNotepadIds.delete(notepadId);
                setCurrentNoteVersion(notepadId, data.version);
                cacheSyncedNote(notepadId, data.content || '', { version: data.version });
                setStartupSyncStatus('synced', '已同步');
                if (typeof updateConflictIndicators === 'function') updateConflictIndicators();
                const freshReconcileState = reconcileStates.get(notepadId) || { promise: null, lastSuccessAt: 0 };
                freshReconcileState.lastSuccessAt = Date.now();
                reconcileStates.set(notepadId, freshReconcileState);
                if (editorInstance && !editorInstance.sourceMode && notepadId === currentNotepadId && typeof scheduleIdleTask === 'function') {
                    scheduleIdleTask(() => {
                        if (currentNotepadId === notepadId && typeof persistCurrentRenderedSnapshot === 'function') {
                            persistCurrentRenderedSnapshot();
                        }
                    });
                }

                if (!renderedFromCache) {
                    const currentNotepad = currentNotepads.find(n => n.id === notepadId);
                    if (currentNotepad) trackRecentFile(currentNotepad);
                    updateSidebarSelection(notepadId);
                    renderRecentFiles(notepadId, currentNotepads, selectNotepad, deleteNotepadById, renameNotepadById, toggleNotepadPin);
                }
                return true;
            } catch (err) {
                console.warn('Error loading notes:', err);
                setStartupSyncStatus('error', '服务器不可用，本地可读');
                return false;
            } finally {
                updateArticleMeta();
            }
        };

        const loadPromise = refreshFromServer();
        const trackedLoad = loadPromise.finally(() => {
            if (noteLoadsInFlight.get(notepadId) === trackedLoad) noteLoadsInFlight.delete(notepadId);
        });
        noteLoadsInFlight.set(notepadId, trackedLoad);
        if (renderedFromCache && deferRemote) {
            void trackedLoad;
            return true;
        }
        return trackedLoad;
    }

    let tocUpdateTimeout;
    let tocDirtyWhileHidden = false;
    function isArticleTocVisible() {
        const side = document.getElementById('sidebar-right');
        if (!side) return false;
        const isDrawerTier = window.matchMedia?.('(max-width: 980px)')?.matches;
        if (isDrawerTier) return side.classList.contains('visible');
        return side.style.display !== 'none' && !side.classList.contains('is-desktop-collapsed');
    }
    function debouncedUpdateToC() {
        clearTimeout(tocUpdateTimeout);
        tocUpdateTimeout = setTimeout(() => {
            if (!isArticleTocVisible()) {
                tocDirtyWhileHidden = true;
                return;
            }
            updateToC();
        }, 500);
    }

    // 每个标题区段默认列出的子条目预算：片段（划线/高亮/批注）3 条、顶层列表
    // 条目 5 条——批注密集或清单密集的长文不至于把标题层级淹没（标题本体仍
    // 全量列出，面板自身可滚动）。
    const TOC_MARKS_PER_SECTION = 3;
    const TOC_LISTS_PER_SECTION = 5;
    // 按文档序流过、各 kind 独立预算：标记超出折叠为「+N」行；列表**要么全显
    // 要么收拢**——超出预算时整组折成一行「•N 条列表项」摘要（13 步的清单只露
    // 前 5 条既没意义、又让每节 6 行的目录在 SOP 文章里重新变臃肿；摘要行让
    // 每节只占 1 行，点击整组展开）。摘要行与「+N」行同走 data-mark-group 展开。
    const splitTocSectionEntries = (entries, expanded) => {
        const listCount = entries.reduce((n, e) => (e.kind === 'list' ? n + 1 : n), 0);
        const listsAsSummary = !expanded && listCount > TOC_LISTS_PER_SECTION;
        const shown = [];
        let hiddenMarks = 0;
        let markQuota = TOC_MARKS_PER_SECTION;
        let summaryEmitted = false;
        for (const entry of entries) {
            if (entry.kind === 'list') {
                if (listsAsSummary) {
                    if (!summaryEmitted) {
                        summaryEmitted = true;
                        shown.push({ summary: true, count: listCount });
                    }
                    continue;
                }
                shown.push(entry);
                continue;
            }
            if (expanded || markQuota > 0) {
                markQuota -= 1;
                shown.push(entry);
            } else {
                hiddenMarks += 1;
            }
        }
        return { shown, hiddenMarks, listsHiddenAsSummary: listsAsSummary };
    };
    const tocExpandedMarkGroups = new Set();
    let tocRenderedForNotepadId = null;
    // 「+N / N 条列表项」展开后，在展开内容以外点击（编辑器正文、页面任意处、
    // 其他标题行）自动收起：document 捕获阶段守门，只在有展开组时动作。点在
    // 子条目行上（.mark-entry——划线/高亮/批注片段、列表条目、展开/摘要/收起行）
    // 例外：这些行是展开组的内容与操作入口，点击是「选中/跳转」，收掉刚展开的
    // 组会打断浏览；标题行与目录外任意点击才收起。监听在捕获阶段执行，行内
    // onclick 的跳转闭包不受影响；重渲染延迟到本事件循环之外（同步 innerHTML
    // 重建会把被点行从 DOM 摘下来）。
    document.addEventListener('click', (event) => {
        if (!tocExpandedMarkGroups.size) return;
        const clicked = event.target instanceof Element ? event.target : null;
        if (clicked?.closest(`#article-toc-list .mark-entry`)) return;
        tocExpandedMarkGroups.clear();
        setTimeout(() => updateToC(), 0);
    }, true);

    // In-article TOC (文章内目录): rendered into the right sidebar column on
    // desktop and into the same element when it slides in as a mobile drawer.
    // Works in both edit and reading mode; the active heading follows scroll.
    function updateToC({ revealActive = false, revealMode = 'nearest' } = {}) {
        tocDirtyWhileHidden = false;
        const tocList = document.getElementById('article-toc-list');
        if (!tocList) return;
        setupTocScrollSync();
        if (!currentNotepadId) {
            tocList.innerHTML = '<div class="article-toc-empty">打开文章后显示目录</div>';
            tocMarkRefs = [];
            lastActiveTocKey = null;
            updateTocReadingProgress(false);
            updateActiveTocItem();
            readingProgressController?.scheduleSync();
            return;
        }
        if (!editorInstance) {
            readingProgressController?.scheduleSync();
            return;
        }

        const toc = editorInstance.generateToC(pendingEditorValue || undefined);
        if (toc.length === 0) {
            tocList.innerHTML = '<div class="article-toc-empty">本文暂无标题目录</div>';
            tocMarkRefs = [];
            lastGeneratedToc = [];
            lastActiveTocKey = null;
            updateTocReadingProgress(false);
            readingProgressController?.scheduleSync();
            return;
        }

        editorInstance.syncRenderedHeadingIds(toc);
        lastGeneratedToc = toc;
        const switchedArticle = tocRenderedForNotepadId !== currentNotepadId;
        if (switchedArticle) {
            tocExpandedMarkGroups.clear();
            tocRenderedForNotepadId = currentNotepadId;
            lastActiveTocKey = null;
        }
        const prevTocScrollTop = switchedArticle ? 0 : tocList.scrollTop;

        // 目录补充：把各标题区段内的划线/高亮/批注片段与顶层列表条目列成
        // 子条目（文档序混排），点击直接跳到那个片段/条目（加粗不进目录；
        // 嵌套子列表与引用块/表格里的列表不进——见 collectTocSectionEntries）。
        // 列表条目复用 mark-entry 类与 data-mark-ref 引用数组：点击跳转、移动端
        // 关抽屉、滚动跟随（resolveTarget）、「+/−」行不参与跟随，全部走现有管线。
        const sectionGroups = collectTocSectionEntries(toc);
        let markHtml = '';
        const markRefs = [];
        toc.forEach(item => {
            const entries = sectionGroups.get(item.id) || [];
            markHtml += `
            <div class="toc-item h${item.level}" data-index="${item.line}" data-heading-id="${escapeHtml(item.id)}">
                <span class="toc-level-badge" aria-hidden="true">H${item.level}</span>
                <span class="toc-item-text">${escapeHtml(item.text)}</span>
            </div>`;
            const expanded = tocExpandedMarkGroups.has(item.id);
            const collapsed = splitTocSectionEntries(entries, false);
            const shown = expanded ? entries : collapsed.shown;
            // 本节含列表条目时文案从「标记」泛化为「条目」（纯标记节保持原话术）。
            const entriesLabel = entries.some(entry => entry.kind === 'list') ? '条目' : '标记';
            shown.forEach(entry => {
                if (entry.summary) {
                    markHtml += `
                    <div class="toc-item mark-entry list-entry list-summary" data-mark-group="${escapeHtml(item.id)}" title="展开本节 ${entry.count} 条列表项">
                        <span class="toc-level-badge mark-badge" aria-hidden="true">≡</span>
                        <span class="toc-item-text">${entry.count} 条列表项</span>
                    </div>`;
                    return;
                }
                const refIndex = markRefs.push(entry.el) - 1;
                const entryClasses = entry.kind === 'list'
                    ? `list-entry type-${entry.listType}`
                    : `type-${entry.type}`;
                markHtml += `
                <div class="toc-item mark-entry ${entryClasses}" data-mark-ref="${refIndex}" title="${entry.typeLabel}">
                    <span class="toc-level-badge mark-badge" aria-hidden="true">${entry.badge}</span>
                    <span class="toc-item-text">${escapeHtml(entry.snippet)}</span>
                </div>`;
            });
            if (!expanded && collapsed.hiddenMarks > 0) {
                markHtml += `
                <div class="toc-item mark-entry mark-more" data-mark-group="${escapeHtml(item.id)}" title="展开本节全部${entriesLabel}">
                    <span class="toc-level-badge mark-badge" aria-hidden="true">+${collapsed.hiddenMarks}</span>
                    <span class="toc-item-text">展开全部${entriesLabel}</span>
                </div>`;
            } else if (expanded && (collapsed.hiddenMarks > 0 || collapsed.listsHiddenAsSummary)) {
                markHtml += `
                <div class="toc-item mark-entry mark-more" data-mark-collapse="${escapeHtml(item.id)}" title="收起本节${entriesLabel}">
                    <span class="toc-level-badge mark-badge" aria-hidden="true">−</span>
                    <span class="toc-item-text">收起${entriesLabel}</span>
                </div>`;
            }
        });
        tocList.innerHTML = markHtml;
        tocList.scrollTop = prevTocScrollTop;
        tocMarkRefs = markRefs;
        coauthorManager?.decorateTocList(tocList);
        coauthorManager?.syncEditorDecorations();
        updateTocReadingProgress(true);
        readingProgressController?.scheduleSync();

        tocList.querySelectorAll('.mark-entry').forEach(el => {
            el.onclick = () => {
                if (el.dataset.markGroup !== undefined) {
                    tocExpandedMarkGroups.add(el.dataset.markGroup);
                    updateToC();
                    return;
                }
                if (el.dataset.markCollapse !== undefined) {
                    tocExpandedMarkGroups.delete(el.dataset.markCollapse);
                    updateToC();
                    return;
                }
                const target = markRefs[Number(el.dataset.markRef)];
                if (!target || !target.isConnected) return;
                flashTocEntry(el);
                editorInstance.scrollRenderedElementIntoView(target, { flash: true });
                if (window.matchMedia('(max-width: 980px)').matches) {
                    setArticleTocDrawerVisible(false);
                }
            };
        });

        tocList.querySelectorAll('.toc-item:not(.mark-entry)').forEach(el => {
            el.onclick = () => {
                const index = parseInt(el.dataset.index);
                flashTocEntry(el);
                if (!editor.isReadingMode) {
                    focusEditorHeading(el.dataset.headingId || '', index);
                } else {
                    const headingId = el.dataset.headingId || '';
                    if (!editorInstance.scrollToHeadingId(headingId, { flash: true })) {
                        editorInstance.scrollToLine(index, undefined, { flash: true });
                    }
                }
                if (window.matchMedia('(max-width: 980px)').matches) {
                    setArticleTocDrawerVisible(false);
                }
            };
        });
        updateActiveTocItem({
            revealActive: switchedArticle || revealActive,
            revealMode: switchedArticle ? 'center' : revealMode,
        });
    }

    // 收集各标题区段内的高亮/划线/批注片段与顶层列表条目：实现在
    // managers/heading-index.js 的 collectTocSectionEntries（纯 DOM 扫描，可单测）。
    // 加粗不进目录（用户要求）。

    // Edit-mode TOC jump: desktop places caret before focus (preventScroll) so
    // viewport never snaps back to old caret; mobile keeps caret released so
    // tapping TOC never pulls open the soft keyboard or delays scrolling.
    function focusEditorHeading(headingId, lineIndex) {
        const isMobile = window.matchMedia('(max-width: 980px)').matches;
        const scrollToHeading = () => {
            if (!editorInstance.scrollToHeadingId(headingId || '', { flash: true })) {
                editorInstance.scrollToLine(lineIndex, undefined, { flash: true });
            }
        };
        if (isMobile) {
            const active = document.activeElement;
            const editorRoot = document.getElementById('hybrid-editor');
            if (active && editorRoot?.contains(active)) {
                active.blur?.();
            }
            scrollToHeading();
            return;
        }
        const root = document.querySelector('#hybrid-editor .vditor-wysiwyg .vditor-reset');
        let heading = headingId && root ? root.querySelector(`#${CSS.escape(headingId)}`) : null;
        if (!heading && root) {
            const tocIndex = lastGeneratedToc.findIndex(item => item.id === headingId);
            const headingEls = Array.from(root.querySelectorAll('h1, h2, h3, h4, h5, h6'));
            heading = tocIndex >= 0 ? headingEls[tocIndex] : null;
        }
        if (heading) {
            try {
                const range = document.createRange();
                range.setStart(heading, 0);
                range.collapse(true);
                const selection = window.getSelection();
                selection?.removeAllRanges();
                selection?.addRange(range);
            } catch (_error) {
                // Caret placement is best-effort; scrolling still applies.
            }
        }
        editorInstance.focus({ preventScroll: true });
        // 目录跳转不走搜索命中管线：旧实现把标题文字当关键词传给
        // scrollToLine → jumpToKeyword，高亮会落在该词在全文第一次出现的
        // 位置（常常不是被点击的标题），还会闪 4 秒搜索式黄块。这里只做
        // 定位 + 落点闪光（JumpTargetHighlight，PM Decoration）。
        scrollToHeading();
    }

    // 目录条目点击跳转后的文字闪光：行底色与数字徽标已有高亮，正文文字补一个
    // 与编辑器落点闪光（article-jump-flash）同节奏的颜色脉冲（样式见 styles.css
    // 的 toc-entry-text-flash）。只改类名，不动布局；updateToC 重渲染即清。
    function flashTocEntry(entry) {
        if (!entry?.isConnected) return;
        entry.classList.remove('jump-flash');
        // 同一条目连点时强制重启动画：reflow 后再挂类。
        void entry.offsetWidth;
        entry.classList.add('jump-flash');
        clearTimeout(entry._tocFlashTimer);
        entry._tocFlashTimer = setTimeout(() => entry.classList.remove('jump-flash'), 2000);
    }

    function updateTocReadingProgress(hasHeadings = lastGeneratedToc.length > 0) {
        const progressEl = document.getElementById('article-toc-progress');
        if (!progressEl) return;
        if (!currentNotepadId || !hasHeadings) {
            progressEl.hidden = true;
            if (progressEl.textContent) progressEl.textContent = '';
            return;
        }
        const scroller = document.querySelector('#hybrid-editor .vditor-wysiwyg');
        const isPageScroll = isMobilePageScrollViewport()
            || !scroller
            || scroller.scrollHeight <= scroller.clientHeight + 4;
        const pct = isPageScroll
            ? computeReadingProgress({
                scrollTop: window.scrollY || document.documentElement.scrollTop || 0,
                scrollHeight: document.documentElement.scrollHeight,
                clientHeight: window.innerHeight
            })
            : computeReadingProgress({
                scrollTop: scroller.scrollTop,
                scrollHeight: scroller.scrollHeight,
                clientHeight: scroller.clientHeight
            });
        if (pct === null) {
            progressEl.hidden = true;
            if (progressEl.textContent) progressEl.textContent = '';
            return;
        }
        const label = `${pct}%`;
        progressEl.hidden = false;
        if (progressEl.textContent !== label) progressEl.textContent = label;
    }

    // Highlight the sidebar TOC entry for the heading currently near the top
    // of the editor viewport. Bound once to the editor scroll container.
    let tocScrollSyncBound = false;
    let lastGeneratedToc = [];
    // 当前目录渲染持有的子条目目标元素（与 .mark-entry 的 data-mark-ref 对应；
    // 划线/高亮/批注片段与顶层列表条目共用），供滚动高亮把它们也纳入
    // "我正在哪里"的判定。
    let tocMarkRefs = [];
    let lastActiveTocKey = null;
    let lastTocRevealWasVisible = false;
    const getTocItemKey = (item) => {
        if (!item) return null;
        if (item.dataset.headingId !== undefined) return `h:${item.dataset.headingId}`;
        if (item.dataset.markRef !== undefined) return `m:${item.dataset.markRef}`;
        return item.textContent || null;
    };
    function setupTocScrollSync() {
        if (tocScrollSyncBound) return;
        const scroller = document.querySelector('#hybrid-editor .vditor-wysiwyg');
        if (!scroller) return;
        tocScrollSyncBound = true;
        let frame = 0;
        const schedule = () => {
            if (frame) return;
            frame = requestAnimationFrame(() => {
                frame = 0;
                updateActiveTocItem();
                updateTocReadingProgress(lastGeneratedToc.length > 0);
            });
        };
        // 桌面端编辑器容器内滚动；≤767px（ios-theme）是整页滚动，.vditor-wysiwyg
        // 自己不滚，scroll 事件不会触发——window scroll 兜住移动端的高亮跟随
        //（桌面内部滚动不冒泡到 window，监听器空转，无副作用）。
        scroller.addEventListener('scroll', schedule, { passive: true });
        window.addEventListener('scroll', schedule, { passive: true });
        window.addEventListener('resize', schedule, { passive: true });
    }

    function updateActiveTocItem({ revealActive = false, revealMode = 'nearest' } = {}) {
        const tocList = document.getElementById('article-toc-list');
        const scroller = document.querySelector('#hybrid-editor .vditor-wysiwyg');
        const root = scroller?.querySelector('.vditor-reset');
        if (!tocList || !root) return;
        const items = Array.from(tocList.querySelectorAll('.toc-item'));
        if (items.length === 0) return;
        const headingItems = items.filter(item => item.dataset.headingId !== undefined);

        // Vditor's setValue pipeline rebuilds heading nodes and drops the
        // synced anchor ids; re-apply them from the last generated TOC and
        // fall back to positional matching (rendered headings and TOC entries
        // derive from the same ATX sequence) so scroll tracking survives.
        const allHeadingTargetsCached = headingItems.length > 0
            && headingItems.every(item => item.__tocTarget && item.__tocTarget.isConnected);
        let headingEls = null;
        if (!allHeadingTargetsCached) {
            if (headingItems.some(item => !root.querySelector(`#${CSS.escape(item.dataset.headingId)}`))) {
                editorInstance?.syncRenderedHeadingIds(lastGeneratedToc);
            }
            headingEls = Array.from(root.querySelectorAll('h1, h2, h3, h4, h5, h6'));
        }

        const isPageScroll = isMobilePageScrollViewport()
            || scroller.scrollHeight <= scroller.clientHeight + 4;
        const scrollerRect = scroller.getBoundingClientRect();
        // 探针线与跳转落点（scrollRenderedElementIntoView 的 18% 锚点）一致：
        // 移动端整页滚动时必须读 window 视口，不能用随文档滚走的 .vditor-wysiwyg。
        const probeLine = computeTocProbeLine({
            isPageScroll,
            scrollerTop: scrollerRect.top,
            scrollerHeight: scrollerRect.height,
            viewportHeight: window.innerHeight || document.documentElement?.clientHeight || 0,
        });
        let headingOrdinal = 0;
        const resolveTarget = (item) => {
            if (item.dataset.markRef !== undefined) {
                const target = tocMarkRefs[Number(item.dataset.markRef)];
                return target && target.isConnected ? target : null;
            }
            if (item.dataset.markGroup !== undefined || item.dataset.markCollapse !== undefined) {
                // 「+N 展开 / 收起」条目没有正文落点，不参与"我正在哪里"判定。
                return null;
            }
            // 缓存标题元素（目录重建或 PM 重绘后断连重查）：滚动高亮每帧
            // 都跑，避免对每个条目重复 querySelector。
            let heading = item.__tocTarget;
            if (!heading || !heading.isConnected) {
                heading = root.querySelector(`#${CSS.escape(item.dataset.headingId)}`)
                    || (headingEls && headingEls[headingOrdinal])
                    || null;
                item.__tocTarget = heading;
            }
            headingOrdinal += 1;
            return heading;
        };

        // 条目按 DOM 顺序即文档顺序；高亮 = 探针线之上最近的条目。
        // 片段子条目解析失败（目标已断开）时跳过，回退到标题粒度。
        let activeItem = headingItems[0] || null;
        for (const item of items) {
            const target = resolveTarget(item);
            if (!target) continue;
            if (target.getBoundingClientRect().top <= probeLine) {
                activeItem = item;
            } else if (item.dataset.headingId !== undefined) {
                break;
            }
        }
        items.forEach(item => item.classList.toggle('active', item === activeItem));

        // Resolve the active heading slug (even when activeItem is a mark/list sub-entry) and push live to Coauthor/Chat
        let activeHeadingSlug = activeItem?.dataset?.headingId || '';
        if (!activeHeadingSlug && activeItem) {
            let cursor = activeItem.previousElementSibling;
            while (cursor) {
                if (cursor.dataset?.headingId) {
                    activeHeadingSlug = cursor.dataset.headingId;
                    break;
                }
                cursor = cursor.previousElementSibling;
            }
        }
        if (!activeHeadingSlug && headingItems[0]?.dataset?.headingId) {
            activeHeadingSlug = headingItems[0].dataset.headingId;
        }
        coauthorManager?.onActiveSectionChanged?.(activeHeadingSlug);

        const activeKey = getTocItemKey(activeItem);
        const tocVisible = isArticleTocVisible() && tocList.clientHeight > 0;
        const shouldReveal = Boolean(
            tocVisible
            && activeItem
            && (revealActive || activeKey !== lastActiveTocKey || !lastTocRevealWasVisible)
        );
        if (shouldReveal) {
            const listRect = tocList.getBoundingClientRect();
            const itemRect = activeItem.getBoundingClientRect();
            const itemTop = tocList.scrollTop + (itemRect.top - listRect.top);
            const nextScrollTop = computeTocListScrollTop({
                itemTop,
                itemHeight: activeItem.offsetHeight || itemRect.height,
                scrollTop: tocList.scrollTop,
                clientHeight: tocList.clientHeight,
                scrollHeight: tocList.scrollHeight,
                mode: (revealMode === 'center' || !lastTocRevealWasVisible) ? 'center' : 'nearest',
            });
            if (nextScrollTop !== null) {
                tocList.scrollTop = nextScrollTop;
            }
        }
        lastActiveTocKey = activeKey;
        lastTocRevealWasVisible = tocVisible;
    }

    let mobileDrawerGesturesLoader = null;
    let mobileSidebarHostCloseTimer = null;

    function syncMobileSidebarBodyState() {
        const leftOpen = Boolean(document.getElementById('sidebar-left')?.classList.contains('visible'));
        const rightOpen = Boolean(document.getElementById('sidebar-right')?.classList.contains('visible'));
        const anyOpen = leftOpen || rightOpen;
        document.getElementById('sidebar-overlay')?.classList.toggle('visible', anyOpen);
        document.body.classList.toggle('mobile-sidebar-open', anyOpen);
    }

    function teardownMobileSidebarHost({ immediate = false } = {}) {
        if (mobileSidebarHostCloseTimer) {
            clearTimeout(mobileSidebarHostCloseTimer);
            mobileSidebarHostCloseTimer = null;
        }
        const host = document.querySelector('main.three-column-layout');
        if (!host || !host.classList.contains('mobile-sidebar-host')) return;
        const finish = () => {
            mobileSidebarHostCloseTimer = null;
            if (document.getElementById('sidebar-left')?.classList.contains('visible')) return;
            if (!host.classList.contains('mobile-sidebar-host')) return;
            const stillHosted = document.body.classList.contains('thoughts-mode')
                || document.body.classList.contains('today-drafts-mode');
            if (stillHosted) {
                host.style.display = host.dataset.sidebarRestoreDisplay || '';
            }
            delete host.dataset.sidebarRestoreDisplay;
            host.classList.remove('mobile-sidebar-host');
        };
        const isHostedWorkspace = document.body.classList.contains('thoughts-mode')
            || document.body.classList.contains('today-drafts-mode');
        if (immediate || !isHostedWorkspace) {
            finish();
            return;
        }
        mobileSidebarHostCloseTimer = setTimeout(finish, 220);
    }

    function ensureMobileDrawerGestures() {
        if ((window.innerWidth || 0) > 980) return;
        if (mobileDrawerGesturesLoader) return;
        mobileDrawerGesturesLoader = import('./managers/mobile-drawer-gestures.js')
            .then(({ attachMobileDrawerGestures }) => {
                const overlayEl = document.getElementById('sidebar-overlay');
                const leftEl = document.getElementById('sidebar-left');
                const rightEl = document.getElementById('sidebar-right');
                if (leftEl) {
                    attachMobileDrawerGestures({
                        drawer: leftEl,
                        overlay: overlayEl,
                        side: 'left',
                        onClose: () => closeMobileSidebar()
                    });
                }
                if (rightEl) {
                    attachMobileDrawerGestures({
                        drawer: rightEl,
                        overlay: overlayEl,
                        side: 'right',
                        onClose: () => setArticleTocDrawerVisible(false)
                    });
                }
            })
            .catch(() => {
                mobileDrawerGesturesLoader = null;
            });
    }

    // Mobile: the right sidebar doubles as a TOC drawer opened from the
    // floating button, mirroring the 目录 tab drawer of the left sidebar.
    function setArticleTocDrawerVisible(visible) {
        const side = document.getElementById('sidebar-right');
        if (!side) return;
        if (visible) ensureMobileDrawerGestures();
        side.classList.toggle('visible', visible);
        syncMobileSidebarBodyState();
        readingHeadroom.reset({ guardMs: visible ? 0 : 450 });
        desktopWorkbench?.syncDrawerCloseFromDom?.();
        if (visible) {
            updateToC({ revealActive: true, revealMode: 'center' });
            requestAnimationFrame(() => {
                if (side.classList.contains('visible')) {
                    updateActiveTocItem({ revealActive: true, revealMode: 'center' });
                }
            });
        } else {
            lastTocRevealWasVisible = false;
        }
    }

    function loadStylesheetOnce(id, href) {
        const existing = document.getElementById(id) || document.querySelector(`link[rel="stylesheet"][href="${href}"]`);
        if (existing) {
            if (existing.media && existing.media !== 'all') existing.media = 'all';
            if (existing.sheet || existing.dataset.loaded === 'true') return Promise.resolve(existing);
            return new Promise((resolve, reject) => {
                existing.addEventListener('load', () => {
                    existing.dataset.loaded = 'true';
                    resolve(existing);
                }, { once: true });
                existing.addEventListener('error', () => reject(new Error(`Failed to load stylesheet: ${href}`)), { once: true });
            });
        }

        return new Promise((resolve, reject) => {
            const link = document.createElement('link');
            link.id = id;
            link.rel = 'stylesheet';
            link.href = href;
            link.onload = () => {
                link.dataset.loaded = 'true';
                resolve(link);
            };
            link.onerror = () => reject(new Error(`Failed to load stylesheet: ${href}`));
            document.head.appendChild(link);
        });
    }

    function loadScriptOnce(id, src) {
        if (window.Vditor && src.includes('/vendor/vditor/')) return Promise.resolve();
        const existing = document.getElementById(id);
        if (existing) {
            if (existing.dataset.loaded === 'true') return Promise.resolve(existing);
            // 之前加载失败过的脚本：load/error 事件早已触发完了，再挂监听会永远
            // 等不到回调（Promise 永久 pending）。直接以失败态返回，让调用方
            // 能走到 catch 给出反馈——这是「点源码没反应」的根因之一。
            if (existing.dataset.failed === 'true') {
                return Promise.reject(new Error(`Failed to load script: ${src}`));
            }
            return new Promise((resolve, reject) => {
                existing.addEventListener('load', () => resolve(existing), { once: true });
                existing.addEventListener('error', () => reject(new Error(`Failed to load script: ${src}`)), { once: true });
            });
        }

        return new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.id = id;
            script.src = src;
            script.async = true;
            script.onload = () => {
                script.dataset.loaded = 'true';
                resolve(script);
            };
            script.onerror = () => {
                script.dataset.failed = 'true';
                reject(new Error(`Failed to load script: ${src}`));
            };
            document.head.appendChild(script);
        });
    }

    // 真机取证记录器：只有 ?debugCaret=1（或 localStorage 开关）时启用，关闭时
    // 不起帧循环、不挂监听。移动端「视线与光标不统一」是无头环境复现不了的时序
    // 问题，靠这套打点把「哪一下跳变、紧跟哪个事件」从真机取回来。
    let caretTraceHandle = null;
    function isCaretTraceRequested() {
        try {
            const params = new URLSearchParams(window.location.search || '');
            const q = params.get('debugCaret');
            if (q === '1' || q === 'true') return true;
            if (q === '0' || q === 'false') return false;
            return localStorage.getItem('dumbpad_debug_caret') === '1';
        } catch (_error) {
            return false;
        }
    }
    function installCaretTraceIfEnabled(instance) {
        if (caretTraceHandle || !isCaretTraceRequested()) return null;
        return import('./managers/caret-trace.js').then(({ createCaretTrace, installCaretTrace, isCaretTraceEnabled }) => {
            if (caretTraceHandle || !isCaretTraceEnabled(window.location.search)) return null;
            const handle = installCaretTrace({ editor: instance, win: window, doc: document, trace: createCaretTrace() });
            caretTraceHandle = handle;
            const overlay = document.createElement('div');
            overlay.id = 'caret-trace-overlay';
            overlay.setAttribute('aria-hidden', 'true');
            overlay.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:2147483647;font:11px/1.4 ui-monospace,monospace;'
                + 'background:rgba(0,0,0,.78);color:#fff;padding:6px 8px;border-radius:8px;pointer-events:auto';
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = '复制视线日志';
            button.style.cssText = 'font:inherit;color:inherit;background:none;border:1px solid #fff8;border-radius:6px;padding:4px 8px';
            button.addEventListener('click', async () => {
                const text = handle.trace.export();
                try {
                    await navigator.clipboard.writeText(text);
                    button.textContent = '已复制 ' + text.length + ' 字';
                } catch (error) {
                    // 剪贴板在非安全上下文/无手势下会失败：退化成全局变量，控制台可取。
                    window.__dumbpadCaretTraceText = text;
                    button.textContent = '复制失败，见 __dumbpadCaretTraceText';
                    console.warn('[caret-trace] clipboard failed', error);
                }
                setTimeout(() => { button.textContent = '复制视线日志'; }, 2500);
            });
            overlay.appendChild(button);
            document.body.appendChild(overlay);
            window.__dumbpadCaretTrace = Object.freeze({
                trace: handle.trace,
                export: () => handle.trace.export(),
                timeline: () => handle.trace.timeline(),
                geometry: () => handle.readGeometry(),
            });
            return handle;
        }).catch(() => null);
    }

    async function ensureEditor() {
        if (editorInstance) return editorInstance;
        if (!editorLoader) {
            editorLoader = (async () => {
                // Tiptap 内核：预打包单文件 bundle（PWA 按需缓存），随后加载黑盒适配器。
                // vditor 的 index.css 继续提供 .vditor-reset 的 Markdown 元素样式（表格、
                // 代码块、引用等），与内核无关，保持视觉零变化。
                const tiptapScript = loadScriptOnce('tiptap-editor-js', '/vendor/tiptap/tiptap.bundle.js');
                const vditorStyles = loadStylesheetOnce('vditor-editor-css', '/vendor/vditor/index.css');
                // 必须先等 bundle 挂上全局再执行适配器模块（其 import 阶段读取
                // window.DumbPadTiptap），否则弱网/慢盘下 import 抢跑直接报
                // "Tiptap bundle is not loaded"。
                await tiptapScript;
                await vditorStyles;
                const previewWasActive = bootPreviewActive && bootPreview && !bootPreview.hidden;
                const hasPreRenderedMermaid = Boolean(
                    previewWasActive && bootPreviewContent?.querySelector?.('.dumbpad-mermaid-render > svg')
                );
                const [{ HybridMarkdownEditor }, mermaidMod] = await Promise.all([
                    import('./tiptap-editor.js'),
                    hasPreRenderedMermaid ? import('./managers/mermaid-render.js') : Promise.resolve(null),
                ]);
                if (mermaidMod?.seedMermaidSvgCache && bootPreviewContent) {
                    const previewThemeKey = mermaidMod.getMermaidThemeKey?.()
                        || (document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light');
                    bootPreviewContent.querySelectorAll('.vditor-wysiwyg__block[data-type="code-block"]').forEach((block) => {
                        const svgEl = block.querySelector('.dumbpad-mermaid-render > svg');
                        const codeEl = block.querySelector('pre > code');
                        if (!svgEl || !codeEl || !svgEl.querySelector('style')) return;
                        const rawSource = String(codeEl.textContent || '').replace(/[\u200B\uFEFF]/g, '');
                        if (rawSource.trim()) {
                            mermaidMod.seedMermaidSvgCache(rawSource, svgEl.outerHTML, previewThemeKey);
                        }
                    });
                }
                const hybridEditorEl = document.getElementById('hybrid-editor');
                const isMobileViewport = isMobilePageScrollViewport();
                const livePreviewScroller = previewWasActive
                    ? (isMobileViewport ? (document.scrollingElement || document.documentElement) : bootPreviewScroller)
                    : null;
                const livePreviewScrollTop = livePreviewScroller ? (livePreviewScroller.scrollTop || 0) : null;
                const livePreviewAnchor = (previewWasActive && livePreviewScroller && bootPreviewContent)
                    ? captureScrollAnchor(bootPreviewContent, livePreviewScroller)
                    : null;
                const bootTap = (previewWasActive && window.__dumbpadBootTap?.notepadId === currentNotepadId)
                    ? window.__dumbpadBootTap
                    : null;
                window.__dumbpadBootTap = null;

                // 非预渲染预览路径立即显示 #hybrid-editor；若 #boot-preview 激活，则保留它
                // 覆盖视图直至 Tiptap 分块水合完并在同一布局帧里原子卸载，消除中间态重排。
                if (!previewWasActive && hybridEditorEl) hybridEditorEl.style.display = 'block';

                const createdEditor = new HybridMarkdownEditor(hybridEditorEl, {
                    performanceMonitor: editorPerformanceMonitor.enabled ? editorPerformanceMonitor : null,
                    onCaretChange: snapshot => {
                        if (activeNotepadLoaded && !editorInstance?.isRestoringScroll?.()) {
                            saveEditorCaretForNotepad(currentNotepadId, snapshot);
                        }
                    },
                    onHistoryChange: state => {
                        updateMobileHistoryUi(state);
                    },
                    input: (value) => {
                        const nextValue = value || '';
                        const prevRendered = renderedEditorContent;
                        const sameRendered = renderedEditorNotepadId === currentNotepadId;
                        pendingEditorValue = nextValue;
                        renderedEditorNotepadId = currentNotepadId;
                        renderedEditorContent = pendingEditorValue;
                        if (isApplyingRemoteUpdate) return;
                        if (!hasUnsavedChanges && sameRendered && nextValue === prevRendered && !getCachedNote(currentNotepadId)?.dirty) {
                            return;
                        }
                        hasUnsavedChanges = true;
                        editorRevision += 1;
                        debouncedSave(value);
                        debouncedUpdateToC();
                        // Note: the old realtime 'update' broadcast was removed —
                        // receivers drop version-less notes_update events, so it
                        // only wasted bandwidth without providing live preview.
                    }
                });
                createdEditor.setAssetMaxFileBytes(runtimeConfig.assetMaxFileBytes);
                // Seamless handoff from the instant boot editor: capture the latest
                // keystrokes and caret before swapping so nothing typed is lost.
                const bootWasActive = bootEditorActive;
                const bootHadFocus = bootWasActive && bootEditor && document.activeElement === bootEditor;
                const bootCaret = bootHadFocus ? bootEditor.selectionStart : null;
                const initialPendingLen = Math.max(
                    String(pendingEditorValue || '').length,
                    bootWasActive && bootEditor ? String(bootEditor.value || '').length : 0
                );
                if (initialPendingLen > 8000) {
                    await new Promise((resolve) => setTimeout(resolve, 0));
                }
                editorInstance = createdEditor;
                if (bootWasActive && bootEditor && bootEditor.value !== pendingEditorValue) {
                    pendingEditorValue = bootEditor.value;
                }
                const handedOffValue = pendingEditorValue;
                if (pendingEditorValue) {
                    editorInstance.setValue(pendingEditorValue, false);
                    renderedEditorNotepadId = currentNotepadId;
                    renderedEditorContent = pendingEditorValue;
                }
                editorInstance.setReadingMode(isReadingMode);

                let previewHandedOff = !previewWasActive;
                const finishPreviewHandoff = () => {
                    if (previewHandedOff) return;
                    if (editorInstance?.hasPendingHydration?.()) {
                        editorInstance.whenHydrated().then(finishPreviewHandoff, finishPreviewHandoff);
                        return;
                    }
                    previewHandedOff = true;
                    const finalScroller = isMobileViewport
                        ? (document.scrollingElement || document.documentElement)
                        : bootPreviewScroller;
                    const finalScrollTop = finalScroller ? (finalScroller.scrollTop || 0) : livePreviewScrollTop;
                    const finalAnchor = (finalScroller && bootPreviewContent)
                        ? captureScrollAnchor(bootPreviewContent, finalScroller)
                        : livePreviewAnchor;
                    const hasWindowOffset = Number(bootPreviewContent?.dataset?.bootBlockOffset || 0) > 0;
                    const latestTap = (window.__dumbpadBootTap?.notepadId === currentNotepadId)
                        ? window.__dumbpadBootTap
                        : bootTap;
                    window.__dumbpadBootTap = null;
                    if (latestTap) {
                        editorInstance.flushPendingHydration?.();
                    }
                    const savedBefore = currentNotepadId ? loadCaretPositions()[currentNotepadId] : null;
                    // 同构原子交接（零 await）：恢复 #hybrid-editor 并同步卸载 #boot-preview
                    if (hybridEditorEl) hybridEditorEl.style.display = 'block';
                    if (isMobileViewport) {
                        const targetBlockIdx = Math.max(
                            Number(savedBefore?.anchor?.blockIndex) || 0,
                            Number(finalAnchor?.blockIndex) || 0
                        ) + 8;
                        editorInstance.syncTableStackUpToBlock?.(targetBlockIdx);
                    }
                    deactivateBootPreview();
                    editorInstance.setReadingMode(isReadingMode);
                    restoreSourceModeIfRequested();
                    const userScrolledPreview = finalScrollTop !== null && (
                        !savedBefore?.anchor
                        || Math.abs(finalScrollTop - Number(savedBefore.scrollTop || 0)) > 2
                    );
                    if (latestTap && !isReadingMode && !editorInstance.sourceMode) {
                        pendingCaretRestoreNotepadId = null;
                        // 先对齐到预览交接前滚动位置，再命中坐标并用无 scrollIntoView 事务落位光标，避免触发视口跳变
                        if (finalScrollTop !== null) {
                            if (isMobileViewport) window.scrollTo(0, finalScrollTop);
                            else if (editorInstance.scroller) editorInstance.scroller.scrollTop = finalScrollTop;
                        }
                        const view = editorInstance.editor?.view;
                        editorInstance.focus({ preventScroll: true });
                        const hit = view?.posAtCoords?.({ left: latestTap.clientX, top: latestTap.clientY });
                        const TextSelection = window.DumbPadTiptap?.PM?.state?.TextSelection;
                        if (hit && Number.isFinite(hit.pos) && view && TextSelection) {
                            const maxPos = view.state.doc.content.size;
                            const clampedPos = Math.max(0, Math.min(maxPos, hit.pos));
                            const selection = TextSelection.near(view.state.doc.resolve(clampedPos), 1);
                            if (selection) {
                                view.dispatch(view.state.tr.setSelection(selection).setMeta('addToHistory', false));
                            }
                        } else if (hit && Number.isFinite(hit.pos)) {
                            editorInstance.editor?.commands?.setTextSelection?.(hit.pos);
                        }
                        if (finalScrollTop !== null) {
                            if (isMobileViewport) window.scrollTo(0, finalScrollTop);
                            else if (editorInstance.scroller) editorInstance.scroller.scrollTop = finalScrollTop;
                        }
                    } else {
                        if (userScrolledPreview) {
                            updateSavedScrollTop(currentNotepadId, finalScrollTop, finalAnchor);
                        }
                        if (pendingCaretRestoreNotepadId) {
                            restoreEditorCaretForNotepad(pendingCaretRestoreNotepadId);
                        }
                        if (!editorInstance.sourceMode && finalScrollTop !== null && !hasWindowOffset) {
                            if (isMobileViewport) {
                                window.scrollTo(0, finalScrollTop);
                            } else if (editorInstance.scroller) {
                                editorInstance.scroller.scrollTop = finalScrollTop;
                            }
                        }
                    }
                };

                if (previewWasActive) {
                    if (!editorInstance.hasPendingHydration?.()) {
                        finishPreviewHandoff();
                    } else {
                        Promise.all([
                            editorInstance.whenReady(),
                            editorInstance.whenHydrated(),
                        ]).then(finishPreviewHandoff, finishPreviewHandoff);
                        const safetyMs = document.hidden ? 900 : 8000;
                        setTimeout(() => {
                            editorInstance?.flushPendingHydration?.();
                            finishPreviewHandoff();
                        }, safetyMs);
                    }
                } else if (pendingCaretRestoreNotepadId) {
                    restoreEditorCaretForNotepad(pendingCaretRestoreNotepadId);
                }

                if (bootWasActive) {
                    // The opaque boot textarea covers the rich editor while it mounts.
                    // Vditor renders its content asynchronously (in its `after` hook), so
                    // hiding the cover synchronously would expose the empty->content
                    // reflow the user sees as a brief horizontal expansion. Keep the
                    // cover until the editor is ready and its content is in the DOM,
                    // then reveal it in a single layout pass so the swap shows no resize.
                    let bootSwapped = false;
                    const finishBootHandoff = () => {
                        if (bootSwapped) return;
                        bootSwapped = true;
                        // Re-sync any keystrokes typed during the ready gap; this render
                        // stays hidden behind the still-visible boot cover.
                        if (bootEditor && bootEditor.value !== handedOffValue) {
                            editorInstance.setValue(bootEditor.value, false);
                        }
                        const caret = (bootHadFocus && bootEditor) ? bootEditor.selectionStart : bootCaret;
                        deactivateBootEditor();
                        if (bootHadFocus) {
                            editorInstance.focus();
                            if (caret != null) {
                                try { editorInstance.setSelectionRange(caret, caret); } catch (_) {}
                            }
                        }
                    };
                    // Call directly, NOT via requestAnimationFrame: rAF is paused while
                    // the tab is hidden, which would strand the opaque cover if the editor
                    // loads in a background tab. The content is already in the DOM once
                    // whenReady resolves, so revealing it runs one layout pass with no
                    // intermediate paint.
                    if (editorInstance.ready) finishBootHandoff();
                    else editorInstance.whenReady().then(finishBootHandoff, finishBootHandoff);
                    // Safety net: never leave the opaque cover stuck if `after` never fires.
                    setTimeout(finishBootHandoff, 3000);
                }
                // The sidebar TOC needs the mounted Vditor DOM; the rAF call right
                // after notepad selection can run before Vditor finishes mounting.
                // 取证记录器与源码模式恢复必须早于后续收尾、在正文就绪后执行，且不用 .catch 吞错。
                editorInstance.whenReady().then(() => {
                    installCaretTraceIfEnabled(editorInstance);
                    if (!previewWasActive) {
                        restoreSourceModeIfRequested();
                    }
                    const afterHydrate = () => {
                        if (currentNotepadId) {
                            if (isArticleTocVisible()) {
                                updateToC();
                            } else {
                                tocDirtyWhileHidden = true;
                                scheduleIdleTask(() => {
                                    if (currentNotepadId && tocDirtyWhileHidden) updateToC();
                                });
                            }
                        }
                        scheduleIdleTask(() => {
                            persistCurrentRenderedSnapshot();
                        });
                    };
                    if (editorInstance.hasPendingHydration?.()) {
                        editorInstance.whenHydrated().then(afterHydrate, afterHydrate);
                    } else {
                        afterHydrate();
                    }
                }, () => {});
                return editorInstance;
            })().catch(error => {
                editorLoader = null;
                console.warn('Failed to initialize editor:', error);
                toaster.show('编辑器加载失败', 'error', false, 3000);
                throw error;
            });
        }
        return editorLoader;
    }

    async function createNotepad() {
        const { content = '', throwOnError = false } = arguments[0] || {};
        if (typeof workspaceRouter !== 'undefined' && workspaceRouter && workspaceRouter.activeWorkspace !== 'editor') {
            await workspaceRouter.navigate?.('editor');
        }
        const previousNotepads = [...currentNotepads];
        const previousNotepadId = currentNotepadId;
        flushPendingNoteSave();
        cancelScheduledScrollSave();
        if (previousNotepadId && (activeNotepadLoaded || bootPreviewActive)) {
            persistCurrentRenderedSnapshot();
            persistCurrentEditorScroll(previousNotepadId);
        }
        editorInstance?.cancelScrollRestoreSettle?.();
        const now = Date.now();
        const initialContent = String(content || '');
        // 带内容建文（导入/粘贴）时直接以最高级标题/首句命名；无名可推才用占位符。
        const derivedTitle = initialContent ? deriveArticleTitle(initialContent) : '';
        const optimisticNotepad = {
            id: createClientNotepadId(),
            name: derivedTitle || `Notepad ${currentNotepads.length + 1}`,
            version: 1,
            createdAt: now,
            updatedAt: now
        };
        if (derivedTitle) autoTitleNames.set(optimisticNotepad.id, derivedTitle);

        currentNotepads = [
            optimisticNotepad,
            ...currentNotepads.filter(note => note.id !== optimisticNotepad.id)
        ];
        currentNotepadId = optimisticNotepad.id;
        currentNoteVersion = 1;
        cacheSyncedNote(optimisticNotepad.id, initialContent, { version: 1 });
        renderNotepadLists(optimisticNotepad.id);
        renderCachedNotepad(optimisticNotepad.id, initialContent);

        try {
            const createPromise = enqueueNotepadMutation(optimisticNotepad.id, async () => {
                const response = await fetchWithPin('/api/notepads', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id: optimisticNotepad.id, name: optimisticNotepad.name, content: initialContent })
                });
                if (!response) throw new Error('Network error');
                const payload = await response.json().catch(() => ({}));
                if (!response.ok) {
                    const msg = payload?.error || 'Error creating new notepad';
                    throw new Error(msg);
                }
                const newNotepad = payload;
                if (!newNotepad?.id) {
                    throw new Error(payload?.error || 'Create notepad succeeded but missing id');
                }
                const isStillActive = currentNotepadId === optimisticNotepad.id || currentNotepadId === newNotepad.id;
                const liveContent = isStillActive
                    ? editor.value
                    : (getCachedNote(optimisticNotepad.id)?.content ?? initialContent);
                const userEditedDuringCreate = liveContent !== initialContent
                    || Boolean(getCachedNote(optimisticNotepad.id)?.dirty);

                if (newNotepad.id !== optimisticNotepad.id && autoTitleNames.has(optimisticNotepad.id)) {
                    autoTitleNames.set(newNotepad.id, autoTitleNames.get(optimisticNotepad.id));
                    autoTitleNames.delete(optimisticNotepad.id);
                }
                const existingLocal = currentNotepads.find(
                    note => note.id === optimisticNotepad.id || note.id === newNotepad.id
                );
                const mergedNotepad = {
                    ...optimisticNotepad,
                    ...newNotepad,
                    name: existingLocal && existingLocal.name !== optimisticNotepad.name
                        ? existingLocal.name
                        : newNotepad.name
                };
                currentNotepads = [
                    mergedNotepad,
                    ...currentNotepads.filter(note => note.id !== optimisticNotepad.id && note.id !== newNotepad.id)
                ];

                const serverVersion = Number(newNotepad.version || 1);
                if (isStillActive) {
                    currentNotepadId = newNotepad.id;
                    renderedEditorNotepadId = newNotepad.id;
                }
                setCurrentNoteVersion(newNotepad.id, serverVersion);
                confirmRemoteNoteVersion(newNotepad.id, serverVersion);

                if (userEditedDuringCreate) {
                    cacheDirtyNote(newNotepad.id, liveContent, {
                        version: serverVersion,
                        baseContent: initialContent
                    });
                    renderNotepadLists(isStillActive ? newNotepad.id : currentNotepadId);
                    if (isStillActive) {
                        replaceUrlWithNotepad(getCurrentNotepadName());
                        applyCurrentNotepadTitle();
                        updateArticleMeta();
                        if (!saveTimeout) debouncedSave(liveContent);
                        if (!autoTitleTimeout) scheduleAutoTitle(newNotepad.id, liveContent);
                    }
                } else {
                    cacheSyncedNote(newNotepad.id, initialContent, { version: serverVersion });
                    renderNotepadLists(isStillActive ? newNotepad.id : currentNotepadId);
                    if (isStillActive) {
                        if (renderedEditorNotepadId !== newNotepad.id || editor.value !== initialContent) {
                            renderCachedNotepad(newNotepad.id, initialContent);
                        } else {
                            updateUrlWithNotepad(getCurrentNotepadName());
                            applyCurrentNotepadTitle();
                            updateArticleMeta();
                        }
                        setCurrentNoteVersion(newNotepad.id, serverVersion);
                    }
                }
                toaster.show(`新建文章「${mergedNotepad.name}」`, 'success');
                return mergedNotepad;
            });
            notepadCreationsInFlight.set(optimisticNotepad.id, createPromise);
            return await createPromise;
        } catch (err) {
            console.error('Error creating notepad:', err);
            currentNotepads = previousNotepads;
            renderNotepadLists(previousNotepadId);
            if (findNotepadByIdOrName(currentNotepads, previousNotepadId)) {
                await selectNotepad(previousNotepadId, '', null, { preserveWorkspace: true });
            }
            toaster.show(err?.message || '新建文章失败，请重试', 'error', false, 4000);
            if (throwOnError) throw err;
            return null;
        } finally {
            notepadCreationsInFlight.delete(optimisticNotepad.id);
        }
    }

    async function renameNotepadById(id) {
        const notepad = currentNotepads.find(n => n.id === id);
        if (!notepad) return;
        
        notepadIdToRename = id;
        renameInput.value = notepad.name;
        
        // Auto-close sidebar cleanly (must clear body.mobile-sidebar-open too)
        closeMobileSidebar();
        
        showModal(renameModal, renameInput);
        try {
            renameInput?.select?.();
        } catch (_err) {}
    }

    async function renameNotepad() {
        const newName = renameInput.value.trim();
        if (!newName || !notepadIdToRename) return;
        
        const id = notepadIdToRename;
        const notepad = currentNotepads.find(n => n.id === id);
        if (!notepad) return;
        const previousName = notepad.name;
        const previousUpdatedAt = notepad.updatedAt;
        // Cancel any pending auto-title so manual naming takes immediate priority.
        clearTimeout(autoTitleTimeout);
        autoTitleTimeout = null;
        autoTitleNames.delete(id);
        Object.assign(notepad, {
            name: newName,
            updatedAt: Date.now()
        });
        renderNotepadLists(currentNotepadId);
        if (currentNotepadId === id) {
            updateUrlWithNotepad(newName);
            applyCurrentNotepadTitle();
        }
        hideModal(renameModal);

        try {
            await enqueueNotepadMutation(id, async () => {
                const live = currentNotepads.find(n => n.id === id);
                if (!live) return;
                const reqBaseVersion = id === currentNotepadId && Number.isFinite(currentNoteVersion)
                    ? currentNoteVersion
                    : (Number.isFinite(Number(live.version)) ? Number(live.version) : 1);
                let response = await fetchWithPin(`/api/notepads/${id}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name: newName, baseVersion: reqBaseVersion }),
                });
                let result = await response.json().catch(() => ({}));
                if (response?.status === 409 && Number.isFinite(Number(result?.currentVersion))) {
                    const freshMeta = await fetchNotepadMeta(id, { silent: true }).catch(() => null);
                    if (freshMeta && Number.isFinite(Number(freshMeta.version))) {
                        response = await fetchWithPin(`/api/notepads/${id}`, {
                            method: 'PUT',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ name: newName, baseVersion: Number(freshMeta.version) }),
                        });
                        result = await response.json().catch(() => ({}));
                    }
                }
                if (!response?.ok) {
                    throw Object.assign(new Error(result?.error || 'Error renaming notepad'), {
                        status: response?.status,
                        payload: result
                    });
                }
                Object.assign(live, result);
                advanceLocalNotepadVersion(id, result.version);
                // 手动重命名后标题不再自动跟随内容（无论新名与推导结果是否巧合一致）。
                autoTitleNames.delete(id);
                renderNotepadLists(currentNotepadId);
                if (currentNotepadId === id) {
                    updateUrlWithNotepad(result.name);
                    applyCurrentNotepadTitle();
                }
                wsClient.sendUpdate('notepad_change', { action: 'rename', notepadId: id, newName: result.name });
                toaster.show('已重命名');
            });
        } catch (err) {
            console.error('Error renaming notepad:', err);
            const live = currentNotepads.find(n => n.id === id);
            if (live) {
                live.name = previousName;
                live.updatedAt = previousUpdatedAt;
            }
            renderNotepadLists(currentNotepadId);
            if (currentNotepadId === id) {
                updateUrlWithNotepad(previousName);
                applyCurrentNotepadTitle();
            }
            const message = err?.status === 409
                ? '该 Notepad 已在其他设备更新，请刷新后再重命名'
                : '重命名失败，请重试';
            toaster.show(message, 'error', false, 4000);
        }
    }

    /* ---------------- 未命名文章的标题自动跟随 ---------------- */

    /** 用 replaceState 同步 ?id=（自动重命名随打字高频发生，不能刷历史栈）。 */
    function replaceUrlWithNotepad(notepadName) {
        if (!notepadName) return;
        try {
            const url = new URL(window.location);
            url.searchParams.set('id', notepadName);
            window.history.replaceState({ notepadName }, '', url.toString());
        } catch (_) { /* URL 不可解析时保持原样 */ }
    }

    /**
     * 该文章的标题是否应跟随内容：名字还是 Notepad N 占位符，或当前名字正是
     * 本会话自动设置的。判定必须发生在 debouncedSave 的 cacheDirtyNote 之前——
     * 「名字 == 上一次缓存内容的推导标题」说明一直在自动跟随（刷新后由启动缓存
     * 恢复该判断），缓存一旦被本次输入覆盖就再也对不上了。
     */
    function isAutoTitleCandidate(notepadId) {
        const notepad = findNotepadByIdOrName(currentNotepads, notepadId);
        if (!notepad) return false;
        const currentName = String(notepad.name || '');
        if (DEFAULT_NOTEPAD_NAME_RE.test(currentName)) return true;
        if (autoTitleNames.get(notepadId) === currentName) return true;
        const previousContent = getCachedNote(notepadId)?.content;
        return typeof previousContent === 'string'
            && previousContent !== ''
            && deriveArticleTitle(previousContent) === currentName;
    }

    /** 输入防抖窗口结束后落名：静默复用与 renameNotepad 完全相同的 PUT 契约。 */
    async function applyAutoTitleRename(notepadId, content) {
        const notepad = findNotepadByIdOrName(currentNotepads, notepadId);
        if (!notepad) return;
        const nextName = deriveArticleTitle(content);
        if (!nextName || nextName === String(notepad.name || '')) return;
        const previousName = notepad.name;
        const previousUpdatedAt = notepad.updatedAt;
        notepad.name = nextName;
        notepad.updatedAt = Date.now();
        autoTitleNames.set(notepadId, nextName);
        renderNotepadLists(notepadId);
        if (notepadId === currentNotepadId) {
            replaceUrlWithNotepad(nextName);
            applyCurrentNotepadTitle();
        }
        try {
            await enqueueNotepadMutation(notepadId, async () => {
                const live = findNotepadByIdOrName(currentNotepads, notepadId);
                if (!live || String(live.name || '') !== nextName) return;
                const reqBaseVersion = notepadId === currentNotepadId && Number.isFinite(currentNoteVersion)
                    ? currentNoteVersion
                    : (Number.isFinite(Number(live.version)) ? Number(live.version) : 1);
                let response = await fetchWithPin(`/api/notepads/${notepadId}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name: nextName, baseVersion: reqBaseVersion }),
                }, { silent: true });
                let result = await response.json().catch(() => ({}));
                if (response?.status === 409 && Number.isFinite(Number(result?.currentVersion))) {
                    response = await fetchWithPin(`/api/notepads/${notepadId}`, {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ name: nextName, baseVersion: Number(result.currentVersion) }),
                    }, { silent: true });
                    result = await response.json().catch(() => ({}));
                }
                if (!response?.ok) {
                    throw Object.assign(new Error(result?.error || 'Auto rename failed'), { status: response?.status });
                }
                Object.assign(live, result);
                autoTitleNames.set(notepadId, result.name || nextName);
                advanceLocalNotepadVersion(notepadId, result.version);
                renderNotepadLists(currentNotepadId);
                if (notepadId === currentNotepadId) {
                    replaceUrlWithNotepad(result.name || nextName);
                    applyCurrentNotepadTitle();
                }
                wsClient.sendUpdate('notepad_change', { action: 'rename', notepadId, newName: result.name || nextName });
            });
        } catch (err) {
            console.warn('Auto title rename skipped:', err);
            // 静默回滚名称（不倒退 version），下次输入会带最新 version 再试。
            const live = findNotepadByIdOrName(currentNotepads, notepadId);
            if (live && String(live.name || '') === nextName) {
                live.name = previousName;
                live.updatedAt = previousUpdatedAt;
                autoTitleNames.set(notepadId, previousName);
                renderNotepadLists(currentNotepadId);
                if (notepadId === currentNotepadId) {
                    replaceUrlWithNotepad(previousName);
                    applyCurrentNotepadTitle();
                }
            }
        }
    }

    /**
     * 输入后调度标题跟随。资格判定在此同步完成（早于 cacheDirtyNote 覆盖缓存），
     * 触发时仅复核名字未被并发改动（如 600ms 窗口内的手动重命名）。
     */
    function scheduleAutoTitle(notepadId, content) {
        if (!isValidNotepadId(notepadId) || typeof content !== 'string' || !content.trim()) return;
        const notepad = findNotepadByIdOrName(currentNotepads, notepadId);
        if (!notepad) return;
        const candidateName = String(notepad.name || '');
        const eligible = isAutoTitleCandidate(notepadId);
        clearTimeout(autoTitleTimeout);
        autoTitleTimeout = setTimeout(() => {
            autoTitleTimeout = null;
            const latest = findNotepadByIdOrName(currentNotepads, notepadId);
            // 名字在窗口内被手动改掉（或其他设备改名）就放弃这一轮。
            if (!eligible || !latest || String(latest.name || '') !== candidateName) return;
            void applyAutoTitleRename(notepadId, content);
        }, AUTO_TITLE_DEBOUNCE_MS);
    }

    async function toggleNotepadPin(id, pinned) {
        const notepad = currentNotepads.find(item => item.id === id);
        if (!notepad || typeof pinned !== 'boolean') return;

        const previousPinned = notepad.pinned;
        const hasPreviousPinnedAt = Object.prototype.hasOwnProperty.call(notepad, 'pinnedAt');
        const previousPinnedAt = notepad.pinnedAt;
        const previousUpdatedAt = notepad.updatedAt;
        const now = Date.now();
        notepad.pinned = pinned;
        if (pinned) notepad.pinnedAt = now;
        else delete notepad.pinnedAt;
        notepad.updatedAt = now;
        renderNotepadLists(currentNotepadId);

        try {
            await enqueueNotepadMutation(id, async () => {
                const live = currentNotepads.find(item => item.id === id);
                if (!live) return;
                const reqBaseVersion = id === currentNotepadId && Number.isFinite(currentNoteVersion)
                    ? currentNoteVersion
                    : (Number.isFinite(Number(live.version)) ? Number(live.version) : 1);
                const response = await fetchWithPin(`/api/notepads/${encodeURIComponent(id)}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ pinned, baseVersion: reqBaseVersion })
                });
                const result = await response.json().catch(() => ({}));
                if (!response?.ok) {
                    throw Object.assign(new Error(result?.error || 'Failed to update notepad pin'), {
                        status: response?.status
                    });
                }
                Object.assign(live, result);
                advanceLocalNotepadVersion(id, result.version);
                if (!result.pinned) delete live.pinnedAt;
                renderNotepadLists(currentNotepadId);
                wsClient.sendUpdate('notepad_change', { action: 'pin', notepadId: id, pinned: result.pinned === true });
                toaster.show(result.pinned ? '文章已置顶' : '已取消置顶');
            });
        } catch (error) {
            console.error('Error updating notepad pin:', error);
            const live = currentNotepads.find(item => item.id === id);
            if (live) {
                live.pinned = previousPinned;
                if (hasPreviousPinnedAt) live.pinnedAt = previousPinnedAt;
                else delete live.pinnedAt;
                live.updatedAt = previousUpdatedAt;
            }
            renderNotepadLists(currentNotepadId);
            const message = error?.status === 409
                ? '该 Notepad 已在其他设备更新，请刷新后再置顶'
                : '更新文章置顶状态失败';
            toaster.show(message, 'error', false, 4000);
        }
    }

    async function saveNotes(content, isAutoSave, showStatus = true, retryCount = 0, targetNotepadId = currentNotepadId, expectedRevision = null, options = null) {
        const queueKey = isValidNotepadId(targetNotepadId) ? targetNotepadId : currentNotepadId;
        return enqueueNotepadMutation(queueKey, () => {
            const cachedEdit = getCachedNote(queueKey);
            const saveOptions = {
                ...options,
                editSessionId: options?.editSessionId || cachedEdit?.editSessionId,
                previousEditSessionId: options?.previousEditSessionId || cachedEdit?.previousEditSessionId
            };
            return performSaveNotes(content, isAutoSave, showStatus, retryCount, targetNotepadId, expectedRevision, saveOptions);
        });
    }

    async function performSaveNotes(content, isAutoSave, showStatus = true, retryCount = 0, targetNotepadId = currentNotepadId, expectedRevision = null, options = {}) {
        let baseVersion;
        let saveId;
        try {
            if (!findNotepadByIdOrName(currentNotepads, targetNotepadId) || currentNotepadId !== targetNotepadId) return;
            if (isAutoSave && expectedRevision != null
                && (editorRevision !== expectedRevision || editor.value !== content)) {
                return false;
            }
            if (!navigator.onLine) {
                setStartupSyncStatus('error', '保存失败，本地已保留');
                return false;
            }
            const latestCachedForSave = getCachedNote(targetNotepadId);
            baseVersion = targetNotepadId === currentNotepadId && Number.isFinite(currentNoteVersion)
                ? currentNoteVersion
                : (Number.isFinite(Number(latestCachedForSave?.version))
                    ? Number(latestCachedForSave.version)
                    : currentNotepads.find(n => n.id === targetNotepadId)?.version);
            saveId = createSaveId();
            pendingNoteSaveIds.add(saveId);
            const payload = {
                content, userId, saveId,
                editSessionId: options?.editSessionId,
                previousEditSessionId: options?.previousEditSessionId
            };
            if (Number.isFinite(baseVersion)) payload.baseVersion = baseVersion;
            const payloadText = JSON.stringify(payload);
            // 卸载兜底 flush 的请求要带 keepalive 才能在页面关闭后送达；
            // keepalive 超过 64KB 会直接抛错，超限时报文走常规路径（本地
            // 脏缓存 + 下次启动同步兜底）。
            const keepalive = Boolean(options?.keepalive) && payloadText.length < 60 * 1024;
            const response = await fetchWithPin(`/api/notes/${targetNotepadId}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: payloadText,
                keepalive,
            }, { silent: true });
            const result = await response.json().catch(() => ({}));
            if (!response?.ok) {
                throw Object.assign(new Error(result?.error || `Save failed (${response?.status || 'network'})`), {
                    status: response.status,
                    payload: result
                });
            }
            pendingNoteSaveIds.delete(saveId);
            clearTimeout(saveRetryTimeout);
            saveRetryTimeout = null;
            lastSaveTime = Date.now();
            confirmRemoteNoteVersion(targetNotepadId, result.version);
            setCurrentNoteVersion(targetNotepadId, result.version);
            // 服务端对内容未变化的保存返回 unchanged 且不刷 updatedAt，
            // 本地镜像保持一致，水印的更新时间才不会虚高。
            if (!result.unchanged) touchNotepadUpdatedAt(targetNotepadId, result.updatedAt);
            applyNoteEditStats(targetNotepadId, result);
            const savedContentStillCurrent = currentNotepadId === targetNotepadId && editor.value === content;
            if (showStatus) {
                if (isAutoSave && savedContentStillCurrent) {
                    const settings = settingsManager.getSettings();
                    toaster.show('已自动保存', 'success', false, settings.saveStatusMessageInterval);
                } else if (!isAutoSave && savedContentStillCurrent) {
                    toaster.show('已保存', 'success', false, 1600);
                }
            }
            if (savedContentStillCurrent) {
                hasUnsavedChanges = false;
                cacheSyncedNote(targetNotepadId, content, { version: result.version });
                persistCurrentRenderedSnapshot();
                setStartupSyncStatus('synced', '已同步');
                dirtyConflictNotepadIds.delete(targetNotepadId);
                hideNoteConflictToast();
                updateConflictIndicators();
            } else if (currentNotepadId === targetNotepadId) {
                cacheDirtyNote(targetNotepadId, editor.value, {
                    version: result.version,
                    baseContent: content,
                    clearConflict: true
                });
                setStartupSyncStatus('cached', '本地已保留');
                updateConflictIndicators();
            }
            return true;
        } catch (err) {
            if (saveId) pendingNoteSaveIds.delete(saveId);
            console.warn('Error saving notes:', err);
            if (err?.status === 409) {
                const remoteVersion = Number(err?.payload?.currentVersion);
                confirmRemoteNoteVersion(targetNotepadId, remoteVersion);
                let fetchedRemoteContent = undefined;
                let fetchedRemoteVersion = Number.isFinite(remoteVersion) ? remoteVersion : undefined;
                let conflictReason = 'overlap';
                try {
                    const remoteNote = await fetchNoteData(targetNotepadId, { silent: true });
                    // Read live editor text AFTER the RTT so continuous typing during
                    // 409 recovery never trips an outdated currentContent equality guard.
                    const latestLocal = currentNotepadId === targetNotepadId ? editor.value : content;
                    const latestCached = getCachedNote(targetNotepadId);
                    const remoteText = remoteNote.content || '';
                    fetchedRemoteContent = remoteText;
                    if (Number.isFinite(Number(remoteNote.version))) {
                        fetchedRemoteVersion = Number(remoteNote.version);
                    }
                    const effectiveBase = typeof latestCached?.baseContent === 'string'
                        ? latestCached.baseContent
                        : (remoteText === '' ? '' : undefined);
                    const merge = noteSyncController.mergeContents({
                        base: effectiveBase,
                        local: latestLocal,
                        remote: remoteText
                    });
                    if (!merge.ok && merge.reason) conflictReason = merge.reason;
                    if (merge.ok) {
                        const nextVersion = Number(remoteNote.version);
                        setCurrentNoteVersion(targetNotepadId, nextVersion);
                        touchNotepadUpdatedAt(targetNotepadId, remoteNote.updatedAt);
                        dirtyConflictNotepadIds.delete(targetNotepadId);
                        hideNoteConflictToast();
                        updateConflictIndicators();

                        if (merge.content === remoteText) {
                            if (currentNotepadId === targetNotepadId && editor.value !== merge.content) {
                                isApplyingRemoteUpdate = true;
                                editor.applyRemoteValue(merge.content);
                                isApplyingRemoteUpdate = false;
                            }
                            if (currentNotepadId === targetNotepadId) {
                                hasUnsavedChanges = false;
                                setStartupSyncStatus('synced', '已同步');
                            }
                            cacheSyncedNote(targetNotepadId, merge.content, { version: nextVersion });
                            return true;
                        }

                        if (currentNotepadId === targetNotepadId && editor.value !== merge.content) {
                            isApplyingRemoteUpdate = true;
                            editor.applyRemoteValue(merge.content);
                            isApplyingRemoteUpdate = false;
                        }
                        editorRevision += 1;
                        const mergedRevision = editorRevision;
                        hasUnsavedChanges = currentNotepadId === targetNotepadId;
                        cacheDirtyNote(targetNotepadId, merge.content, {
                            version: nextVersion,
                            baseContent: remoteText,
                            clearConflict: true
                        });
                        setStartupSyncStatus('syncing', '已自动合并，正在同步');
                        setTimeout(() => {
                            saveNotes(merge.content, true, false, 0, targetNotepadId, mergedRevision);
                        }, 0);
                        return false;
                    }
                } catch (mergeError) {
                    console.warn('Failed to resolve note conflict automatically:', mergeError);
                }

                const fallbackContent = currentNotepadId === targetNotepadId ? editor.value : content;
                dirtyConflictNotepadIds.add(targetNotepadId);
                cacheConflictNote(targetNotepadId, fallbackContent, {
                    localVersion: baseVersion,
                    remoteVersion: fetchedRemoteVersion,
                    remoteContent: fetchedRemoteContent,
                    conflictReason
                });
                setStartupSyncStatus('error', '有远端更新，本地已保留');
                showNoteConflictToast('error', 7000);
                updateConflictIndicators();
                return false;
            }
            const canRetryCurrentContent = currentNotepadId === targetNotepadId
                && editor.value === content
                && (expectedRevision == null || editorRevision === expectedRevision);
            if (isAutoSave && retryCount < 3 && canRetryCurrentContent) {
                clearTimeout(saveRetryTimeout);
                saveRetryTimeout = setTimeout(() => {
                    // Re-check at execution time as the user may have edited
                    // the note while the backoff timer was waiting.
                    if (currentNotepadId !== targetNotepadId || editor.value !== content
                        || (expectedRevision != null && editorRevision !== expectedRevision)) return;
                    saveNotes(content, true, false, retryCount + 1, targetNotepadId, expectedRevision);
                }, 1200 * (retryCount + 1));
            }
            setStartupSyncStatus('error', '保存失败，本地已保留');
            const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
            if ((!isAutoSave || retryCount >= 3) && !isHidden) {
                toaster.show('保存失败，已在本地保留', 'error', false, 3000);
            }
            return false;
        }
    }

    let dirtySyncInFlight = false;
    async function syncCurrentDirtyNote() {
        if (dirtySyncInFlight) {
            console.info('[sync] skip dirty sync reason=in_flight');
            return;
        }
        const cachedNote = getCachedNote(currentNotepadId);
        const decision = noteSyncController.canSyncDirtyNote({
            notepadId: isValidNotepadId(currentNotepadId) ? currentNotepadId : '',
            cachedNote,
            editorContent: cachedNote?.dirty ? editor.value : pendingEditorValue,
            isOnline: navigator.onLine,
            notepadExists: !!findNotepadByIdOrName(currentNotepads, currentNotepadId),
            conflictIds: dirtyConflictNotepadIds
        });
        if (!decision.ok) {
            if (decision.reason === 'no_dirty') return;
            if (decision.reason === 'conflict') {
                console.info('[sync] skip dirty sync reason=conflict notepadId=%s localVersion=%s remoteVersion=%s',
                    currentNotepadId,
                    cachedNote?.version ?? '-',
                    cachedNote?.remoteVersion ?? '-'
                );
                return;
            }
            console.info('[sync] skip dirty sync reason=%s notepadId=%s', decision.reason, currentNotepadId);
            return;
        }

        dirtySyncInFlight = true;
        clearTimeout(saveTimeout);
        setCurrentNoteVersion(currentNotepadId, cachedNote.version);
        setStartupSyncStatus('syncing', '同步本地修改');
        try {
            const synced = await saveNotes(cachedNote.content || '', true, false, 0, currentNotepadId);
            if (synced) cacheSyncedNote(currentNotepadId, cachedNote.content || '', { version: currentNoteVersion });
        } finally {
            dirtySyncInFlight = false;
        }
    }

    function updateSettingsConflictSection() {
        if (!settingsConflictSection || !settingsConflictContent || !settingsConflictMessage) return;
        const cachedNote = getCachedNote(currentNotepadId);
        const hasLocalContent = !!cachedNote?.dirty;
        const isConflict = dirtyConflictNotepadIds.has(currentNotepadId) || !!cachedNote?.conflict;
        const isOffline = !navigator.onLine || startupSyncSnapshot.label.includes('服务器不可用');
        const remoteState = getRemoteNoteState(currentNotepadId);
        const remoteVersion = Number.isFinite(Number(remoteState?.version)) ? Number(remoteState.version) : null;
        const remoteStatus = remoteState?.status || 'unknown';
        const remoteVersionLabel = remoteStatus === 'checking'
            ? '正在确认'
            : remoteVersion == null
                ? '未确认'
                : remoteStatus === 'error'
                    ? `${remoteVersion}（上次确认）`
                    : String(remoteVersion);
        const localVersion = Number.isFinite(Number(cachedNote?.version))
            ? cachedNote.version
            : (Number.isFinite(Number(currentNoteVersion)) ? currentNoteVersion : null);
        const remoteNotConfirmed = remoteVersion == null || remoteStatus === 'checking' || remoteStatus === 'error';
        const isSyncing = startupSyncSnapshot.state === 'syncing' || remoteStatus === 'checking';
        const summaryKind = isConflict
            ? 'conflict'
            : hasLocalContent
                ? 'dirty'
                : isOffline
                    ? 'offline'
                    : isSyncing
                        ? 'syncing'
                        : remoteNotConfirmed
                            ? 'error'
                            : startupSyncSnapshot.kind === 'unsynced'
                                ? 'error'
                                : 'synced';
        const summaryText = {
            synced: '已同步',
            dirty: '本地未同步',
            conflict: '远端冲突',
            offline: '服务器不可用',
            syncing: '正在同步',
            error: remoteStatus === 'checking'
                ? '正在确认远端'
                : remoteStatus === 'error'
                    ? '远端确认失败'
                    : '远端版本待确认'
        }[summaryKind] || '同步状态';

        settingsConflictSection.hidden = false;
        settingsConflictSection.classList.toggle('is-clean', !hasLocalContent);
        if (settingsSyncSummary) {
            settingsSyncSummary.dataset.kind = summaryKind;
            settingsSyncSummary.textContent = summaryText;
        }
        if (typeof updateSettingsSyncNavBadge === 'function') {
            updateSettingsSyncNavBadge(summaryKind, getDirtyCachedNotes().length);
        }
        if (settingsLocalVersion) settingsLocalVersion.textContent = localVersion ?? '-';
        if (settingsServerVersion) settingsServerVersion.textContent = remoteVersionLabel;
        if (settingsCacheTime) settingsCacheTime.textContent = formatCacheTime(cachedNote?.savedAt);
        if (settingsDirtyNotes) {
            const dirtyNotes = getDirtyCachedNotes();
            settingsDirtyNotes.hidden = dirtyNotes.length === 0;
            settingsDirtyNotes.innerHTML = dirtyNotes.length ? `
                <div class="settings-dirty-notes-title">本地未同步：${dirtyNotes.length} 个</div>
                ${dirtyNotes.map(note => `
                    <button type="button" class="settings-dirty-note-item" data-sync-note-id="${escapeHtml(note.id)}">
                        <span class="settings-dirty-note-name">${escapeHtml(note.name)}</span>
                        <span class="settings-dirty-note-state">${note.conflict ? '远端冲突' : formatCacheTime(note.savedAt)}</span>
                    </button>
                `).join('')}
            ` : '';
        }
        if (settingsRetryLocalSync) {
            settingsRetryLocalSync.hidden = !hasLocalContent;
            settingsRetryLocalSync.disabled = !hasLocalContent || isConflict || !navigator.onLine;
            settingsRetryLocalSync.title = isConflict
                ? '远端已有更新，不能自动覆盖'
                : !navigator.onLine
                    ? '服务器不可用'
                    : hasLocalContent
                        ? '重新保存当前本地内容'
                        : '没有本地未同步内容';
        }

        if (!hasLocalContent) {
            settingsConflictContent.value = '';
            const name = getCurrentNotepadName();
            const statusLabel = remoteNotConfirmed
                ? remoteVersionLabel
                : (startupSyncSnapshot.label || '已同步');
            settingsConflictMessage.textContent = `${name} 当前状态：${statusLabel}。没有本地保留内容。`;
            if (typeof updateConflictIndicators === 'function') updateConflictIndicators();
            if (typeof scheduleSettingsConflictResolverRender === 'function') {
                scheduleSettingsConflictResolverRender({ notepadId: currentNotepadId, cachedNote, isConflict: false, remoteVersion });
            }
            return;
        }

        const name = getCurrentNotepadName();
        settingsConflictMessage.textContent = isConflict
            ? `${name} 有远端更新，本地内容仍保留在浏览器中。下方已标出差异段落，可逐块选择后合并保存。`
            : `${name} 有本地未同步内容。`;
        settingsConflictContent.value = cachedNote.content || '';
        if (typeof updateConflictIndicators === 'function') updateConflictIndicators();
        if (typeof scheduleSettingsConflictResolverRender === 'function') {
            scheduleSettingsConflictResolverRender({ notepadId: currentNotepadId, cachedNote, isConflict, remoteVersion });
        }
    }

    function openSettingsModal(options = {}) {
        hideNoteConflictToast();
        undoSnackbar.dismiss({ commit: true });
        settingsManager.loadSettings();
        switchSettingsTab(options.focusSyncPanel ? 'sync' : (options.tab || currentSettingsTab || 'overview'));
        renderSettingsActivityStats({ initialScroll: true });
        updateSettingsConflictSection();
        void reconcileCurrentNote('settings', { force: true }).then(() => updateSettingsConflictSection());
        refreshCloudStatus(false);
        refreshTrashList(false);
        refreshAssetsList(false);
        const isMobile = window.matchMedia?.('(max-width: 720px)')?.matches;
        const focusTarget = options.focusSyncPanel
            ? settingsConflictSection
            : (isMobile || currentSettingsTab !== 'overview' ? null : settingsInputAutoSaveStatusInterval);
        showModal(settingsModal, focusTarget);
        updateSettingsConflictSection();
        if (options.focusSyncPanel && settingsConflictSection) {
            settingsConflictSection.scrollIntoView({ block: 'nearest' });
        }
    }

    function switchSettingsTab(tabName = 'overview') {
        const validTabs = new Set(['overview', 'appearance', 'sync', 'assets', 'trash']);
        const nextTab = validTabs.has(tabName) ? tabName : 'overview';
        currentSettingsTab = nextTab;
        if (!settingsModal) return;
        settingsModal.querySelectorAll('[data-settings-tab]').forEach(btn => {
            const active = btn.dataset.settingsTab === nextTab;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-selected', String(active));
        });
        settingsModal.querySelectorAll('[data-settings-pane]').forEach(pane => {
            const active = pane.dataset.settingsPane === nextTab;
            pane.classList.toggle('is-active', active);
            pane.hidden = !active;
        });
        if (nextTab === 'sync') {
            hideNoteConflictToast();
            updateSettingsConflictSection();
        }
        if (nextTab === 'overview') {
            requestAnimationFrame(() => {
                if (settingsHeatmapScroll) {
                    settingsHeatmapScroll.scrollLeft = settingsHeatmapScroll.scrollWidth;
                }
            });
        }
    }

    function updateSettingsSyncNavBadge(summaryKind, dirtyCount = 0) {
        if (!settingsNavSyncBadge) return;
        if (summaryKind === 'conflict' || dirtyCount > 0) {
            settingsNavSyncBadge.hidden = false;
            settingsNavSyncBadge.dataset.kind = 'warn';
            settingsNavSyncBadge.textContent = dirtyCount > 0 ? String(dirtyCount) : '!';
        } else if (summaryKind === 'offline' || summaryKind === 'error') {
            settingsNavSyncBadge.hidden = false;
            settingsNavSyncBadge.dataset.kind = 'error';
            settingsNavSyncBadge.textContent = '!';
        } else {
            settingsNavSyncBadge.hidden = true;
            settingsNavSyncBadge.textContent = '';
            delete settingsNavSyncBadge.dataset.kind;
        }
    }

    function selectHeatmapCell(cellEl, toggleOffIfActive = true) {
        if (!cellEl || cellEl.classList.contains('is-future')) {
            hideHeatmapPopover();
            return;
        }
        if (toggleOffIfActive && selectedHeatmapCell === cellEl) {
            hideHeatmapPopover();
            return;
        }
        if (selectedHeatmapCell) {
            selectedHeatmapCell.classList.remove('is-selected');
        }
        selectedHeatmapCell = cellEl;
        cellEl.classList.add('is-selected');

        const dateKey = cellEl.dataset.date || '';
        const created = Number(cellEl.dataset.created) || 0;
        const updated = Number(cellEl.dataset.updated) || 0;
        const edits = Number(cellEl.dataset.edits) || 0;

        const parts = [];
        if (created > 0) parts.push(`新建 ${created} 篇`);
        if (updated > 0) parts.push(`更新 ${updated} 篇`);
        if (edits > 0) parts.push(`修改 ${edits} 次`);
        const detailText = parts.length > 0 ? parts.join(' · ') : '无记录';

        if (settingsHeatmapPopover && settingsHeatmapPopoverDate && settingsHeatmapPopoverDetail) {
            settingsHeatmapPopoverDate.textContent = dateKey;
            settingsHeatmapPopoverDetail.textContent = detailText;
            settingsHeatmapPopover.hidden = false;

            const cellLeft = cellEl.offsetLeft + cellEl.offsetWidth / 2;
            const cellTop = cellEl.offsetTop;
            settingsHeatmapPopover.style.left = `${cellLeft}px`;
            settingsHeatmapPopover.style.top = `${cellTop}px`;
            const isNearTop = cellEl.offsetTop < 28;
            settingsHeatmapPopover.classList.toggle('is-below', isNearTop);
        }

        if (settingsHeatmapCaption) {
            settingsHeatmapCaption.innerHTML = `<strong>${escapeHtml(dateKey)}</strong>：${escapeHtml(detailText)}`;
        }
    }

    function hideHeatmapPopover() {
        if (selectedHeatmapCell) {
            selectedHeatmapCell.classList.remove('is-selected');
            selectedHeatmapCell = null;
        }
        if (settingsHeatmapPopover) {
            settingsHeatmapPopover.hidden = true;
        }
        if (settingsHeatmapCaption && defaultHeatmapCaptionText) {
            settingsHeatmapCaption.textContent = defaultHeatmapCaptionText;
        }
    }

    function renderSettingsActivityStats(options = {}) {
        if (!settingsHeatmapGrid || typeof SettingsManager.computeNotepadActivityStats !== 'function') return;
        const stats = SettingsManager.computeNotepadActivityStats(currentNotepads, {
            weeks: 31,
            mode: currentSettingsHeatmapMode
        });
        if (settingsStatTotalNotes) settingsStatTotalNotes.textContent = String(stats.totalNotes);
        if (settingsStatTotalEdits) settingsStatTotalEdits.textContent = String(stats.totalEdits);
        if (settingsStatActiveDays) settingsStatActiveDays.textContent = String(stats.activeDays);
        if (settingsStatRecentNotes) settingsStatRecentNotes.textContent = String(stats.recentNotes30d);

        if (settingsHeatmapHeadline) {
            const modeText = stats.mode === 'edits'
                ? '次修改更新'
                : stats.mode === 'created'
                    ? '篇新建文章'
                    : '次创作活跃';
            settingsHeatmapHeadline.innerHTML = `<strong id="settings-heatmap-total">${stats.windowContributions}</strong> ${modeText} <span class="settings-heatmap-period">· 近 ${stats.weekCount} 周</span>`;
        }

        if (settingsHeatmapMonths) {
            settingsHeatmapMonths.style.gridTemplateColumns = `repeat(${stats.weekCount}, 11px)`;
            settingsHeatmapMonths.innerHTML = stats.monthLabels.map(item => (
                `<span style="grid-column:${item.colIndex + 1} / span 3">${escapeHtml(item.label)}</span>`
            )).join('');
        }

        const prevSelectedDate = selectedHeatmapCell?.dataset?.date;
        selectedHeatmapCell = null;
        if (settingsHeatmapPopover) settingsHeatmapPopover.hidden = true;

        settingsHeatmapGrid.style.gridTemplateColumns = `repeat(${stats.weekCount}, 11px)`;
        settingsHeatmapGrid.innerHTML = stats.cells.map(cell => (
            `<span class="settings-heatmap-cell${cell.isFuture ? ' is-future' : ''}" role="gridcell" tabindex="${cell.isFuture ? '-1' : '0'}" data-level="${cell.level}" data-date="${escapeHtml(cell.dateKey)}" data-created="${cell.created}" data-updated="${cell.updated}" data-edits="${cell.edits}" data-score="${cell.score}" title="${escapeHtml(cell.tooltip)}" aria-label="${escapeHtml(cell.tooltip)}"></span>`
        )).join('');

        if (stats.latestNotepad) {
            const editsText = stats.latestNotepad.editCount > 0
                ? ` · 累计修改 ${stats.latestNotepad.editCount} 次`
                : '';
            defaultHeatmapCaptionText = `最近更新：《${stats.latestNotepad.name}》${editsText}`;
        } else {
            defaultHeatmapCaptionText = '基于文章创建、更新与修改次数统计';
        }
        if (settingsHeatmapCaption) {
            settingsHeatmapCaption.textContent = defaultHeatmapCaptionText;
        }

        // Restore previously selected cell if still in view
        if (prevSelectedDate) {
            const restoredCell = settingsHeatmapGrid.querySelector(`[data-date="${prevSelectedDate}"]`);
            if (restoredCell && !restoredCell.classList.contains('is-future')) {
                selectHeatmapCell(restoredCell, false);
            }
        }

        if (settingsModal) {
            settingsModal.querySelectorAll('[data-heatmap-mode]').forEach(btn => {
                btn.classList.toggle('is-active', btn.dataset.heatmapMode === currentSettingsHeatmapMode);
            });
        }

        // Only auto-scroll to the right on initial modal open and only when there is substantial overflow
        if (settingsHeatmapScroll && options.initialScroll) {
            requestAnimationFrame(() => {
                if (settingsHeatmapScroll.scrollWidth > settingsHeatmapScroll.clientWidth + 24) {
                    settingsHeatmapScroll.scrollLeft = settingsHeatmapScroll.scrollWidth;
                } else {
                    settingsHeatmapScroll.scrollLeft = 0;
                }
            });
        }
    }

    async function copyCurrentLocalContent() {
        const cachedNote = getCachedNote(currentNotepadId);
        if (!cachedNote?.dirty) return;
        try {
            await navigator.clipboard.writeText(cachedNote.content || '');
            toaster.show('Local content copied', 'success');
        } catch (err) {
            console.warn('Failed to copy local content:', err);
            toaster.show('Failed to copy local content', 'error');
        }
    }

    let conflictDiffModPromise = null;
    const ensureConflictDiffMod = () => {
        if (!conflictDiffModPromise) {
            conflictDiffModPromise = import('./managers/note-conflict-diff.js').catch((err) => {
                conflictDiffModPromise = null;
                throw err;
            });
        }
        return conflictDiffModPromise;
    };

    const conflictResolverState = {
        notepadId: null,
        analysis: null,
        choices: {},
        showRaw: false,
        showFullLocal: false,
        remoteVersion: null,
        remoteContent: null,
        loadingToken: 0,
        isApplying: false
    };

    function updateConflictIndicators() {
        const dirtyNotes = getDirtyCachedNotes();
        const conflictedNotes = dirtyNotes.filter(note => note.conflict);
        const hasAnyConflict = conflictedNotes.length > 0 || dirtyConflictNotepadIds.size > 0;

        const settingsBtnEl = document.getElementById('settings-button');
        if (settingsBtnEl) {
            settingsBtnEl.classList.toggle('has-sync-conflict', hasAnyConflict);
        }
    }

    function renderInlineDiffHtml(parts = []) {
        return parts.map(part => {
            const safe = escapeHtml(part.text || '');
            if (part.type === 'del') return `<del class="conflict-inline-del">${safe}</del>`;
            if (part.type === 'ins') return `<ins class="conflict-inline-ins">${safe}</ins>`;
            return safe;
        }).join('');
    }

    function paintSettingsConflictResolver() {
        if (!settingsConflictResolver || !settingsConflictSection) return;
        const { analysis, choices, showRaw, showFullLocal, remoteVersion, isApplying } = conflictResolverState;
        if (!analysis) {
            settingsConflictResolver.hidden = true;
            settingsConflictResolver.innerHTML = '';
            settingsConflictSection.classList.remove('has-visual-resolver');
            settingsConflictContent?.classList.remove('is-raw-expanded');
            return;
        }

        settingsConflictSection.classList.add('has-visual-resolver');
        settingsConflictContent?.classList.toggle('is-raw-expanded', showFullLocal);
        settingsConflictResolver.hidden = false;

        const isIdentical = analysis.mode === 'identical' || analysis.conflicts.length === 0;
        const localVLabel = Number.isFinite(Number(getCachedNote(conflictResolverState.notepadId)?.version))
            ? `v${getCachedNote(conflictResolverState.notepadId).version}`
            : '本机';
        const remoteVLabel = Number.isFinite(Number(remoteVersion)) ? `v${remoteVersion}` : '远端';

        const blocksHtml = analysis.conflicts.map((block, index) => {
            const choice = choices[block.id] || 'remote';
            const localSelected = choice === 'local' || choice === 'both';
            const remoteSelected = choice === 'remote' || choice === 'both';
            const localBodyHtml = showRaw
                ? (block.localRaw ? escapeHtml(block.localRaw) : '<span class="conflict-pane-empty">（本机已删除此段）</span>')
                : (block.localSummary ? renderInlineDiffHtml(block.inlineDiff.localParts) : '<span class="conflict-pane-empty">（本机已删除此段）</span>');
            const remoteBodyHtml = showRaw
                ? (block.remoteRaw ? escapeHtml(block.remoteRaw) : '<span class="conflict-pane-empty">（远端已删除此段）</span>')
                : (block.remoteSummary ? renderInlineDiffHtml(block.inlineDiff.remoteParts) : '<span class="conflict-pane-empty">（远端已删除此段）</span>');
            return `
                <div class="conflict-block-card" data-conflict-block-id="${escapeHtml(block.id)}">
                    <div class="conflict-block-head">
                        <span class="conflict-block-loc">
                            <span class="conflict-block-index">冲突 ${index + 1}/${analysis.conflicts.length}</span>
                            <span>§ ${escapeHtml(block.heading)} · 第 ${block.lineNumber} 行</span>
                        </span>
                        <span class="conflict-block-hint">${escapeHtml(block.changeHint)}</span>
                    </div>
                    ${block.contextBefore ? `<div class="conflict-context-line is-before">上文：${escapeHtml(block.contextBefore)}</div>` : ''}
                    <div class="conflict-panes">
                        <div class="conflict-pane conflict-pane-local ${localSelected ? 'is-selected' : 'is-dimmed'}">
                            <div class="conflict-pane-label"><span>本机修改 (${escapeHtml(localVLabel)})</span><span>${localSelected ? '✓ 已选' : ''}</span></div>
                            <div class="conflict-pane-body ${showRaw ? 'is-raw' : ''}">${localBodyHtml}</div>
                        </div>
                        <div class="conflict-pane conflict-pane-remote ${remoteSelected ? 'is-selected' : 'is-dimmed'}">
                            <div class="conflict-pane-label"><span>远端最新 (${escapeHtml(remoteVLabel)})</span><span>${remoteSelected ? '✓ 已选' : ''}</span></div>
                            <div class="conflict-pane-body ${showRaw ? 'is-raw' : ''}">${remoteBodyHtml}</div>
                        </div>
                    </div>
                    ${block.contextAfter ? `<div class="conflict-context-line is-after">下文：${escapeHtml(block.contextAfter)}</div>` : ''}
                    <div class="conflict-choice-bar">
                        <div class="conflict-choice-group" role="group" aria-label="选择保留方案">
                            <button type="button" class="conflict-choice-btn ${choice === 'local' ? 'is-active' : ''}" data-conflict-pick="local" data-block-id="${escapeHtml(block.id)}">保留本机</button>
                            <button type="button" class="conflict-choice-btn ${choice === 'remote' ? 'is-active' : ''}" data-conflict-pick="remote" data-block-id="${escapeHtml(block.id)}">采用远端</button>
                            <button type="button" class="conflict-choice-btn ${choice === 'both' ? 'is-active' : ''}" data-conflict-pick="both" data-block-id="${escapeHtml(block.id)}">两者都保留</button>
                        </div>
                    </div>
                </div>
            `;
        }).join('');

        const applyLabel = isApplying
            ? '正在合并保存…'
            : (analysis.mode === 'identical'
                ? `内容一致，直接同步至 ${remoteVLabel}`
                : (analysis.conflicts.length === 0
                    ? `一键自动合并并保存（基于 ${remoteVLabel}）`
                    : `应用以上 ${analysis.conflicts.length} 处选择并保存`));

        settingsConflictResolver.innerHTML = `
            <div class="conflict-reason-box ${isIdentical ? 'is-identical' : ''}">${escapeHtml(analysis.reasonText)}</div>
            <div class="conflict-toolbar">
                <div class="conflict-toolbar-group">
                    <button type="button" class="conflict-mini-btn ${!showRaw ? 'is-active' : ''}" data-conflict-view="readable">可读视图</button>
                    <button type="button" class="conflict-mini-btn ${showRaw ? 'is-active' : ''}" data-conflict-view="raw">Markdown 源码</button>
                    <button type="button" class="conflict-mini-btn ${showFullLocal ? 'is-active' : ''}" data-conflict-toggle-raw-full="1">${showFullLocal ? '收起完整原文' : '展开完整本地原文'}</button>
                </div>
                ${analysis.conflicts.length > 0 ? `
                <div class="conflict-toolbar-group">
                    <button type="button" class="conflict-mini-btn" data-conflict-batch="local">全部选本机</button>
                    <button type="button" class="conflict-mini-btn" data-conflict-batch="remote">全部选远端</button>
                    <button type="button" class="conflict-mini-btn" data-conflict-batch="both">全部都保留</button>
                </div>` : ''}
            </div>
            ${blocksHtml ? `<div class="conflict-blocks-list">${blocksHtml}</div>` : ''}
            <div class="conflict-apply-row">
                <button type="button" class="conflict-apply-btn" data-conflict-apply="1" ${isApplying ? 'disabled' : ''}>${escapeHtml(applyLabel)}</button>
            </div>
        `;
    }

    function scheduleSettingsConflictResolverRender({ notepadId, cachedNote, isConflict, remoteVersion }) {
        if (!settingsConflictResolver) return;
        if (!isConflict || !cachedNote?.dirty) {
            conflictResolverState.notepadId = null;
            conflictResolverState.analysis = null;
            conflictResolverState.choices = {};
            conflictResolverState.showFullLocal = false;
            paintSettingsConflictResolver();
            return;
        }
        if (!settingsModal?.classList.contains('visible')) return;

        const token = ++conflictResolverState.loadingToken;
        void (async () => {
            try {
                let remoteContent = typeof cachedNote.remoteContent === 'string' ? cachedNote.remoteContent : null;
                let latestRemoteVersion = Number.isFinite(Number(remoteVersion))
                    ? Number(remoteVersion)
                    : (Number.isFinite(Number(cachedNote.remoteVersion)) ? Number(cachedNote.remoteVersion) : null);

                // 若当前冲突来自旧版本缓存（缺少 remoteContent）或远端版本又前进，实时拉取远端正文用于精确对比。
                const shouldFetchRemote = remoteContent === null
                    || (Number.isFinite(latestRemoteVersion) && Number.isFinite(Number(cachedNote.remoteVersion)) && latestRemoteVersion > Number(cachedNote.remoteVersion));
                if (shouldFetchRemote && navigator.onLine) {
                    if (!settingsConflictResolver.innerHTML) {
                        settingsConflictResolver.hidden = false;
                        settingsConflictResolver.innerHTML = '<div class="conflict-reason-box">正在拉取远端最新版本并分析差异段落…</div>';
                    }
                    const remoteData = await fetchNoteData(notepadId, { silent: true });
                    if (token !== conflictResolverState.loadingToken) return;
                    remoteContent = remoteData.content || '';
                    if (Number.isFinite(Number(remoteData.version))) {
                        latestRemoteVersion = Number(remoteData.version);
                        confirmRemoteNoteVersion(notepadId, latestRemoteVersion);
                    }
                    cacheConflictNote(notepadId, cachedNote.content || '', {
                        localVersion: cachedNote.version,
                        remoteVersion: latestRemoteVersion ?? undefined,
                        remoteContent,
                        conflictReason: cachedNote.conflictReason || (typeof cachedNote.baseContent === 'string' ? 'overlap' : 'missing_base')
                    });
                }

                if (remoteContent === null) {
                    settingsConflictResolver.hidden = false;
                    settingsConflictResolver.innerHTML = '<div class="conflict-reason-box">当前离线且本地未缓存远端正文，联网后可自动展示逐段差异对比。</div>';
                    return;
                }

                const { analyzeNoteConflict } = await ensureConflictDiffMod();
                if (token !== conflictResolverState.loadingToken) return;

                const latestCached = getCachedNote(notepadId) || cachedNote;
                const analysis = analyzeNoteConflict({
                    base: typeof latestCached.baseContent === 'string' ? latestCached.baseContent : null,
                    local: latestCached.content || '',
                    remote: remoteContent,
                    localVersion: latestCached.version,
                    remoteVersion: latestRemoteVersion,
                    reason: latestCached.conflictReason || ''
                });

                const prevChoices = conflictResolverState.notepadId === notepadId ? conflictResolverState.choices : {};
                const nextChoices = {};
                for (const block of analysis.conflicts) {
                    nextChoices[block.id] = prevChoices[block.id] || 'remote';
                }
                conflictResolverState.notepadId = notepadId;
                conflictResolverState.analysis = analysis;
                conflictResolverState.choices = nextChoices;
                conflictResolverState.remoteVersion = latestRemoteVersion;
                conflictResolverState.remoteContent = remoteContent;
                paintSettingsConflictResolver();
            } catch (err) {
                if (token !== conflictResolverState.loadingToken) return;
                console.warn('Failed to analyze note conflict:', err);
                settingsConflictResolver.hidden = false;
                settingsConflictResolver.innerHTML = '<div class="conflict-reason-box">拉取远端差异失败，可先展开完整本地原文或稍后重试。</div>';
            }
        })();
    }

    async function applyConflictResolution() {
        const { notepadId, analysis, choices, remoteVersion, remoteContent, isApplying } = conflictResolverState;
        if (isApplying || !notepadId || !analysis) return;
        if (!navigator.onLine) {
            toaster.show('当前离线，联网后再应用合并结果', 'error', false, 2600);
            return;
        }
        conflictResolverState.isApplying = true;
        paintSettingsConflictResolver();
        try {
            const { buildResolvedContent } = await ensureConflictDiffMod();
            const resolved = analysis.mode === 'identical'
                ? (remoteContent ?? '')
                : buildResolvedContent(analysis, choices);

            const targetVersion = Number.isFinite(Number(remoteVersion))
                ? Number(remoteVersion)
                : Number(getRemoteNoteState(notepadId)?.version);

            if (currentNotepadId === notepadId && editor.value !== resolved) {
                isApplyingRemoteUpdate = true;
                editor.applyRemoteValue(resolved);
                isApplyingRemoteUpdate = false;
                debouncedUpdateToC();
            }

            if (resolved === (remoteContent ?? '')) {
                dirtyConflictNotepadIds.delete(notepadId);
                setCurrentNoteVersion(notepadId, targetVersion);
                cacheSyncedNote(notepadId, resolved, { version: targetVersion });
                hasUnsavedChanges = false;
                hideNoteConflictToast();
                setStartupSyncStatus('synced', '已同步');
                conflictResolverState.analysis = null;
                conflictResolverState.isApplying = false;
                updateSettingsConflictSection();
                updateConflictIndicators();
                toaster.show('已与远端同步一致', 'success', false, 2000);
                return;
            }

            dirtyConflictNotepadIds.delete(notepadId);
            setCurrentNoteVersion(notepadId, targetVersion);
            cacheDirtyNote(notepadId, resolved, {
                version: targetVersion,
                baseContent: remoteContent ?? '',
                clearConflict: true
            });
            editorRevision += 1;
            const saved = await saveNotes(resolved, false, false, 0, notepadId, editorRevision);
            conflictResolverState.isApplying = false;
            if (saved) {
                conflictResolverState.analysis = null;
                hideNoteConflictToast();
                updateSettingsConflictSection();
                updateConflictIndicators();
                toaster.show(`冲突已合并并保存到 v${currentNoteVersion ?? ''}`, 'success', false, 2400);
            } else {
                updateSettingsConflictSection();
                updateConflictIndicators();
            }
        } catch (err) {
            console.warn('Failed to apply conflict resolution:', err);
            conflictResolverState.isApplying = false;
            paintSettingsConflictResolver();
            toaster.show('合并保存失败，请重试', 'error', false, 2600);
        }
    }

    async function discardCurrentLocalContent() {
        const cachedNote = getCachedNote(currentNotepadId);
        if (!cachedNote?.dirty) return;
        const confirmed = await confirmationManager.show({
            title: '放弃本地保留内容',
            message: '这会清除当前 note 的本地未同步内容，并重新加载服务器版本。建议先复制本地内容。',
            confirmText: '加载远端',
            cancelText: '取消',
            confirmType: 'danger'
        });
        if (!confirmed) return;

        cacheSyncedNote(currentNotepadId, cachedNote.content || '', { version: cachedNote.version });
        dirtyConflictNotepadIds.delete(currentNotepadId);
        hideNoteConflictToast();
        conflictResolverState.analysis = null;
        await loadNotes(currentNotepadId, { forceRemote: true });
        updateSettingsConflictSection();
        updateConflictIndicators();
        setStartupSyncStatus('synced', '已加载远端');
    }

    async function retryCurrentLocalSync() {
        const cachedNote = getCachedNote(currentNotepadId);
        if (!cachedNote?.dirty || dirtyConflictNotepadIds.has(currentNotepadId) || cachedNote.conflict) {
            updateSettingsConflictSection();
            return;
        }
        setStartupSyncStatus('syncing', '同步本地修改');
        const synced = await saveNotes(cachedNote.content || '', false, true, 0, currentNotepadId);
        if (synced) {
            updateSettingsConflictSection();
        } else {
            updateSettingsConflictSection();
        }
    }

    async function selectDirtyCachedNote(id) {
        if (!findNotepadByIdOrName(currentNotepads, id)) return;
        await selectNotepad(id);
        updateSettingsConflictSection();
    }

    function debouncedSave(content) {
        const targetNotepadId = currentNotepadId;
        const revision = editorRevision;
        // 标题跟随的资格判定要读「上一次内容」的缓存快照，必须赶在
        // cacheDirtyNote 用本次输入覆盖缓存之前。
        scheduleAutoTitle(targetNotepadId, content);
        cacheDirtyNote(targetNotepadId, content, { recordActivity: true });
        setStartupSyncStatus('cached', '本地已保留');
        clearTimeout(saveTimeout);
        const elapsedSinceSave = Date.now() - lastSaveTime;
        const saveDelay = Math.max(NOTE_SAVE_DEBOUNCE_MS, MIN_AUTO_SAVE_INTERVAL_MS - elapsedSinceSave);
        saveTimeout = setTimeout(async () => {
            saveTimeout = null;
            // Capture targetNotepadId at debounce time: saveNotes defaults to
            // currentNotepadId which may have changed if the user switched
            // notepads during the idle delay — that would write the old
            // notepad's content into the new one.
            if (currentNotepadId !== targetNotepadId || editor.value !== content || editorRevision !== revision) return;
            await saveNotes(content, true, true, 0, targetNotepadId, revision);
        }, saveDelay);
    }

    // 兜底 flush：切换笔记/页面隐藏时，把还在防抖窗口里的内容立即发出去。
    // 内容此刻就是编辑器现值；即使与已存内容一致，服务端也会按 unchanged
    // 幂等处理，不会推高版本。
    function flushPendingNoteSave() {
        // 输入上报是尾随合并的：页面隐藏/切文时窗口里可能还压着最后几次按键，
        // 而它正是 debouncedSave 的触发源。先结清，再判断有没有待发保存——
        // 否则「打完字立刻切后台」会一次都不保存。
        editorInstance?.flushPendingInput?.();
        if (!saveTimeout || !currentNotepadId) return;
        clearTimeout(saveTimeout);
        saveTimeout = null;
        const pendingContent = editor.value;
        if (pendingContent == null) return;
        saveNotes(pendingContent, true, false, 0, currentNotepadId, editorRevision, { keepalive: true }).catch(() => {});
    }

    async function deleteNotepad() {
        if (!findNotepadByIdOrName(currentNotepads, currentNotepadId)) return;
        await deleteNotepadById(currentNotepadId);
    }

    function findSidebarNotepadRow(id) {
        const tree = document.getElementById('directory-tree');
        const btn = tree?.querySelector(`.dir-item[data-id="${CSS.escape(String(id))}"]`);
        return btn?.closest?.('.sidebar-item-wrapper') || null;
    }

    async function deleteNotepadById(id) {
        const notepad = currentNotepads.find(n => n.id === id);
        if (!notepad) return;
        if (id === 'default') return toaster.show('默认文章不可删除', 'error');

        const wasActive = currentNotepadId === id;
        if (wasActive) closeMobileSidebar();
        const snapshot = { ...notepad };
        const previousNotepadId = currentNotepadId;
        const previousContent = wasActive ? editor.value : (getCachedNote(id)?.content || '');
        const rowEl = findSidebarNotepadRow(id);

        // 业务状态与回收站计数立即提交，不弹确认框、不等退出动画
        currentNotepads = currentNotepads.filter(note => note.id !== id);
        const nextNotepadId = wasActive
            ? (currentNotepads[0]?.id || 'default')
            : currentNotepadId;
        currentNotepadId = nextNotepadId;
        adjustTrashCount(1);

        if (wasActive && findNotepadByIdOrName(currentNotepads, nextNotepadId)) {
            const cachedNext = getCachedNote(nextNotepadId);
            if (cachedNext) renderCachedNotepad(nextNotepadId, cachedNext.content || '');
            else void selectNotepad(nextNotepadId, '', null, { preserveWorkspace: true });
        }

        const entry = {
            notepad: snapshot,
            content: previousContent,
            previousNotepadId,
            wasActive,
            rowEl,
            ctl: null,
            trashId: null,
            deletePromise: null
        };

        // Snackbar 在数据提交瞬间立即弹出
        void undoSnackbar.show({
            scope: 'notepads',
            item: entry,
            formatMessage: (count, latest) => {
                if (count > 1) return `已删除 ${count} 篇文章`;
                const raw = String(latest?.notepad?.name || '文章').trim();
                const snippet = raw.length > 12 ? `${raw.slice(0, 12)}…` : raw;
                return `已删除「${snippet}」`;
            },
            onUndo: (entries) => restoreDeletedNotepads(entries)
        });

        // 后台发送移入垃圾桶请求，记录 trashId 供撤销恢复
        entry.deletePromise = (async () => {
            try {
                const response = await fetchWithPin(`/api/notepads/${id}`, { method: 'DELETE' });
                const payload = await response.json().catch(() => ({}));
                if (!response.ok) {
                    throw new Error(payload?.error || 'Error deleting notepad');
                }
                entry.trashId = payload?.trashItem?.trashId || null;
                wsClient.sendUpdate('notepad_change', { action: 'delete', notepadId: id, notepadName: snapshot.name });
                removeRenderedSnapshot(id);
            } catch (err) {
                console.error('Error deleting notepad:', err);
                adjustTrashCount(-1);
                if (!currentNotepads.some(n => n.id === id)) {
                    currentNotepads.push(snapshot);
                }
                if (wasActive) {
                    currentNotepadId = id;
                    renderCachedNotepad(id, previousContent);
                }
                renderNotepadLists(currentNotepadId);
                toaster.show('删除文章失败，请重试', 'error', false, 4000);
            }
        })();

        // 视图层保留 ghost 行并播放模块 C 退出动画（finished 后才卸载并同步侧栏）
        const motion = listDeleteMotionMod || await ensureListDeleteMotion().catch(() => null);
        if (rowEl && motion && typeof rowEl.animate === 'function' && !motion.prefersReducedMotion()) {
            rowEl.classList.remove('show-actions', 'active');
            if (wasActive) {
                const nextRow = findSidebarNotepadRow(nextNotepadId);
                nextRow?.classList.add('active');
            }
            const staggerIndex = exitingNotepads.size;
            const ctl = motion.animateOut(rowEl, {
                delay: motion.batchDelay(staggerIndex),
                listContainer: rowEl.parentElement,
                rowSelector: '.sidebar-item-wrapper'
            });
            entry.ctl = ctl;
            exitingNotepads.set(id, entry);
            ctl.finished.then(({ cancelled } = {}) => {
                if (cancelled) return;
                const current = exitingNotepads.get(id);
                if (!current || current.ctl !== ctl) return;
                exitingNotepads.delete(id);
                if (rowEl.isConnected) rowEl.remove();
                if (exitingNotepads.size === 0) {
                    renderNotepadLists(currentNotepadId);
                }
            });
        } else {
            renderNotepadLists(nextNotepadId);
        }
    }

    async function restoreDeletedNotepads(entries = []) {
        const list = (Array.isArray(entries) ? entries : [entries]).filter(Boolean);
        if (list.length === 0) return;
        const motion = listDeleteMotionMod || await ensureListDeleteMotion().catch(() => null);
        const midExitMap = new Map();
        const freshIds = [];
        let activeToRestore = null;

        for (const entry of list) {
            const id = entry?.notepad?.id;
            if (!id) continue;
            restoringNotepadIds.add(id);
            adjustTrashCount(-1);

            const pending = exitingNotepads.get(id);
            if (pending) {
                const fromState = pending.ctl?.captureVisualState?.() || null;
                pending.ctl?.cancel?.();
                exitingNotepads.delete(id);
                midExitMap.set(id, { rowEl: pending.rowEl, fromState });
            } else {
                freshIds.push(id);
            }
            if (!currentNotepads.some(n => n.id === id)) {
                currentNotepads.push({ ...entry.notepad });
            }
            if (entry.wasActive) {
                activeToRestore = entry;
            }
        }

        if (activeToRestore) {
            currentNotepadId = activeToRestore.notepad.id;
            renderCachedNotepad(activeToRestore.notepad.id, activeToRestore.content || '');
        }

        if (freshIds.length > 0 || exitingNotepads.size === 0 && midExitMap.size === 0) {
            renderNotepadLists(currentNotepadId);
        } else if (activeToRestore) {
            document.querySelectorAll('#directory-tree .sidebar-item-wrapper.active').forEach(el => el.classList.remove('active'));
            findSidebarNotepadRow(activeToRestore.notepad.id)?.classList.add('active');
        }

        const scrollContainer = document.getElementById('directory-tree');
        if (motion) {
            list.forEach((entry, idx) => {
                const id = entry?.notepad?.id;
                if (!id) return;
                const mid = midExitMap.get(id);
                const rowEl = (mid?.rowEl?.isConnected ? mid.rowEl : null) || findSidebarNotepadRow(id);
                if (!rowEl) return;
                motion.animateIn(rowEl, {
                    delay: motion.batchDelay(idx),
                    fromState: mid?.fromState || null,
                    listContainer: rowEl.parentElement,
                    rowSelector: '.sidebar-item-wrapper',
                    scrollContainer
                });
            });
        }

        try {
            await Promise.all(list.map(async (entry) => {
                if (entry.deletePromise) {
                    await entry.deletePromise.catch(() => {});
                }
                if (entry.trashId) {
                    await restoreTrashItemSilently(entry.trashId);
                }
            }));
        } catch (err) {
            console.error('Failed to restore notepad on undo:', err);
            toaster.show('撤销恢复失败，可在设置垃圾桶中手动恢复', 'error', false, 2800);
        } finally {
            setTimeout(() => {
                list.forEach(entry => {
                    if (entry?.notepad?.id) restoringNotepadIds.delete(entry.notepad.id);
                });
            }, 1500);
        }
    }

    async function doDeleteNotepad() {
        if (!notepadIdToDelete) return;
        const id = notepadIdToDelete;
        hideModal(deleteModal);
        notepadIdToDelete = null;
        await deleteNotepadById(id);
    }

    function downloadNotepad(extension) {
        const name = getCurrentNotepadName();
        const blob = new Blob([editor.value], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${name}.${extension}`;
        a.click();
        URL.revokeObjectURL(url);
        toaster.show('正在导出…');
    }

    let jsZipLoader = null;
    async function ensureJSZip() {
        if (typeof JSZip !== 'undefined') return JSZip;
        jsZipLoader ||= new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
            script.async = true;
            script.onload = () => resolve(window.JSZip);
            script.onerror = () => reject(new Error('JSZip failed to load'));
            document.head.appendChild(script);
        });
        return jsZipLoader;
    }

    async function exportAllAsZip() {
        try {
            await ensureJSZip();
        } catch (_error) {
            toaster.show('ZIP 打包组件未就绪，请检查网络后重试', 'error');
            return;
        }
        const zip = new JSZip();
        toaster.show('正在打包全部文章…', 'info');
        try {
            for (const notepad of currentNotepads) {
                const response = await fetchWithPin('/api/notes/' + notepad.id);
                if (!response.ok) continue;
                const data = await response.json();
                const filename = (notepad.name || 'untitled').replace(/[\/\\?%*:|"<>]/g, '_');
                zip.file(`${filename}.md`, data.content || '');
            }
            const blob = await zip.generateAsync({ type: 'blob' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `dumbpad-export-${new Date().toISOString().split('T')[0]}.zip`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            toaster.show('全部文章导出完成', 'success');
        } catch (err) {
            console.error('ZIP Export Error:', err);
            toaster.show('打包导出失败，请重试', 'error');
        }
    }

    async function printNotepad() {
        const name = getCurrentNotepadName();
        const printWindow = window.open('', '_blank');
        try {
            const data = await previewManager.preparePrintContent(editor.value, name, settingsManager.getSettings(), currentTheme);
            printWindow.document.write(`<html><head><title>${escapeHtml(name)}</title><style>${data.mainStyles}${data.previewStyles}${data.highlightStyles}${data.printStyles}</style></head><body>${data.formattedContent}</body></html>`);
            printWindow.document.close();
            setTimeout(() => { printWindow.print(); printWindow.close(); }, 250);
        } catch (error) {
            printWindow.close();
        }
    }

    let selectionToken = 0;
    let activeNotepadLoaded = false;
    async function openEditorView() {
        const shouldReloadList = currentNotepads.length === 0 || editorNeedsListRefresh;
        if (shouldReloadList) {
            editorNeedsListRefresh = false;
            await loadNotepads({ loadCurrentNote: false, silent: true });
        }
        const target = hasResolvedInitialNotepad
            ? (findNotepadByIdOrName(currentNotepads, currentNotepadId)?.id || getFallbackNotepadId(currentNotepads))
            : handleQueryParameterSelection(currentNotepads, loadStartupCache()?.noteHistory);
        if (target) {
            hasResolvedInitialNotepad = true;
            const alreadyLoadedSame = target === currentNotepadId && activeNotepadLoaded;
            await selectNotepad(target);
            if (alreadyLoadedSame || editorNeedsReconcile) {
                editorNeedsReconcile = false;
                void reconcileCurrentNote('workspace_return', { force: true });
            }
        } else {
            await ensureEditor();
        }
    }

    function initializeWorkspaceRouter() {
        workspaceRouter = new WorkspaceRouter({
            editorView: document.querySelector('main.three-column-layout'),
            editorMain: document.getElementById('editor-main'),
            thoughtsView: document.getElementById('thoughts-view'),
            todayView: document.getElementById('today-drafts-view'),
            floatingActions,
            ensureThoughts: ensureThoughtsManager,
            ensureToday: ensureInstantDraftsManager,
            openEditorView,
            isUnifiedWorkbench: () => Boolean(desktopWorkbench?.isActive()),
            onBeforeWorkspaceChange: (previousWorkspace, nextWorkspace) => {
                if (previousWorkspace === 'editor' && nextWorkspace !== 'editor' && document.body.classList.contains('canvas-active')) {
                    void closeCanvasSurface({ skipFlush: false, updateHash: false });
                    return;
                }
                if (previousWorkspace === 'editor' && nextWorkspace !== 'editor'
                    && activeNotepadLoaded && isValidNotepadId(currentNotepadId)) {
                    // 必须在 editorView 被 display:none 隐藏之前读取并落盘滚动位置与当前文章，
                    // 否则隐藏后 scrollTop 归零，退出重进切回文章时会丢失阅读位置。
                    flushPendingNoteSave();
                    persistCurrentEditorScroll(currentNotepadId);
                    persistCurrentRenderedSnapshot();
                    noteSyncController.flushPendingCacheWrite();
                }
            },
            onHashRouteChange: (hash, workspace) => handleCanvasHashRoute(hash, workspace),
            onWorkspaceChange: (workspace) => {
                if (workspace === 'editor') {
                    teardownMobileSidebarHost({ immediate: true });
                }
                desktopWorkbench?.syncWorkspace(workspace);
                applyWorkspaceHeaderTitle(workspace);
                readingProgressController?.syncNow();
                updateConflictIndicators();
            }
        });
        document.querySelector('#header-title h1')?.addEventListener('click', () => {
            if (workspaceRouter.activeWorkspace !== 'editor') workspaceRouter.navigate('editor');
        });
        return workspaceRouter;
    }

    function ensureClipboardImport() {
        if (clipboardImportCoordinator) return Promise.resolve(clipboardImportCoordinator);
        if (!clipboardImportLoader) {
            clipboardImportLoader = Promise.all([
                import('./managers/import-target-registry.js'),
                import('./managers/clipboard-import-coordinator.js'),
            ]).then(([{ ImportTargetRegistry }, { ClipboardImportCoordinator }]) => {
                const registry = new ImportTargetRegistry();
                registry.register({
                    id: 'article',
                    confirmLabel: '创建文章',
                    importText: async text => {
                        await workspaceRouter?.navigate('editor');
                        return createNotepad({ content: text, throwOnError: true });
                    }
                });
                registry.register({
                    id: 'today',
                    confirmLabel: '保存到即时草稿',
                    importText: async text => {
                        await workspaceRouter?.navigate('today');
                        const manager = await ensureInstantDraftsManager();
                        return manager.addImportedText(text);
                    }
                });
                registry.register({
                    id: 'thoughts',
                    confirmLabel: '保存为 Thought',
                    importText: async text => {
                        await workspaceRouter?.navigate('thoughts');
                        const manager = await ensureThoughtsManager();
                        manager.openQuickAdd({ initialText: text });
                        return true;
                    }
                });
                clipboardImportCoordinator = new ClipboardImportCoordinator({ registry, toaster });
                return clipboardImportCoordinator;
            }).catch((error) => {
                clipboardImportLoader = null;
                throw error;
            });
        }
        return clipboardImportLoader;
    }

    function bindLazyClipboardImportTrigger() {
        document.getElementById('clipboard-import-trigger')?.addEventListener('click', () => {
            if (clipboardImportCoordinator) return;
            void ensureClipboardImport().then((c) => c.open({ readClipboard: true })).catch(() => {});
        }, { once: true });
    }

    // Fully tear down the mobile sidebar overlay. Every path that closes the
    // sidebar must also clear body.mobile-sidebar-open (and restore the thoughts
    // sidebar host), otherwise the CSS that hides the floating actions while the
    // sidebar is open leaves the FAB permanently hidden -- e.g. after tapping a
    // notepad on mobile, which previously only removed the `visible` classes.
    function closeMobileSidebar() {
        document.getElementById('sidebar-left')?.classList.remove('visible');
        syncMobileSidebarBodyState();
        teardownMobileSidebarHost();
        desktopWorkbench?.syncDrawerCloseFromDom?.();
    }

    // —— 全局搜索跳转的落地执行 ——
    // 时序坑：笔记是「缓存先渲染、远端刷新随后改写 editor.value」的流程，
    // 一次性的 setTimeout 跳转要么落在还没内容的编辑器上（无缓存场景）、
    // 要么刚加的高亮被随后的内容写入抹掉（缓存过期场景）。改为：带重试的
    // 跳转（编辑器可跳即跳），且远端内容真正写入编辑器后的短暂窗口内
    // 受控重放一次，保证高亮落在最终内容上。
    let activeSearchJump = null;
    function scheduleSearchJump(keywords, hitIndex) {
        activeSearchJump = {
            keywords: Array.isArray(keywords) ? keywords : [String(keywords || '')],
            hitIndex: Number(hitIndex) || 0,
            startedAt: Date.now(),
            done: false
        };
        setTimeout(trySearchJump, 100);
    }
    function trySearchJump() {
        const jump = activeSearchJump;
        if (!jump || jump.done) return;
        if (Date.now() - jump.startedAt > 3500) {
            activeSearchJump = null;
            return;
        }
        let ok = false;
        try {
            ok = Boolean(editorInstance?.jumpToKeyword(jump.keywords, jump.hitIndex));
        } catch (_error) {
            ok = false;
        }
        if (ok) {
            jump.done = true;
            return;
        }
        setTimeout(trySearchJump, 180);
    }
    function replaySearchJumpAfterContentWrite() {
        const jump = activeSearchJump;
        if (!jump) return;
        if (Date.now() - jump.startedAt > 3500) {
            activeSearchJump = null;
            return;
        }
        jump.done = false; // 内容被改写：重放跳转，让高亮落在最终内容上
        setTimeout(trySearchJump, 50);
    }

    async function selectNotepad(id, query = "", keywordJump = null, { preserveWorkspace = false } = {}) {
        const selectedNotepad = findNotepadByIdOrName(currentNotepads, id);
        if (!selectedNotepad) return;
        if (!preserveWorkspace && typeof workspaceRouter !== 'undefined' && workspaceRouter && workspaceRouter.activeWorkspace !== 'editor') {
            await workspaceRouter.navigate?.('editor');
        }
        if (document.body.classList.contains('canvas-active') || activeCanvasId) {
            await closeCanvasSurface({ skipFlush: false, updateHash: true });
            if (selectedNotepad.id === currentNotepadId && activeNotepadLoaded && !query) return;
        }
        if (selectedNotepad.id === currentNotepadId && activeNotepadLoaded && !query) return;
        editorPerformanceSwitchToken = editorPerformanceMonitor.beginSwitch();
        const token = ++selectionToken;
        // Flush any pending debounced save for the current notepad before
        // switching. performSaveNotes guards on currentNotepadId ===
        // targetNotepadId, so once currentNotepadId changes the pending save
        // would be skipped — leaving the old notepad with unsynced content.
        flushPendingNoteSave();
        cancelScheduledScrollSave();
        if (activeNotepadLoaded || bootPreviewActive) {
            persistCurrentRenderedSnapshot();
            persistCurrentEditorScroll(currentNotepadId);
        }
        editorInstance?.cancelScrollRestoreSettle?.();
        currentNotepadId = selectedNotepad.id;
        cacheNotepads(null, currentNotepadId, { deferPersist: true });
        activeNotepadLoaded = false;
        applyCurrentNotepadTitle();
        
        // --- UI Visibility ---
        if (currentNotepadId) {
            showEditingSurface();
        } else {
            const emptyState = document.getElementById('empty-state');
            const hybridEditor = document.getElementById('hybrid-editor');
            emptyState.style.display = 'flex';
            hybridEditor.style.display = 'none';
            deactivateBootPreview();
            deactivateBootEditor();
            readingProgressController?.syncNow();
            // No valid notepad selected — avoid any further loading/rendering
            return;
        }

        // Hide mobile sidebar on selection (full teardown so the FAB reappears)
        closeMobileSidebar();

        await loadNotes(currentNotepadId, { deferRemote: true });
        if (token !== selectionToken) return;
        activeNotepadLoaded = true;
        void reconcileCurrentNote('selection');
        restoreEditorCaretForNotepad(currentNotepadId);

        const schedulePostLoadWork = () => {
            if (token !== selectionToken || currentNotepadId !== selectedNotepad.id) return;
            // Rebuild TOC immediately when right sidebar is open (even on Chat/Ledger tabs!)
            // so headingIds for AI provenance chips and Chat activeSectionSlug never stay stale from previous note.
            const rightPanelActive = isArticleTocVisible() || Boolean(desktopWorkbench?.isActive?.() && !document.getElementById('sidebar-right')?.classList.contains('is-desktop-collapsed'));
            if (rightPanelActive) {
                updateToC();
            } else {
                tocDirtyWhileHidden = true;
                scheduleIdleTask(() => {
                    if (token === selectionToken && currentNotepadId === selectedNotepad.id && tocDirtyWhileHidden) {
                        updateToC();
                    }
                });
            }
            coauthorManager?.onNoteOpened(selectedNotepad.id);
            scheduleIdleTask(() => {
                if (token === selectionToken && currentNotepadId === selectedNotepad.id) {
                    persistCurrentRenderedSnapshot();
                }
            });
        };
        if (editorInstance?.hasPendingHydration?.()) {
            editorInstance.whenHydrated().then(schedulePostLoadWork, schedulePostLoadWork);
        } else {
            requestAnimationFrame(schedulePostLoadWork);
        }

        applyCurrentNotepadTitle();

        if (query) {
            // 多关键词查询跳转按全局命中序号定位；编辑器可能尚未就绪，
            // 由 scheduleSearchJump 的重试/重放机制保证最终落地。
            const keywords = Array.isArray(keywordJump?.keywords) && keywordJump.keywords.length
                ? keywordJump.keywords
                : [query];
            const hitIndex = Number.isFinite(Number(keywordJump?.hitIndex)) ? Number(keywordJump.hitIndex) : 0;
            scheduleSearchJump(keywords, hitIndex);
        }
        // editor.focus(); // Disabled to allow opening in full preview mode
        const name = getCurrentNotepadName();
        updateUrlWithNotepad(name);
    }

    async function selectNextNotepad(forward = true, options = {}) {
        if (currentNotepads.length === 0) return currentNotepadId;
        const currentIdx = Math.max(0, currentNotepads.findIndex(p => p.id === currentNotepadId));
        const nextIdx = forward ? (currentIdx + 1) % currentNotepads.length : (currentIdx - 1 + currentNotepads.length) % currentNotepads.length;
        const nextId = currentNotepads[nextIdx].id;
        await selectNotepad(nextId, '', null, options);
        return nextId;
    }

    function restoreSavedAppearancePreview() {
        const saved = settingsManager.loadSettings();
        applySettings(saved, { persistCache: false });
    }

    let editorFocusedBeforeModal = false;
    let modalReturnFocus = null;
    function hideModal(modal, msg) {
        if (!modal) return;
        if (modal === settingsModal) {
            hideHeatmapPopover();
            attachmentRenameMod?.closeActiveAttachmentRename?.();
            restoreSavedAppearancePreview();
        }
        modal.classList.remove('visible');
        if (msg) toaster.show(msg);
        const shouldRestoreEditor = editorFocusedBeforeModal
            && !window.matchMedia?.('(max-width: 980px)')?.matches
            && !window.matchMedia?.('(pointer: coarse)')?.matches;
        editorFocusedBeforeModal = false;
        const returnTarget = modalReturnFocus;
        modalReturnFocus = null;
        if (shouldRestoreEditor) {
            editor.focus();
        } else if (returnTarget && document.contains(returnTarget) && returnTarget !== document.body) {
            try {
                returnTarget.focus({ preventScroll: true });
            } catch (_err) {}
        }
    }

    function showModal(modal, focusEl) {
        if (!modal) return;
        if (!document.querySelector('.modal.visible')) {
            modalReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            editorFocusedBeforeModal = Boolean(
                editorInstance?.editorHasFocus?.()
                || (editorInstance?.sourceMode && document.activeElement === editorInstance?.getSourceTextarea?.())
                || (bootEditorActive && bootEditor && document.activeElement === bootEditor)
            );
        }
        closeAllModals();
        modal.classList.add('visible');
        if (focusEl) focusEl.focus();
    }

    function closeAllModals() {
        if (settingsModal?.classList.contains('visible')) {
            hideHeatmapPopover();
            attachmentRenameMod?.closeActiveAttachmentRename?.();
            restoreSavedAppearancePreview();
        }
        document.querySelectorAll('.modal').forEach(m => m.classList.remove('visible'));
    }

    function hasBlockingOverlayOpen() {
        return Boolean(
            document.querySelector('.modal.visible, #modal-overlay.open, .intelligence-modal-overlay.is-open, .dp-intel-backdrop.is-open, .command-palette-overlay.active, #universal-confirmation-modal.visible, #clipboard-import-dialog:not([hidden]), .coauthor-drawer.is-open')
            || (document.getElementById('attachment-rename-popover')?.hidden === false)
        );
    }

    function addEventListeners() {
        // --- Global search palette (Ctrl+F / Ctrl+K) ---
        // 按需懒加载搜索面板模块（仅在首次触发快捷键/按钮/?action=search 时载入），
        // 首屏冷启动零解析成本，不改变结果注册表与跳转契约。
        const ensureCommandSearch = () => {
            if (!commandSearchLoader) {
                commandSearchLoader = Promise.all([
                    import('./managers/command-search/command-search-manager.js'),
                    import('./managers/command-search/result-type-registry.js'),
                ]).then(([{ createCommandSearchManager }, { registerResultType }]) => {
                    registerResultType('notepad', {
                        label: '文章',
                        badgeClass: 'badge-notepad',
                        jump: (result, ctx) => selectNotepad(result.id, ctx.query, { keywords: ctx.keywords, hitIndex: ctx.hitIndex })
                    });
                    registerResultType('thought', {
                        label: 'Thought',
                        badgeClass: 'badge-thought',
                        jump: (result, ctx) => revealThoughtFromSearch(result.id, ctx.keywords)
                    });
                    // 即时草稿：服务端已改发 `instant_draft`；`today_draft` 是改名前的
                    // 旧值，注册表同时保留，避免缓存中的旧响应落到「其他」徽标。
                    const instantDraftResultType = {
                        label: '即时草稿',
                        badgeClass: 'badge-today-draft',
                        jump: result => revealInstantDraftFromSearch(result.id)
                    };
                    registerResultType('instant_draft', instantDraftResultType);
                    registerResultType('today_draft', instantDraftResultType);
                    registerResultType('canvas', {
                        label: '画布',
                        badgeClass: 'badge-canvas',
                        jump: (result) => openCanvasById(result.id, { returnTo: null, updateHash: true })
                    });

                    const manager = createCommandSearchManager({
                        fetchJson: fetchWithPin,
                        getCurrentNotepadId: () => currentNotepadId,
                        isCurrentArticleVisible: () => (workspaceRouter?.activeWorkspace ?? 'editor') === 'editor'
                    });
                    manager.init();
                    return manager;
                }).catch((error) => {
                    commandSearchLoader = null;
                    throw error;
                });
            }
            return commandSearchLoader;
        };

        // Wire search toggle button & shortcut: editor/today → toggle command palette, thoughts → expand filter
        openCommandSearch = () => {
            void ensureCommandSearch().then((manager) => {
                if (manager.isActive) manager.close();
                else manager.open();
            }).catch(() => {
                toaster.show('搜索面板加载失败', 'error', false, 2400);
            });
        };
        document.getElementById('global-search-toggle')?.addEventListener('click', () => {
            if (thoughtsManager?.isActive) return;
            openCommandSearch?.();
        });
        window.addEventListener('keydown', (event) => {
            if ((event.ctrlKey || event.metaKey) && (event.key.toLowerCase() === 'f' || event.key.toLowerCase() === 'k')) {
                if (commandSearchLoader) return;
                event.preventDefault();
                openCommandSearch?.();
            }
        });
        document.getElementById('toggle-thoughts')?.addEventListener('click', async (event) => {
            if (thoughtsManager) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            try {
                await ensureThoughtsManager();
                window.location.hash = window.location.hash === '#thoughts' ? '' : 'thoughts';
            } catch (_error) {
                // ensureThoughtsManager already reports load errors to the user.
            }
        }, { capture: true });

        let intelligencePanel = null;
        let intelligencePanelPromise = null;
        async function ensureIntelligencePanel() {
            if (intelligencePanel) return intelligencePanel;
            if (!intelligencePanelPromise) {
                intelligencePanelPromise = import('./managers/intelligence-panel.js')
                    .then(({ createIntelligencePanel }) => {
                        intelligencePanel = createIntelligencePanel({
                            onOpenNotepad: async (noteId, { sectionSlug = '', openTab = '' } = {}) => {
                                await selectNotepad(noteId);
                                if (sectionSlug) {
                                    setTimeout(() => {
                                        editorInstance?.scrollToHeadingId?.(sectionSlug, { flash: true });
                                    }, 120);
                                }
                                if (openTab) {
                                    setTimeout(() => {
                                        if (desktopWorkbench?.isActive?.()) {
                                            desktopWorkbench.toggleRightSidebar?.(true);
                                        } else {
                                            setArticleTocDrawerVisible(true);
                                        }
                                        const tabBtn = document.querySelector(`[data-coauthor-tab="${openTab}"]`)
                                            || document.querySelector(`[data-right-tab="${openTab}"]`);
                                        tabBtn?.click?.();
                                    }, 160);
                                }
                            },
                            onOpenCanvas: (canvasId) => {
                                void openCanvasById(canvasId, { updateHash: true });
                            },
                            onOpenThoughts: async ({ thoughtId = '' } = {}) => {
                                try {
                                    const manager = await ensureThoughtsManager();
                                    await workspaceRouter?.navigate('thoughts');
                                    if (thoughtId) {
                                        await manager?.revealThoughtById?.(thoughtId);
                                    }
                                } catch (_error) {
                                    // ensureThoughtsManager already reports load errors.
                                }
                            },
                            onOpenTodayDrafts: () => {
                                window.location.hash = 'today';
                            },
                            onCreateMemoArticle: async ({ title, content, projects = [] }) => {
                                try {
                                    const created = await createNotepad({ content, throwOnError: true });
                                    if (created?.id && projects.length > 0) {
                                        await fetch(`/api/notepads/${encodeURIComponent(created.id)}/metadata`, {
                                            method: 'PATCH',
                                            headers: { 'Content-Type': 'application/json' },
                                            credentials: 'same-origin',
                                            body: JSON.stringify({ projects, status: 'active' })
                                        }).catch(() => {});
                                        await loadNotepads({ skipAutoSelect: true });
                                    }
                                    toaster.show(`已保存为文章「${title}」`, 'success');
                                } catch (err) {
                                    toaster.show(err?.message || '保存复盘文章失败', 'error');
                                }
                            },
                            onDataMutated: () => {
                                void loadNotepads({ skipAutoSelect: true });
                                void loadCanvasesList({ force: true });
                            },
                            onToast: (message, type = 'info') => {
                                toaster.show(message, type, false, 2400);
                            }
                        });
                        return intelligencePanel;
                    })
                    .catch((err) => {
                        intelligencePanelPromise = null;
                        toaster.show(err?.message || '加载计划与反思面板失败', 'error');
                        throw err;
                    });
            }
            return intelligencePanelPromise;
        }

        // 通知与整理中心（支持再次点击收回；移动端先收起左抽屉再全宽弹起）
        document.getElementById('toggle-reminders')?.addEventListener('click', async () => {
            try {
                closeMobileSidebar();
                if (intelligencePanel?.isOpen?.()) {
                    intelligencePanel.close();
                    return;
                }
                const panel = await ensureIntelligencePanel();
                await panel.open('notifications');
            } catch (_error) {}
        });

        // 轻量同步铃铛红点（同时透传到移动端左上角菜单按钮，不占顶栏位置）
        const syncRemindersBellDot = (pendingCount) => {
            const hideDot = !(Number(pendingCount) > 0);
            const dot = document.getElementById('reminders-badge-dot');
            if (dot) dot.hidden = hideDot;
            const mobileDot = document.getElementById('mobile-menu-reminders-dot');
            if (mobileDot) mobileDot.hidden = hideDot;
        };
        if (typeof window !== 'undefined') {
            window.addEventListener('dumbpad:proposals-count', (e) => {
                syncRemindersBellDot(e?.detail?.count || 0);
            });
            setTimeout(() => {
                fetch('/api/proposals?status=pending&limit=1', { cache: 'no-store', credentials: 'same-origin' })
                    .then(r => (r.ok ? r.json() : null))
                    .then(d => {
                        if (d && Array.isArray(d.proposals)) syncRemindersBellDot(d.proposals.length);
                    })
                    .catch(() => {});
            }, 1800);
        }

        // 反思（placeholder）：未来独立工作区入口，目前暂保留占位提示；
        // 可通过 DUMBPAD_HIDDEN_FLOATING_ACTIONS 配置显隐。
        document.getElementById('toggle-reflections')?.addEventListener('click', () => {
            toaster.show('反思功能开发中', 'info', false, 2200);
        });

        // 计划（placeholder）：未来独立工作区入口，目前暂保留占位提示；
        // 可通过 DUMBPAD_HIDDEN_FLOATING_ACTIONS 配置显隐。
        document.getElementById('toggle-plan')?.addEventListener('click', () => {
            toaster.show('计划功能开发中', 'info', false, 2200);
        });

        copyAllBtn.addEventListener('click', async () => {
            const raw = editor.value;
            if (!raw) return toaster.show('当前内容为空', 'info');

            // Render markdown to HTML
            const temp = document.createElement('div');
            temp.innerHTML = await renderMarkdown(raw);

            // Strip annotation badges from copy
            temp.querySelectorAll('.annotation-badge').forEach(b => b.remove());

            let html = temp.innerHTML;

            // Wrap annotations (span data-note + sub data-note-label) in <div>
            html = html.replace(/(<span\s+data-note="[^"]*?"[^>]*?>[\s\S]*?<\/span>\s*<sub\s+data-note-label[^>]*?>[\s\S]*?<\/sub>)/g, '<div>$1</div>');
            // Wrap highlights (span data-draw) in <div>
            html = html.replace(/(<span\s+data-draw[^>]*?>[\s\S]*?<\/span>)/g, '<div>$1</div>');

            // Try ClipboardItem API first (keeps HTML formatting)
            try {
                const htmlBlob = new Blob([html], { type: 'text/html' });
                const textBlob = new Blob([raw], { type: 'text/plain' });
                await navigator.clipboard.write([new ClipboardItem({ 'text/html': htmlBlob, 'text/plain': textBlob })]);
                toaster.show('已复制（含格式）', 'success');
                return;
            } catch (e) { /* fall through to DOM method */ }

            // Fallback: DOM-based copy (preserves HTML reliably)
            try {
                const clone = document.createElement('div');
                clone.innerHTML = html;
                clone.style.position = 'fixed';
                clone.style.left = '-9999px';
                document.body.appendChild(clone);
                const range = document.createRange();
                range.selectNodeContents(clone);
                const sel = window.getSelection();
                sel.removeAllRanges();
                sel.addRange(range);
                document.execCommand('copy');
                sel.removeAllRanges();
                document.body.removeChild(clone);
                toaster.show('已复制', 'success');
            } catch (err) {
                toaster.show('复制失败', 'error');
            }
        });


        copyLinkBtn.addEventListener('click', copyCurrentNotepadLink);
        if (newNotepadBtn) newNotepadBtn.addEventListener('click', () => createNotepad());
        if (newNotepadHeaderBtn) {
            newNotepadHeaderBtn.setAttribute('aria-haspopup', 'menu');
            newNotepadHeaderBtn.setAttribute('aria-expanded', 'false');
            newNotepadHeaderBtn.addEventListener('click', (event) => {
                event.stopPropagation();
                toggleNewItemPopover(newNotepadHeaderBtn);
            });
        }
        if (downloadNotepadHeaderBtn) downloadNotepadHeaderBtn.addEventListener('click', () => showModal(downloadModal, downloadClose));
        if (printNotepadHeaderBtn) printNotepadHeaderBtn.addEventListener('click', printNotepad);
        if (newNotepadSidebarBtn) newNotepadSidebarBtn.addEventListener('click', () => {
            createNotepad();
            closeMobileSidebar();
        });
        if (renameNotepadBtn) {
            renameNotepadBtn.addEventListener('click', () => {
                renameNotepadById(currentNotepadId);
            });
        }
        renameConfirm.addEventListener('click', renameNotepad);
        renameCancel.addEventListener('click', () => hideModal(renameModal));
        renameInput?.addEventListener('keydown', (e) => {
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter') {
                e.preventDefault();
                renameNotepad();
            }
        });
        renameModal?.addEventListener('click', (e) => {
            if (e.target === renameModal) hideModal(renameModal);
        });
        if (deleteNotepadBtn) {
            deleteNotepadBtn.addEventListener('click', () => deleteNotepad());
        }
        deleteConfirm.addEventListener('click', doDeleteNotepad);
        deleteCancel.addEventListener('click', () => hideModal(deleteModal));
        deleteModal?.addEventListener('click', (e) => {
            if (e.target === deleteModal) hideModal(deleteModal);
        });
        if (downloadNotepadBtn) downloadNotepadBtn.addEventListener('click', () => showModal(downloadModal, downloadClose));
        downloadTxt.addEventListener('click', () => { downloadNotepad('txt'); hideModal(downloadModal); });
        downloadMd.addEventListener('click', () => { downloadNotepad('md'); hideModal(downloadModal); });
        downloadZip.addEventListener('click', () => { exportAllAsZip(); hideModal(downloadModal); });
        downloadCancel.addEventListener('click', () => hideModal(downloadModal));
        downloadClose.addEventListener('click', () => hideModal(downloadModal));
        downloadModal.addEventListener('click', event => {
            if (event.target === downloadModal) hideModal(downloadModal);
        });
        downloadModal.addEventListener('keydown', event => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                hideModal(downloadModal);
                return;
            }
            if (event.key !== 'Tab') return;
            const focusable = [...downloadModal.querySelectorAll(
                'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
            )];
            const first = focusable[0];
            const last = focusable.at(-1);
            if (!first || !last) return;
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        });
        if (printNotepadBtn) printNotepadBtn.addEventListener('click', printNotepad);
        if (settingsButton) {
            settingsButton.addEventListener('click', () => {
                if (settingsModal?.classList.contains('visible')) {
                    hideModal(settingsModal);
                    return;
                }
                const hasConflict = settingsButton.classList.contains('has-sync-conflict');
                openSettingsModal(hasConflict ? { focusSyncPanel: true } : {});
            });
        }
        if (startupSyncStatus) {
            startupSyncStatus.addEventListener('click', (event) => {
                event.stopPropagation();
                openSettingsModal({ focusSyncPanel: true });
            });
            startupSyncStatus.addEventListener('keydown', (event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                event.stopPropagation();
                openSettingsModal({ focusSyncPanel: true });
            });
        }
        if (settingsModal) {
            settingsModal.addEventListener('click', (event) => {
                if (event.target === settingsModal) {
                    hideModal(settingsModal);
                    return;
                }
                const tabBtn = event.target.closest?.('[data-settings-tab]');
                if (tabBtn?.dataset.settingsTab) {
                    switchSettingsTab(tabBtn.dataset.settingsTab);
                    return;
                }
                const modeBtn = event.target.closest?.('[data-heatmap-mode]');
                if (modeBtn?.dataset.heatmapMode) {
                    currentSettingsHeatmapMode = modeBtn.dataset.heatmapMode;
                    renderSettingsActivityStats({ initialScroll: false });
                    return;
                }
                const cellBtn = event.target.closest?.('.settings-heatmap-cell');
                if (cellBtn) {
                    selectHeatmapCell(cellBtn);
                    return;
                }
                if (!event.target.closest?.('#settings-heatmap-popover')) {
                    hideHeatmapPopover();
                }
            });
        }
        if (settingsHeatmapGrid) {
            settingsHeatmapGrid.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                    const cell = event.target.closest?.('.settings-heatmap-cell');
                    if (cell) {
                        event.preventDefault();
                        selectHeatmapCell(cell);
                    }
                } else if (event.key === 'Escape') {
                    hideHeatmapPopover();
                }
            });
        }
        if (settingsCancel) settingsCancel.addEventListener('click', () => hideModal(settingsModal));
        if (settingsSave) settingsSave.addEventListener('click', () => {
            const saved = settingsManager.saveSettings();
            if (currentNotepadId) removeRenderedSnapshot(currentNotepadId);
            setTimeout(() => { persistCurrentRenderedSnapshot(); }, 250);
            hideModal(settingsModal, '设置已保存');
            void syncShareThemeToServer(currentTheme, saved?.appearance);
        });
        if (settingsReset) settingsReset.addEventListener('click', async () => {
            const confirmed = await confirmationManager.show({
                title: '恢复默认设置',
                message: '将主题配色、自动保存提示和打印选项重置为初始默认值，不会影响你的文章与记录。',
                confirmText: '恢复默认',
                cancelText: '取消',
                confirmType: 'danger'
            });
            if (!confirmed) return;
            const resetSettings = settingsManager.saveSettings(true);
            settingsManager.loadSettings();
            if (currentNotepadId) removeRenderedSnapshot(currentNotepadId);
            setTimeout(() => { persistCurrentRenderedSnapshot(); }, 250);
            toaster.show('已恢复默认设置', 'success');
            void syncShareThemeToServer(currentTheme, resetSettings?.appearance);
        });
        if (settingsRetryLocalSync) settingsRetryLocalSync.addEventListener('click', retryCurrentLocalSync);
        if (settingsDirtyNotes) {
            settingsDirtyNotes.addEventListener('click', (event) => {
                const item = event.target.closest('.settings-dirty-note-item');
                if (!item?.dataset.syncNoteId) return;
                selectDirtyCachedNote(item.dataset.syncNoteId);
            });
        }
        if (settingsCopyLocalContent) settingsCopyLocalContent.addEventListener('click', copyCurrentLocalContent);
        if (settingsDiscardLocalContent) settingsDiscardLocalContent.addEventListener('click', discardCurrentLocalContent);
        if (settingsConflictResolver) {
            settingsConflictResolver.addEventListener('click', (event) => {
                const pickBtn = event.target.closest('[data-conflict-pick]');
                if (pickBtn) {
                    const blockId = pickBtn.dataset.blockId;
                    const pick = pickBtn.dataset.conflictPick;
                    if (blockId && (pick === 'local' || pick === 'remote' || pick === 'both')) {
                        conflictResolverState.choices[blockId] = pick;
                        paintSettingsConflictResolver();
                    }
                    return;
                }
                const viewBtn = event.target.closest('[data-conflict-view]');
                if (viewBtn) {
                    conflictResolverState.showRaw = viewBtn.dataset.conflictView === 'raw';
                    paintSettingsConflictResolver();
                    return;
                }
                if (event.target.closest('[data-conflict-toggle-raw-full]')) {
                    conflictResolverState.showFullLocal = !conflictResolverState.showFullLocal;
                    paintSettingsConflictResolver();
                    return;
                }
                const batchBtn = event.target.closest('[data-conflict-batch]');
                if (batchBtn && conflictResolverState.analysis) {
                    const pick = batchBtn.dataset.conflictBatch;
                    if (pick === 'local' || pick === 'remote' || pick === 'both') {
                        for (const block of conflictResolverState.analysis.conflicts) {
                            conflictResolverState.choices[block.id] = pick;
                        }
                        paintSettingsConflictResolver();
                    }
                    return;
                }
                if (event.target.closest('[data-conflict-apply]')) {
                    void applyConflictResolution();
                }
            });
        }
        if (settingsCloudRefresh) settingsCloudRefresh.addEventListener('click', () => refreshCloudStatus(true));
        if (settingsSpaceList) {
            settingsSpaceList.addEventListener('click', (event) => {
                const item = event.target.closest('.settings-space-item');
                if (!item || item.disabled) return;
                selectCloudSpace(item.dataset.prefix || '');
            });
        }
        if (settingsCloudInventory) settingsCloudInventory.addEventListener('click', () => runCloudAction('inventory'));
        if (settingsImportDryRun) settingsImportDryRun.addEventListener('click', () => runCloudAction('import:dry-run'));
        if (settingsImportRun) settingsImportRun.addEventListener('click', () => runCloudAction('import:run'));
        if (settingsBackupDryRun) settingsBackupDryRun.addEventListener('click', () => runCloudAction('backup:dry-run'));
        if (settingsBackupRun) settingsBackupRun.addEventListener('click', () => runCloudAction('backup:run'));
        if (settingsDeleteDryRun) settingsDeleteDryRun.addEventListener('click', () => runCloudAction('delete:dry-run'));
        if (settingsDeleteRun) settingsDeleteRun.addEventListener('click', () => runCloudAction('delete:run'));
        if (settingsLocalOverwriteCloudDryRun) settingsLocalOverwriteCloudDryRun.addEventListener('click', () => runCloudAction('local-overwrite-s3:dry-run'));
        if (settingsLocalOverwriteCloud) settingsLocalOverwriteCloud.addEventListener('click', () => runGuidedCloudAction('local-overwrite-s3:run', 'local-overwrite-s3:dry-run'));
        if (settingsCloudOverwriteLocalDryRun) settingsCloudOverwriteLocalDryRun.addEventListener('click', () => runCloudAction('s3-overwrite-local:dry-run'));
        if (settingsCloudOverwriteLocal) settingsCloudOverwriteLocal.addEventListener('click', () => runGuidedCloudAction('s3-overwrite-local:run', 's3-overwrite-local:dry-run'));
        if (settingsAutoSyncStatus) settingsAutoSyncStatus.addEventListener('click', showAutoSyncStatus);
        if (settingsTrashRefresh) settingsTrashRefresh.addEventListener('click', () => refreshTrashList(true));
        if (settingsTrashEmpty) settingsTrashEmpty.addEventListener('click', emptyTrash);
        if (settingsTrashList) {
            settingsTrashList.addEventListener('click', (event) => {
                const button = event.target.closest('[data-trash-action]');
                const item = event.target.closest('[data-trash-id]');
                if (!button || !item) return;
                if (button.dataset.trashAction === 'restore') {
                    restoreTrashItem(item.dataset.trashId, button);
                } else if (button.dataset.trashAction === 'delete') {
                    deleteTrashItemPermanently(item.dataset.trashId, button);
                }
            });
        }
        if (settingsAssetsRefresh) settingsAssetsRefresh.addEventListener('click', () => refreshAssetsList(true));
        if (settingsAssetsList) {
            settingsAssetsList.addEventListener('keydown', (event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                const button = event.target.closest('.settings-asset-name[data-asset-action="rename"]');
                const item = event.target.closest('[data-asset-id]');
                if (!button || !item) return;
                event.preventDefault();
                promptRenameAsset(item.dataset.assetId, button);
            });
            settingsAssetsList.addEventListener('click', (event) => {
                const button = event.target.closest('[data-asset-action]');
                const item = event.target.closest('[data-asset-id]');
                if (!button || !item) return;
                if (button.dataset.assetAction === 'delete') {
                    event.preventDefault();
                    deleteAssetPermanently(item.dataset.assetId);
                } else if (button.dataset.assetAction === 'insert') {
                    event.preventDefault();
                    insertAssetIntoArticle(item.dataset.assetId);
                } else if (button.dataset.assetAction === 'rename') {
                    event.preventDefault();
                    promptRenameAsset(item.dataset.assetId, button);
                } else if (button.dataset.assetAction === 'view') {
                    event.preventDefault();
                    const asset = assetItemsById.get(item.dataset.assetId);
                    if (asset) openAssetPreview(asset, button);
                }
            });
            settingsAssetsList.addEventListener('change', (event) => {
                const checkbox = event.target.closest('[data-asset-select]');
                const item = event.target.closest('[data-asset-id]');
                if (!checkbox || !item) return;
                if (checkbox.checked) selectedAssetIds.add(item.dataset.assetId);
                else selectedAssetIds.delete(item.dataset.assetId);
                updateAssetSelectionUi();
            });
        }
        if (settingsAssetsSelectAll) {
            settingsAssetsSelectAll.addEventListener('change', () => {
                const items = settingsAssetsList ? settingsAssetsList.querySelectorAll('.settings-asset-item') : [];
                const shouldSelectAll = settingsAssetsSelectAll.checked;
                items.forEach(item => {
                    const checkbox = item.querySelector('[data-asset-select]');
                    if (shouldSelectAll) {
                        selectedAssetIds.add(item.dataset.assetId);
                        if (checkbox) checkbox.checked = true;
                    } else {
                        selectedAssetIds.delete(item.dataset.assetId);
                        if (checkbox) checkbox.checked = false;
                    }
                });
                updateAssetSelectionUi();
            });
        }
        if (settingsAssetsDeleteSelected) settingsAssetsDeleteSelected.addEventListener('click', () => deleteSelectedAssets());
        
        const readModeBtn = document.getElementById('toggle-reading-mode');
        isReadingMode = localStorage.getItem('dumbpad_reading_mode') === 'true';

        if (!readingProgressController) {
            readingProgressController = new MobileReadingProgressController({
                documentRef: document,
                windowRef: window,
                isEnabled: () => (
                    isReadingMode
                    && Boolean(currentNotepadId)
                    && (workspaceRouter?.activeWorkspace ?? 'editor') === 'editor'
                    && !editorInstance?.sourceMode
                ),
            });
            readingProgressController.init();
        }

        function updateReadingMode(showToast = false) {
            if (!readModeBtn) return;
            editor.setReadingMode(isReadingMode);

            // Update icons & accessibility state
            readModeBtn.querySelector('.read-icon').style.display = isReadingMode ? 'none' : 'block';
            readModeBtn.querySelector('.edit-icon').style.display = isReadingMode ? 'block' : 'none';
            readModeBtn.classList.toggle('active', isReadingMode);
            readModeBtn.setAttribute('aria-pressed', String(isReadingMode));
            const nextTip = isReadingMode ? '退出阅读模式 (Alt+R)' : '切换阅读模式 (Alt+R)';
            readModeBtn.setAttribute('data-tooltip', nextTip);
            readModeBtn.setAttribute('aria-label', isReadingMode ? '退出阅读模式' : '切换阅读模式');

            if (isReadingMode) {
                document.body.classList.add('reading-mode-active');
            } else {
                document.body.classList.remove('reading-mode-active');
            }
            if (bootPreviewActive && bootPreview) {
                bootPreview.classList.toggle('is-reading-mode', isReadingMode);
            }
            readingHeadroom.reset();
            applyCurrentNotepadTitle();

            updateToC(); // Update TOC when toggling mode
            readingProgressController?.syncNow();

            localStorage.setItem('dumbpad_reading_mode', isReadingMode);
            if (showToast) {
                toaster.show(isReadingMode ? '已进入阅读模式' : '已进入编辑模式', 'info');
            }
        }

        if (readModeBtn) {
            readModeBtn.addEventListener('click', () => {
                isReadingMode = !isReadingMode;
                updateReadingMode(true);
            });
        }

        /* ---------------- 源码模式（整篇 Markdown 原文编辑） ----------------
         * 适配器的 setSourceMode 早就实现了（textarea 承载原文，切回时 setValue 重新
         * 解析），这里补悬浮按钮入口 + 状态持久化。两个互斥关系必须处理：
         * 1) 阅读模式下编辑器是 setEditable(false)，源码 textarea 虽仍可写，但退出源码
         *    时 setValue 会重解析整篇——所以在阅读模式点源码，先退出阅读模式再进源码；
         * 2) 源码模式里没有渲染 DOM，目录的片段子条目扫不到东西，切回后必须补一次
         *    updateToC，否则目录会停在「本文暂无标题目录」。
         * updateSourceModeUi / restoreSourceModeIfRequested 定义在文件前部（编辑器
         * 代理之后）：ensureEditor 的恢复回调也要用它们，不能依赖后段声明。
         */
        const sourceModeBtn = document.getElementById('toggle-source-mode');

        // 与阅读模式、目录重建耦合的切换实现：留在本作用域（能用
        // updateReadingMode / updateToC），并通过钩子暴露给前部的按钮逻辑。
        function setSourceMode(active, { persist = true } = {}) {
            if (!editorInstance) return;
            // 互斥：进源码前先离开阅读模式（阅读模式只读，源码模式要能改）。
            if (active && isReadingMode) {
                isReadingMode = false;
                updateReadingMode(false);
            }
            editor.setSourceMode(active);
            if (persist) storageManager.save(SOURCE_MODE_KEY, active);
            updateSourceModeUi();
            if (!active) {
                // 切回渲染：正文已由 setValue 重解析，目录必须重建。
                updateToC();
            }
            readingProgressController?.syncNow();
        }
        applySourceMode = setSourceMode;

        // 绑定悬浮按钮入口。切换/恢复逻辑在前部（toggleSourceMode 等）。
        if (sourceModeBtn) {
            sourceModeBtn.addEventListener('click', () => {
                void toggleSourceMode();
            });
        }

        if (themeToggle) {
            themeToggle.setAttribute('aria-pressed', String(currentTheme === 'dark'));
            themeToggle.addEventListener('click', () => {
                currentTheme = currentTheme === 'dark' ? 'light' : 'dark';
                themeToggle.setAttribute('aria-pressed', String(currentTheme === 'dark'));
                document.documentElement.setAttribute('data-theme', currentTheme);
                syncThemeColorMeta(currentTheme);
                previewManager.updateHighlightTheme(currentTheme);
                storageManager.save(THEME_KEY, currentTheme);
                try {
                    localStorage.removeItem('dumbpad_share_theme');
                } catch (_err) {}
                const activeSettings = settingsModal?.classList.contains('visible')
                    ? settingsManager.getInputValues()
                    : settingsManager.getSettings();
                applySettings(activeSettings, { persistCache: false });
                if (currentNotepadId) removeRenderedSnapshot(currentNotepadId);
                setTimeout(() => { persistCurrentRenderedSnapshot(); }, 250);
                void syncShareThemeToServer(currentTheme, activeSettings?.appearance);
            });
        }

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                // 按浮层从高到低每次仅关闭最顶层，避免一次按键穿透多层窗口
                if (e.defaultPrevented) return;
                if (document.getElementById('universal-confirmation-modal')?.classList.contains('visible')) return;
                if (document.getElementById('attachment-rename-popover')?.hidden === false) return;
                if (document.getElementById('modal-overlay')?.classList.contains('open')) return;
                if (intelligencePanel?.isOpen?.()) return;
                if (document.querySelector('.coauthor-drawer.is-open, .coauthor-keypoint-modal:not([hidden])')) return;
                if (clipboardImportCoordinator?.isOpen?.()) return;
                if (document.querySelector('.command-palette-overlay.active')) return;
                if (settingsHeatmapPopover && !settingsHeatmapPopover.hidden) {
                    e.preventDefault();
                    hideHeatmapPopover();
                    return;
                }
                const topmostModal = [deleteModal, renameModal, downloadModal, settingsModal]
                    .find((modal) => modal?.classList?.contains('visible'));
                if (topmostModal) {
                    e.preventDefault();
                    hideModal(topmostModal);
                    return;
                }
                if (document.getElementById('sidebar-left')?.classList.contains('visible')
                    || document.getElementById('sidebar-right')?.classList.contains('visible')) {
                    e.preventDefault();
                    setMobileSidebarVisible(false);
                    setArticleTocDrawerVisible(false);
                    return;
                }
                if (document.body.classList.contains('fab-expanded')) {
                    e.preventDefault();
                    document.body.classList.remove('fab-expanded');
                    document.getElementById('fab-toggle-group')?.setAttribute('aria-expanded', 'false');
                }
                return;
            }
            if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === 'Space') {
                e.preventDefault();
                if (clipboardImportCoordinator?.isOpen?.()) {
                    clipboardImportCoordinator.close();
                } else if (clipboardImportCoordinator) {
                    clipboardImportCoordinator?.open({ readClipboard: true });
                } else {
                    void ensureClipboardImport().then((c) => c.open({ readClipboard: true })).catch(() => {});
                }
                return;
            }
            const inEditorWorkspace = (workspaceRouter?.activeWorkspace ?? 'editor') === 'editor'
                && !document.body.classList.contains('canvas-active');
            if (hasBlockingOverlayOpen()) return;
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                if (!inEditorWorkspace) return;
                e.preventDefault();
                editorInstance?.flushPendingInput?.();
                clearTimeout(saveTimeout);
                saveTimeout = null;
                saveNotes(editor.value, false, true);
                return;
            }
            if ((e.ctrlKey || e.metaKey) && e.altKey && e.key === 'ArrowDown') {
                if (!inEditorWorkspace) return;
                e.preventDefault();
                selectNextNotepad(true);
                return;
            }
            if ((e.ctrlKey || e.metaKey) && e.altKey && e.key === 'ArrowUp') {
                if (!inEditorWorkspace) return;
                e.preventDefault();
                selectNextNotepad(false);
                return;
            }
            if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'r') {
                if (!inEditorWorkspace) return;
                e.preventDefault();
                isReadingMode = !isReadingMode;
                updateReadingMode(true);
            }
        });

        window.addEventListener('pagehide', () => {
            if ((workspaceRouter?.activeWorkspace ?? 'editor') === 'editor' && !document.body.classList.contains('canvas-active')) {
                persistCurrentRenderedSnapshot();
                persistCurrentEditorScroll(currentNotepadId);
            }
            if (document.body.classList.contains('canvas-active')) {
                void canvasManager?.flushSave?.({ keepalive: true });
            }
            noteSyncController.flushPendingCacheWrite();
            // 防抖加长后，关闭/切后台时把还在窗口内的输入立即送出
            // （keepalive 让请求在页面卸载后仍能完成；失败由本地脏缓存
            // + 下次启动同步兜底）。
            flushPendingNoteSave();
        });

        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') {
                if ((workspaceRouter?.activeWorkspace ?? 'editor') === 'editor' && !document.body.classList.contains('canvas-active')) {
                    persistCurrentRenderedSnapshot();
                    persistCurrentEditorScroll(currentNotepadId);
                }
                if (document.body.classList.contains('canvas-active')) {
                    void canvasManager?.flushSave?.({ keepalive: true });
                }
                noteSyncController.flushPendingCacheWrite();
                flushPendingNoteSave();
                return;
            }
            if (document.visibilityState === 'visible') {
                if (document.body.classList.contains('canvas-active')) {
                    void canvasManager?.reconcileNow?.();
                    return;
                }
                if ((workspaceRouter?.activeWorkspace ?? 'editor') !== 'editor') {
                    editorNeedsReconcile = true;
                    editorNeedsListRefresh = true;
                    return;
                }
                void reconcileCurrentNote('visibilitychange', { force: true });
            }
        });

        window.addEventListener('pageshow', (event) => {
            if (!event?.persisted) return;
            if ((workspaceRouter?.activeWorkspace ?? 'editor') !== 'editor') {
                editorNeedsReconcile = true;
                editorNeedsListRefresh = true;
                return;
            }
            void reconcileCurrentNote('pageshow', { force: true });
        });

        window.addEventListener('popstate', (e) => {
            const id = new URLSearchParams(window.location.search).get('id');
            if (id) {
                const found = currentNotepads.find(n => n.id === id || n.name.toLowerCase() === id.toLowerCase());
                if (found && found.id !== currentNotepadId) selectNotepad(found.id, '', null, { preserveWorkspace: true });
            }
        });

        const overlay = document.getElementById('sidebar-overlay');
        const sidebarLeft = document.getElementById('sidebar-left');
        const mobileSidebarHost = document.querySelector('main.three-column-layout');

        const setMobileSidebarVisible = (visible) => {
            if (!sidebarLeft) return;
            if (visible) {
                ensureMobileDrawerGestures();
                if (currentNotepads.length === 0 && !isInitialLoad) {
                    void loadNotepads({ loadCurrentNote: false });
                }
                if (mobileSidebarHostCloseTimer) {
                    clearTimeout(mobileSidebarHostCloseTimer);
                    mobileSidebarHostCloseTimer = null;
                }
                const needsHost = Boolean(mobileSidebarHost)
                    && (document.body.classList.contains('thoughts-mode') || document.body.classList.contains('today-drafts-mode'));
                if (needsHost && !mobileSidebarHost.classList.contains('mobile-sidebar-host')) {
                    if (!mobileSidebarHost.dataset.sidebarRestoreDisplay) {
                        mobileSidebarHost.dataset.sidebarRestoreDisplay = mobileSidebarHost.style.display || '';
                    }
                    mobileSidebarHost.style.display = 'block';
                    mobileSidebarHost.classList.add('mobile-sidebar-host');
                    // Force one layout pass so the drawer slides smoothly from its closed offscreen position.
                    void sidebarLeft.offsetWidth;
                }
            }

            sidebarLeft.classList.toggle('visible', visible);
            syncMobileSidebarBodyState();
            desktopWorkbench?.syncDrawerCloseFromDom?.();
            if (visible) {
                readingHeadroom.reset();
                return;
            }
            teardownMobileSidebarHost();
        };

        document.getElementById('mobile-menu-toggle')?.addEventListener('click', () => {
            setMobileSidebarVisible(!sidebarLeft.classList.contains('visible'));
        });

        document.getElementById('close-sidebar-left')?.addEventListener('click', () => {
            setMobileSidebarVisible(false);
        });

        overlay?.addEventListener('click', () => {
            setMobileSidebarVisible(false);
            setArticleTocDrawerVisible(false);
        });

        document.getElementById('toggle-article-toc')?.addEventListener('click', () => {
            const side = document.getElementById('sidebar-right');
            setArticleTocDrawerVisible(!side?.classList.contains('visible'));
        });

        document.getElementById('close-sidebar-right')?.addEventListener('click', () => {
            setArticleTocDrawerVisible(false);
        });

        // Collapse the mobile floating-action group behind a single "more"
        // toggle. Expansion is intentionally transient: every fresh page load
        // (including a PWA refresh) starts collapsed to save screen space,
        // and tapping anywhere outside the group collapses it again.
        const applyFabExpanded = (expanded) => {
            document.body.classList.toggle('fab-expanded', expanded);
            document.getElementById('fab-toggle-group')?.setAttribute('aria-expanded', String(expanded));
            if (expanded) readingHeadroom.reset();
        };
        applyFabExpanded(false);
        document.getElementById('fab-toggle-group')?.addEventListener('click', () => {
            applyFabExpanded(!document.body.classList.contains('fab-expanded'));
        });
        document.addEventListener('pointerdown', (event) => {
            if (!document.body.classList.contains('fab-expanded')) return;
            if (event.target.closest?.('.floating-actions')) return;
            applyFabExpanded(false);
        }, true);

        setupSidebarTabs();
        setupDirectoryTitleSearch();

        if (readModeBtn) {
            updateReadingMode(false);
        }

        // Scroll Helper Logic
        // Icon follows scroll direction: scrolling down → ↓↓, scrolling up → ↑↑
        let scrollDir = 'down';
        const scheduleScrollPositionSave = () => {
            if (!(activeNotepadLoaded || bootPreviewActive)) return;
            if ((workspaceRouter?.activeWorkspace ?? 'editor') !== 'editor') return;
            if (!currentNotepadId || editorInstance?.isRestoringScroll?.()) return;
            const targetId = currentNotepadId;
            cancelScheduledScrollSave();
            scrollPositionSaveTimeout = setTimeout(() => {
                scrollPositionSaveTimeout = null;
                if (!(activeNotepadLoaded || bootPreviewActive)) return;
                if ((workspaceRouter?.activeWorkspace ?? 'editor') !== 'editor') return;
                if (currentNotepadId !== targetId || editorInstance?.isRestoringScroll?.()) return;
                persistCurrentEditorScroll(targetId);
            }, 180);
        };

        if (scrollBtn) {
            const scrollStateByTarget = new WeakMap();
            const getActiveScrollTarget = () => {
                const sourceEditor = document.querySelector('.typora-editor-shell.is-source-mode .tiptap-source-textarea, .typora-editor-shell.is-source-mode .typora-source-editor');
                if (sourceEditor && sourceEditor.scrollHeight > sourceEditor.clientHeight + 2) return sourceEditor;

                const wysiwyg = document.querySelector('#hybrid-editor .vditor-wysiwyg')
                    || document.querySelector('#boot-preview:not([hidden]) .vditor-wysiwyg');
                if (wysiwyg && wysiwyg.scrollHeight > wysiwyg.clientHeight + 2) return wysiwyg;

                const thoughtsArea = document.querySelector('.thoughts-scroll-area');
                if (thoughtsArea && thoughtsArea.offsetParent !== null && thoughtsArea.scrollHeight > thoughtsArea.clientHeight + 2) return thoughtsArea;

                return document.scrollingElement || document.documentElement;
            };

            const updateIcon = () => {
                const label = scrollDir === 'down' ? '滚动到底部' : '回到顶部';
                scrollBtn.setAttribute('title', label);
                scrollBtn.setAttribute('aria-label', label);
                if (scrollDir === 'down') {
                    scrollBtn.innerHTML = `
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <path d="M7 13l5 5 5-5M7 6l5 5 5-5"></path>
                        </svg>`;
                } else {
                    scrollBtn.innerHTML = `
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <path d="M7 11l5-5 5 5M7 18l5-5 5 5"></path>
                    </svg>`;
                }
            };
            updateIcon();

            const updateScrollDirection = (el) => {
                if (!el) return;
                const y = el.scrollTop;
                const maxScroll = el.scrollHeight - el.clientHeight;
                if (maxScroll <= 0) return;
                const previous = scrollStateByTarget.get(el);
                if (previous && y === previous.y) return;

                let dir;
                if (y <= 2) {
                    dir = 'down';
                } else if (y >= maxScroll - 2) {
                    dir = 'up';
                } else {
                    dir = !previous || y > previous.y ? 'down' : 'up';
                }
                scrollStateByTarget.set(el, { y, dir });
                if (scrollDir !== dir) {
                    scrollDir = dir;
                    updateIcon();
                }
            };

            const handleScroll = (event) => {
                const target = event.target === document
                    ? (document.scrollingElement || document.documentElement)
                    : event.target;
                if (!(target instanceof HTMLElement)) return;
                if (!target.matches('.vditor-wysiwyg, .tiptap-source-textarea, .typora-source-editor, .thoughts-scroll-area') &&
                    target !== document.scrollingElement && target !== document.documentElement) {
                    return;
                }
                updateScrollDirection(target);
                readingHeadroom.sync(target);
                if (target.matches('.vditor-wysiwyg, .tiptap-source-textarea, .typora-source-editor')
                    || target === document.scrollingElement
                    || target === document.documentElement) {
                    scheduleScrollPositionSave();
                }
            };

            // Scroll does not bubble, but capture sees scrolls from nested
            // editors created after app startup as well as the document.
            document.addEventListener('scroll', handleScroll, true);
            window.addEventListener('scroll', () => {
                const docEl = document.scrollingElement || document.documentElement;
                updateScrollDirection(docEl);
                readingHeadroom.sync(docEl);
                scheduleScrollPositionSave();
            }, { passive: true });
            window.addEventListener('resize', () => {
                if (window.innerWidth > 767) readingHeadroom.reset();
            }, { passive: true });

            let scrollAnim = null;
            const cancelScrollAnim = () => {
                if (scrollAnim) {
                    cancelAnimationFrame(scrollAnim);
                    scrollAnim = null;
                }
            };
            // 用户主动滚轮/触摸/按键时立刻让出控制权，不与人手抢滚动条
            window.addEventListener('wheel', cancelScrollAnim, { passive: true });
            window.addEventListener('touchstart', cancelScrollAnim, { passive: true });
            window.addEventListener('pointerdown', (ev) => {
                if (!scrollBtn.contains(ev.target)) cancelScrollAnim();
            }, { passive: true });
            window.addEventListener('keydown', cancelScrollAnim, { passive: true });

            scrollBtn.addEventListener('click', () => {
                const el = getActiveScrollTarget();
                const startY = el.scrollTop;
                const maxScroll = el.scrollHeight - el.clientHeight;
                const savedDirection = scrollStateByTarget.get(el)?.dir || 'down';
                const direction = startY >= maxScroll - 2 ? 'up' : (startY <= 2 ? 'down' : savedDirection);
                const endY = direction === 'down' ? maxScroll : 0;
                const distance = endY - startY;
                if (Math.abs(distance) < 2) return;

                cancelScrollAnim();
                if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
                    el.scrollTop = endY;
                    return;
                }

                const duration = Math.min(900, Math.max(320, Math.abs(distance) / 2.6));
                const startTime = performance.now();

                const animate = (now) => {
                    const elapsed = now - startTime;
                    const progress = Math.min(1, elapsed / duration);
                    // easeOutQuart for natural deceleration
                    const eased = 1 - Math.pow(1 - progress, 4);
                    el.scrollTop = startY + distance * eased;
                    if (progress < 1) {
                        scrollAnim = requestAnimationFrame(animate);
                    } else {
                        scrollAnim = null;
                    }
                };

                scrollAnim = requestAnimationFrame(animate);
            });
        }

    }

    function setupSidebarTabs() {
        const tabDirectory = document.getElementById('tab-directory');
        const tabRecent = document.getElementById('tab-recent');
        const tabCanvases = document.getElementById('tab-canvases');

        if (tabDirectory && tabRecent) {
            tabDirectory.addEventListener('click', () => activateSidebarTab('directory'));
            tabRecent.addEventListener('click', () => activateSidebarTab('recent'));
            tabCanvases?.addEventListener('click', () => activateSidebarTab('canvases'));
        }
    }

    function setupDirectoryTitleSearch() {
        const toggle = document.getElementById('directory-search-toggle');
        const row = document.getElementById('directory-search-row');
        const input = document.getElementById('directory-search-input');
        const clear = document.getElementById('directory-search-clear');
        const directoryTab = document.getElementById('tab-directory');
        const recentTab = document.getElementById('tab-recent');
        const canvasesTab = document.getElementById('tab-canvases');
        const directoryTree = document.getElementById('directory-tree');
        const recentFiles = document.getElementById('recent-files-panel');
        const canvasesPanel = document.getElementById('canvases-list-panel');
        if (!toggle || !row || !input) return;

        const setOpen = (open) => {
            row.hidden = !open;
            toggle.setAttribute('aria-expanded', String(open));
            if (open) {
                const onCanvases = Boolean(canvasesTab?.classList.contains('active'));
                if (!onCanvases) {
                    directoryTab?.classList.add('active');
                    recentTab?.classList.remove('active');
                    canvasesTab?.classList.remove('active');
                    directoryTree?.classList.add('active');
                    recentFiles?.classList.remove('active');
                    canvasesPanel?.classList.remove('active');
                }
                requestAnimationFrame(() => input.focus());
            }
        };
        const apply = () => {
            directorySearchQuery = input.value.trim();
            clear?.toggleAttribute('hidden', !directorySearchQuery);
            renderNotepadLists(currentNotepadId);
            if (canvasesLoadedOnce || canvasesTab?.classList.contains('active')) {
                renderCanvasesSidebar();
            }
        };

        toggle.addEventListener('click', () => setOpen(row.hidden));
        input.addEventListener('input', apply);
        input.addEventListener('keydown', event => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            input.value = '';
            apply();
            setOpen(false);
            toggle.focus();
        });
        clear?.addEventListener('click', () => {
            input.value = '';
            apply();
            input.focus();
        });
        clear?.toggleAttribute('hidden', !input.value.trim());
    }

    function applySettings(s, options = {}) {
        if (!s) return;
        const aiMarkStyle = s.aiMarkStyle === 'heading-chip' || s.aiMarkStyle === 'off' ? s.aiMarkStyle : 'underline';
        document.documentElement.dataset.aiMarkStyle = aiMarkStyle;
        coauthorManager?.setMarkStyle(aiMarkStyle);
        const theme = currentTheme || document.documentElement.getAttribute('data-theme') || 'light';
        applyAppearanceSettings(s.appearance, theme, document.documentElement, {
            storage: typeof window !== 'undefined' ? window.localStorage : null,
            persistCache: Boolean(options.persistCache)
        });
    }

    async function registerServiceWorker() {
        if (!('serviceWorker' in navigator)) return;
        try {
            const registration = await navigator.serviceWorker.register('/service-worker.js', {
                updateViaCache: 'none'
            });

            // 首次检查延后至首屏渲染与业务数据同步完成后执行，避免冷重启首秒内
            // 触发 /service-worker.js 网络校验抢占主线程与移动带宽；后续保持每 5 分钟与回前台检查。
            const checkUpdate = async () => {
                try {
                    await registration.update();
                    if (registration.waiting) {
                        // New SW is waiting; tell it to skip waiting
                        registration.waiting.postMessage({ type: 'SKIP_WAITING' });
                    }
                } catch (e) { /* ignore */ }
            };
            setTimeout(checkUpdate, 3500);
            setInterval(checkUpdate, 5 * 60 * 1000);

            // Also check when app becomes visible (PWA wake from background)
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'visible') checkUpdate();
            });

            // Handle update notifications from SW
            let updateToastEl = null;
            navigator.serviceWorker.addEventListener('message', (event) => {
                const { type, version } = event.data || {};

                if (type === 'UPDATE_AVAILABLE') {
                    // Show a persistent toast; clicking it reloads the page
                    if (updateToastEl) toaster.hide(updateToastEl);
                    updateToastEl = toaster.show(
                        `新版本 ${version} 可用，点击刷新`,
                        'info',
                        true,
                        0,
                        () => window.location.reload()
                    );
                } else if (type === 'CACHE_INSTALLED') {
                    toaster.show('已缓存，离线可用', 'success', false, 3000);
                }
            });

            // If a new SW is already waiting when we load, prompt immediately
            if (registration.waiting) {
                registration.waiting.postMessage({ type: 'SKIP_WAITING' });
            }

            registration.addEventListener('updatefound', () => {
                const newWorker = registration.installing;
                newWorker?.addEventListener('statechange', () => {
                    if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                        // New SW installed but waiting; skip waiting so it activates
                        newWorker.postMessage({ type: 'SKIP_WAITING' });
                    }
                });
            });
            const warmRuntime = () => {
                const target = navigator.serviceWorker.controller || registration.active;
                target?.postMessage({
                    type: 'WARM_RUNTIME_URLS',
                    urls: ['/vendor/tiptap/tiptap.bundle.js', '/vendor/vditor/index.css']
                });
            };
            if (navigator.serviceWorker.controller || registration.active) {
                scheduleIdleTask(warmRuntime);
            }
            navigator.serviceWorker.addEventListener('controllerchange', () => {
                scheduleIdleTask(warmRuntime);
            });
        } catch (error) {
            console.warn('Service worker registration failed:', error);
        }
    }

    const RUNTIME_CONFIG_CACHE_KEY = 'dumbpad_runtime_config_v1';

    function applyRuntimeConfig(config) {
        if (!config || typeof config !== 'object') return;
        runtimeConfig = config;
        editorInstance?.setAssetMaxFileBytes(config.assetMaxFileBytes);
        if (config.siteTitle) _siteTitle = config.siteTitle;
        applyCurrentNotepadTitle();
        // 悬浮按钮黑名单（DUMBPAD_HIDDEN_FLOATING_ACTIONS）：只切 hidden 属性，
        // 节点和事件都保留，所以从配置里去掉按钮就回来了。
        const floatingActionsVisibility = applyFloatingActionsVisibility(document, config.hiddenFloatingActions);
        for (const item of floatingActionsVisibility.ignored) {
            console.warn('Ignoring hidden floating action:', item.id, '(' + item.reason + ')');
        }
    }

    function applyCachedRuntimeConfig() {
        try {
            const raw = localStorage.getItem(RUNTIME_CONFIG_CACHE_KEY);
            if (!raw) return;
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') applyRuntimeConfig(parsed);
        } catch (_err) {}
    }

    async function loadAppConfig() {
        try {
            if (!navigator.onLine) return;
            const config = await (await fetch('/api/config')).json();
            runtimeConfig = config;
            editorInstance?.setAssetMaxFileBytes(config.assetMaxFileBytes);
            if (config.siteTitle) _siteTitle = config.siteTitle;
            applyCurrentNotepadTitle();
            // 悬浮按钮黑名单（DUMBPAD_HIDDEN_FLOATING_ACTIONS）：只切 hidden 属性，
            // 节点和事件都保留，所以从配置里去掉按钮就回来了。
            const floatingActionsVisibility = applyFloatingActionsVisibility(document, config.hiddenFloatingActions);
            for (const item of floatingActionsVisibility.ignored) {
                console.warn('Ignoring hidden floating action:', item.id, '(' + item.reason + ')');
            }
            try {
                localStorage.setItem(RUNTIME_CONFIG_CACHE_KEY, JSON.stringify({
                    siteTitle: config.siteTitle,
                    hiddenFloatingActions: config.hiddenFloatingActions,
                    assetMaxFileBytes: config.assetMaxFileBytes,
                }));
            } catch (_err) {}
        } catch (err) {
            console.warn('Error loading config:', err);
        }
    }

    const initializeApp = async () => {
        const router = initializeWorkspaceRouter();
        let desktopPanelsBound = false;
        function bindDesktopWorkbenchContextPanels() {
            if (desktopPanelsBound) return;
            desktopPanelsBound = true;
            const draftsLeft = document.getElementById('workbench-drafts-left-panel');
            draftsLeft?.addEventListener('click', (event) => {
                const dayBtn = event.target.closest('[data-wb-day]');
                if (dayBtn) {
                    const tabId = dayBtn.dataset.wbDay;
                    const pill = document.querySelector(`#today-drafts-day-pills [data-today-day-tab="${tabId}"]`);
                    pill?.click();
                    if (desktopWorkbench?.isDrawerTier?.()) desktopWorkbench.closeDrawers();
                    return;
                }
                if (event.target.closest('#workbench-drafts-archive-trigger')) {
                    document.getElementById('today-drafts-archive-btn')?.click();
                    if (desktopWorkbench?.isDrawerTier?.()) desktopWorkbench.closeDrawers();
                }
            });

            document.getElementById('workbench-thoughts-reset-filter')?.addEventListener('click', () => {
                const searchEl = document.getElementById('thoughts-search-input');
                const dateEl = document.getElementById('thoughts-date-filter');
                if (searchEl) {
                    searchEl.value = '';
                    searchEl.dispatchEvent(new Event('input', { bubbles: true }));
                }
                if (dateEl) {
                    dateEl.value = '';
                    dateEl.dispatchEvent(new Event('change', { bubbles: true }));
                }
                document.querySelector('#thoughts-status-filter [data-status="all"]')?.click();
                const activeTagBtn = document.querySelector('#thoughts-tags-filter .active');
                if (activeTagBtn) activeTagBtn.click();
            });

            window.addEventListener('dumbpad:drafts-updated', (event) => {
                const d = event.detail || {};
                draftsLeft?.querySelectorAll('[data-wb-day]').forEach((btn) => {
                    const tab = btn.dataset.wbDay;
                    btn.classList.toggle('is-active', tab === d.activeTab);
                    const badge = btn.querySelector(`[data-wb-day-count="${tab}"]`);
                    if (badge && d.dayCounts) badge.textContent = String(d.dayCounts[tab] ?? 0);
                });
                const summaryEl = document.getElementById('workbench-drafts-right-summary');
                if (summaryEl && d.dayCounts) {
                    const total = d.activeCount ?? 0;
                    const done = d.activeCompleted ?? 0;
                    const labelMap = { today: '今天', yest: '昨天', '2d': '前天' };
                    summaryEl.textContent = `${labelMap[d.activeTab] || '今天'}共 ${total} 条 · 已完成 ${done} 条 · 未完成 ${Math.max(0, total - done)} 条`;
                }
            });

            window.addEventListener('dumbpad:thoughts-updated', (event) => {
                const t = event.detail || {};
                const summaryEl = document.getElementById('workbench-thoughts-right-summary');
                const resetBtn = document.getElementById('workbench-thoughts-reset-filter');
                if (summaryEl) {
                    const countText = t.hasFilter
                        ? `命中 ${t.filteredCount ?? 0} 条（总计 ${t.totalCount ?? 0} 条）`
                        : `共 ${t.totalCount ?? 0} 条 · 待办 ${t.todoCount ?? 0} · 已完成 ${t.doneCount ?? 0}`;
                    summaryEl.textContent = countText;
                }
                if (resetBtn) resetBtn.hidden = !t.hasFilter;
            });
        }

        const ensureDesktopWorkbench = () => {
            if (desktopWorkbench) return Promise.resolve(desktopWorkbench);
            if (!desktopWorkbenchLoader) {
                desktopWorkbenchLoader = import('./managers/desktop-workbench.js')
                    .then(({ DesktopWorkbenchCoordinator }) => {
                        desktopWorkbench = new DesktopWorkbenchCoordinator({
                            onWorkspaceSelect: (workspace) => {
                                workspaceRouter?.navigate(workspace);
                            },
                            onRightSidebarOpen: () => {
                                if (!workspaceRouter || workspaceRouter.activeWorkspace === 'editor') {
                                    if (tocDirtyWhileHidden) {
                                        updateToC({ revealActive: true, revealMode: 'center' });
                                    } else {
                                        updateActiveTocItem({ revealActive: true, revealMode: 'center' });
                                    }
                                    requestAnimationFrame(() => {
                                        if (!workspaceRouter || workspaceRouter.activeWorkspace === 'editor') {
                                            updateActiveTocItem({ revealActive: true, revealMode: 'center' });
                                        }
                                    });
                                }
                            },
                            onWorkspaceLayoutChange: (workspace) => {
                                if (workspace === 'today' && instantDraftsManager?.isActive) {
                                    instantDraftsManager.render({ force: true });
                                }
                            },
                            onViewportTierChange: () => {
                                thoughtsManager?.handleDesktopWorkbenchSync?.();
                            }
                        });
                        bindDesktopWorkbenchContextPanels();
                        desktopWorkbench.workspace = router.activeWorkspace || router.getWorkspaceFromLocation();
                        desktopWorkbench.init();
                        return desktopWorkbench;
                    })
                    .catch((error) => {
                        desktopWorkbenchLoader = null;
                        throw error;
                    });
            }
            return desktopWorkbenchLoader;
        };

        const initialWorkspace = router.getWorkspaceFromLocation();
        const startsInEditor = initialWorkspace === 'editor';
        // 移动端（<= 767px）完全跳过 desktop-workbench.js 的加载与初始化，
        // 若后续窗口放大或平板横屏越过 768px 断点再按需懒加载。
        const desktopMq = window.matchMedia?.('(min-width: 768px)');
        if (desktopMq?.matches || (window.innerWidth || 0) >= 768) {
            await ensureDesktopWorkbench();
        } else if (desktopMq?.addEventListener) {
            desktopMq.addEventListener('change', (ev) => {
                if (ev.matches) void ensureDesktopWorkbench().catch(() => {});
            });
        }

        applyWorkspaceHeaderTitle(initialWorkspace);
        bindLazyClipboardImportTrigger();
        addEventListeners();
        applyCachedRuntimeConfig();
        // Apply the shell synchronously; data and feature managers can load behind it.
        router.applyShellState(initialWorkspace);
        // manifest shortcuts「全文搜索」入口：/?action=search 直达命令面板。
        // 必须在 hydrateStartupCache / loadNotepads 之前执行：否则它们内部调用的
        // updateUrlWithNotepad（pushState）会把 ?action=search 写进多条历史记录，
        // 还会让搜索面板被网络请求与编辑器加载阻塞。
        // 打开后只摘掉 action 参数（保留 ?id= 等其它 query 与 hash），避免刷新
        // 或回退时反复弹出；面板不可用时不动 URL，留一次刷新重试的机会。
        if (new URLSearchParams(window.location.search).get('action') === 'search') {
            if (openCommandSearch) {
                openCommandSearch();
                const url = new URL(window.location.href);
                url.searchParams.delete('action');
                history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
            } else {
                console.warn('Command search palette unavailable for ?action=search');
            }
        }
        if (window.launchQueue?.setConsumer) {
            window.launchQueue.setConsumer((launchParams) => {
                if (!launchParams?.targetURL) return;
                try {
                    const target = new URL(launchParams.targetURL, window.location.origin);
                    if (target.hash === '#today') {
                        void router.open('today');
                    } else if (target.hash === '#thoughts') {
                        void router.open('thoughts');
                    } else if (target.searchParams.get('action') === 'search') {
                        openCommandSearch?.();
                    }
                } catch (_err) {}
            });
        }
        appSettings = settingsManager.loadSettings();
        applySettings(appSettings, { persistCache: true });

        // 检查非当前工作区是否有未同步的本地 Outbox（仅在存在待发项时提前唤醒以尽快落盘，
        // 否则不抢占冷启动前 4 秒的主线程与网络通道）。
        const hasPendingStorageOutbox = (storageKey) => {
            try {
                const raw = localStorage.getItem(storageKey);
                if (!raw || raw === '[]') return false;
                const parsed = JSON.parse(raw);
                return Array.isArray(parsed) && parsed.length > 0;
            } catch (_err) {
                return false;
            }
        };

        if (navigator.onLine) wsClient.connect();
        registerServiceWorker().catch(() => {});

        // 无论首屏落在哪个工作区，先从启动缓存预填上次访问的文章 ID 与冲突标记，
        // 避免从 Thought/即时草稿冷启动后切回文章时退回固定旧文章 ('default')。
        const bootCacheSnapshot = loadStartupCache();
        if (bootCacheSnapshot) {
            if (isValidNotepadId(bootCacheSnapshot.currentNotepadId)) {
                currentNotepadId = bootCacheSnapshot.currentNotepadId;
            }
            if (Array.isArray(bootCacheSnapshot.notepads) && bootCacheSnapshot.notepads.length > 0 && initialWorkspace !== 'editor') {
                currentNotepads = bootCacheSnapshot.notepads;
            }
            for (const [id, note] of Object.entries(bootCacheSnapshot.notes || {})) {
                if (note?.conflict) dirtyConflictNotepadIds.add(id);
            }
            updateConflictIndicators();
        }

        scheduleIdleTask(() => {
            ensureUndoSnackbar().catch(() => {});
            ensureListDeleteMotion().catch(() => {});
        });

        if (initialWorkspace === 'thoughts') {
            await ensureThoughtsManager();
            await router.init();
            document.documentElement.dataset.appReady = 'true';
            isInitialLoad = false;
            editorNeedsListRefresh = true;
            editorNeedsReconcile = true;
            loadAppConfig();
            scheduleIdleTask(() => {
                if (editorNeedsListRefresh) {
                    editorNeedsListRefresh = false;
                    void loadNotepads({ loadCurrentNote: false, silent: true });
                }
            });
            if (hasPendingStorageOutbox('dumbpad_today_drafts_outbox_v1')) {
                scheduleIdleTask(() => { ensureInstantDraftsManager().catch(() => {}); });
            }
            return;
        }

        if (initialWorkspace === 'today') {
            await ensureInstantDraftsManager();
            await router.init();
            document.documentElement.dataset.appReady = 'true';
            isInitialLoad = false;
            editorNeedsListRefresh = true;
            editorNeedsReconcile = true;
            loadAppConfig();
            scheduleIdleTask(() => {
                if (editorNeedsListRefresh) {
                    editorNeedsListRefresh = false;
                    void loadNotepads({ loadCurrentNote: false, silent: true });
                }
            });
            if (hasPendingStorageOutbox('dumbpad_thoughts_outbox_v1')) {
                scheduleIdleTask(() => { ensureThoughtsManager().catch(() => {}); });
            }
            return;
        }

        if (initialWorkspace === 'editor' && window.location.hash.startsWith('#canvas/')) {
            ensureCanvasStylesheet();
            document.body.classList.add('canvas-active');
            const canvasMainEl = document.getElementById('canvas-main');
            if (canvasMainEl) canvasMainEl.hidden = false;
            activateSidebarTab('canvases');
            await router.init();
            document.documentElement.removeAttribute('data-initial-canvas');
            document.documentElement.dataset.appReady = 'true';
            isInitialLoad = false;
            editorNeedsListRefresh = true;
            editorNeedsReconcile = true;
            loadAppConfig();
            scheduleIdleTask(() => {
                if (editorNeedsListRefresh) {
                    editorNeedsListRefresh = false;
                    void loadNotepads({ loadCurrentNote: false, silent: true });
                }
            });
            return;
        }

        // Editor workspace cold start: paint cached isomorphic snapshot immediately,
        // consume early /api/notepads fetch in parallel, and mount rich editor smoothly.
        hydrateStartupCache();
        if (bootPreviewActive && isMobilePageScrollViewport()) {
            requestAnimationFrame(() => {
                ensureEditor().catch(() => {});
            });
        } else {
            ensureEditor().catch(() => {});
        }
        loadAppConfig();
        await loadNotepads({ loadCurrentNote: true });
        document.documentElement.dataset.appReady = 'true';
        await syncCurrentDirtyNote();
        void reconcileCurrentNote('startup');
        await router.init();
        isInitialLoad = false;

        // 仅当即时草稿或 Thoughts 存在离线未同步队列时才在空闲期立刻唤醒；
        // 其余场景延后至 5 秒静默后分步预热，彻底消除冷重启 1.3s 处的 280ms 主线程冻结。
        if (hasPendingStorageOutbox('dumbpad_today_drafts_outbox_v1')) {
            scheduleIdleTask(() => { ensureInstantDraftsManager().catch(() => {}); });
        }
        if (hasPendingStorageOutbox('dumbpad_thoughts_outbox_v1')) {
            scheduleIdleTask(() => { ensureThoughtsManager().catch(() => {}); });
        }

        // 延迟空闲挂载 Stage 2 人机共维控制器（不阻塞首屏冷启动，也不拉入初始静态 import 图）
        scheduleIdleTask(() => {
            ensureCoauthorManager().then((mgr) => {
                mgr.renderOrgFilters(currentNotepads);
                if (currentNotepadId) void mgr.onNoteOpened(currentNotepadId);
                void mgr.refreshProposals();
                void mgr.refreshOrgProjects();
            }).catch(() => {});
        });
    };

    initializeApp();
});
