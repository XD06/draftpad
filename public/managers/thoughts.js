import ThoughtApiClient from './thought-api-client.js';
import ThoughtOutbox from './thought-outbox.js';
import {
    renderManualRelationControls as renderManualRelationControlsHtml,
    renderManualRelationSearchOptions,
    renderRelationsPanelContent as renderRelationsPanelContentHtml
} from './thought-relations-panel.js';
import {
    applyManualRelationCreated,
    applyManualRelationCreateFailure,
    applyRelationDeleted,
    applyRelationDeleteFailure
} from './thought-relations-state.js';
import {
    appendLocalSubItem,
    applyLocalSubItemTextEdit,
    cleanSubItems,
    getEditableThoughtParts,
    migrateAndToggleLegacySubItem,
    parseLegacyText,
    renderSubtaskAddRow,
    renderSubtaskEditRow,
    renderSubtaskInlineAddRow,
    sortSubItems,
    toggleLocalSubItemCompletion
} from './thought-editor.js';
import { filterThoughts, sortThoughts } from './thought-renderer.js';
import {
    ThoughtTagRegistry,
    renderAISuggestedTags as renderAISuggestedTagsHtml,
    renderQuickAddTagChoices,
    renderQuickAddTagSuggestions as renderQuickAddTagSuggestionsHtml,
    renderThoughtTagFilters
} from './thought-tags.js';
import {
    AI_PENDING_MIN_VISIBLE_MS,
    applyAIStatusDetail,
    getAIStatusPendingDelay,
    normalizeAIStatus,
    renderAIStatusButton,
    renderAIStatusDetail as renderAIStatusDetailHtml,
    renderAIStatusError,
    renderAIStatusLoading
} from './thought-ai-status.js';
import { renderThoughtCard } from './thought-card-renderer.js';
import AgentApiClient from './agent-api-client.js';
import { ThoughtAgentController } from './thought-agent-controller.js';
import { renderThoughtAgentPanel } from './thought-agent-panel.js';
import { buildAttachmentsFromFiles, getImageAttachments } from './thought-attachments.js';
import { AssetApiClient, getAssetDownloadUrl, getAssetOriginalUrl, getAssetPreviewUrl, isImageFile } from './asset-api-client.js';
import { openAttachmentRenamePopover, closeActiveAttachmentRename } from './attachment-rename-dialog.js';
import { getThoughtSwipeState } from './thought-swipe.js';
import { ensureSelectionMenuSprite } from './selection-menu-icons.js';
import { applyThoughtTextStyle, escapeHtml as escapeThoughtHtml, formatThoughtText } from './thought-text-formatting.js';
import { buildQuickAddCreateOutboxItem, createLocalPendingThought, markCreatedThoughtPending } from './thought-quick-add.js';
import { animateIn, animateOut, batchDelay, captureSiblingTops, prefersReducedMotion } from './list-delete-motion.js';
import { buildTimeMarker, buildUpdatedTimeMarker, deleteTimeMarker, handleTimeCommandKeydown, replaceTimeMarker } from './time-command.js';

const THOUGHTS_CACHE_KEY = 'dumbpad_thoughts_cache_v1';
// Progressive first paint: render just the top of the timeline synchronously
// (the user sees cards immediately) and fill the rest of the first page in the
// following frames. The batch core stays synchronous — `renderThoughtCardIntoView`
// and `reassertRevealFocus` depend on `_renderedCount` advancing in place.
const RENDER_FIRST_PAINT = 8;
const RENDER_FILL_CHUNK = 10;
// How long a global-search jump keeps re-asserting its landing highlight after
// the first focus. Covers the re-renders that background pushes trigger right
// after the jump (the rebuilt card would otherwise lose the flash/scroll).
const REVEAL_FOCUS_WINDOW_MS = 3000;

// Merge overlapping/adjacent keyword hits so a nested keyword (「信息」inside
// 「信息流」) becomes one mark instead of two overlapping ranges.
function mergeHitRanges(hits) {
    const sorted = hits.slice().sort((left, right) => left[0] - right[0] || left[1] - right[1]);
    const merged = [];
    for (const [start, end] of sorted) {
        const last = merged[merged.length - 1];
        if (last && start <= last[1]) last[1] = Math.max(last[1], end);
        else merged.push([start, end]);
    }
    return merged;
}

/**
 * 选区样式动作的成功提示文案：与文章编辑器选区菜单的「已高亮 / 已画线」
 * 用同一句式，Thought 侧多一个「清除样式」（取消已落的内联标记）。
 */
function thoughtStyleToast(style) {
    return style === 'clear' ? '已清除样式' : (style === 'draw' ? '已画线' : '已高亮');
}

function resetSubtaskSwipe(row) {
    const swipeAction = row.querySelector?.('.subtask-swipe-action');
    row.classList.remove('swiping', 'swipe-ready', 'swipe-deleting');
    row.style.removeProperty('--subtask-swipe-x');
    row.style.removeProperty('transform');
    row.style.removeProperty('--subtask-swipe-progress');
    row.style.removeProperty('--subtask-swipe-opacity');
    swipeAction?.style.removeProperty('--subtask-swipe-x');
    swipeAction?.style.removeProperty('--subtask-swipe-opacity');
}

/**
 * 文件类附件 → 方案 A 浮层，用 document 捕获阶段的事件委托。
 * Thought 卡片有首屏渐进渲染、搜索跳转、reveal、编辑态回写等多条重渲染路径，
 * 逐元素 addEventListener 在重渲染后必然丢监听器；一旦丢了，<a download> 会
 * 静默下载一个小文件（PC 上看起来就是「点了没反应」），移动端则因为触摸路径
 *  timing 不同偶尔还能打开。委托到 document 后所有路径、鼠标与触摸共用一条。
 */
let thoughtFileDelegationInstalled = false;
export function installThoughtFileAttachmentDelegation() {
    if (thoughtFileDelegationInstalled) return;
    thoughtFileDelegationInstalled = true;
    document.addEventListener('click', (event) => {
        if (typeof event.target?.closest !== 'function') return;
        const anchor = event.target.closest('.thought-attachment-file');
        if (!anchor) return;
        // 修饰键点击保留浏览器原生「另存为」，不抢用户已有的下载路径。
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        event.stopPropagation();
        if (typeof window.openAttachmentViewer !== 'function') {
            // 失败必须响亮：浮层未就绪（例如 SW 拿到旧 index.html）也不能静默降级成下载。
            window.toaster?.show?.('附件预览未就绪，请刷新页面后重试', 'error', false, 3000);
            return;
        }
        const name = anchor.getAttribute('download') || anchor.getAttribute('title') || '附件';
        const href = anchor.getAttribute('href') || '';
        window.openAttachmentViewer({
            id: anchor.dataset.attId || '',
            name,
            type: anchor.dataset.attType || '',
            size: Number(anchor.dataset.attSize) || 0,
            originalUrl: href,
            downloadUrl: href,
        }, anchor);
    }, true);
}

export class ThoughtsManager {
    constructor(app) {
        installThoughtFileAttachmentDelegation();
        this.app = app;
        this.apiClient = app.apiClient || new ThoughtApiClient();
        this.agentApi = app.agentApi || new AgentApiClient();
        this.assetApi = app.assetApi || new AssetApiClient();
        this.outbox = app.outbox || new ThoughtOutbox();
        this.view = document.getElementById('thoughts-view');
        this.timeline = document.getElementById('thoughts-timeline');
        this.scrollArea = this.view?.querySelector('.thoughts-scroll-area') || this.view;
        this.searchInput = document.getElementById('thoughts-search-input');
        this.dateFilter = document.getElementById('thoughts-date-filter');
        this.statusFilter = document.getElementById('thoughts-status-filter');
        this.toggleBtn = document.getElementById('toggle-thoughts');
        this.editorContainer = document.querySelector('main');

        // Quick Add Bar elements
        this.quickAddBar = document.getElementById('quick-add-bar');
        this.quickAddInput = document.getElementById('quick-add-input');
        this.quickAddSubmit = document.getElementById('quick-add-submit');
        this.quickAddTagsList = document.getElementById('quick-add-tags-list');
        this.quickAddTagInput = document.getElementById('quick-add-tag-input');
        this.quickAddTagSuggestions = document.getElementById('quick-add-tag-suggestions');
        this.quickAddAttachBtn = document.getElementById('quick-add-attach-btn');
        this.quickAddFileInput = document.getElementById('quick-add-file-input');
        this.quickAddAttachmentsPreview = document.getElementById('quick-add-attachments-preview');
        this.tagsFilter = document.getElementById('thoughts-tags-filter');
        this.outboxStatus = document.getElementById('thoughts-outbox-status');

        this.quickAddAttachments = [];
        this.quickAddAttachmentUploads = new Set();
        this.attachmentLightbox = null;
        this.attachmentLightboxState = null;

        this.thoughts = this.loadThoughtsCache();
        // Thoughts fetched by id for an explicit jump (global search, agent
        // citation). Re-merged into every list rebuild so pagination/filter
        // state cannot drop a target the user just asked to see.
        this.revealedThoughts = new Map();
        this._revealFocus = null;
        this.quickAddTags = [];
        this.activeTag = '';
        this.tagRegistry = app.tagRegistry || new ThoughtTagRegistry();
        this.isActive = false;
        this.pendingCreateIds = new Set(); // Prevent duplicate from race conditions
        this.pendingAIStatusTimers = new Map();
        this.outboxInFlight = false;
        this.thoughtSyncState = this.loadOutbox().length ? 'pending' : 'synced';
        this.fetchThoughtsSeq = 0;
        this.manualRelationSearchTimer = null;
        this.manualRelationSearchSeq = 0;
        this.openRelationsPanelIds = new Set();
        // Session-level relations payload cache: re-renders (socket pushes,
        // tag clicks, error fallbacks) re-open panels from this map instead
        // of re-fetching every relations graph on each render.
        this.relationsPanelCache = new Map();
        this.openAIStatusPanelIds = new Set();
        this.openAgentPanelIds = new Set();
        this.expandedThoughtIds = new Set();
        this.quickAddTagsExpanded = false;
        this.desktopTagFiltersExpanded = false;
        this.inspectedThoughtId = null;
        this.desktopInspectorTab = 'ai';
        this.activeThoughtSelection = null;
        this.thoughtSelectionToolbar = null;
        this.markedLoader = null;
        this._renderBatchSize = 30;
        this._renderedCount = 0;
        this._lastFilteredIds = [];
        this._nextThoughtCursor = null;
        this._hasMoreThoughts = false;
        this._isLoadingThoughtPage = false;
        this._thoughtPageFilterKey = '';
        this._inFlightCreates = [];
        this._deferredPatchIds = new Set();
        this._cardPatchBlurBound = false;
        this._lastAddedThoughtId = null;
        this._lastTagFiltersKey = '';
        this._lastQuickAddTagsKey = '';
        // Serializes server mutations per Thought so overlapping user actions
        // (rapid subtask adds/toggles) never send a stale baseVersion.
        this._thoughtMutationQueues = new Map();
        this.thoughtAgentController = app.thoughtAgentController || new ThoughtAgentController({
            apiClient: this.agentApi,
            onStateChange: (thoughtId, state) => this.handleThoughtAgentStateChange(thoughtId, state)
        });

        this.initDateFilter();
        this.initEventListeners();
        this.updateOutboxStatus();
        window.addEventListener('online', () => this.retryOutbox({ silent: true }));
    }

    /**
     * Thought 操作的统一轻提示出口。文案统一走「已…」句式，与文章编辑器选区菜单
     * 的 notify 同一语气；只负责「操作成功」的确认，失败路径仍由 outbox 的
     * handleOutboxResult 或各操作自己那条 error 提示负责——一次失败只弹一条，
     * 不与成功提示叠加。全部写操作（增删改、切换、关联、标签、样式、时间标记）
     * 都从这里出去，避免每个动作各写一套 show 参数。
     */
    notifyThoughtAction(message, type = 'success', timeoutMs = 1600) {
        this.app?.toaster?.show?.(message, type, false, timeoutMs);
    }

    initDateFilter() {
        this.dateFilter.value = '';
    }
    initEventListeners() {
        this.addThoughtBtn = document.getElementById('fab-add-thought');
        this.addThoughtBtn.addEventListener('click', () => this.openQuickAdd());
        this.initQuickAddEvents();
        this.initQuickAddAttachEvents();
        this.initSearchAndFilterEvents();
        this.initOutboxEvents();
        this.initDesktopInspectorEvents();
        this.initSocketEvents();

    }

    initQuickAddEvents() {
        if (this.quickAddBar) {
            this.quickAddBar.querySelector('.quick-add-backdrop').addEventListener('click', () => this.closeQuickAdd());
            this.quickAddSubmit.addEventListener('click', (e) => { e.stopPropagation(); this.submitQuickAdd(); });
            this.quickAddInput.addEventListener('keydown', (e) => {
                if (handleTimeCommandKeydown(e)) {
                    return;
                }
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    this.submitQuickAdd();
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    this.closeQuickAdd({ preserveDraft: this.isDesktopInlineComposerActive() });
                }
            });
            this.quickAddInput.addEventListener('input', () => {
                this.quickAddInput.style.height = 'auto';
                this.quickAddInput.style.height = Math.min(this.quickAddInput.scrollHeight, 160) + 'px';
            });
            this.quickAddInput.addEventListener('paste', event => this.queueQuickAddPastedFiles(event));
            this.initQuickAddTagEvents();
        }
    }

    initQuickAddAttachEvents() {
        if (this.quickAddAttachBtn && this.quickAddFileInput) {
            this.quickAddAttachBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.quickAddFileInput.click();
            });
            this.quickAddFileInput.addEventListener('change', () => {
                this.trackQuickAddAttachmentUpload(this.handleQuickAddFileSelect(this.quickAddFileInput.files));
                this.quickAddFileInput.value = '';
            });
        }
    }

    async handleQuickAddFileSelect(fileList, session = this.quickAddSession) {
        const attachments = await this.collectAttachmentFiles(fileList);
        if (session !== this.quickAddSession) return;
        this.quickAddAttachments.push(...attachments);
        this.renderQuickAddAttachments();
    }

    readFileAsDataURL(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = reject;
            reader.readAsDataURL(file);
        });
    }

    async collectAttachmentFiles(fileList) {
        if (!fileList || !fileList.length) return [];
        const result = await buildAttachmentsFromFiles(fileList, {
            readFileAsDataURL: file => this.readFileAsDataURL(file),
            uploadImage: file => this.assetApi.uploadImage(file),
            // Non-image files are uploaded too (inline base64 would travel with
            // every list/jump response); failures fall back to inline so adding
            // an attachment still works offline.
            uploadFile: file => this.assetApi.uploadFile(file)
        });

        result.rejected.forEach(({ file, reason, error }) => {
            const name = file?.name || '文件';
            if (reason === 'too-large') {
                const limit = isImageFile(file) ? '50MB' : '4MB';
                this.app.toaster?.show(`文件「${name}」超过 ${limit} 限制`, 'error', false, 3000);
                return;
            }
            console.error('Failed to add attachment:', error);
            this.app.toaster?.show(`文件「${name}」添加失败`, 'error', false, 2400);
        });
        return result.attachments;
    }

    renderQuickAddAttachments() {
        if (!this.quickAddAttachmentsPreview) return;
        if (!this.quickAddAttachments.length) {
            this.quickAddAttachmentsPreview.style.display = 'none';
            this.quickAddAttachmentsPreview.innerHTML = '';
            return;
        }
        this.quickAddAttachmentsPreview.style.display = 'flex';
        this.quickAddAttachmentsPreview.innerHTML = this.quickAddAttachments.map(att => {
            const isImage = att.type && att.type.startsWith('image/');
            const name = this.escapeHtml(att.name);
            if (isImage) {
                return `<div class="qa-att-item qa-att-image">
                            <img src="${this.escapeHtml(getAssetPreviewUrl(att))}" alt="${name}" loading="lazy">
                            <button class="qa-att-remove" data-remove-att="${this.escapeHtml(att.id)}" title="移除">×</button>
                        </div>`;
            }
            return `<div class="qa-att-item qa-att-file">
                        <span class="qa-att-file-name">${name}</span>
                        <button class="qa-att-remove" data-remove-att="${this.escapeHtml(att.id)}" title="移除">×</button>
                    </div>`;
        }).join('');
    }

    getPastedFiles(event) {
        return Array.from(event?.clipboardData?.files || []);
    }

    getPastedImageFiles(event) {
        return this.getPastedFiles(event).filter(isImageFile);
    }

    queueQuickAddPastedFiles(event) {
        const files = this.getPastedFiles(event);
        if (!files.length) return;
        event.preventDefault();
        this.trackQuickAddAttachmentUpload(this.handleQuickAddFileSelect(files, this.quickAddSession));
    }

    queueQuickAddPastedImages(event) {
        return this.queueQuickAddPastedFiles(event);
    }

    trackQuickAddAttachmentUpload(task) {
        const tracked = Promise.resolve(task);
        this.quickAddAttachmentUploads.add(tracked);
        tracked.finally(() => this.quickAddAttachmentUploads.delete(tracked));
        return tracked;
    }

    initQuickAddAttachmentRemoveEvents() {
        if (!this.quickAddAttachmentsPreview) return;
        this.quickAddAttachmentsPreview.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-remove-att]');
            if (!btn) return;
            e.stopPropagation();
            const attId = btn.dataset.removeAtt;
            this.quickAddAttachments = this.quickAddAttachments.filter(a => a.id !== attId);
            this.renderQuickAddAttachments();
        });
    }

    focusSearch() {
        if (!this.searchInput) return;
        this.view.classList.add('expanded');
        this.searchInput.focus();
        this.searchInput.select();
    }

    initSearchAndFilterEvents() {
        this.searchToggle = document.getElementById('global-search-toggle');
        this.headerActions = document.querySelector('.thoughts-header-actions');
        if (this.searchToggle) {
            this.searchToggle.addEventListener('click', () => {
                if (!this.isActive) return;
                const willExpand = !this.view.classList.contains('expanded');
                this.view.classList.toggle('expanded', willExpand);
                this.searchToggle.setAttribute('aria-expanded', String(willExpand));
                if (willExpand) {
                    this.searchInput.focus();
                    this.searchInput.select?.();
                }
            });
            // Click outside header-actions or toggle button → collapse
            document.addEventListener('click', (e) => {
                if (!this.view.classList.contains('expanded')) return;
                const path = e.composedPath ? e.composedPath() : [];
                const clickedInsideHeader = path.includes(this.headerActions) || this.headerActions.contains(e.target);
                const clickedSearchToggle = path.includes(this.searchToggle) || this.searchToggle.contains(e.target);
                if (clickedInsideHeader || clickedSearchToggle) return;
                this.view.classList.remove('expanded');
                this.searchToggle?.setAttribute('aria-expanded', 'false');
            });

            // Click outside expanded card → collapse
            document.addEventListener('click', (e) => {
                const expandedCards = this.timeline.querySelectorAll('.thought-card.expanded');
                expandedCards.forEach(card => {
                    if (!card.contains(e.target) && !card.classList.contains('editing')) {
                        card.classList.remove('expanded');
                        if (card.dataset.id) this.expandedThoughtIds.delete(card.dataset.id);
                    }
                });
            });
        }

        this._isSearchComposing = false;
        this.searchInput.addEventListener('compositionstart', () => {
            this._isSearchComposing = true;
        });
        this.searchInput.addEventListener('compositionend', () => {
            this._isSearchComposing = false;
            clearTimeout(this._searchDebounce);
            this.fetchThoughtsSeq += 1;
            this._searchDebounce = setTimeout(() => this.fetchThoughts(), 120);
        });
        this.searchInput.addEventListener('input', (event) => {
            if (this._isSearchComposing || event?.isComposing) return;
            clearTimeout(this._searchDebounce);
            this.fetchThoughtsSeq += 1;
            this._searchDebounce = setTimeout(() => this.fetchThoughts(), 150);
        });
        this.searchInput.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape' || e.isComposing || this._isSearchComposing) return;
            if (this.searchInput.value.trim()) {
                e.preventDefault();
                e.stopPropagation();
                this.searchInput.value = '';
                clearTimeout(this._searchDebounce);
                this.fetchThoughts();
                return;
            }
            if (this.view?.classList.contains('expanded')) {
                e.preventDefault();
                e.stopPropagation();
                this.view.classList.remove('expanded');
                this.searchToggle?.setAttribute('aria-expanded', 'false');
                this.searchInput.blur();
            }
        });
        this.dateFilter.addEventListener('change', () => this.fetchThoughts());
        this.statusFilter.querySelectorAll('.status-pill').forEach(btn => {
            btn.addEventListener('click', () => {
                this.statusFilter.querySelector('.status-pill.active')?.classList.remove('active');
                btn.classList.add('active');
                this.statusFilter.dataset.value = btn.dataset.status;
                this.fetchThoughts();
            });
        });

        if (this.tagsFilter) {
            this.tagsFilter.addEventListener('click', (e) => {
                const clearBtn = e.target.closest('[data-clear-tag-filter]');
                if (clearBtn) {
                    this.activeTag = '';
                    this.fetchThoughts();
                    return;
                }

                const expandBtn = e.target.closest('[data-tag-filter-toggle]');
                if (expandBtn) {
                    this.desktopTagFiltersExpanded = !this.desktopTagFiltersExpanded;
                    this._lastTagFiltersKey = '';
                    this.renderTagFilters();
                    return;
                }

                const tagBtn = e.target.closest('[data-tag-filter]');
                if (!tagBtn) return;
                const tag = tagBtn.dataset.tagFilter;
                this.activeTag = this.activeTag.toLowerCase() === tag.toLowerCase() ? '' : tag;
                this.fetchThoughts();
            });

            this.tagsFilter.addEventListener('keydown', (e) => {
                const input = e.target.closest('#thoughts-tag-filter-input');
                if (!input) return;
                if (e.key === 'Enter' || e.key === ',') {
                    e.preventDefault();
                    const tag = this.normalizeTag(input.value);
                    if (!tag) return;
                    this.saveTag(tag);
                    this.activeTag = tag;
                    input.value = '';
                    this.fetchThoughts();
                } else if (e.key === 'Escape') {
                    input.value = '';
                    this.activeTag = '';
                    this.fetchThoughts();
                }
            });
        }
    }

    initOutboxEvents() {
        if (this.outboxStatus) {
            this.outboxStatus.addEventListener('click', () => {
                if (this.outboxStatus.dataset.syncState === 'conflict') {
                    this.resolveOutboxConflicts();
                    return;
                }
                this.retryOutbox({ silent: false });
            });
        }
    }

    initDesktopInspectorEvents() {
        this.inspectorEl = document.getElementById('workbench-thoughts-inspector');
        this.inspectorRightPanel = document.getElementById('workbench-thoughts-right-panel');
        this.inspectorExcerpt = document.getElementById('workbench-inspector-excerpt');
        this.inspectorCloseBtn = document.getElementById('workbench-inspector-close');
        this.inspectorRelCount = document.getElementById('workbench-inspector-rel-count');
        this.inspectorAiSlot = document.getElementById('workbench-inspector-ai-slot');
        this.inspectorRelationsSlot = document.getElementById('workbench-inspector-relations-slot');
        this.inspectorTabBtns = Array.from(document.querySelectorAll('#workbench-thoughts-inspector [data-inspector-tab]'));
        this.inspectorPanes = Array.from(document.querySelectorAll('#workbench-thoughts-inspector [data-inspector-pane]'));

        if (!this.inspectorEl) return;

        this.inspectorCloseBtn?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.closeDesktopInspector();
        });

        this.inspectorTabBtns.forEach((btn) => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const nextTab = btn.dataset.inspectorTab;
                if (nextTab) this.switchDesktopInspectorTab(nextTab);
            });
        });
    }

    isDesktopInspectorEnabled() {
        return Boolean(
            typeof document !== 'undefined'
            && document.body?.classList?.contains('desktop-workbench-active')
            && this.inspectorEl
            && this.inspectorAiSlot
            && this.inspectorRelationsSlot
        );
    }

    isDesktopInspectorActiveFor(thoughtId) {
        return Boolean(
            this.isDesktopInspectorEnabled()
            && thoughtId
            && this.inspectedThoughtId === thoughtId
        );
    }

    isDesktopRightSidebarOpen() {
        const sidebarRight = document.getElementById('sidebar-right');
        if (!sidebarRight) return false;
        if (document.body?.classList?.contains('desktop-workbench-drawer')) {
            return sidebarRight.classList.contains('visible');
        }
        return !sidebarRight.classList.contains('is-desktop-collapsed');
    }

    getThoughtCardEl(thoughtId) {
        if (!thoughtId || !this.timeline?.querySelector) return null;
        return this.timeline.querySelector(`.thought-card[data-id="${CSS.escape(String(thoughtId))}"]`);
    }

    getAIStatusPanelEl(card, thoughtId) {
        if (this.isDesktopInspectorActiveFor(thoughtId)) {
            return this.inspectorAiSlot?.querySelector('.thought-ai-detail-panel') || null;
        }
        return card?.querySelector('.thought-ai-detail-panel') || null;
    }

    getRelationsPanelEl(card, thoughtId) {
        if (this.isDesktopInspectorActiveFor(thoughtId)) {
            return this.inspectorRelationsSlot?.querySelector('.thought-relations-panel') || null;
        }
        return card?.querySelector('.thought-relations-panel') || null;
    }

    getAgentPanelHost(card, thoughtId) {
        if (this.isDesktopInspectorActiveFor(thoughtId)) {
            return this.inspectorAiSlot?.querySelector('[data-agent-panel-host]') || null;
        }
        return card?.querySelector('[data-agent-panel-host]') || null;
    }

    getAgentToggleEl(card, thoughtId) {
        if (this.isDesktopInspectorActiveFor(thoughtId)) {
            return this.inspectorAiSlot?.querySelector('[data-agent-toggle]') || null;
        }
        return card?.querySelector('[data-agent-toggle]') || null;
    }

    hasOpenThoughtPanel(card, thoughtId) {
        if (this.isDesktopInspectorActiveFor(thoughtId)) {
            return Boolean(
                this.openAIStatusPanelIds.has(thoughtId)
                || this.openRelationsPanelIds.has(thoughtId)
            );
        }
        return Boolean(card?.querySelector('.thought-relations-panel, .thought-ai-detail-panel'));
    }

    updateDesktopInspectorSummary(thought) {
        if (!this.inspectorEl || !thought) return;
        if (this.inspectorExcerpt) {
            const snippet = String(thought.text || '').replace(/\s+/g, ' ').trim();
            this.inspectorExcerpt.textContent = snippet
                ? (snippet.length > 72 ? `${snippet.slice(0, 72)}…` : snippet)
                : '(无正文，含附件或任务)';
        }
        if (this.inspectorRelCount) {
            const count = Math.max(0, Number.isFinite(Number(thought.relationCount)) ? Number(thought.relationCount) : 0);
            this.inspectorRelCount.textContent = String(count);
        }
    }

    setDesktopInspectorTab(tab = 'ai') {
        const nextTab = tab === 'relations' ? 'relations' : 'ai';
        this.desktopInspectorTab = nextTab;
        this.inspectorTabBtns?.forEach((btn) => {
            const active = btn.dataset.inspectorTab === nextTab;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-selected', active ? 'true' : 'false');
        });
        this.inspectorPanes?.forEach((pane) => {
            pane.hidden = pane.dataset.inspectorPane !== nextTab;
        });
    }

    syncDesktopInspectedCardState(card, thought) {
        if (!card || !thought?.id) return;
        const inspected = this.isDesktopInspectorActiveFor(thought.id);
        card.classList.toggle('is-inspected', inspected);
        const aiOpen = inspected && this.openAIStatusPanelIds.has(thought.id);
        const relOpen = inspected && this.openRelationsPanelIds.has(thought.id);
        card.classList.remove('ai-detail-open', 'agent-panel-open');
        card.querySelector('.thought-ai-status')?.setAttribute('aria-expanded', aiOpen ? 'true' : 'false');
        const relBtn = card.querySelector('.thought-relations-btn');
        relBtn?.classList.toggle('active', relOpen);
        relBtn?.setAttribute('aria-expanded', relOpen ? 'true' : 'false');
    }

    async openDesktopInspectorThought(card, thought, tab = 'ai') {
        if (!this.isDesktopInspectorEnabled() || !thought?.id) return;
        const prevId = this.inspectedThoughtId;
        if (prevId && prevId !== thought.id) {
            const prevCard = this.getThoughtCardEl(prevId);
            this.openAIStatusPanelIds.delete(prevId);
            this.openRelationsPanelIds.delete(prevId);
            this.openAgentPanelIds.delete(prevId);
            if (prevCard) this.syncDesktopInspectedCardState(prevCard, { id: prevId });
            if (this.inspectorAiSlot) this.inspectorAiSlot.innerHTML = '';
            if (this.inspectorRelationsSlot) this.inspectorRelationsSlot.innerHTML = '';
        }

        this.inspectedThoughtId = thought.id;
        this.timeline?.querySelectorAll('.thought-card.is-inspected').forEach((el) => {
            if (el !== card) el.classList.remove('is-inspected');
        });
        card?.classList.add('is-inspected');

        this.inspectorEl.hidden = false;
        this.inspectorRightPanel?.classList.add('is-inspector-open');
        const rightHeading = document.getElementById('desktop-right-ws-heading');
        if (rightHeading && !rightHeading.hidden) rightHeading.textContent = 'Thought 检视';
        this.updateDesktopInspectorSummary(thought);
        this.setDesktopInspectorTab(tab);
        this.app?.openThoughtsInspector?.();

        if (tab === 'ai') {
            if (!this.inspectorAiSlot.querySelector('.thought-ai-detail-panel')) {
                await this.openAIStatusPanel(card, thought);
            }
        } else if (!this.inspectorRelationsSlot.querySelector('.thought-relations-panel')) {
            await this.openRelationsPanel(card, thought);
        }
        this.syncDesktopInspectedCardState(card, thought);
    }

    async switchDesktopInspectorTab(tab) {
        if (!this.isDesktopInspectorEnabled() || !this.inspectedThoughtId) return;
        const thought = this.thoughts.find(item => item.id === this.inspectedThoughtId);
        if (!thought) {
            this.closeDesktopInspector();
            return;
        }
        const card = this.getThoughtCardEl(thought.id);
        this.setDesktopInspectorTab(tab);
        if (this.desktopInspectorTab === 'ai') {
            if (!this.inspectorAiSlot.querySelector('.thought-ai-detail-panel')) {
                await this.openAIStatusPanel(card, thought);
            }
        } else if (!this.inspectorRelationsSlot.querySelector('.thought-relations-panel')) {
            await this.openRelationsPanel(card, thought);
        }
        if (card) this.syncDesktopInspectedCardState(card, thought);
    }

    closeDesktopInspector({ preserveSidebar = false } = {}) {
        const prevId = this.inspectedThoughtId;
        this.inspectedThoughtId = null;
        if (prevId) {
            this.openAIStatusPanelIds.delete(prevId);
            this.openRelationsPanelIds.delete(prevId);
            this.openAgentPanelIds.delete(prevId);
            const prevCard = this.getThoughtCardEl(prevId);
            if (prevCard) this.syncDesktopInspectedCardState(prevCard, { id: prevId });
        }
        this.timeline?.querySelectorAll('.thought-card.is-inspected').forEach((el) => {
            el.classList.remove('is-inspected');
        });
        if (this.inspectorAiSlot) this.inspectorAiSlot.innerHTML = '';
        if (this.inspectorRelationsSlot) this.inspectorRelationsSlot.innerHTML = '';
        if (this.inspectorEl) this.inspectorEl.hidden = true;
        this.inspectorRightPanel?.classList.remove('is-inspector-open');
        const rightHeading = document.getElementById('desktop-right-ws-heading');
        if (rightHeading && !rightHeading.hidden && rightHeading.textContent === 'Thought 检视') {
            rightHeading.textContent = 'Thoughts 概览';
        }
        if (!preserveSidebar) {
            // 仅清掉 Inspector 本身，保留右侧概览卡作为轻量兜底视图
        }
    }

    handleDesktopWorkbenchSync() {
        if (!this.isDesktopInspectorEnabled()) {
            this.closeDesktopInspector({ preserveSidebar: true });
        }
        this._lastTagFiltersKey = '';
        if (this.isActive) {
            if (this.isDesktopInlineComposerActive()) {
                this.prepareInlineQuickAdd({ preserveInput: true });
            } else {
                this.renderQuickAddTags();
            }
            this.renderTagFilters();
        }
    }

    initSocketEvents() {
        window.addEventListener('thoughts_update', (e) => {
            const detail = e.detail || {};
            const action = detail.action;
            const payload = detail.payload || detail.thought || detail.data;
            this.handleSocketUpdate(action, payload);
        });

        window.addEventListener('relations_update', (e) => {
            this.handleRelationsSocketUpdate(e.detail || {});
        });

        window.addEventListener('ai_status_update', (e) => {
            this.handleAIStatusSocketUpdate(e.detail || {});
        });

        window.addEventListener('ws_connected', () => {
            this.retryOutbox({ silent: true });
            if (!this.isActive) return;
            if (this._isLoadingThoughtPage) return;
            if (this._lastSuccessfulFetchAt && (Date.now() - this._lastSuccessfulFetchAt) < 2500) return;
            this.fetchThoughts();
        });
    }

    activate() {
        return this.updateViewState(true);
    }

    deactivate() {
        return this.updateViewState(false);
    }

    async updateViewState(active) {
        this.isActive = active;

        if (this.isActive) {
            this.view.style.display = 'flex';
            this.toggleBtn.classList.add('active');
            if (this.isDesktopInlineComposerActive()) {
                this.prepareInlineQuickAdd();
            }
            if (this.thoughts.length > 0) {
                this.syncTagsFromThoughts(this.thoughts);
                this.render();
            }
            await this.fetchThoughts();
        } else {
            this.view.style.display = 'none';
            this.toggleBtn.classList.remove('active');
            this.closeDesktopInspector({ preserveSidebar: true });
        }
    }

    loadThoughtsCache() {
        try {
            const cached = JSON.parse(localStorage.getItem(THOUGHTS_CACHE_KEY) || 'null');
            const thoughts = Array.isArray(cached?.thoughts) ? cached.thoughts : [];
            return this.mergeOutboxThoughts(thoughts);
        } catch (_error) {
            return this.mergeOutboxThoughts([]);
        }
    }

    saveThoughtsCache(thoughts) {
        try {
            localStorage.setItem(THOUGHTS_CACHE_KEY, JSON.stringify({
                updatedAt: Date.now(),
                // Strip inline base64 payloads: attachments can dominate a
                // thought's serialized size and slow both this write and the
                // startup parse. Pending offline attachments still reload
                // fully because the outbox keeps complete copies for replay.
                thoughts: (Array.isArray(thoughts) ? thoughts.slice(0, 500) : []).map(thought => ({
                    ...thought,
                    attachments: Array.isArray(thought.attachments)
                        ? thought.attachments.map(att => (att?.dataUrl ? { ...att, dataUrl: undefined } : att))
                        : thought.attachments
                }))
            }));
        } catch (_error) {
            // Cache is a best-effort startup accelerator.
        }
    }

    loadOutbox() {
        return this.outbox.load();
    }

    updateOutboxStatus(items = this.loadOutbox()) {
        if (!this.outboxStatus) return;
        const count = items.length;
        const conflictCount = items.filter(item => item.state === 'conflict').length;
        const state = this.outboxInFlight
            ? 'syncing'
            : conflictCount > 0
                ? 'conflict'
                : count > 0
                    ? 'pending'
                    : this.thoughtSyncState === 'syncing'
                        ? 'syncing'
                        : 'synced';
        const labels = {
            synced: '已同步',
            syncing: '同步中',
            pending: `待同步 ${count}`,
            conflict: `同步冲突 ${conflictCount}`
        };
        this.outboxStatus.hidden = false;
        this.outboxStatus.dataset.syncState = state;
        this.outboxStatus.textContent = labels[state];
        this.outboxStatus.disabled = this.outboxInFlight;
    }

    handleOutboxResult(result) {
        if (!result) return null;
        this.updateOutboxStatus(result.items);
        if (result.outcome === 'conflict') {
            this.app.toaster?.show('Thought 已在其他设备更新，本地修改已保留为冲突', 'warning', false, 3600);
        } else if (result.outcome === 'merged-create') {
            this.app.toaster?.show('云端暂时不可用，已更新本地待同步内容', 'warning', false, 2400);
        } else if (result.outcome === 'cancelled-create') {
            this.app.toaster?.show('本地待同步 Thought 已取消', 'info', false, 1800);
        } else {
            this.app.toaster?.show('云端暂时不可用，已保留到本地待同步', 'warning', false, 2600);
        }
        return result.item;
    }

    beginThoughtSync() {
        this.thoughtSyncState = 'syncing';
        this.updateOutboxStatus();
    }

    applySavedThought(localThought, response) {
        const saved = response?.thought || response;
        if (!saved?.id) return null;
        const index = this.thoughts.findIndex(thought => thought.id === saved.id);
        const localIndex = localThought ? this.thoughts.indexOf(localThought) : -1;
        const previous = index >= 0 ? this.thoughts[index] : localThought || {};
        const next = {
            ...previous,
            ...saved,
            aiTags: saved.aiTags ?? previous.aiTags ?? [],
            relationCount: saved.relationCount ?? previous.relationCount ?? 0
        };
        delete next.localPending;
        delete next.syncConflict;
        delete next.remoteConflict;
        Object.assign(previous, next);
        if (index >= 0) this.thoughts[index] = previous;
        else if (localIndex >= 0) this.thoughts[localIndex] = previous;
        else this.thoughts.unshift(previous);
        this.thoughtSyncState = 'synced';
        this.updateOutboxStatus();
        return previous;
    }

    enqueueThoughtOverwrite(thought, error = null) {
        if (!thought?.id) return;
        const result = this.outbox.enqueueOverwrite(thought);
        if (Number(error?.status) === 409) {
            this.outbox.markConflict(thought.id, {
                currentVersion: error.body?.currentVersion,
                message: error.message
            });
            this.thoughtSyncState = 'conflict';
            this.handleOutboxResult({ ...result, items: this.loadOutbox(), outcome: 'conflict' });
            this.refreshThoughtConflict(thought.id, error);
            return result.item;
        }
        this.thoughtSyncState = 'pending';
        return this.handleOutboxResult(result);
    }

    // Run a server mutation for one Thought through a per-Thought queue so
    // overlapping user actions (rapid subtask adds/toggles/edits) apply in
    // order, each reading the version written by the previous one. On a 409
    // the mutation is rebased onto the current remote version and retried
    // once: subtask actions are intent-preserving on the server, so this
    // keeps the user's edit alive instead of raising the conflict dialog.
    async mutateThought(thought, send, { rebase = true } = {}) {
        if (!thought?.id || typeof send !== 'function') return null;
        const previous = this._thoughtMutationQueues.get(thought.id) || Promise.resolve();
        const task = previous.catch(() => {}).then(async () => {
            for (let attempt = 0; attempt < 2; attempt += 1) {
                try {
                    const data = await send();
                    this.applySavedThought(thought, data);
                    return data;
                } catch (err) {
                    if (rebase && Number(err?.status) === 409 && attempt === 0) {
                        const remote = await this.apiClient.get(thought.id).catch(() => null);
                        if (!remote) throw err;
                        thought.version = remote.version;
                        continue;
                    }
                    throw err;
                }
            }
        });
        this._thoughtMutationQueues.set(thought.id, task);
        try {
            return await task;
        } finally {
            if (this._thoughtMutationQueues.get(thought.id) === task) {
                this._thoughtMutationQueues.delete(thought.id);
            }
        }
    }

    async refreshThoughtConflict(thoughtId, error = null) {
        const localThought = this.thoughts.find(thought => thought.id === thoughtId);
        if (localThought) {
            localThought.localPending = true;
            localThought.syncConflict = true;
            localThought.remoteVersion = error?.body?.currentVersion;
        }
        try {
            const remote = await this.apiClient.get(thoughtId);
            if (localThought) {
                localThought.remoteConflict = remote;
                localThought.remoteVersion = remote?.version ?? localThought.remoteVersion;
            }
        } catch (refreshError) {
            console.warn('Failed to refresh remote Thought after a sync conflict:', refreshError);
        }
        this.updateOutboxStatus();
        this.render();
    }

    async refreshOutboxConflicts() {
        const conflicts = this.loadOutbox().filter(item => item.state === 'conflict');
        await Promise.all(conflicts.map(item => this.refreshThoughtConflict(item.thoughtId)));
        if (conflicts.length) {
            this.app.toaster?.show('已刷新远端版本，本地修改仍被保留，需合并后再保存', 'info', false, 3600);
        }
    }

    // Recoverable conflict resolution: for each conflicted Thought let the user
    // either keep local (overwrite remote) or discard local (use remote), so the
    // outbox can never get stuck permanently showing "同步冲突".
    async resolveOutboxConflicts() {
        const conflicts = this.loadOutbox().filter(item => item.state === 'conflict');
        if (!conflicts.length) {
            this.retryOutbox({ silent: false });
            return;
        }
        for (const item of conflicts) {
            await this.resolveSingleConflict(item.thoughtId);
        }
    }

    async resolveSingleConflict(thoughtId) {
        if (!thoughtId) return;
        // Pull the latest remote so we rebase onto the true current version and
        // can show the user what they are comparing against.
        let remote = null;
        try {
            remote = await this.apiClient.get(thoughtId);
        } catch (err) {
            console.warn('Failed to fetch remote Thought during conflict resolution:', err);
        }
        const local = this.thoughts.find(thought => thought.id === thoughtId);
        const snippet = (local?.text || remote?.text || '').replace(/\s+/g, ' ').trim().slice(0, 40);
        const keepLocal = await this.app.confirmationManager?.show({
            title: '同步冲突',
            message: `“${snippet || '这条想法'}” 在其他设备也被修改过，无法自动合并。\n\n选择“保留本地”用你的本地内容覆盖云端；选择“放弃本地”丢弃本地修改、改用云端版本。`,
            confirmText: '保留本地',
            cancelText: '放弃本地',
            confirmType: 'primary'
        });
        if (keepLocal) {
            const remoteVersion = Number(remote?.version);
            this.outbox.rebaseConflict(thoughtId, Number.isFinite(remoteVersion) ? remoteVersion : undefined);
            if (local) {
                delete local.syncConflict;
                delete local.remoteConflict;
            }
            this.updateOutboxStatus();
            await this.retryOutbox({ silent: false });
            return;
        }
        // Discarding local edits is destructive, so require an explicit second confirm.
        const discard = await this.app.confirmationManager?.show({
            title: '放弃本地修改？',
            message: '将丢弃这条想法的本地修改，改用云端最新版本，此操作无法撤销。',
            confirmText: '放弃本地',
            cancelText: '取消',
            confirmType: 'danger'
        });
        if (!discard) return; // Conflict is left intact and can be resolved later.
        this.outbox.discardConflict(thoughtId);
        if (local) {
            delete local.localPending;
            delete local.syncConflict;
            delete local.remoteConflict;
        }
        this.updateOutboxStatus();
        await this.fetchThoughts();
        this.app.toaster?.show('已放弃本地修改，使用云端版本', 'info', false, 2200);
    }

    mergeOutboxThoughts(thoughts) {
        return this.outbox.mergeThoughts(thoughts);
    }

    async retryOutbox({ silent = false } = {}) {
        const items = this.loadOutbox();
        if (this.outboxInFlight || items.length === 0) return;
        this.outboxInFlight = true;
        this.updateOutboxStatus(items);

        try {
            const result = await this.outbox.retry(this.apiClient);
            for (const created of result.created) {
                this.applySavedThought(
                    this.thoughts.find(thought => thought.id === created.item.tempThought?.id),
                    created.data
                );
            }
            // A 404 during replay means the remote Thought is gone; the local
            // copy (including pending temp ids) must not linger in the list or
            // the sync badge would stay on "待同步" forever.
            if (result.dropped404?.length) {
                const droppedIds = new Set(result.dropped404.map(item => item.thoughtId));
                this.thoughts = this.thoughts.filter(thought => !droppedIds.has(thought.id));
                this.syncTagsFromThoughts(this.thoughts);
            }
            await Promise.all(result.conflicts.map(item => this.refreshThoughtConflict(item.thoughtId, {
                body: item.conflict,
                message: item.lastError
            })));

            this.thoughtSyncState = result.remaining.length ? (result.conflicts.length ? 'conflict' : 'pending') : 'synced';
            if (result.changed) await this.fetchThoughts();
            if (!silent) {
                if (result.dropped404?.length) {
                    this.app.toaster?.show('已清理失效的待同步记录（对应 Thought 已在云端删除）', 'info', false, 2800);
                }
                this.app.toaster?.show(
                    result.remaining.length === 0 ? '待同步 Thought 已全部提交' : result.conflicts.length ? `有 ${result.conflicts.length} 条 Thought 需要合并` : `仍有 ${result.remaining.length} 条 Thought 待同步`,
                    result.remaining.length === 0 ? 'success' : 'warning',
                    false,
                    2200
                );
            }
        } finally {
            this.outboxInFlight = false;
            this.updateOutboxStatus();
        }
    }

    getThoughtListFilters() {
        const date = this.dateFilter.value;
        const query = this.searchInput.value.trim();
        const tag = this.activeTag;
        const status = this.statusFilter.dataset.value || 'all';
        return {
            date,
            query,
            tag,
            status,
            key: JSON.stringify({ date, query, tag: tag.toLowerCase(), status })
        };
    }

    async fetchThoughts() {
        const filters = this.getThoughtListFilters();
        const requestSeq = ++this.fetchThoughtsSeq;
        if (this._fetchThoughtsController) {
            try { this._fetchThoughtsController.abort(); } catch (_err) {}
        }
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        this._fetchThoughtsController = controller;
        this._isLoadingThoughtPage = true;
        this._nextThoughtCursor = null;
        this._hasMoreThoughts = false;
        this._thoughtPageFilterKey = filters.key;
        this.updateThoughtLoadMoreControl();
        // Optimistic first paint: while the server query is in flight, show
        // locally filtered results from the already-loaded pages. Date
        // filters are server-only, so skip the paint when one is selected.
        if (filters.query && !filters.date) {
            this.render();
        }
        try {
            const page = await this.apiClient.listPage({
                date: filters.date,
                query: filters.query,
                tag: filters.tag,
                status: filters.status,
                sort: 'timeline',
                limit: this._renderBatchSize,
                light: true,
                signal: controller?.signal
            });
            if (requestSeq !== this.fetchThoughtsSeq || filters.key !== this.getThoughtListFilters().key) return;
            const items = Array.isArray(page?.items) ? page.items : [];
            this.thoughts = this.mergeRevealedThoughts(this.mergeOutboxThoughts(this.mergeThoughtDetails(items)));
            this._nextThoughtCursor = typeof page?.nextCursor === 'string' ? page.nextCursor : null;
            this._hasMoreThoughts = page?.hasMore === true && Boolean(this._nextThoughtCursor);
            this._lastSuccessfulFetchAt = Date.now();
            if (!filters.date && !filters.query && !filters.tag && filters.status === 'all') {
                this.saveThoughtsCache(this.thoughts);
            }
            this.syncTagsFromThoughts(this.thoughts);
            this.render();
        } catch (err) {
            if (err?.name === 'AbortError' || controller?.signal?.aborted) return;
            console.error('Failed to fetch thoughts:', err);
            this.app.toaster?.show('Thought 加载失败，请稍后重试', 'error', false, 2400);
        } finally {
            if (this._fetchThoughtsController === controller) {
                this._fetchThoughtsController = null;
            }
            if (requestSeq === this.fetchThoughtsSeq) {
                this._isLoadingThoughtPage = false;
                this.updateThoughtLoadMoreControl();
            }
        }
    }

    async loadNextThoughtPage() {
        if (this._isLoadingThoughtPage || !this._hasMoreThoughts || !this._nextThoughtCursor) return;
        const filters = this.getThoughtListFilters();
        if (filters.key !== this._thoughtPageFilterKey) {
            await this.fetchThoughts();
            return;
        }

        const requestSeq = this.fetchThoughtsSeq;
        const cursor = this._nextThoughtCursor;
        this._isLoadingThoughtPage = true;
        this.updateThoughtLoadMoreControl();
        try {
            const page = await this.apiClient.listPage({
                date: filters.date,
                query: filters.query,
                tag: filters.tag,
                status: filters.status,
                sort: 'timeline',
                limit: this._renderBatchSize,
                light: true,
                cursor
            });
            if (requestSeq !== this.fetchThoughtsSeq || filters.key !== this.getThoughtListFilters().key) return;

            const incoming = this.mergeThoughtDetails(Array.isArray(page?.items) ? page.items : []);
            const incomingIds = new Set(incoming.map(thought => thought.id));
            this.thoughts = this.mergeRevealedThoughts(this.mergeOutboxThoughts([
                ...this.thoughts.filter(thought => !incomingIds.has(thought.id)),
                ...incoming
            ]));
            this._nextThoughtCursor = typeof page?.nextCursor === 'string' ? page.nextCursor : null;
            this._hasMoreThoughts = page?.hasMore === true && Boolean(this._nextThoughtCursor);
            this._lastSuccessfulFetchAt = Date.now();
            if (!filters.date && !filters.query && !filters.tag && filters.status === 'all') {
                this.saveThoughtsCache(this.thoughts);
            }
            this.syncTagsFromThoughts(incoming);

            const filtered = this.getFilteredThoughts();
            this._lastFilteredIds = filtered.map(thought => thought.id);
            this._renderBatch(filtered, this.searchInput.value.trim().toLowerCase());
            this.restoreOpenPanelsAfterRender();
        } catch (err) {
            console.error('Failed to load more thoughts:', err);
            this.app.toaster?.show('加载更多 Thought 失败，请重试', 'error', false, 2400);
        } finally {
            if (requestSeq === this.fetchThoughtsSeq) {
                this._isLoadingThoughtPage = false;
                this.updateThoughtLoadMoreControl();
            }
        }
    }

    mergeThoughtDetails(thoughts) {
        const previousById = new Map(this.thoughts.map(thought => [thought.id, thought]));
        return (Array.isArray(thoughts) ? thoughts : []).map(thought => {
            const previous = previousById.get(thought.id) || {};
            return {
                ...previous,
                ...thought,
                relationCount: thought.relationCount ?? previous.relationCount ?? 0,
                aiStatus: thought.aiStatus ?? previous.aiStatus ?? 'missing',
                aiError: thought.aiError ?? previous.aiError ?? null,
                aiProcessedAt: thought.aiProcessedAt ?? previous.aiProcessedAt ?? 0,
                aiTags: thought.aiTags ?? previous.aiTags ?? []
            };
        });
    }

    isDesktopInlineComposerActive() {
        return Boolean(typeof document !== 'undefined' && document.body?.classList?.contains('desktop-workbench-active'));
    }

    prepareInlineQuickAdd({ preserveInput = false } = {}) {
        if (!this.quickAddBar || !this.quickAddInput) return;
        if (!preserveInput) {
            this.quickAddInput.value = '';
            this.quickAddInput.style.height = '52px';
        }
        this.quickAddTags = Array.isArray(this.quickAddTags) ? this.quickAddTags : [];
        this.quickAddAttachments = Array.isArray(this.quickAddAttachments) ? this.quickAddAttachments : [];
        if (this.quickAddSubmit) this.quickAddSubmit.disabled = false;
        this.renderQuickAddTags();
        this.renderQuickAddAttachments();
        this.hideQuickAddTagSuggestions();
        this.initQuickAddAttachmentRemoveEvents();
    }

    openQuickAdd({ readClipboard = false, initialText = '' } = {}) {
        if (!this.quickAddBar) return;
        this.quickAddSession = (this.quickAddSession || 0) + 1;
        if (this._quickAddCloseTimer) {
            clearTimeout(this._quickAddCloseTimer);
            this._quickAddCloseTimer = null;
        }
        const inlineDesktop = this.isDesktopInlineComposerActive();
        if (!inlineDesktop) {
            this.quickAddBar.style.display = 'flex';
            void this.quickAddBar.offsetWidth;
            this.quickAddBar.classList.add('is-open');
            document.body.classList.add('quick-add-open');
        }
        this.quickAddInput.value = '';
        this.quickAddTags = [];
        this.quickAddTagsExpanded = false;
        this.quickAddAttachments = [];
        this.quickAddInput.value = String(initialText || '');
        this.quickAddInput.style.height = '52px';
        if (this.quickAddInput.value) {
            this.quickAddInput.style.height = 'auto';
            this.quickAddInput.style.height = Math.min(this.quickAddInput.scrollHeight, 160) + 'px';
        }
        this.quickAddSubmit.disabled = false;
        this.renderQuickAddTags();
        this.renderQuickAddAttachments();
        this.hideQuickAddTagSuggestions();
        this.initQuickAddAttachmentRemoveEvents();

        if (inlineDesktop && this.scrollArea && this.scrollArea.scrollTop > 0) {
            this.scrollArea.scrollTop = 0;
        }

        // Auto-focus to trigger mobile keyboard or focus desktop inline box
        setTimeout(() => {
            this.quickAddInput.focus();
            if (readClipboard) this.captureClipboardIntoQuickAdd();
        }, 80);
    }

    async captureClipboardIntoQuickAdd() {
        if (!navigator.clipboard) return;
        const session = this.quickAddSession;
        try {
            if (!this.quickAddInput.value.trim() && typeof navigator.clipboard.readText === 'function') {
                const text = await navigator.clipboard.readText();
                if (text && session === this.quickAddSession && this.quickAddBar?.style.display !== 'none') {
                    this.quickAddInput.value = text;
                    this.quickAddInput.style.height = 'auto';
                    this.quickAddInput.style.height = Math.min(this.quickAddInput.scrollHeight, 160) + 'px';
                }
            }
        } catch (error) {
            console.info('Clipboard text capture unavailable:', error?.message || error);
        }

        if (typeof navigator.clipboard.read !== 'function') return;
        try {
            const items = await navigator.clipboard.read();
            const files = [];
            for (const item of items || []) {
                for (const type of item.types || []) {
                    if (type === 'text/plain' || type === 'text/html') continue;
                    const blob = await item.getType(type);
                    if (!blob || !blob.size) continue;
                    const extension = type.split('/')[1]?.split(';')[0] || 'bin';
                    files.push(new File([blob], `clipboard-${Date.now()}-${files.length}.${extension}`, { type }));
                }
            }
            if (files.length && session === this.quickAddSession && this.quickAddBar?.style.display !== 'none') {
                this.trackQuickAddAttachmentUpload(this.handleQuickAddFileSelect(files, session));
            }
        } catch (error) {
            // Clipboard read permission is optional; the normal paste event still works.
            console.info('Clipboard file capture unavailable:', error?.message || error);
        }
    }

    closeQuickAdd({ preserveDraft = false } = {}) {
        if (!this.quickAddBar) return;
        const inlineDesktop = this.isDesktopInlineComposerActive();
        document.body.classList.remove('quick-add-open');
        if (inlineDesktop) {
            this.hideQuickAddTagSuggestions();
            this.quickAddInput?.blur?.();
            if (preserveDraft) return;
            this.quickAddTags = [];
            this.quickAddTagsExpanded = false;
            this.quickAddAttachments = [];
            if (this.quickAddInput) {
                this.quickAddInput.value = '';
                this.quickAddInput.style.height = '52px';
            }
            this.renderQuickAddTags();
            this.renderQuickAddAttachments();
            return;
        }
        this.quickAddBar.classList.remove('is-open');
        this.quickAddInput.blur();
        this.hideQuickAddTagSuggestions();
        if (this._quickAddCloseTimer) {
            clearTimeout(this._quickAddCloseTimer);
            this._quickAddCloseTimer = null;
        }
        const closeSession = this.quickAddSession;
        const reduced = typeof window !== 'undefined'
            && typeof window.matchMedia === 'function'
            && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (reduced) {
            this.quickAddBar.style.display = 'none';
            return;
        }
        this._quickAddCloseTimer = setTimeout(() => {
            this._quickAddCloseTimer = null;
            if (this.quickAddSession === closeSession && !this.quickAddBar.classList.contains('is-open')) {
                this.quickAddBar.style.display = 'none';
            }
        }, 220);
    }

    async submitQuickAdd() {
        if (this.quickAddAttachmentUploads.size) {
            this.quickAddSubmit.disabled = true;
            await Promise.allSettled([...this.quickAddAttachmentUploads]);
            this.quickAddSubmit.disabled = false;
        }
        const text = this.quickAddInput.value.trim();
        if (!text && !this.quickAddAttachments.length) {
            this.quickAddInput.focus();
            return;
        }
        if (this.isAdding) return;
        this.isAdding = true;
        const tags = [...this.quickAddTags];
        const attachments = [...this.quickAddAttachments];
        const tempThought = createLocalPendingThought({
            text: text || '(附件)',
            tags,
            attachments,
            now: Date.now()
        });

        const inFlightEntry = {
            tempThought,
            text: tempThought.text,
            tags: [...tags],
            claimedId: null
        };
        (this._inFlightCreates || (this._inFlightCreates = [])).push(inFlightEntry);

        this.thoughts.unshift(tempThought);
        this.syncTagsFromThoughts([tempThought]);
        this.patchRenderedThought(tempThought.id);
        this.closeQuickAdd();
        this.isAdding = false;

        setTimeout(() => {
            this.scrollCardIntoViewIfNeeded(tempThought.id);
        }, 50);

        try {
            const data = markCreatedThoughtPending(
                await this.apiClient.create({ text: text || '(附件)', tags, attachments })
            );
            this._finalizeCreatedThought({ inFlightEntry, tempThought, data });
            this.notifyThoughtAction('已添加 Thought');
        } catch (err) {
            console.error('Failed to add thought:', err);
            this.handleOutboxResult(this.outbox.enqueueCreate(buildQuickAddCreateOutboxItem({
                text: text || '(附件)',
                tags,
                attachments,
                tempThought
            })));
            this.patchRenderedThought(tempThought.id);
        } finally {
            const index = this._inFlightCreates?.indexOf(inFlightEntry) ?? -1;
            if (index !== -1) this._inFlightCreates.splice(index, 1);
            this.isAdding = false;
        }
    }

    _matchInFlightCreate(payload) {
        if (!Array.isArray(this._inFlightCreates) || this._inFlightCreates.length === 0) return null;
        const payloadText = String(payload?.text || '');
        const payloadTags = Array.isArray(payload?.tags)
            ? payload.tags.map(tag => String(tag).toLowerCase()).sort().join('\u0000')
            : '';
        return this._inFlightCreates.find((entry) => {
            if (entry.claimedId || entry.text !== payloadText) return false;
            const entryTags = entry.tags.map(tag => String(tag).toLowerCase()).sort().join('\u0000');
            return entryTags === payloadTags;
        }) || null;
    }

    _finalizeCreatedThought({ inFlightEntry, tempThought, data }) {
        this.pendingCreateIds.add(data.id);
        setTimeout(() => this.pendingCreateIds.delete(data.id), 2000);

        if (inFlightEntry?.claimedId === data.id) {
            const claimed = this.thoughts.find(t => t.id === data.id);
            if (claimed && !this.thoughts.some(t => t.id === tempThought.id)) {
                Object.assign(claimed, data);
                this.syncTagsFromThoughts([claimed]);
                const existingCard = this.timeline?.querySelector(`.thought-card[data-id="${CSS.escape(data.id)}"]`);
                if (existingCard) {
                    this.updateThoughtToolCounts(existingCard, claimed, this.normalizeAIStatus(claimed.aiStatus), Number(claimed.relationCount || 0));
                    return;
                }
                this.patchRenderedThought(data.id);
                return;
            }
        }

        const tempIndex = this.thoughts.findIndex(t => t.id === tempThought.id);
        this.thoughts = this.thoughts.filter(t => t.id !== tempThought.id && t.id !== data.id);
        this.thoughts.splice(tempIndex >= 0 ? tempIndex : 0, 0, data);
        this.syncTagsFromThoughts([data]);
        this.patchRenderedThought(data.id, { replaceId: tempThought.id });
    }

    initQuickAddTagEvents() {
        if (this.quickAddTagInput) {
            this.quickAddTagInput.disabled = true;
        }
        if (this.quickAddTagsList) {
            this.quickAddTagsList.addEventListener('click', (e) => {
                const toggleBtn = e.target.closest('[data-quick-tags-toggle]');
                if (toggleBtn) {
                    this.quickAddTagsExpanded = !this.quickAddTagsExpanded;
                    this.renderQuickAddTags();
                    return;
                }
                const btn = e.target.closest('[data-quick-tag-choice]');
                if (!btn) return;
                this.toggleQuickAddTag(btn.dataset.quickTagChoice);
                this.renderQuickAddTags();
            });
        }
    }

    toggleQuickAddTag(value) {
        const tag = this.normalizeTag(value);
        if (!tag) return;
        const index = this.quickAddTags.findIndex(t => t.toLowerCase() === tag.toLowerCase());
        if (index === -1) {
            this.quickAddTags.push(tag);
        } else {
            this.quickAddTags.splice(index, 1);
        }
    }

    renderQuickAddTags() {
        if (!this.quickAddTagsList) return;
        const tags = this.getAllTags();
        const compact = this.isDesktopInlineComposerActive();
        const collapsed = compact && !this.quickAddTagsExpanded;
        const key = `${compact ? '1' : '0'}\u0000${collapsed ? '1' : '0'}\u0000${this.quickAddTags.join('\u0000')}\u0000${tags.join('\u0000')}`;
        if (this._lastQuickAddTagsKey === key && (this.quickAddTagsList.childElementCount > 0 || (collapsed && tags.length === 0))) {
            return;
        }
        this._lastQuickAddTagsKey = key;
        this.quickAddTagsList.innerHTML = renderQuickAddTagChoices({
            tags,
            selectedTags: this.quickAddTags,
            collapsed,
            collapsible: compact,
            escapeHtml: value => this.escapeHtml(value)
        });
    }

    renderQuickAddTagSuggestions() {
        if (!this.quickAddTagSuggestions || !this.quickAddTagInput) return;
        const query = this.quickAddTagInput.value.trim().toLowerCase();
        const selected = new Set(this.quickAddTags.map(tag => tag.toLowerCase()));
        const suggestions = this.getAllTags()
            .filter(tag => !selected.has(tag.toLowerCase()))
            .filter(tag => !query || tag.toLowerCase().includes(query))
            .slice(0, 8);

        if (suggestions.length === 0) {
            this.hideQuickAddTagSuggestions();
            return;
        }

        this.quickAddTagSuggestions.innerHTML = renderQuickAddTagSuggestionsHtml({
            suggestions,
            escapeHtml: value => this.escapeHtml(value)
        });
        this.quickAddTagSuggestions.style.display = 'flex';
    }

    hideQuickAddTagSuggestions() {
        if (!this.quickAddTagSuggestions) return;
        this.quickAddTagSuggestions.style.display = 'none';
        this.quickAddTagSuggestions.innerHTML = '';
    }

    handleSocketUpdate(action, payload) {
        if (!action || !payload) return;

        if (action === 'create') {
            payload.aiStatus = this.normalizeAIStatus(payload.aiStatus);
            if (payload.aiStatus === 'pending') payload.aiPendingSince = Date.now();
            // Skip if this is our own optimistic update (still in pending window)
            if (this.pendingCreateIds.has(payload.id)) return;
            const inFlight = this._matchInFlightCreate(payload);
            if (inFlight) {
                inFlight.claimedId = payload.id;
                this.pendingCreateIds.add(payload.id);
                const claimed = markCreatedThoughtPending(payload);
                const tempIndex = this.thoughts.findIndex(t => t.id === inFlight.tempThought.id);
                this.thoughts = this.thoughts.filter(t => t.id !== inFlight.tempThought.id && t.id !== claimed.id);
                this.thoughts.splice(tempIndex >= 0 ? tempIndex : 0, 0, claimed);
                this.syncTagsFromThoughts?.([claimed]);
                this.patchRenderedThought(claimed.id, { replaceId: inFlight.tempThought.id });
                return;
            }
            const exists = this.thoughts.some(t => t.id === payload.id);
            if (!exists) {
                this.thoughts.unshift(payload);
                this.syncTagsFromThoughts?.([payload]);
                this._lastAddedThoughtId = payload.id;
            }
        } else if (action === 'update') {
            const index = this.thoughts.findIndex(t => t.id === payload.id);
            if (index !== -1) {
                const current = this.thoughts[index];
                if (current.localPending || current.syncConflict) {
                    current.remoteConflict = payload;
                    current.remoteVersion = payload.version;
                    this.renderSocketDelta(payload.id);
                    return;
                }
                if (payload.aiTags === undefined && this.thoughts[index].aiTags !== undefined) {
                    payload.aiTags = this.thoughts[index].aiTags;
                }
                // Merge in place instead of replacing the array slot: queued
                // mutations (mutateThought closures) hold this object and read
                // its version when their turn comes; swapping in a fresh
                // object left them sending a stale baseVersion and catching
                // their own echo as a 409 conflict.
                Object.assign(current, payload);
                if (current.id === this.inspectedThoughtId) {
                    this.updateDesktopInspectorSummary(current);
                }
            }
        } else if (action === 'delete') {
            if (this._restoringThoughtIds?.has(payload.id) || this.exitingThoughts?.has(payload.id)) {
                return;
            }
            if (payload.id === this.inspectedThoughtId) {
                this.closeDesktopInspector({ preserveSidebar: true });
            }
            this.forgetRevealedThought(payload.id);
            this.thoughts = this.thoughts.filter(t => t.id !== payload.id);
        }

        this.renderSocketDelta(action === 'update' ? payload?.id : null);
    }

    // Live pushes must surface immediately even while a timeline input holds
    // focus: scheduleRender defers full rebuilds in that case, which used to
    // hide other devices' changes until the field blurred. When the focused
    // field is outside the affected card, patch just that card in place;
    // when it is inside, queue a card-only blur patch so neither the mobile
    // keyboard nor surrounding cards are disturbed.
    renderSocketDelta(changedThoughtId) {
        const active = document.activeElement;
        const focusHeld = Boolean(active)
            && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable === true)
            && Boolean(this.timeline?.contains(active));
        if (!focusHeld) {
            if (this.timeline
                && typeof this.timeline.querySelectorAll === 'function'
                && this.searchInput
                && Number.isInteger(this._renderedCount)) {
                this.patchRenderedThought(changedThoughtId || undefined);
            } else {
                this.scheduleRender();
            }
            return;
        }
        const card = changedThoughtId
            ? this.timeline?.querySelector(`.thought-card[data-id="${CSS.escape(String(changedThoughtId))}"]`)
            : null;
        if (card?.contains(active)) {
            this.scheduleCardPatch(changedThoughtId);
            return;
        }
        this.patchRenderedThought(changedThoughtId || undefined);
    }

    handleRelationsSocketUpdate(detail) {
        const thoughtId = detail.thoughtId || detail.id;
        if (!thoughtId) return;

        const nextCount = Number(detail.relationsCount ?? detail.relationCount);
        if (!Number.isFinite(nextCount)) return;

        const thought = this.thoughts.find(item => item.id === thoughtId);
        if (thought && this.shouldDelayAIStatusUpdate(thought, 'ready', {
            thoughtId,
            status: 'ready',
            relationsCount: nextCount
        })) return;

        this.updateThoughtRelationCount(thoughtId, nextCount, 'ready');
    }

    updateThoughtRelationCount(thoughtId, relationCount, status = 'ready') {
        if (!thoughtId) return null;
        const nextCount = Math.max(0, Number.isFinite(Number(relationCount)) ? Number(relationCount) : 0);
        const thought = this.thoughts.find(item => item.id === thoughtId);
        if (thought) {
            thought.relationCount = nextCount;
            thought.aiStatus = status;
            delete thought.aiPendingSince;
        }

        const card = this.getThoughtCardEl(thoughtId);
        if (card && thought) this.updateThoughtToolCounts(card, thought, status, nextCount);
        if (thoughtId === this.inspectedThoughtId && this.inspectorRelCount) {
            this.inspectorRelCount.textContent = String(nextCount);
        }
        const panel = this.getRelationsPanelEl(card, thoughtId);
        if (panel && thought) {
            this.refreshRelationsPanel(panel, thought);
        }
        return nextCount;
    }

    updateThoughtToolCounts(card, thought, status = this.normalizeAIStatus(thought?.aiStatus), relationCount = Number(thought?.relationCount || 0)) {
        if (!card || !thought) return;
        const nextCount = Math.max(0, Number.isFinite(Number(relationCount)) ? Number(relationCount) : 0);
        if (thought.id === this.inspectedThoughtId && this.inspectorRelCount) {
            this.inspectorRelCount.textContent = String(nextCount);
        }
        const countEl = card.querySelector('.relations-count');
        if (countEl) {
            countEl.textContent = nextCount;
            countEl.classList.toggle('is-zero', nextCount === 0);
            countEl.classList.toggle('has-count', nextCount > 0);
        }

        const statusEl = card.querySelector('.thought-ai-status');
        if (!statusEl) return;
        const wrapper = document.createElement('span');
        wrapper.innerHTML = this.renderAIStatus(thought, status, nextCount);
        const nextStatusEl = wrapper.firstElementChild;
        if (!nextStatusEl) return;
        nextStatusEl.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggleAIStatusPanel(card, thought);
        });
        statusEl.replaceWith(nextStatusEl);
        if (this.isDesktopInspectorActiveFor(thought.id)) {
            this.syncDesktopInspectedCardState(card, thought);
        }
    }

    handleAIStatusSocketUpdate(detail) {
        const thoughtId = detail.thoughtId || detail.id;
        if (!thoughtId) return;

        const thought = this.thoughts.find(item => item.id === thoughtId);
        if (!thought) return;

        const nextStatus = this.normalizeAIStatus(detail.status);
        if (this.shouldDelayAIStatusUpdate(thought, nextStatus, detail)) return;

        if (this.pendingAIStatusTimers.has(thoughtId)) {
            clearTimeout(this.pendingAIStatusTimers.get(thoughtId));
            this.pendingAIStatusTimers.delete(thoughtId);
        }

        applyAIStatusDetail(thought, detail, {
            normalizeTag: tag => this.normalizeTag(tag),
            now: Date.now()
        });
        const card = typeof this.timeline?.querySelector === 'function'
            ? this.timeline.querySelector(`.thought-card[data-id="${CSS.escape(String(thoughtId))}"]`)
            : null;
        if (card) {
            this.updateThoughtCardAIUI(card, thought);
            return;
        }
        if (!this.timeline || !this.searchInput || !Number.isInteger(this._renderedCount)) {
            this.scheduleRender();
        }
    }

    updateThoughtCardAIUI(card, thought) {
        if (!card || !thought) return;
        const existingTagsEl = card.querySelector('.thought-ai-tags');
        const nextTagsHtml = this.renderAISuggestedTags(thought, Array.isArray(thought.tags) ? thought.tags : []);
        if (nextTagsHtml
            && !existingTagsEl
            && !card.contains(document.activeElement)
            && !card.classList.contains('editing')
            && !this.hasOpenThoughtPanel(card, thought.id)) {
            this.patchRenderedThought(thought.id);
            return;
        }

        const anchor = this._captureViewportAnchor(thought.id);
        this.updateThoughtToolCounts(
            card,
            thought,
            this.normalizeAIStatus(thought.aiStatus),
            Number(thought.relationCount || 0)
        );
        if (nextTagsHtml) {
            const wrapper = document.createElement('div');
            wrapper.innerHTML = nextTagsHtml;
            const nextTagsEl = wrapper.firstElementChild;
            if (nextTagsEl) {
                nextTagsEl.querySelectorAll('.thought-ai-tag-suggestion').forEach((tagBtn) => {
                    tagBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        this.acceptAITag(thought.id, tagBtn.dataset.aiTag);
                    });
                });
                if (existingTagsEl) {
                    existingTagsEl.replaceWith(nextTagsEl);
                } else {
                    const footer = card.querySelector('.thought-card-footer');
                    const tagsHost = card.querySelector('.thought-tags');
                    if (tagsHost?.parentElement) {
                        tagsHost.insertAdjacentElement('afterend', nextTagsEl);
                    } else if (footer) {
                        footer.insertAdjacentElement('beforebegin', nextTagsEl);
                    } else {
                        card.appendChild(nextTagsEl);
                    }
                }
            }
        } else if (existingTagsEl) {
            existingTagsEl.remove();
        }

        const aiPanel = this.getAIStatusPanelEl(card, thought.id);
        if (aiPanel) {
            this.refreshAIStatusPanel(aiPanel, thought.id);
        }
        this._restoreViewportAnchor(anchor);
    }

    shouldDelayAIStatusUpdate(thought, nextStatus, detail) {
        const remaining = getAIStatusPendingDelay(thought, nextStatus, {
            now: Date.now(),
            minVisibleMs: AI_PENDING_MIN_VISIBLE_MS
        });
        if (remaining <= 0) return false;

        const thoughtId = detail.thoughtId || detail.id;
        if (this.pendingAIStatusTimers.has(thoughtId)) {
            clearTimeout(this.pendingAIStatusTimers.get(thoughtId));
        }
        const timer = setTimeout(() => {
            this.pendingAIStatusTimers.delete(thoughtId);
            this.handleAIStatusSocketUpdate(detail);
        }, remaining);
        this.pendingAIStatusTimers.set(thoughtId, timer);
        return true;
    }

    async toggleComplete(id) {
        // Optimistic update
        const thought = this.thoughts.find(t => t.id === id);
        if (thought) {
            thought.completed = !thought.completed;
            this.patchRenderedThought(id);
        }

        try {
            this.beginThoughtSync();
            const data = await this.apiClient.toggleComplete(id, thought?.version);
            const saved = this.applySavedThought(thought, data);
            this.patchRenderedThought(id);
            this.notifyThoughtAction(saved?.completed ? '已标记完成' : '已取消完成');
        } catch (err) {
            console.error('Failed to toggle complete:', err);
            if (thought) {
                this.enqueueThoughtOverwrite(thought, err);
                this.patchRenderedThought(id);
            }
        }
    }

    async togglePin(id) {
        const thought = this.thoughts.find(t => t.id === id);
        if (thought) {
            thought.pinned = !thought.pinned;
            if (thought.pinned) {
                thought.pinnedAt = Date.now();
            } else {
                delete thought.pinnedAt;
            }
            this.patchRenderedThought(id);
        }

        try {
            this.beginThoughtSync();
            const data = await this.apiClient.togglePin(id, thought?.version);
            const saved = this.applySavedThought(thought, data);
            this.patchRenderedThought(id);
            this.notifyThoughtAction(saved?.pinned ? '已置顶' : '已取消置顶');
        } catch (err) {
            console.error('Failed to toggle pin:', err);
            if (thought) {
                this.enqueueThoughtOverwrite(thought, err);
                this.patchRenderedThought(id);
            }
        }
    }

    async deleteThought(id) {
        return this.confirmAndDeleteThought(id);
    }

    async confirmAndDeleteThought(id, { skipConfirm = false } = {}) {
        if (!this.pendingDeletes) this.pendingDeletes = new Set();
        if (!this.exitingThoughts) this.exitingThoughts = new Map();
        if (!this._restoringThoughtIds) this._restoringThoughtIds = new Set();
        if (this.pendingDeletes.has(id)) return;

        const targetThought = this.thoughts.find(t => t.id === id);
        if (!targetThought) return;
        this.pendingDeletes.add(id);

        const thoughtSnapshot = this.outbox?.cloneThought
            ? this.outbox.cloneThought(targetThought)
            : { ...targetThought };
        const card = this.timeline?.querySelector(`.thought-card[data-id="${CSS.escape(String(id))}"]`) || null;

        // 业务状态与回收站计数立即提交，不弹拦截式确认框，也不等待退出动画
        if (id === this.inspectedThoughtId) {
            this.closeDesktopInspector({ preserveSidebar: true });
        }
        this.forgetRevealedThought(id);
        this.thoughts = this.thoughts.filter(t => t.id !== id);
        this.renderTagFilters?.();
        if (this.isDesktopInlineComposerActive?.()) {
            this.renderQuickAddTags?.();
        }
        this.emitThoughtsWorkbenchSummary?.(this.getFilteredThoughts().length);
        this.app?.adjustTrashCount?.(1);

        const entry = {
            thought: thoughtSnapshot,
            ctl: null,
            cardEl: card,
            trashId: null,
            offlineQueued: false,
            deletePromise: null
        };

        // 立即启动后端移入垃圾桶请求，保证 Undo 时可通过 deletePromise 串行恢复无竞态
        entry.deletePromise = (async () => {
            try {
                const res = await this.apiClient.delete(id);
                entry.trashId = res?.trashItem?.trashId || null;
                if (!this.app?.undoSnackbar) {
                    this.notifyThoughtAction('已移入垃圾桶');
                }
            } catch (err) {
                console.error('Failed to delete thought:', err);
                entry.offlineQueued = true;
                this.handleOutboxResult(this.outbox.enqueueDeleteThought(id));
            } finally {
                this.pendingDeletes.delete(id);
            }
        })();

        // Snackbar 在数据提交瞬间弹出，不等动画结束
        if (this.app?.undoSnackbar) {
            void this.app.undoSnackbar.show({
                scope: 'thoughts',
                item: entry,
                formatMessage: (count, latest) => {
                    if (count > 1) return `已删除 ${count} 条 Thought`;
                    const raw = String(latest?.thought?.text || '').replace(/\s+/g, ' ').trim();
                    const snippet = raw.length > 12 ? `${raw.slice(0, 12)}…` : raw;
                    return snippet ? `已删除「${snippet}」` : '已移入垃圾桶';
                },
                onUndo: (entries) => this.restoreDeletedThoughts(entries)
            });
        }

        // 视图层保留 ghost 节点并播模块 C 退出动画；finished 后才卸载 ghost（绝不调用 render()）
        if (card && typeof card.animate === 'function' && !prefersReducedMotion()) {
            const staggerIndex = this.exitingThoughts.size;
            const ctl = animateOut(card, {
                delay: batchDelay(staggerIndex),
                listContainer: this.timeline,
                rowSelector: '.thought-card'
            });
            entry.ctl = ctl;
            this.exitingThoughts.set(id, entry);
            ctl.finished.then(({ cancelled } = {}) => {
                if (cancelled) return;
                const current = this.exitingThoughts.get(id);
                if (!current || current.ctl !== ctl) return;
                this.exitingThoughts.delete(id);
                if (card.isConnected) card.remove();
                if (this.thoughts.length === 0 && this.exitingThoughts.size === 0) {
                    this.patchRenderedThought();
                } else {
                    const filtered = this.getFilteredThoughts();
                    this._lastFilteredIds = filtered.map(t => t.id);
                    this._renderedCount = this.timeline
                        ? this.timeline.querySelectorAll('.thought-card:not([data-exiting="true"])').length
                        : 0;
                    this.updateThoughtLoadMoreControl?.(filtered.length);
                }
            });
        } else {
            this.patchRenderedThought();
        }
        await entry.deletePromise;
    }

    async restoreDeletedThoughts(entries = []) {
        const list = (Array.isArray(entries) ? entries : [entries]).filter(Boolean);
        if (list.length === 0) return;
        if (!this.exitingThoughts) this.exitingThoughts = new Map();
        if (!this._restoringThoughtIds) this._restoringThoughtIds = new Set();

        const midExitMap = new Map();
        const freshIds = [];

        for (const entry of list) {
            const thought = entry?.thought;
            if (!thought?.id) continue;
            const id = thought.id;
            this._restoringThoughtIds.add(id);
            this.app?.adjustTrashCount?.(-1);

            const pending = this.exitingThoughts.get(id);
            if (pending) {
                const fromState = pending.ctl?.captureVisualState?.() || null;
                pending.ctl?.cancel?.();
                this.exitingThoughts.delete(id);
                if (pending.cardEl) {
                    pending.cardEl.classList.remove('swipe-ready', 'swipe-deleting');
                    pending.cardEl.style.removeProperty('--swipe-x');
                    pending.cardEl.style.removeProperty('--swipe-action-opacity');
                }
                midExitMap.set(id, { cardEl: pending.cardEl, fromState });
            } else {
                freshIds.push(id);
            }

            if (!this.thoughts.some(t => t.id === id)) {
                this.thoughts.push(thought);
            }
        }

        const beforeTops = freshIds.length > 0
            ? captureSiblingTops(this.timeline, '.thought-card')
            : null;

        if (freshIds.length > 0) {
            for (const id of freshIds) {
                this.patchRenderedThought(id);
            }
        } else {
            this.renderTagFilters?.();
            if (this.isDesktopInlineComposerActive?.()) {
                this.renderQuickAddTags?.();
            }
            const filtered = this.getFilteredThoughts();
            this._lastFilteredIds = filtered.map(t => t.id);
            this.emitThoughtsWorkbenchSummary?.(filtered.length);
        }

        const scrollContainer = this.timeline?.closest?.('.thoughts-scroll-viewport') || null;
        list.forEach((entry, idx) => {
            const id = entry?.thought?.id;
            if (!id) return;
            const mid = midExitMap.get(id);
            const cardEl = (mid?.cardEl?.isConnected ? mid.cardEl : null)
                || this.getThoughtCardEl?.(id)
                || this.timeline?.querySelector(`.thought-card[data-id="${CSS.escape(String(id))}"]`);
            if (!cardEl) return;
            animateIn(cardEl, {
                delay: batchDelay(idx),
                fromState: mid?.fromState || null,
                beforeSiblingTops: mid ? null : beforeTops,
                listContainer: this.timeline,
                rowSelector: '.thought-card',
                scrollContainer
            });
        });

        // 服务端无竞态恢复：等 DELETE 落盘后直接从垃圾桶原样还原（保留关联关系与元数据）
        try {
            await Promise.all(list.map(async (entry) => {
                const id = entry?.thought?.id;
                if (!id) return;
                if (entry.deletePromise) {
                    await entry.deletePromise.catch(() => {});
                }
                if (entry.offlineQueued) {
                    this.outbox?.cancelPendingDelete?.(id);
                    return;
                }
                if (entry.trashId && typeof this.app?.restoreTrashItemSilently === 'function') {
                    const result = await this.app.restoreTrashItemSilently(entry.trashId);
                    const restoredThought = result?.restored?.item;
                    if (restoredThought?.id) {
                        const idx = this.thoughts.findIndex(t => t.id === restoredThought.id);
                        if (idx >= 0) this.thoughts[idx] = restoredThought;
                    }
                    return;
                }
                // 降级兜底（如无 trashId）：用原文本重建
                const created = await this.apiClient.create({
                    text: entry.thought.text || '',
                    subItems: entry.thought.subItems || [],
                    tags: entry.thought.tags || [],
                    completed: entry.thought.completed === true
                });
                if (created?.id) {
                    const idx = this.thoughts.findIndex(t => t.id === id);
                    if (idx >= 0) this.thoughts[idx] = created;
                    this.patchRenderedThought(created.id, { replaceId: id });
                }
            }));
        } catch (err) {
            console.error('Failed to restore thought on undo:', err);
            this.app?.toaster?.show?.('撤销恢复失败，可在设置垃圾桶中手动恢复', 'error', false, 2800);
        } finally {
            setTimeout(() => {
                list.forEach(entry => {
                    if (entry?.thought?.id) this._restoringThoughtIds.delete(entry.thought.id);
                });
            }, 1500);
        }
    }


    scheduleRender() {
        if (this._renderScheduled) return;
        // A full re-render destroys the focused field (manual relation
        // search, inline subtask edit) and collapses the mobile keyboard
        // mid-typing. While an editable element inside the timeline holds
        // focus, defer the render; the capture-phase blur listener flushes
        // it, and every later scheduleRender call re-checks focus so a
        // removed field can never wedge rendering.
        const holdsFocus = (element) => {
            if (!element) return false;
            const editable = element.tagName === 'INPUT'
                || element.tagName === 'TEXTAREA'
                || element.isContentEditable === true;
            return editable && this.timeline?.contains(element);
        };
        if (holdsFocus(document.activeElement)) {
            if (!this._focusHoldFlushBound) {
                this._focusHoldFlushBound = true;
                const flushWhenFocusFree = () => {
                    if (holdsFocus(document.activeElement)) return;
                    document.removeEventListener('blur', flushWhenFocusFree, true);
                    this._focusHoldFlushBound = false;
                    this.scheduleRender();
                };
                document.addEventListener('blur', flushWhenFocusFree, true);
            }
            return;
        }
        this._renderScheduled = true;
        requestAnimationFrame(() => {
            this._renderScheduled = false;
            // The focus check ran at schedule time; between then and this
            // frame the flow may have re-created and refocused an editable
            // field (e.g. the chained inline subtask input after Enter).
            // Re-check at flush time or the pending render would destroy the
            // freshly focused field mid-frame.
            if (holdsFocus(document.activeElement)) {
                if (!this._focusHoldFlushBound) {
                    this._focusHoldFlushBound = true;
                    const flushWhenFocusFree = () => {
                        if (holdsFocus(document.activeElement)) return;
                        document.removeEventListener('blur', flushWhenFocusFree, true);
                        this._focusHoldFlushBound = false;
                        this.scheduleRender();
                    };
                    document.addEventListener('blur', flushWhenFocusFree, true);
                }
                return;
            }
            this.render();
        });
    }

    getFilteredThoughts() {
        // Same normalization as getThoughtListFilters(): an untrimmed query
        // would filter everything out while hasActiveListFilters() still
        // reported "no filters", leaving a jump target unreachable.
        const query = this.searchInput.value.trim().toLowerCase();
        const status = this.statusFilter.dataset.value || 'all';
        const activeTag = this.activeTag.toLowerCase();
        const list = Array.isArray(this.thoughts) ? this.thoughts : [];
        const cache = this._filteredThoughtsCache;
        if (cache
            && cache.query === query
            && cache.status === status
            && cache.activeTag === activeTag
            && cache.snapshot.length === list.length) {
            let same = true;
            for (let i = 0; i < list.length; i += 1) {
                const item = list[i];
                const prev = cache.snapshot[i];
                if (item !== prev[0]
                    || item?.id !== prev[1]
                    || item?.text !== prev[2]
                    || item?.completed !== prev[3]
                    || item?.pinned !== prev[4]
                    || item?.updatedAt !== prev[5]
                    || (item?.tags?.length || 0) !== prev[6]
                    || (item?.subItems?.length || 0) !== prev[7]
                    || (activeTag && (item?.tags?.join('\x00') || '') !== prev[8])) {
                    same = false;
                    break;
                }
            }
            if (same) return cache.result;
        }
        const result = sortThoughts(filterThoughts(list, { query, status, activeTag }));
        this._filteredThoughtsCache = {
            query,
            status,
            activeTag,
            snapshot: list.map(item => [
                item,
                item?.id,
                item?.text,
                item?.completed,
                item?.pinned,
                item?.updatedAt,
                item?.tags?.length || 0,
                item?.subItems?.length || 0,
                activeTag ? (item?.tags?.join('\x00') || '') : ''
            ]),
            result
        };
        return result;
    }

    renderEmptyState() {
        const query = this.searchInput.value.trim();
        const statusValue = this.statusFilter?.dataset?.value || 'all';
        const hasFilters = Boolean(query || this.activeTag || this.dateFilter?.value || (statusValue && statusValue !== 'all'));
        this.timeline.innerHTML = `
            <div class="thoughts-empty">
                <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                    <path d="M12 20h9"></path>
                    <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
                </svg>
                <p>${query ? '未找到相关想法' : (hasFilters ? '当前筛选条件下暂无灵感' : '还没有记录过灵感')}</p>
                ${hasFilters ? '<button type="button" class="thoughts-empty-clear" data-clear-all-filters>清除筛选</button>' : ''}
            </div>
        `;
        this.timeline.querySelector('[data-clear-all-filters]')?.addEventListener('click', () => {
            if (this.searchInput) this.searchInput.value = '';
            this.activeTag = '';
            if (this.dateFilter) this.dateFilter.value = '';
            if (this.statusFilter) {
                this.statusFilter.dataset.value = 'all';
                this.statusFilter.querySelectorAll('.status-pill').forEach((btn) => {
                    btn.classList.toggle('active', btn.dataset.status === 'all');
                });
            }
            this.fetchThoughts();
        });
    }

    render() {
        const query = this.searchInput.value.trim().toLowerCase();
        this.renderTagFilters();
        if (this.isDesktopInlineComposerActive()) {
            this.renderQuickAddTags();
        }

        const filtered = this.getFilteredThoughts();
        this._lastFilteredIds = filtered.map(t => t.id);
        this.emitThoughtsWorkbenchSummary(filtered.length);

        const anchor = this._captureViewportAnchor();
        const previousRenderedCount = Number.isInteger(this._renderedCount) ? this._renderedCount : 0;

        this.timeline.innerHTML = '';
        this._renderedCount = 0;
        const renderSeq = (this._renderSeq = (this._renderSeq || 0) + 1);

        if (filtered.length === 0) {
            this.renderEmptyState();
            return;
        }

        const immediateCount = previousRenderedCount > 0
            ? Math.max(RENDER_FIRST_PAINT, previousRenderedCount)
            : RENDER_FIRST_PAINT;
        this._renderBatch(filtered, query, immediateCount);
        this._ensureScrollListener();
        this.restoreOpenPanelsAfterRender();
        this.reassertRevealFocus();
        this._restoreViewportAnchor(anchor);
        this._scheduleRestOfFirstPage(renderSeq);
    }

    emitThoughtsWorkbenchSummary(filteredCount = 0) {
        const EventCtor = typeof window !== 'undefined' && typeof window.CustomEvent === 'function'
            ? window.CustomEvent
            : null;
        if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function' || !EventCtor) return;
        const totalCount = Array.isArray(this.thoughts) ? this.thoughts.length : 0;
        const todoCount = Array.isArray(this.thoughts) ? this.thoughts.filter(t => !t.completed).length : 0;
        const status = this.statusFilter?.dataset?.value || 'all';
        const hasFilter = Boolean(
            this.searchInput?.value?.trim()
            || this.dateFilter?.value
            || this.activeTag
            || (status && status !== 'all')
        );
        window.dispatchEvent(new EventCtor('dumbpad:thoughts-updated', {
            detail: {
                totalCount,
                todoCount,
                doneCount: totalCount - todoCount,
                filteredCount,
                hasFilter,
                activeTag: this.activeTag || '',
                status
            }
        }));
    }

    // Fills the first page after the first paint. A newer render invalidates
    // the pending frames through `_renderSeq`; a jump that already rendered
    // past the first page simply makes the next frame a no-op. The query is
    // read at fill time so a filter change cannot paint cards with a stale
    // highlight term.
    _scheduleRestOfFirstPage(renderSeq, afterPaint = true) {
        const firstPage = Math.min(this._renderBatchSize, this._lastFilteredIds.length);
        if (this._renderedCount >= firstPage) return;
        if (typeof requestAnimationFrame !== 'function') {
            this._renderBatch(
                this.getFilteredThoughts(),
                this.searchInput.value.trim().toLowerCase(),
                firstPage - this._renderedCount
            );
            return;
        }
        const fill = () => {
            if (renderSeq !== this._renderSeq) return;
            const filtered = this.getFilteredThoughts();
            // A list shorter than one page has nothing left to fill: without
            // this bound the frame would re-schedule itself forever (no batch
            // progress) and keep rebuilding the load-more control.
            const limit = Math.min(this._renderBatchSize, Math.max(filtered.length, this._lastFilteredIds.length));
            if (this._renderedCount >= limit) return;
            const before = this._renderedCount;
            this._renderBatch(
                filtered,
                this.searchInput.value.trim().toLowerCase(),
                Math.min(RENDER_FILL_CHUNK, limit - before)
            );
            if (this._renderedCount === before) return;
            this.restoreOpenPanelsAfterRender();
            this._scheduleRestOfFirstPage(renderSeq, false);
        };
        // A rAF callback runs *before* the frame's paint, so the first fill
        // waits one extra frame to guarantee the first cards were actually
        // shown before the rest is appended.
        if (afterPaint) requestAnimationFrame(() => requestAnimationFrame(fill));
        else requestAnimationFrame(fill);
    }

    createThoughtCard(thought, query) {
        const card = document.createElement('div');
        card.className = `thought-card ${thought.completed ? 'completed' : ''} ${thought.pinned ? 'pinned' : ''}`;
        card.dataset.id = thought.id;

        const renderedCard = renderThoughtCard({
            thought,
            query,
            parseLegacyText: text => this._parseLegacyText(text),
            sortSubItems,
            linkify: text => this.linkify(text),
            highlightSearch: (html, term) => this.highlightSearch(html, term),
            escapeHtml: value => this.escapeHtml(value),
            renderAISuggestedTags: (item, tags) => this.renderAISuggestedTags(item, tags),
            renderAIStatus: (item, statusValue, relationCount) => this.renderAIStatus(item, statusValue, relationCount),
            normalizeAIStatus: statusValue => this.normalizeAIStatus(statusValue)
        });
        const { bodyText, isLong } = renderedCard;
        if (isLong) card.classList.add('can-expand');
        if (this.expandedThoughtIds.has(thought.id)) card.classList.add('expanded');
        card.innerHTML = renderedCard.html;
        this.bindThoughtCardEvents({ card, thought, bodyText, isLong });
        return card;
    }

    _renderBatch(filtered, query, batchSize = this._renderBatchSize) {
        const start = this._renderedCount;
        const end = Math.min(start + batchSize, filtered.length);
        if (start >= end) {
            this.updateThoughtLoadMoreControl(filtered.length);
            return;
        }

        this.removeThoughtLoadMoreControl();
        const fragment = document.createDocumentFragment();
        for (let i = start; i < end; i++) {
            fragment.appendChild(this.createThoughtCard(filtered[i], query));
        }
        this.timeline.appendChild(fragment);
        this._renderedCount = end;
        this.updateThoughtLoadMoreControl(filtered.length);
    }

    removeThoughtLoadMoreControl() {
        this.timeline?.querySelector('.thoughts-load-more')?.remove();
    }

    updateThoughtLoadMoreControl(totalCount = this._lastFilteredIds.length) {
        if (!this.timeline || this.timeline.querySelector('.thoughts-empty')) return;

        const hasBufferedItems = this._renderedCount < totalCount;
        const canLoadMore = hasBufferedItems || this._hasMoreThoughts || this._isLoadingThoughtPage;
        const stateKey = canLoadMore
            ? `${hasBufferedItems ? 'buffered' : 'more'}:${this._hasMoreThoughts ? '1' : '0'}:${this._isLoadingThoughtPage ? '1' : '0'}`
            : 'complete';
        const existingControl = this.timeline.querySelector('.thoughts-load-more');
        if (existingControl && existingControl.dataset.loadState === stateKey && existingControl === this.timeline.lastElementChild) {
            return;
        }

        this.removeThoughtLoadMoreControl();

        const control = document.createElement('div');
        control.className = 'thoughts-load-more';
        control.dataset.loadState = stateKey;

        if (canLoadMore) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'thoughts-load-more-button';
            button.disabled = this._isLoadingThoughtPage;
            button.textContent = this._isLoadingThoughtPage
                ? '正在加载…'
                : hasBufferedItems ? '显示更多' : '加载更多';
            button.addEventListener('click', () => {
                if (hasBufferedItems) {
                    const filtered = this.getFilteredThoughts();
                    this._lastFilteredIds = filtered.map(thought => thought.id);
                    this._renderBatch(filtered, this.searchInput.value.trim().toLowerCase());
                    return;
                }
                this.loadNextThoughtPage();
            });
            control.appendChild(button);

            const sentinel = document.createElement('div');
            sentinel.className = 'thoughts-load-more-sentinel';
            sentinel.setAttribute('aria-hidden', 'true');
            control.appendChild(sentinel);
        } else {
            control.classList.add('is-complete');
            control.textContent = '已加载全部';
        }
        this.timeline.appendChild(control);
    }

    _ensureScrollListener() {
        if (this._scrollListenerAttached) return;
        const container = this.scrollArea || this.view;
        if (!container || typeof container.addEventListener !== 'function') return;
        this._scrollListenerAttached = true;
        container.addEventListener('scroll', () => {
            this._checkScrollLoad();
        }, { passive: true });
    }

    _checkScrollLoad() {
        if (this._renderedCount >= this._lastFilteredIds.length && !this._hasMoreThoughts) return;
        // Scroll events fire far more often than frames; measure the sentinel
        // at most once per frame instead of on every event.
        if (this._scrollCheckFrameScheduled) return;
        this._scrollCheckFrameScheduled = true;
        requestAnimationFrame(() => {
            this._scrollCheckFrameScheduled = false;
            const sentinel = this.timeline.querySelector('.thoughts-load-more-sentinel');
            if (!sentinel) return;
            const rect = sentinel.getBoundingClientRect();
            const containerRect = (this.scrollArea || this.view).getBoundingClientRect();
            if (rect.top <= containerRect.bottom + 300) {
                if (this._renderedCount < this._lastFilteredIds.length) {
                    this._renderBatch(this.getFilteredThoughts(), this.searchInput.value.trim().toLowerCase());
                } else {
                    this.loadNextThoughtPage();
                }
            }
        });
    }

    _getThoughtScrollContainer() {
        const candidates = [
            this.scrollArea,
            this.view,
            typeof document !== 'undefined' ? document.querySelector('.container') : null,
            typeof document !== 'undefined' ? document.body : null
        ].filter(Boolean);

        for (const el of candidates) {
            if (el.scrollHeight <= el.clientHeight + 1) continue;
            if (typeof getComputedStyle === 'function') {
                try {
                    const overflowY = getComputedStyle(el).overflowY;
                    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
                        return el;
                    }
                } catch { /* fallback below */ }
            }
            if (el.scrollTop > 0) return el;
        }
        return null;
    }

    _readScrollTop(container = this._getThoughtScrollContainer()) {
        if (container) return container.scrollTop;
        return window.scrollY || document.documentElement?.scrollTop || document.body?.scrollTop || 0;
    }

    _writeScrollTop(nextTop, container = this._getThoughtScrollContainer()) {
        const clamped = Math.max(0, nextTop);
        if (container) {
            container.scrollTop = clamped;
            return;
        }
        if (typeof window.scrollTo === 'function') {
            try {
                window.scrollTo({ top: clamped, behavior: 'instant' });
            } catch {
                window.scrollTo(window.scrollX || 0, clamped);
            }
            return;
        }
        if (document.documentElement) document.documentElement.scrollTop = clamped;
    }

    _captureViewportAnchor(preferredId = null) {
        if (!this.timeline || typeof this.timeline.querySelectorAll !== 'function') return null;
        const container = this._getThoughtScrollContainer();
        const scrollTop = this._readScrollTop(container);
        const cards = Array.from(this.timeline.querySelectorAll('.thought-card[data-id]'));
        if (cards.length === 0) return { container, scrollTop, candidates: [] };

        const candidates = [];
        const addCandidate = (card) => {
            if (!card?.dataset?.id || typeof card.getBoundingClientRect !== 'function') return;
            if (candidates.some(entry => entry.id === card.dataset.id)) return;
            const rect = card.getBoundingClientRect();
            candidates.push({ id: card.dataset.id, top: rect.top, height: rect.height });
        };

        if (preferredId) {
            const preferred = cards.find(card => card.dataset.id === String(preferredId));
            if (preferred) addCandidate(preferred);
            // At the top of the timeline, inserting a brand-new card (one that
            // did not exist before this patch) should reveal the new top card
            // instead of scrolling down to keep old cards pinned while hiding it.
            else if (scrollTop <= 8) return { container, scrollTop, candidates: [] };
        }
        const firstVisible = cards.find((card) => {
            if (typeof card.getBoundingClientRect !== 'function') return false;
            const rect = card.getBoundingClientRect();
            return (rect.height > 0 || rect.width > 0) && rect.bottom > 0;
        }) || cards[0];
        if (firstVisible) addCandidate(firstVisible);

        return { container, scrollTop, candidates };
    }

    _restoreViewportAnchor(anchor) {
        if (!anchor || !this.timeline) return;
        const currentScrollTop = this._readScrollTop(anchor.container);
        for (const candidate of anchor.candidates || []) {
            const card = this.timeline.querySelector(`.thought-card[data-id="${CSS.escape(String(candidate.id))}"]`);
            if (!card || typeof card.getBoundingClientRect !== 'function') continue;
            const rect = card.getBoundingClientRect();
            const delta = rect.top - candidate.top;
            if (Math.abs(delta) > 0.5) {
                this._writeScrollTop(currentScrollTop + delta, anchor.container);
            } else if (Math.abs(currentScrollTop - anchor.scrollTop) > 0.5 && (candidate.height > 0 || rect.height > 0)) {
                this._writeScrollTop(anchor.scrollTop, anchor.container);
            }
            return;
        }
        if (Math.abs(currentScrollTop - anchor.scrollTop) > 0.5 && anchor.candidates?.some(entry => entry.height > 0)) {
            this._writeScrollTop(anchor.scrollTop, anchor.container);
        }
    }

    scrollCardIntoViewIfNeeded(thoughtId, behavior = 'smooth') {
        if (!thoughtId || !this.timeline) return;
        const card = this.timeline.querySelector(`.thought-card[data-id="${CSS.escape(String(thoughtId))}"]`);
        if (!card || typeof card.getBoundingClientRect !== 'function') return;
        const rect = card.getBoundingClientRect();
        if (rect.height <= 0 && rect.width <= 0) return;
        const viewHeight = window.innerHeight || document.documentElement?.clientHeight || 0;
        if (rect.top >= 64 && rect.bottom <= viewHeight) return;
        card.scrollIntoView({ behavior, block: 'nearest' });
    }

    scheduleCardPatch(thoughtId) {
        const id = thoughtId ? String(thoughtId) : null;
        if (!id) return;
        const deferred = this._deferredPatchIds || (this._deferredPatchIds = new Set());
        deferred.add(id);
        if (this._cardPatchBlurBound) return;
        this._cardPatchBlurBound = true;
        const flush = () => {
            setTimeout(() => {
                if (!this._deferredPatchIds || this._deferredPatchIds.size === 0) {
                    document.removeEventListener('blur', flush, true);
                    this._cardPatchBlurBound = false;
                    return;
                }
                const active = document.activeElement;
                const remaining = [];
                Array.from(this._deferredPatchIds).forEach((pendingId) => {
                    const card = this.timeline?.querySelector(`.thought-card[data-id="${CSS.escape(pendingId)}"]`);
                    const busy = Boolean(card) && (
                        (active && card.contains(active)
                            && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable === true))
                        || card.classList.contains('editing')
                        || Boolean(card.querySelector('.subtask-inline-input, .edit-textarea'))
                    );
                    if (busy) {
                        remaining.push(pendingId);
                    } else {
                        this._deferredPatchIds.delete(pendingId);
                        this.patchRenderedThought(pendingId);
                    }
                });
                if (remaining.length === 0) {
                    document.removeEventListener('blur', flush, true);
                    this._cardPatchBlurBound = false;
                }
            }, 120);
        };
        document.addEventListener('blur', flush, true);
    }

    _clearDeferredCardPatch(...thoughtIds) {
        if (!this._deferredPatchIds) return;
        thoughtIds.forEach((id) => {
            if (id) this._deferredPatchIds.delete(String(id));
        });
    }

    patchRenderedThought(thoughtId, { replaceId = null } = {}) {
        if (!this.timeline) return;
        const pendingAddedId = this._lastAddedThoughtId;
        this._lastAddedThoughtId = null;
        const targetId = thoughtId || pendingAddedId || undefined;
        this._clearDeferredCardPatch(targetId, replaceId);

        const anchor = this._captureViewportAnchor(targetId || replaceId);
        this.renderTagFilters();
        if (this.isDesktopInlineComposerActive()) {
            this.renderQuickAddTags();
        }

        const filtered = this.getFilteredThoughts();
        this._lastFilteredIds = filtered.map(thought => thought.id);
        if (filtered.length === 0) {
            this._renderSeq = (this._renderSeq || 0) + 1;
            this._renderedCount = 0;
            this.renderEmptyState();
            return;
        }

        this.timeline.querySelector('.thoughts-empty')?.remove();
        const cardsById = new Map(
            Array.from(this.timeline.querySelectorAll('.thought-card')).map(card => [card.dataset.id, card])
        );
        const baseRendered = Number.isInteger(this._renderedCount) && this._renderedCount > 0
            ? this._renderedCount
            : cardsById.size;
        let targetCount;
        if (baseRendered === 0) {
            targetCount = Math.min(RENDER_FIRST_PAINT, filtered.length);
        } else if (targetId && !cardsById.has(targetId) && !replaceId) {
            const targetIndex = filtered.findIndex(thought => thought.id === targetId);
            const grow = targetIndex !== -1 && targetIndex <= baseRendered ? 1 : 0;
            targetCount = Math.min(baseRendered + grow, filtered.length);
        } else {
            targetCount = Math.min(baseRendered, filtered.length);
        }

        const visibleThoughts = filtered.slice(0, targetCount);
        const visibleIds = new Set(visibleThoughts.map(thought => thought.id));
        const query = String(this.searchInput?.value || '').trim().toLowerCase();

        visibleThoughts.forEach((thought) => {
            let card = cardsById.get(thought.id);
            if (!card || thought.id === targetId) {
                const replacement = this.createThoughtCard(thought, query);
                const oldCard = card || (thought.id === targetId && replaceId ? cardsById.get(replaceId) : null);
                if (oldCard?.isConnected) oldCard.replaceWith(replacement);
                if (oldCard === cardsById.get(replaceId) && replaceId) cardsById.delete(replaceId);
                card = replacement;
                cardsById.set(thought.id, card);
            }
        });

        cardsById.forEach((card, id) => {
            if (!visibleIds.has(id) && !this.exitingThoughts?.has(id)) card.remove();
        });

        const control = this.timeline.querySelector('.thoughts-load-more');
        let nextExpected = control && control.parentElement === this.timeline ? control : null;
        for (let i = visibleThoughts.length - 1; i >= 0; i -= 1) {
            const card = cardsById.get(visibleThoughts[i].id);
            if (!card) continue;
            if (card.parentElement !== this.timeline || card.nextElementSibling !== nextExpected) {
                this.timeline.insertBefore(card, nextExpected);
            }
            nextExpected = card;
        }

        this._renderedCount = visibleThoughts.length;
        this._ensureScrollListener();
        this.updateThoughtLoadMoreControl(filtered.length);
        this.restoreOpenPanelsAfterRender();
        this.reassertRevealFocus();
        this._restoreViewportAnchor(anchor);
    }

    restoreOpenPanelsAfterRender() {
        if (this.isDesktopInspectorEnabled()) {
            if (!this.inspectedThoughtId) return;
            const thought = this.thoughts.find(item => item.id === this.inspectedThoughtId);
            if (!thought) {
                this.closeDesktopInspector({ preserveSidebar: true });
                return;
            }
            const card = this.getThoughtCardEl(thought.id);
            this.updateDesktopInspectorSummary(thought);
            if (card) {
                this.syncDesktopInspectedCardState(card, thought);
            }
            if (this.desktopInspectorTab === 'relations'
                && this.openRelationsPanelIds.has(thought.id)
                && !this.inspectorRelationsSlot?.querySelector('.thought-relations-panel')) {
                this.openRelationsPanel(card, thought, { fetch: !this.relationsPanelCache.has(thought.id) });
            }
            if (this.desktopInspectorTab === 'ai'
                && this.openAIStatusPanelIds.has(thought.id)
                && !this.inspectorAiSlot?.querySelector('.thought-ai-detail-panel')) {
                this.openAIStatusPanel(card, thought);
            }
            return;
        }

        this.openRelationsPanelIds.forEach((thoughtId) => {
            const thought = this.thoughts.find(item => item.id === thoughtId);
            const card = this.timeline.querySelector(`.thought-card[data-id="${CSS.escape(thoughtId)}"]`);
            if (thought && card && !card.querySelector('.thought-relations-panel')) {
                // Re-renders restore from the session cache; only a cache
                // miss pays for a network fetch.
                this.openRelationsPanel(card, thought, { fetch: !this.relationsPanelCache.has(thoughtId) });
            }
        });

        this.openAIStatusPanelIds.forEach((thoughtId) => {
            const thought = this.thoughts.find(item => item.id === thoughtId);
            const card = this.timeline.querySelector(`.thought-card[data-id="${CSS.escape(thoughtId)}"]`);
            if (thought && card && !card.querySelector('.thought-ai-detail-panel')) {
                this.openAIStatusPanel(card, thought);
            }
        });

    }

    setThoughtCardExpanded(card, thoughtId, expanded, { collapseOthers = false } = {}) {
        if (!card || !thoughtId) return;
        const anchor = collapseOthers ? this._captureViewportAnchor(thoughtId) : null;
        if (collapseOthers) {
            this.timeline.querySelectorAll('.thought-card.expanded').forEach((item) => {
                if (item === card) return;
                item.classList.remove('expanded');
                if (item.dataset.id) this.expandedThoughtIds.delete(item.dataset.id);
            });
        }
        card.classList.toggle('expanded', expanded);
        if (expanded) {
            this.expandedThoughtIds.add(thoughtId);
        } else {
            this.expandedThoughtIds.delete(thoughtId);
        }
        if (anchor) this._restoreViewportAnchor(anchor);
    }

    focusExpandedThought(thoughtId) {
        if (!thoughtId) return;
        Array.from(this.expandedThoughtIds).forEach((id) => {
            if (id !== thoughtId) this.expandedThoughtIds.delete(id);
        });
        this.expandedThoughtIds.add(thoughtId);
    }

    bindThoughtCardEvents({ card, thought, bodyText, isLong }) {
        const textEl = card.querySelector('.thought-text');
        const dotEl = card.querySelector('.thought-dot');
        const thoughtCopyBtn = card.querySelector('.thought-copy-btn');

        if (dotEl) {
            dotEl.onclick = (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.toggleComplete(thought.id);
            };
        }

        if (thoughtCopyBtn) {
            thoughtCopyBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.copyTextWithFeedback(thoughtCopyBtn, bodyText);
            });
        }

        this.bindThoughtSelectionFormatting(card, thought);
        this.bindThoughtInlineStyleClearing(card, thought);
        this.bindThoughtTimeMarkers(card, thought);
        this.bindThoughtSwipeDelete(card, thought);

        const pinBtn = card.querySelector('.thought-pin-btn');
        if (pinBtn) {
            pinBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.togglePin(thought.id);
            });
        }

        let lastTap = 0;
        let tapTimeout;
        // Mouse clicks don't need the touch double-tap disambiguation wait:
        // track the pointer type so desktop clicks expand instantly while the
        // second click of a double-click still lands in the edit branch.
        let lastPointerType = '';
        card.addEventListener('pointerdown', (e) => { lastPointerType = e.pointerType || ''; });
        const handleGesture = (e) => {
            if (this.shouldIgnoreCardGesture(e, card)) return;

            const now = Date.now();
            const DOUBLE_TAP_DELAY = 300;

            if (now - lastTap < DOUBLE_TAP_DELAY) {
                clearTimeout(tapTimeout);
                this.enterEditMode(card, thought);
                lastTap = 0;
            } else {
                lastTap = now;
                if (lastPointerType === 'mouse') {
                    if (this.scrollFirstSearchHighlight(card)) return;
                    if (isLong) {
                        this.setThoughtCardExpanded(card, thought.id, !card.classList.contains('expanded'), { collapseOthers: true });
                    }
                    return;
                }
                tapTimeout = setTimeout(() => {
                    if (this.scrollFirstSearchHighlight(card)) return;
                    if (isLong) {
                        this.setThoughtCardExpanded(card, thought.id, !card.classList.contains('expanded'), { collapseOthers: true });
                    }
                }, DOUBLE_TAP_DELAY);
            }
        };
        card.addEventListener('click', handleGesture);

        const relationsBtn = card.querySelector('.thought-relations-btn');
        if (relationsBtn) {
            relationsBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.toggleRelationsPanel(card, thought);
            });
        }

        const editBtn = card.querySelector('.thought-edit-btn');
        if (editBtn) {
            editBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.enterEditMode(card, thought);
            });
        }

        card.querySelectorAll('.thought-attachment-add-footer').forEach((button) => {
            button.addEventListener('click', (event) => {
                event.stopPropagation();
                this.openThoughtAttachmentPicker(thought);
            });
        });

        card.querySelectorAll('.thought-attachment-preview').forEach((button) => {
            button.addEventListener('click', (event) => {
                event.stopPropagation();
                this.openAttachmentLightbox(thought, button.dataset.previewAtt, button);
            });
        });

        // 文件类附件统一走 document 事件委托（见文件顶部），此处不再逐元素绑定。
        // 图片仍由上面的 .thought-attachment-preview 走 app 已有的图片灯箱。

        const aiStatusBtn = card.querySelector('.thought-ai-status');
        if (aiStatusBtn) {
            aiStatusBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.toggleAIStatusPanel(card, thought);
            });
        }

        card.querySelectorAll('.thought-tag').forEach((tagBtn) => {
            tagBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const tag = String(tagBtn.dataset.cardTag || '');
                this.activeTag = this.activeTag.toLowerCase() === tag.toLowerCase() ? '' : tag;
                this.fetchThoughts();
            });
        });

        card.querySelectorAll('.thought-tag-remove').forEach((tagBtn) => {
            tagBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.removeThoughtTag(thought.id, tagBtn.dataset.removeTag);
            });
        });

        card.querySelectorAll('.thought-ai-tag-suggestion').forEach((tagBtn) => {
            tagBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.acceptAITag(thought.id, tagBtn.dataset.aiTag);
            });
        });

        card.querySelectorAll('.subtask-check').forEach((check) => {
            const subtaskEl = check.closest('.subtask');
            const subId = subtaskEl.dataset.subid;
            check.onchange = () => this.toggleSubtask(thought.id, subId);
            const copyBtn = subtaskEl.querySelector('.subtask-copy-btn');
            if (copyBtn) {
                copyBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const text = subtaskEl.querySelector('.subtask-text').textContent;
                    this.copyTextWithFeedback(copyBtn, text);
                });
            }
        });

        card.querySelectorAll('.subtask[data-subid]').forEach((row) => {
            // Legacy ids are re-parsed from text on every render and cannot be
            // deleted through the subitem API — keep them on dblclick editing.
            if (!row.dataset.subid.startsWith('legacy_')) {
                this.bindSubtaskSwipeDelete(row, thought);
            }
        });

        card.querySelectorAll('.subtask-text').forEach((textSpan) => {
            textSpan.addEventListener('dblclick', (e) => {
                e.stopPropagation();
                this.inlineEditSubtask(card, thought, textSpan);
            });
        });

        const addSubBtn = card.querySelector('.subtask-add-inline');
        if (addSubBtn) {
            addSubBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.quickAddSubtask(card, thought);
            });
        }

        const summaryRow = card.querySelector('.subtasks-summary-row');
        if (summaryRow) {
            summaryRow.onclick = (e) => {
                e.stopPropagation();
                this.setThoughtCardExpanded(card, thought.id, true, { collapseOthers: true });
            };
        }
    }

    shouldIgnoreCardGesture(event, card) {
        return (
            this.hasActiveThoughtSelection() ||
            event.target.closest('.thought-dot') ||
            event.target.closest('.thought-pin-btn') ||
            event.target.closest('.thought-copy-btn') ||
            event.target.closest('.thought-relations-btn') ||
            event.target.closest('.thought-ai-status') ||
            event.target.closest('.thought-ai-detail-panel') ||
            event.target.closest('.thought-time-marker') ||
            event.target.closest('.thought-time-menu') ||
            event.target.closest('.thought-ai-tag-suggestion') ||
            event.target.closest('.thought-tag-remove') ||
            event.target.closest('.thought-relations-panel') ||
            event.target.closest('.thought-agent-panel-container') ||
            event.target.closest('.thought-tag') ||
            event.target.closest('.thought-attachment') ||
            event.target.closest('.thought-attachment-add-footer') ||
            event.target.closest('.subtask') ||
            event.target.closest('.subtask-add-inline') ||
            event.target.closest('.subtasks-summary-row') ||
            event.target.closest('.subtask-editor-panel') ||
            event.target.closest('.edit-textarea') ||
            event.target.closest('.thought-link') ||
            card.classList.contains('editing')
        );
    }

    createInstantDraftThought(text) {
        const content = String(text || '').trim();
        if (!content) return false;

        const tags = [];
        const attachments = [];
        const tempThought = createLocalPendingThought({
            text: content,
            tags,
            attachments,
            now: Date.now()
        });
        const inFlightEntry = {
            tempThought,
            text: tempThought.text,
            tags: [...tags],
            claimedId: null
        };
        (this._inFlightCreates || (this._inFlightCreates = [])).push(inFlightEntry);
        this.thoughts.unshift(tempThought);
        this.syncTagsFromThoughts([tempThought]);
        this.patchRenderedThought(tempThought.id);

        setTimeout(() => {
            this.scrollCardIntoViewIfNeeded(tempThought.id);
        }, 50);

        void this.persistInstantDraftThought({ tempThought, inFlightEntry, text: content, tags, attachments });
        return true;
    }

    async persistInstantDraftThought({ tempThought, inFlightEntry, text, tags, attachments }) {
        try {
            const data = markCreatedThoughtPending(
                await this.apiClient.create({ text, tags, attachments })
            );
            this._finalizeCreatedThought({ inFlightEntry, tempThought, data });
        } catch (err) {
            console.error('Failed to move instant draft into Thought:', err);
            this.handleOutboxResult(this.outbox.enqueueCreate(buildQuickAddCreateOutboxItem({
                text,
                tags,
                attachments,
                tempThought
            })));
            this.patchRenderedThought(tempThought.id);
        } finally {
            const index = this._inFlightCreates?.indexOf(inFlightEntry) ?? -1;
            if (index !== -1) this._inFlightCreates.splice(index, 1);
        }
    }

    handleThoughtAgentStateChange(thoughtId, state) {
        const id = String(thoughtId || '');
        if (!id || !this.timeline) return;
        const card = this.getThoughtCardEl(id);
        const inspectorActive = this.isDesktopInspectorActiveFor(id);
        if (!card && !inspectorActive) return;
        const thought = this.thoughts.find(item => item.id === id);
        if (!thought) return;
        this.syncThoughtAgentDisclosure(card, state, id);
        const panel = this.getAgentPanelHost(card, id);
        if (panel && !panel.hidden) {
            this.renderThoughtAgentPanel(card, thought, state);
        }
    }

    syncThoughtAgentDisclosure(card, state = {}, thoughtId = card?.dataset?.id || this.inspectedThoughtId) {
        const button = this.getAgentToggleEl(card, thoughtId);
        if (!button) return;
        const active = ['queued', 'running', 'cancelling'].includes(String(state.status || '').toLowerCase());
        const panel = this.getAgentPanelHost(card, thoughtId);
        button.classList.toggle('is-running', active);
        button.title = active ? '正在找回相关内容' : '找回相关内容';
        button.setAttribute('aria-label', button.title);
        button.setAttribute('aria-expanded', panel && !panel.hidden ? 'true' : 'false');
    }

    toggleThoughtAgentPanel(card, thought) {
        const existing = this.getAgentPanelHost(card, thought?.id);
        if (existing && !existing.hidden) {
            this.closeThoughtAgentPanel(card, thought);
            return;
        }
        this.openThoughtAgentPanel(card, thought, { start: true });
    }

    closeThoughtAgentPanel(card, thought) {
        const id = thought?.id || card?.dataset?.id;
        const liveCard = this.getThoughtCardEl(id) || card;
        const panel = this.getAgentPanelHost(liveCard, id);
        if (panel) {
            panel.hidden = true;
            panel.innerHTML = '';
        }
        liveCard?.classList.remove('agent-panel-open');
        if (id) this.openAgentPanelIds.delete(id);
        this.syncThoughtAgentDisclosure(liveCard, this.thoughtAgentController.getState(id), id);
    }

    openThoughtAgentPanel(card, thought, { start = false } = {}) {
        const id = thought?.id;
        const panel = this.getAgentPanelHost(card, id);
        const liveCard = this.getThoughtCardEl(id) || card;
        if (!id || (!liveCard && !this.isDesktopInspectorActiveFor(id)) || !panel || !panel.hidden) return;
        if (!panel.dataset.agentEventsBound) {
            panel.addEventListener('click', async (event) => {
                event.stopPropagation();
                const currentCard = this.getThoughtCardEl(id) || liveCard;
                const currentThought = this.thoughts.find(item => item.id === id) || thought;
                if (event.target.closest('[data-agent-close]')) {
                    this.closeThoughtAgentPanel(currentCard, currentThought);
                    return;
                }
                if (event.target.closest('[data-agent-cancel]')) {
                    await this.thoughtAgentController.cancel(id);
                    return;
                }
                if (event.target.closest('[data-agent-retry]')) {
                    await this.thoughtAgentController.retry(currentThought);
                    return;
                }
                const citationButton = event.target.closest('[data-agent-citation]');
                if (citationButton) {
                    this.handleThoughtAgentCitation(id, citationButton.dataset.agentCitation);
                }
            });
            panel.dataset.agentEventsBound = 'true';
        }
        panel.hidden = false;
        if (!this.isDesktopInspectorActiveFor(id)) {
            liveCard?.classList.add('agent-panel-open');
        }
        this.openAIStatusPanelIds.add(id);
        this.openAgentPanelIds.add(id);
        this.renderThoughtAgentPanel(liveCard, thought);
        if (start) this.thoughtAgentController.start(thought);
    }

    renderThoughtAgentPanel(card, thought, state = this.thoughtAgentController.getState(thought?.id)) {
        const panel = this.getAgentPanelHost(card, thought?.id);
        if (!panel || !thought?.id) return;
        panel.innerHTML = renderThoughtAgentPanel({
            state,
            thought,
            escapeHtml: value => this.escapeHtml(value)
        });
        this.syncThoughtAgentDisclosure(card, state, thought.id);
    }

    async handleThoughtAgentCitation(thoughtId, citationId) {
        const state = this.thoughtAgentController.getState(thoughtId);
        const citation = (state.citations || []).find((item, index) => {
            const source = item?.sourceRef || item?.source || item || {};
            return String(item?.citationId || item?.id || source?.id || index) === String(citationId);
        });
        const source = citation?.sourceRef || citation?.source || citation || {};
        const kind = String(source.kind || '').toLowerCase();
        try {
            if (kind === 'thought') {
                await this.openThoughtAgentThoughtCitation(source.id);
            } else if (kind === 'notepad' || kind === 'note') {
                const opened = await this.app.openNotepadCitation?.({ thoughtId, citation, source, state });
                if (!opened) throw new Error('文章来源不可用');
            } else {
                throw new Error('引用来源不可用');
            }
            this.app.onThoughtAgentCitation?.({ thoughtId, citation, source, state });
        } catch (error) {
            this.app.toaster?.show(error?.message || '无法打开引用来源', 'error', false, 2200);
        }
    }

    async openThoughtAgentThoughtCitation(targetId) {
        const id = String(targetId || '').trim();
        if (!id) throw new Error('引用 Thought 不存在');
        const highlight = () => {
            const card = this.timeline?.querySelector(`.thought-card[data-id="${CSS.escape(id)}"]`);
            if (!card) return false;
            card.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' });
            card.classList.add('relation-focus');
            setTimeout(() => card.classList.remove('relation-focus'), 1800);
            return true;
        };
        if (highlight()) return true;

        const target = await this.apiClient.get(id, { light: true });
        if (!target?.id) throw new Error('引用 Thought 已不存在');
        if (!this.thoughts.some(item => item.id === target.id)) {
            // A citation is a direct, user-initiated navigation request. Pin
            // the fetched card so pagination/filter state — and any refresh
            // that follows — cannot make a verified source unreachable.
            this.rememberRevealedThought(target);
            this.render();
        }
        if (!highlight()) throw new Error('无法定位引用 Thought');
        return true;
    }

    // Global-search jump: make an arbitrary Thought visible in the timeline
    // whatever the current view state is. Server-side filtering means "not
    // in memory" cannot distinguish "filtered out" from "on a later page",
    // so the steps are: activate the workspace (navigate awaits the first
    // page) → clear filters that may hide the target → render buffered
    // batches until the card exists → fetch by id as the last resort.
    async revealThoughtById(targetId, { keyword = '', keywords = null } = {}) {
        const id = String(targetId || '').trim();
        if (!id) throw new Error('revealThoughtById requires an id');
        const terms = Array.isArray(keywords) ? keywords : (keyword ? [keyword] : []);

        // Fetch the target in parallel with the workspace activation: activating
        // awaits the first page (hundreds of KB on a slow link) while the target
        // usually is not part of it, so doing the two sequentially doubles the
        // jump latency. The prefetch is only started when the card cannot come
        // from memory; its rejection is surfaced where the value is consumed.
        const prefetched = (!this.isActive && !this.thoughts.some(item => item.id === id))
            ? this.loadThoughtForReveal(id)
            : null;
        prefetched?.catch(() => {});

        if (!this.isActive) {
            await this.app?.navigateWorkspace?.('thoughts');
        }
        if (!this.isActive) throw new Error('无法打开 Thoughts 视图');

        if (!this.getFilteredThoughts().some(item => item.id === id) && this.hasActiveListFilters()) {
            this.clearListFilters();
            await this.fetchThoughts();
        }

        if (!(await this.renderThoughtCardIntoView(id))) {
            // Reuse an already fetched card first: the target may be pinned in
            // memory but hidden by a filter the check above could not detect.
            const target = this.thoughts.find(item => item.id === id)
                || (prefetched ? await prefetched : null)
                || await this.loadThoughtForReveal(id);
            if (!target?.id) throw new Error('该 Thought 已不存在');
            this.rememberRevealedThought(target);
            this.render();
            if (!(await this.renderThoughtCardIntoView(id))) {
                // Last resort: a filter still hides it (e.g. tag/date state the
                // pre-check could not see). Clearing here keeps the jump a
                // direct user request rather than a silent no-op.
                this.clearListFilters();
                this.render();
                if (!(await this.renderThoughtCardIntoView(id))) {
                    throw new Error('无法定位该 Thought');
                }
            }
        }

        const card = this.timeline?.querySelector(`.thought-card[data-id="${CSS.escape(id)}"]`);
        if (!card) throw new Error('无法定位该 Thought');
        this.focusThoughtCard(card, terms);
        this.trackRevealFocus(id, terms);
        return true;
    }

    // The jump is a direct user request: a single failed GET (WAN hiccup, 502,
    // reload race) must not be reported as "该 Thought 已不存在". One retry
    // covers the transient cases; a 404 is authoritative and returns null.
    async loadThoughtForReveal(id) {
        try {
            return await this.apiClient.get(id, { light: true });
        } catch (error) {
            if (Number(error?.status) === 404) return null;
            await new Promise(resolve => setTimeout(resolve, 260));
            try {
                return await this.apiClient.get(id, { light: true });
            } catch (_retryError) {
                throw new Error('Thought 加载失败，请稍后重试');
            }
        }
    }

    // The timeline is paginated and filtered server-side, so a jumped-to
    // Thought usually is not part of the loaded page. Remembering it here (and
    // re-merging on every list rebuild) is what makes the landing durable:
    // a socket push / page refresh used to replace `thoughts` wholesale and
    // silently drop the injected card a moment after the jump.
    rememberRevealedThought(thought) {
        if (!thought?.id) return null;
        const next = {
            ...thought,
            relationCount: Number(thought.relationCount || 0),
            aiStatus: thought.aiStatus || 'missing'
        };
        this.revealedThoughts.set(next.id, next);
        // ponytail: 24-entry cap, only grows with explicit jumps per session.
        while (this.revealedThoughts.size > 24) {
            this.revealedThoughts.delete(this.revealedThoughts.keys().next().value);
        }
        this.thoughts = this.mergeRevealedThoughts(this.thoughts);
        return next;
    }

    forgetRevealedThought(id) {
        this.revealedThoughts?.delete(String(id || ''));
    }

    mergeRevealedThoughts(thoughts) {
        const list = Array.isArray(thoughts) ? thoughts.slice() : [];
        if (!this.revealedThoughts?.size) return list;
        const known = new Set(list.map(thought => thought.id));
        const missing = [];
        this.revealedThoughts.forEach((thought, id) => {
            if (!known.has(id)) missing.push(thought);
        });
        // Display order always comes from sortThoughts(); keeping the pinned
        // cards at the head only preserves the historical "kept locally at the
        // top" shape for the in-memory list.
        return missing.length ? [...missing, ...list] : list;
    }

    // Keep the landing highlighted across the re-renders that background
    // updates trigger right after the jump (the rebuilt card loses the class).
    // A rebuild also drops every batch past the first page, so the target has
    // to be pulled back into the DOM before it can be flashed again.
    trackRevealFocus(id, keywords = []) {
        this._revealFocus = {
            id,
            keywords: Array.isArray(keywords) ? keywords : (keywords ? [keywords] : []),
            expiresAt: Date.now() + REVEAL_FOCUS_WINDOW_MS
        };
    }

    reassertRevealFocus() {
        const reveal = this._revealFocus;
        if (!reveal) return;
        if (Date.now() > reveal.expiresAt) {
            this._revealFocus = null;
            return;
        }
        let card = this.timeline?.querySelector(`.thought-card[data-id="${CSS.escape(reveal.id)}"]`);
        if (!card) {
            // The batch rendering in renderThoughtCardIntoView is synchronous;
            // the returned promise is only the async shell.
            void this.renderThoughtCardIntoView(reveal.id);
            card = this.timeline?.querySelector(`.thought-card[data-id="${CSS.escape(reveal.id)}"]`);
        }
        if (!card) return;
        this.focusThoughtCard(card, reveal.keywords);
    }

    hasActiveListFilters() {
        const filters = this.getThoughtListFilters();
        return Boolean(filters.date || filters.query || filters.tag || (filters.status && filters.status !== 'all'));
    }

    clearListFilters() {
        if (this.searchInput) this.searchInput.value = '';
        if (this.dateFilter) this.dateFilter.value = '';
        if (this.statusFilter) {
            this.statusFilter.dataset.value = 'all';
            this.statusFilter.querySelector('.status-pill.active')?.classList.remove('active');
            this.statusFilter.querySelector('.status-pill[data-status="all"]')?.classList.add('active');
        }
        this.activeTag = '';
    }

    // Render buffered batches until the card is in the DOM. Returns false
    // when the target exists in memory but lives on a not-yet-fetched page
    // (the caller then fetches it by id) or is not in the filtered set.
    async renderThoughtCardIntoView(id) {
        if (this.timeline?.querySelector(`.thought-card[data-id="${CSS.escape(id)}"]`)) return true;
        if (!this.getFilteredThoughts().some(item => item.id === id)) return false;
        const query = this.searchInput.value.trim().toLowerCase();
        let guard = 0;
        while (!this.timeline?.querySelector(`.thought-card[data-id="${CSS.escape(id)}"]`)) {
            const before = this._renderedCount;
            this._renderBatch(this.getFilteredThoughts(), query);
            if (this._renderedCount === before) return false;
            guard += 1;
            if (guard > 500) return false;
        }
        return true;
    }

    focusThoughtCard(card, keywords = []) {
        const terms = Array.isArray(keywords) ? keywords : (keywords ? [keywords] : []);
        // The landing (scroll + flash) must never depend on the keyword
        // highlight: a marking failure used to abort the whole jump and
        // surface as 「未能定位该 Thought」.
        let marks = [];
        try {
            marks = this.applyTransientKeywordHighlight(card, terms);
        } catch (error) {
            console.warn('Failed to highlight search keywords:', error);
        }
        // A long Thought is clamped to 100px and its subtasks past the second
        // are hidden, so a hit there would leave only the card flash — the
        // user would see the entry but not *why* it matched. Expand once and
        // then scroll to the hit.
        this.expandCardForHiddenMatch(card, marks);
        const target = marks[0] || card;
        if (prefersReducedMotion()) {
            target.scrollIntoView({ behavior: 'auto', block: 'center' });
        } else {
            target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        card.classList.add('relation-focus');
        setTimeout(() => card.classList.remove('relation-focus'), 1800);
        if (marks.length) {
            setTimeout(() => marks.forEach(mark => this.removeTransientKeywordHighlight(mark)), 2600);
        }
    }

    // Only a real browser has layout; jsdom reports an all-zero rect, in which
    // case the card is left alone (the tests assert the DOM, not the clip).
    expandCardForHiddenMatch(card, marks) {
        if (!marks.length || !this.expandedThoughtIds) return false;
        if (!card.classList.contains('can-expand') || card.classList.contains('expanded')) return false;
        const textRect = card.querySelector('.thought-text')?.getBoundingClientRect?.();
        const hidden = marks.some((mark) => {
            if (!mark.isConnected) return false;
            if (mark.closest('.subtask-extra')) return true;
            const rect = mark.getBoundingClientRect?.();
            if (!rect || (rect.width === 0 && rect.height === 0)) return false;
            // Clipped by the collapsed card's 100px max-height on .thought-text.
            return Boolean(textRect) && (rect.top >= textRect.bottom - 1 || rect.bottom <= textRect.top + 1);
        });
        if (!hidden) return false;
        const id = card.dataset.id;
        if (!id) return false;
        this.setThoughtCardExpanded(card, id, true);
        return true;
    }

    // Wrap EVERY keyword hit inside the card — body text, subtask lines and
    // tags — with transient thought-highlight marks (in place, no re-render,
    // no filter change) and return them in document order so the caller can
    // scroll to the first and unwrap them all later.
    applyTransientKeywordHighlight(card, terms) {
        const body = card.querySelector('.thought-text');
        if (!body) return [];
        const list = (Array.isArray(terms) ? terms : [terms])
            .map(term => String(term || '').trim().toLowerCase())
            .filter(Boolean);
        if (!list.length) return [];
        const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
        const textNodes = [];
        let node = walker.nextNode();
        while (node) {
            // Search indexes text + subtasks + tags, so the jump must mark the
            // same three places or a tag/subtask hit would land unhighlighted.
            const host = node.parentElement?.closest?.('.thought-text, .subtask-text, .thought-tag');
            if (host && card.contains(host) && !node.parentElement?.closest?.('mark, input, textarea')) {
                textNodes.push(node);
            }
            node = walker.nextNode();
        }
        const marks = [];
        for (const textNode of textNodes) {
            const text = textNode.nodeValue || '';
            const lower = text.toLowerCase();
            const hits = [];
            for (const term of list) {
                let at = lower.indexOf(term);
                while (at >= 0) {
                    hits.push([at, at + term.length]);
                    at = lower.indexOf(term, at + Math.max(term.length, 1));
                }
            }
            if (!hits.length) continue;
            // Rebuild the node from segments instead of wrapping ranges one by
            // one: overlapping hits (one keyword nested in another, e.g.
            // 「信息」+「信息流」) used to leave the previous wrap's split node
            // shorter than the next range, so `range.setEnd` threw out of the
            // whole jump — the card never flashed and the search catch showed
            // 「未能定位该 Thought」.
            const merged = mergeHitRanges(hits);
            const fragment = document.createDocumentFragment();
            let cursor = 0;
            for (const [start, end] of merged) {
                if (start > cursor) fragment.appendChild(document.createTextNode(text.slice(cursor, start)));
                const mark = document.createElement('mark');
                mark.className = 'thought-highlight thought-highlight-transient';
                mark.textContent = text.slice(start, end);
                fragment.appendChild(mark);
                marks.push(mark);
                cursor = end;
            }
            if (cursor < text.length) fragment.appendChild(document.createTextNode(text.slice(cursor)));
            textNode.parentNode?.replaceChild(fragment, textNode);
        }
        return marks;
    }

    removeTransientKeywordHighlight(mark) {
        const parent = mark.parentNode;
        if (!parent) return;
        while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
        mark.remove();
    }

    openThoughtAttachmentPicker(thought) {
        if (!thought?.id) return;
        const input = document.createElement('input');
        input.type = 'file';
        input.multiple = true;
        input.accept = 'image/*,video/*,audio/*,.pdf,.doc,.docx,.txt,.zip,.rar,.7z';
        input.hidden = true;
        input.addEventListener('change', async () => {
            try {
                const additions = await this.collectAttachmentFiles(input.files);
                if (additions.length) await this.appendThoughtAttachments(thought, additions);
            } finally {
                input.remove();
            }
        }, { once: true });
        document.body.appendChild(input);
        input.click();
    }

    applyExternalAssetRename(asset, updatedThoughtIds = null) {
        if (!asset?.id) return;
        const targetIds = Array.isArray(updatedThoughtIds) && updatedThoughtIds.length
            ? new Set(updatedThoughtIds.map(String))
            : null;
        let anyUpdated = false;
        this.thoughts.forEach((thought) => {
            if (targetIds && !targetIds.has(String(thought.id))) return;
            const list = Array.isArray(thought.attachments) ? thought.attachments : [];
            let touched = false;
            const nextList = list.map((att) => {
                if (String(att?.assetId || '') !== String(asset.id)) return att;
                touched = true;
                return {
                    ...att,
                    name: asset.name,
                    ...(asset.type ? { type: asset.type } : {})
                };
            });
            if (!touched) return;
            thought.attachments = nextList;
            anyUpdated = true;
            this.patchRenderedThought(thought.id);
        });
        if (anyUpdated) this.saveThoughtsCache?.();
    }

    async appendThoughtAttachments(thought, additions) {
        if (!thought?.id || !Array.isArray(additions) || additions.length === 0) return;
        thought.attachments = [
            ...(Array.isArray(thought.attachments) ? thought.attachments : []),
            ...additions
        ];
        thought.updatedAt = Date.now();
        this.patchRenderedThought(thought.id);

        try {
            this.beginThoughtSync();
            const data = await this.apiClient.overwrite(thought.id, thought);
            this.applySavedThought(thought, data);
            this.patchRenderedThought(thought.id);
            this.notifyThoughtAction('已添加附件');
        } catch (error) {
            console.error('Failed to append thought attachments:', error);
            this.enqueueThoughtOverwrite(thought, error);
            this.patchRenderedThought(thought.id);
            this.app.toaster?.show('附件已保存在本地，联网后将自动同步', 'info', false, 2800);
        }
    }

    ensureAttachmentLightbox() {
        if (this.attachmentLightbox) return this.attachmentLightbox;
        const lightbox = document.createElement('div');
        lightbox.className = 'thought-attachment-lightbox';
        lightbox.hidden = true;
        lightbox.setAttribute('role', 'dialog');
        lightbox.setAttribute('aria-modal', 'true');
        lightbox.setAttribute('aria-label', '图片附件预览');
        lightbox.innerHTML = `
            <div class="thought-lightbox-toolbar">
                <div class="thought-lightbox-meta">
                    <span class="thought-lightbox-name"></span>
                    <span class="thought-lightbox-counter"></span>
                </div>
                <a class="thought-lightbox-download" download title="下载原图" aria-label="下载原图">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"></path><path d="m7 10 5 5 5-5"></path><path d="M5 21h14"></path></svg>
                    <span>下载原图</span>
                </a>
                <button type="button" class="thought-lightbox-close" title="关闭" aria-label="关闭图片预览">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18"></path><path d="m6 6 12 12"></path></svg>
                </button>
            </div>
            <button type="button" class="thought-lightbox-nav thought-lightbox-prev" aria-label="上一张图片">‹</button>
            <div class="thought-lightbox-stage">
                <img class="thought-lightbox-image" alt="">
                <div class="thought-lightbox-error" hidden>图片加载失败，可尝试下载原图。</div>
            </div>
            <button type="button" class="thought-lightbox-nav thought-lightbox-next" aria-label="下一张图片">›</button>
        `;

        lightbox.addEventListener('click', event => {
            if (event.target === lightbox) this.closeAttachmentLightbox();
        });
        lightbox.querySelector('.thought-lightbox-close').addEventListener('click', () => this.closeAttachmentLightbox());
        lightbox.querySelector('.thought-lightbox-prev').addEventListener('click', () => this.showAttachmentLightboxIndex(-1, { relative: true }));
        lightbox.querySelector('.thought-lightbox-next').addEventListener('click', () => this.showAttachmentLightboxIndex(1, { relative: true }));
        lightbox.addEventListener('keydown', event => this.handleAttachmentLightboxKeydown(event));
        document.body.appendChild(lightbox);
        this.attachmentLightbox = lightbox;
        return lightbox;
    }

    openAttachmentLightbox(thought, attachmentId, trigger) {
        const images = getImageAttachments(thought?.attachments);
        if (!images.length) return;
        const requestedIndex = images.findIndex(item => String(item.id) === String(attachmentId));
        this.attachmentLightboxState = {
            images,
            index: requestedIndex >= 0 ? requestedIndex : 0,
            trigger: trigger || document.activeElement
        };
        const lightbox = this.ensureAttachmentLightbox();
        lightbox.hidden = false;
        document.body.classList.add('thought-lightbox-open');
        if (!this._attachmentLightboxDocKeydown) {
            this._attachmentLightboxDocKeydown = (event) => this.handleAttachmentLightboxKeydown(event);
        }
        document.removeEventListener('keydown', this._attachmentLightboxDocKeydown);
        document.addEventListener('keydown', this._attachmentLightboxDocKeydown);
        this.showAttachmentLightboxIndex(this.attachmentLightboxState.index);
        lightbox.querySelector('.thought-lightbox-close').focus({ preventScroll: true });
    }

    showAttachmentLightboxIndex(index, { relative = false } = {}) {
        const state = this.attachmentLightboxState;
        const lightbox = this.attachmentLightbox;
        if (!state || !lightbox || !state.images.length) return;
        const nextIndex = relative ? state.index + index : index;
        state.index = (nextIndex + state.images.length) % state.images.length;
        const attachment = state.images[state.index];
        const image = lightbox.querySelector('.thought-lightbox-image');
        const error = lightbox.querySelector('.thought-lightbox-error');
        image.hidden = false;
        error.hidden = true;
        image.onload = () => { image.hidden = false; error.hidden = true; };
        image.onerror = () => { image.hidden = true; error.hidden = false; };
        image.alt = attachment.name || '图片附件';
        image.src = getAssetOriginalUrl(attachment);
        lightbox.querySelector('.thought-lightbox-name').textContent = attachment.name || '图片附件';
        lightbox.querySelector('.thought-lightbox-counter').textContent = `${state.index + 1} / ${state.images.length}`;
        const download = lightbox.querySelector('.thought-lightbox-download');
        download.href = getAssetDownloadUrl(attachment);
        download.download = attachment.name || 'image';
        const hasMultiple = state.images.length > 1;
        lightbox.querySelector('.thought-lightbox-prev').hidden = !hasMultiple;
        lightbox.querySelector('.thought-lightbox-next').hidden = !hasMultiple;
    }

    handleAttachmentLightboxKeydown(event) {
        if (!this.attachmentLightboxState) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            this.closeAttachmentLightbox();
            return;
        }
        if (event.key === 'ArrowLeft') {
            event.preventDefault();
            this.showAttachmentLightboxIndex(-1, { relative: true });
            return;
        }
        if (event.key === 'ArrowRight') {
            event.preventDefault();
            this.showAttachmentLightboxIndex(1, { relative: true });
            return;
        }
        if (event.key !== 'Tab') return;
        const focusable = Array.from(this.attachmentLightbox.querySelectorAll('button:not([hidden]), a[href]'));
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    }

    closeAttachmentLightbox() {
        if (!this.attachmentLightboxState || !this.attachmentLightbox) return;
        const trigger = this.attachmentLightboxState.trigger;
        this.attachmentLightbox.hidden = true;
        this.attachmentLightboxState = null;
        document.body.classList.remove('thought-lightbox-open');
        if (this._attachmentLightboxDocKeydown) {
            document.removeEventListener('keydown', this._attachmentLightboxDocKeydown);
        }
        trigger?.focus?.({ preventScroll: true });
    }

    hasActiveThoughtSelection() {
        const selection = window.getSelection?.();
        return !!selection && !selection.isCollapsed && String(selection.toString() || '').trim().length > 0;
    }

    clearThoughtSelectionForSwipe() {
        const selection = window.getSelection?.();
        if (selection && !selection.isCollapsed) selection.removeAllRanges();
        this.hideThoughtSelectionToolbar();
    }

    bindThoughtSelectionFormatting(card, thought) {
        const selectableNodes = card.querySelectorAll('.thought-text, .subtask-text');
        selectableNodes.forEach((node) => {
            const captureSelection = (event) => {
                if (event.target.closest('.thought-inline-highlight, .thought-draw-line, .thought-note-line')) return;
                event.stopPropagation();
                setTimeout(() => this.captureThoughtSelection(card, thought, node), 0);
            };
            node.addEventListener('mouseup', captureSelection);
            node.addEventListener('touchend', captureSelection);
        });
    }

    captureThoughtSelection(card, thought, node) {
        const selection = window.getSelection?.();
        const selectedText = String(selection?.toString() || '').trim();
        if (!selection || selection.isCollapsed || !selectedText || !node.contains(selection.anchorNode) || !node.contains(selection.focusNode)) {
            this.hideThoughtSelectionToolbar();
            return;
        }

        const range = selection.getRangeAt(0);
        const rect = range.getBoundingClientRect();
        this.activeThoughtSelection = {
            thoughtId: thought.id,
            selectedText,
            subId: node.closest('.subtask')?.dataset.subid || '',
            card
        };
        this.showThoughtSelectionToolbar(rect, { mode: 'format' });
    }

    showThoughtSelectionToolbar(rect, { mode = 'format' } = {}) {
        const toolbar = this.ensureThoughtSelectionToolbar();
        const wasHidden = Boolean(toolbar.hidden);
        toolbar.dataset.mode = mode;
        if (wasHidden) {
            toolbar.classList.remove('sm-settled', 'sm-below');
        } else {
            toolbar.classList.add('sm-settled');
        }
        toolbar.classList.add('sm-measuring');
        toolbar.style.left = '0px';
        toolbar.style.top = '0px';
        toolbar.hidden = false;
        // 与文章编辑器选区菜单同一套定位：先在隐藏测量态定好位再一次性显示，
        // 避免首帧以旧坐标或折行宽度闪出再二次偏移；桌面在上方、窄屏（≤720px）在下方。
        const menuRect = toolbar.getBoundingClientRect();
        const menuWidth = toolbar.offsetWidth || menuRect.width || 150;
        const menuHeight = toolbar.offsetHeight || menuRect.height || 40;
        const isMobile = window.innerWidth <= 720;
        const scrollY = window.scrollY || 0;
        let left = rect.left + rect.width / 2 - menuWidth / 2;
        left = Math.round(Math.min(Math.max(left, 10), Math.max(10, window.innerWidth - menuWidth - 10)));
        let top = isMobile ? rect.bottom + scrollY + 10 : rect.top + scrollY - menuHeight - 10;
        if (isMobile && top + menuHeight > scrollY + window.innerHeight - 12) {
            top = rect.top + scrollY - menuHeight - 10;
        }
        if (!isMobile && top < scrollY + 10) top = rect.bottom + scrollY + 10;
        top = Math.round(Math.max(top, scrollY + 10));
        toolbar.style.left = `${left}px`;
        toolbar.style.top = `${top}px`;
        toolbar.classList.toggle('sm-below', top > rect.bottom + scrollY);
        // 菜单被视口夹住后尖角仍要指向选区中心（tiptap 菜单用同一个变量）。
        const tailX = rect.left + rect.width / 2 - left - 6;
        toolbar.style.setProperty('--sm-tail-x', `${Math.round(Math.max(10, Math.min(tailX, menuWidth - 16)))}px`);
        if (wasHidden) {
            void toolbar.offsetWidth;
        }
        toolbar.classList.remove('sm-measuring');
    }

    ensureThoughtSelectionToolbar() {
        if (this.thoughtSelectionToolbar) return this.thoughtSelectionToolbar;
        // 图标与文章编辑器选区菜单共用同一份精灵（全局只挂一次）。
        ensureSelectionMenuSprite(document);
        const toolbar = document.createElement('div');
        // 借用 iOS 风格图标条的基类：材质、圆角、40px 按钮、20px 图标、hover /
        // 焦点环、尖角与 sm-below 翻转全部由 styles.css 的
        // .selection-menu.typora-selection-menu 统一给；本视图只保留模式显隐与
        // 复制成功态（见 thoughts.css）。
        toolbar.className = 'selection-menu typora-selection-menu thought-selection-toolbar';
        toolbar.hidden = true;
        // <use> 的 href 与 xlink:href 双写：iOS 15 以下的 Safari 只认后者，漏写会静默丢图标。
        toolbar.innerHTML = `
            <div class="menu-btn-group" role="toolbar" aria-label="文字样式" aria-orientation="horizontal">
                <button type="button" data-thought-style="highlight" title="高亮" aria-label="高亮"><svg class="sm-ic" aria-hidden="true" focusable="false"><use href="#sm-highlight" xlink:href="#sm-highlight"></use></svg><span class="sm-label">高亮</span></button>
                <button type="button" data-thought-style="draw" title="画线" aria-label="画线"><svg class="sm-ic" aria-hidden="true" focusable="false"><use href="#sm-draw" xlink:href="#sm-draw"></use></svg><span class="sm-label">画线</span></button>
                <button type="button" data-thought-style="copy" data-copy-icon="true" title="复制已选文字" aria-label="复制已选文字"><svg class="sm-ic" aria-hidden="true" focusable="false"><use href="#sm-copy" xlink:href="#sm-copy"></use></svg><span class="sm-label">复制已选文字</span></button>
                <button type="button" data-thought-style="clear" title="清除样式" aria-label="清除样式"><svg class="sm-ic" aria-hidden="true" focusable="false"><use href="#sm-trash" xlink:href="#sm-trash"></use></svg><span class="sm-label">清除样式</span></button>
            </div>
        `;
        toolbar.addEventListener('mousedown', (event) => {
            if (event.target.closest('[data-thought-style]')) event.preventDefault();
        });
        toolbar.addEventListener('click', (event) => {
            const button = event.target.closest('[data-thought-style]');
            if (!button) return;
            event.preventDefault();
            event.stopPropagation();
            const style = button.dataset.thoughtStyle;
            const selection = this.activeThoughtSelection;
            if (style === 'copy') {
                if (!selection?.selectedText) return;
                this.copyTextWithFeedback(button, selection.selectedText);
                window.getSelection?.().removeAllRanges();
                this.hideThoughtSelectionToolbar();
                return;
            }
            this.applySelectedThoughtStyle(style);
        });
        document.body.appendChild(toolbar);
        toolbar.addEventListener('animationend', (event) => {
            if (event.target === toolbar && (event.animationName === 'smPop' || event.animationName === 'smPopBelow')) {
                toolbar.classList.add('sm-settled');
            }
        });
        document.addEventListener('selectionchange', () => {
            const selection = window.getSelection?.();
            if (toolbar.dataset.mode === 'clear' && this.activeThoughtSelection) return;
            if (!selection || selection.isCollapsed) this.hideThoughtSelectionToolbar();
        });
        document.addEventListener('click', (event) => {
            if (!toolbar.contains(event.target)) this.hideThoughtSelectionToolbar();
        });
        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && !toolbar.hidden) {
                event.preventDefault();
                event.stopPropagation();
                window.getSelection?.().removeAllRanges();
                this.hideThoughtSelectionToolbar();
            }
        });
        this.thoughtSelectionToolbar = toolbar;
        return toolbar;
    }

    hideThoughtSelectionToolbar() {
        if (this.thoughtSelectionToolbar) {
            this.thoughtSelectionToolbar.classList.remove('sm-measuring', 'sm-settled');
            this.thoughtSelectionToolbar.hidden = true;
        }
        this.activeThoughtSelection = null;
    }

    async applySelectedThoughtStyle(style) {
        const selection = this.activeThoughtSelection;
        if (!selection) return;
        const thought = this.thoughts.find(item => item.id === selection.thoughtId);
        if (!thought) return;

        window.getSelection?.().removeAllRanges();
        this.hideThoughtSelectionToolbar();

        if (selection.subId) {
            await this.applySelectedSubtaskStyle(thought, selection.subId, selection.selectedText, style);
            return;
        }

        const nextText = applyThoughtTextStyle(thought.text, selection.selectedText, style);
        if (nextText === thought.text) return;
        thought.text = nextText;
        thought.updatedAt = Date.now();
        this.patchRenderedThought(thought.id);
        this.beginThoughtSync();
        this.apiClient.overwrite(thought.id, thought)
            .then(data => {
                this.applySavedThought(thought, data);
                this.patchRenderedThought(thought.id);
                this.notifyThoughtAction(thoughtStyleToast(style));
            })
            .catch(err => {
                console.error('Failed to style thought text:', err);
                this.enqueueThoughtOverwrite(thought, err);
                this.patchRenderedThought(thought.id);
            });
    }

    async applySelectedSubtaskStyle(thought, subId, selectedText, style) {
        if (subId.startsWith('legacy_') && !(thought.subItems || []).length) {
            const nextText = applyThoughtTextStyle(thought.text, selectedText, style);
            if (nextText === thought.text) return;
            thought.text = nextText;
            this.patchRenderedThought(thought.id);
            this.beginThoughtSync();
            this.apiClient.overwrite(thought.id, thought)
                .then(data => {
                    this.applySavedThought(thought, data);
                    this.patchRenderedThought(thought.id);
                    this.notifyThoughtAction(thoughtStyleToast(style));
                })
                .catch(err => {
                    console.error('Failed to style legacy subtask text:', err);
                    this.enqueueThoughtOverwrite(thought, err);
                    this.patchRenderedThought(thought.id);
                });
            return;
        }

        const subItem = (thought.subItems || []).find(item => item.id === subId);
        if (!subItem) return;
        const nextText = applyThoughtTextStyle(subItem.text, selectedText, style);
        if (nextText === subItem.text) return;
        subItem.text = nextText;
        this.focusExpandedThought(thought.id);
        this.patchRenderedThought(thought.id);
        try {
            this.beginThoughtSync();
            await this.mutateThought(thought, () => this.apiClient.updateSubitem(thought.id, subId, nextText, thought.version));
            this.patchRenderedThought(thought.id);
            this.notifyThoughtAction(thoughtStyleToast(style));
        } catch (err) {
            console.error('Failed to style subtask text:', err);
            this.enqueueThoughtOverwrite(thought, err);
            this.patchRenderedThought(thought.id);
        }
    }

    bindThoughtInlineStyleClearing(card, thought) {
        card.querySelectorAll('.thought-inline-highlight, .thought-draw-line, .thought-note-line').forEach((styledNode) => {
            styledNode.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const selectedText = String(styledNode.textContent || '').trim();
                if (!selectedText) return;
                this.activeThoughtSelection = {
                    thoughtId: thought.id,
                    selectedText,
                    subId: styledNode.closest('.subtask')?.dataset.subid || '',
                    card
                };
                this.showThoughtSelectionToolbar(styledNode.getBoundingClientRect(), { mode: 'clear' });
            });
        });
    }

    bindThoughtTimeMarkers(card, thought) {
        card.querySelectorAll('.thought-time-marker').forEach((marker) => {
            marker.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const source = marker.dataset.timeSource || '';
                if (!source) return;
                this.hideThoughtSelectionToolbar();
                this.activeThoughtTimeMarker = {
                    thoughtId: thought.id,
                    subId: marker.closest('.subtask')?.dataset.subid || '',
                    source
                };
                this.showThoughtTimeMenu(marker.getBoundingClientRect());
            });
        });
    }

    showThoughtTimeMenu(rect) {
        const menu = this.ensureThoughtTimeMenu();
        menu.hidden = false;
        menu.style.display = 'flex';
        requestAnimationFrame(() => {
            const menuRect = menu.getBoundingClientRect();
            const left = Math.max(12, Math.min(window.innerWidth - menuRect.width - 12, rect.left + rect.width / 2 - menuRect.width / 2));
            const top = Math.max(12, rect.top + window.scrollY - menuRect.height - 10);
            menu.style.left = `${left}px`;
            menu.style.top = `${top}px`;
        });
    }

    ensureThoughtTimeMenu() {
        if (this.thoughtTimeMenu) return this.thoughtTimeMenu;
        const menu = document.createElement('div');
        menu.className = 'selection-menu typora-selection-menu time-marker-menu thought-time-menu';
        menu.hidden = true;
        menu.innerHTML = `
            <div class="menu-btn-group">
                <button type="button" data-time-action="update" title="更新为当前时间" aria-label="更新为当前时间">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8"></circle><path d="M12 8v5l3 2"></path></svg>
                    <span>更新</span>
                </button>
                <button type="button" data-time-action="delete" title="删除时间" aria-label="删除时间">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"></path><path d="M8 6V4h8v2"></path><path d="M19 6l-1 16H6L5 6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path></svg>
                    <span>删除</span>
                </button>
            </div>
        `;
        menu.addEventListener('mousedown', (event) => {
            event.preventDefault();
            event.stopPropagation();
        });
        menu.addEventListener('click', (event) => {
            const button = event.target.closest('[data-time-action]');
            if (!button) return;
            event.preventDefault();
            event.stopPropagation();
            this.applyThoughtTimeAction(button.dataset.timeAction);
        });
        document.body.appendChild(menu);
        document.addEventListener('mousedown', (event) => {
            if (!this.thoughtTimeMenu || this.thoughtTimeMenu.hidden) return;
            if (!this.thoughtTimeMenu.contains(event.target) && !event.target.closest('.thought-time-marker')) {
                this.hideThoughtTimeMenu();
            }
        });
        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && this.thoughtTimeMenu && !this.thoughtTimeMenu.hidden) {
                event.preventDefault();
                event.stopPropagation();
                this.hideThoughtTimeMenu();
            }
        });
        this.thoughtTimeMenu = menu;
        return menu;
    }

    hideThoughtTimeMenu() {
        if (this.thoughtTimeMenu) {
            this.thoughtTimeMenu.hidden = true;
            this.thoughtTimeMenu.style.display = 'none';
        }
        this.activeThoughtTimeMarker = null;
    }

    async applyThoughtTimeAction(action) {
        const marker = this.activeThoughtTimeMarker;
        if (!marker) return;
        const thought = this.thoughts.find(item => item.id === marker.thoughtId);
        if (!thought) {
            this.hideThoughtTimeMenu();
            return;
        }

        const mutate = (sourceText) => action === 'delete'
            ? deleteTimeMarker(sourceText, marker.source)
            : replaceTimeMarker(sourceText, marker.source, buildUpdatedTimeMarker(marker.source, new Date()));

        this.hideThoughtTimeMenu();

        if (marker.subId && !(marker.subId.startsWith('legacy_') && !(thought.subItems || []).length)) {
            const subItem = (thought.subItems || []).find(item => item.id === marker.subId);
            if (!subItem) return;
            const nextText = mutate(subItem.text);
            if (nextText === subItem.text) return;
            subItem.text = nextText;
            thought.updatedAt = Date.now();
            this.focusExpandedThought(thought.id);
            this.patchRenderedThought(thought.id);
            try {
                this.beginThoughtSync();
                await this.mutateThought(thought, () => this.apiClient.updateSubitem(thought.id, marker.subId, nextText, thought.version));
                this.patchRenderedThought(thought.id);
                this.notifyThoughtAction(action === 'delete' ? '已删除时间标记' : '已更新为当前时间');
            } catch (err) {
                console.error('Failed to update thought time marker:', err);
                this.enqueueThoughtOverwrite(thought, err);
                this.patchRenderedThought(thought.id);
            }
            return;
        }

        const nextText = mutate(thought.text);
        if (nextText === thought.text) return;
        thought.text = nextText;
        thought.updatedAt = Date.now();
        this.patchRenderedThought(thought.id);
        try {
            this.beginThoughtSync();
            const data = await this.apiClient.overwrite(thought.id, thought);
            this.applySavedThought(thought, data);
            this.patchRenderedThought(thought.id);
            this.notifyThoughtAction(action === 'delete' ? '已删除时间标记' : '已更新为当前时间');
        } catch (err) {
            console.error('Failed to update thought time marker:', err);
            this.enqueueThoughtOverwrite(thought, err);
            this.patchRenderedThought(thought.id);
        }
    }

    bindThoughtSwipeDelete(card, thought) {
        const swipeAction = card.querySelector('.thought-swipe-action');
        let startX = 0;
        let startY = 0;
        let deltaX = 0;
        let isDragging = false;
        let tracking = false;
        let threshold = 0;
        let maxSwipe = 0;
        let capturedPointerId = null;
        let suppressNextClick = false;
        let wasReady = false;
        let swipePointerType = '';
        let pendingSwipeState = null;
        let swipeFrameScheduled = false;

        const captureSwipePointer = (event) => {
            capturedPointerId = event.pointerId;
            try {
                card.setPointerCapture?.(event.pointerId);
            } catch {
                capturedPointerId = null;
            }
        };

        const releaseSwipePointer = (event) => {
            const pointerId = event?.pointerId ?? capturedPointerId;
            if (pointerId === null || pointerId === undefined) return;
            try {
                if (!card.hasPointerCapture || card.hasPointerCapture(pointerId)) {
                    card.releasePointerCapture?.(pointerId);
                }
            } catch {
                // Pointer capture can already be gone after browser cancellation.
            }
            if (pointerId === capturedPointerId) capturedPointerId = null;
        };

        const resetSwipe = (event) => {
            releaseSwipePointer(event);
            pendingSwipeState = null;
            swipeFrameScheduled = false;
            card.classList.remove('swiping', 'swipe-ready');
            card.style.removeProperty('--swipe-x');
            card.style.removeProperty('transform');
            card.style.removeProperty('--swipe-action-opacity');
            swipeAction?.style.removeProperty('--swipe-x');
            swipeAction?.style.removeProperty('--swipe-action-opacity');
            tracking = false;
            isDragging = false;
            deltaX = 0;
            wasReady = false;
            swipePointerType = '';
            suppressNextClick = false;
        };

        card.addEventListener('pointerdown', (event) => {
            if (card.classList.contains('editing') || event.target.closest('button, input, textarea, a, .thought-selection-toolbar')) return;
            if (this.hasActiveThoughtSelection()) this.clearThoughtSelectionForSwipe();
            if (event.pointerType === 'mouse' && event.target.closest('.thought-text, .subtask-text')) return;
            startX = event.clientX;
            startY = event.clientY;
            deltaX = 0;
            wasReady = false;
            swipePointerType = event.pointerType || '';
            threshold = card.offsetWidth * 0.5;
            maxSwipe = Math.max(threshold + 28, card.offsetWidth * 0.58);
            tracking = true;
            captureSwipePointer(event);
        });

        card.addEventListener('pointermove', (event) => {
            if (!tracking) return;
            deltaX = event.clientX - startX;
            const deltaY = Math.abs(event.clientY - startY);
            if (!isDragging && deltaX > 14 && deltaX > deltaY * 1.4) {
                isDragging = true;
                card.classList.add('swiping');
            }
            if (!isDragging) return;
            event.preventDefault();
            // Custom property writes invalidate style for the whole card
            // subtree, which is expensive on cards with many subtask rows —
            // and pointermove can fire twice per frame on high-refresh
            // screens. Coalesce the writes into one rAF per frame; the card
            // transform itself is driven by the --swipe-x CSS variable, so
            // no inline transform write is needed here.
            pendingSwipeState = getThoughtSwipeState(deltaX, threshold, maxSwipe);
            if (swipeFrameScheduled) return;
            swipeFrameScheduled = true;
            requestAnimationFrame(() => {
                swipeFrameScheduled = false;
                const state = pendingSwipeState;
                pendingSwipeState = null;
                if (!tracking || !isDragging || !state) return;
                const swipeXValue = `${state.swipeX}px`;
                const opacityValue = String(state.actionOpacity);
                card.style.setProperty('--swipe-x', swipeXValue);
                card.style.setProperty('--swipe-action-opacity', opacityValue);
                swipeAction?.style.setProperty('--swipe-x', swipeXValue);
                swipeAction?.style.setProperty('--swipe-action-opacity', opacityValue);
                card.classList.toggle('swipe-ready', state.ready);
                if (state.ready && !wasReady && (swipePointerType === 'touch' || swipePointerType === 'pen')) {
                    navigator.vibrate?.(10);
                }
                wasReady = state.ready;
            });
        });

        const finishSwipe = async (event) => {
            if (!tracking) return;
            pendingSwipeState = null;
            const shouldDelete = isDragging && deltaX >= threshold;
            if (isDragging) suppressNextClick = true;
            releaseSwipePointer(event);
            if (!shouldDelete) {
                resetSwipe();
                return;
            }

            // 取消阻塞式确认弹窗：左滑达到阈值直接松手触发乐观删除 + 撤销 Snackbar + 退出动画
            card.classList.remove('swiping', 'swipe-ready', 'swipe-deleting');
            card.style.removeProperty('transform');
            card.style.removeProperty('--swipe-action-opacity');
            swipeAction?.style.removeProperty('--swipe-x');
            swipeAction?.style.removeProperty('--swipe-action-opacity');
            await this.confirmAndDeleteThought(thought.id, { skipConfirm: true });
            if (card.isConnected) card.style.removeProperty('--swipe-x');
        };

        card.addEventListener('click', (event) => {
            if (!suppressNextClick) return;
            suppressNextClick = false;
            if (event.target.closest('.thought-dot, button, input, textarea, a')) return;
            event.preventDefault();
            event.stopPropagation();
        }, true);
        card.addEventListener('pointerup', finishSwipe);
        card.addEventListener('pointercancel', resetSwipe);
        card.addEventListener('pointerleave', (event) => {
            const isCaptured = capturedPointerId !== null && card.hasPointerCapture?.(capturedPointerId);
            if (tracking && !isDragging && !isCaptured) resetSwipe(event);
        });
    }

    scrollFirstSearchHighlight(card) {
        const query = String(this.searchInput?.value || '').trim();
        if (!query || !card) return false;
        const target = card.querySelector('.thought-highlight');
        if (!target) return false;

        this.setThoughtCardExpanded(card, card.dataset.id, true, { collapseOthers: true });
        setTimeout(() => {
            if (prefersReducedMotion()) {
            target.scrollIntoView({ behavior: 'auto', block: 'center' });
        } else {
            target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
            target.classList.remove('is-jump-target');
            void target.offsetWidth;
            target.classList.add('is-jump-target');
            setTimeout(() => target.classList.remove('is-jump-target'), 1800);
        }, 30);
        return true;
    }

    copyTextWithFeedback(button, text) {
        const defaultLabel = button.getAttribute('aria-label');
        const defaultTitle = button.getAttribute('title');
        const markCopied = () => {
            button.classList.add('copied');
            if (button.dataset.copyIcon === 'true') {
                button.setAttribute('aria-label', '已复制');
                button.setAttribute('title', '已复制');
            }
            setTimeout(() => {
                button.classList.remove('copied');
                if (button.dataset.copyIcon === 'true') {
                    if (defaultLabel) button.setAttribute('aria-label', defaultLabel);
                    if (defaultTitle) button.setAttribute('title', defaultTitle);
                }
            }, 1200);
            this.notifyThoughtAction('已复制', 'success', 1500);
        };
        const fallbackCopy = () => {
            try {
                const ta = document.createElement('textarea');
                ta.value = text;
                ta.style.cssText = 'position:fixed;opacity:0;';
                document.body.appendChild(ta);
                ta.select();
                const ok = document.execCommand('copy');
                document.body.removeChild(ta);
                if (ok) {
                    markCopied();
                    return;
                }
            } catch (_err) {}
            this.app?.toaster?.show?.('复制失败，请手动复制', 'error', false, 2400);
        };
        if (navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(text).then(markCopied).catch(fallbackCopy);
            return;
        }
        fallbackCopy();
    }

    renderAISuggestedTags(thought, userTags = []) {
        return renderAISuggestedTagsHtml({
            thought,
            userTags,
            escapeHtml: value => this.escapeHtml(value)
        });
    }

    async acceptAITag(thoughtId, rawTag) {
        const tag = this.normalizeTag(rawTag);
        if (!tag) return;

        const thought = this.thoughts.find(item => item.id === thoughtId);
        if (!thought) return;

        const tags = Array.isArray(thought.tags) ? [...thought.tags] : [];
        if (tags.some(item => item.toLowerCase() === tag.toLowerCase())) return;

        tags.push(tag);
        thought.tags = tags;
        this.saveTag(tag);
        this.patchRenderedThought(thoughtId);

        try {
            this.beginThoughtSync();
            const data = await this.apiClient.overwrite(thoughtId, {
                text: thought.text,
                subItems: thought.subItems || [],
                tags,
                completed: thought.completed,
                pinned: thought.pinned,
                attachments: thought.attachments || [],
                version: thought.version
            });
            this.applySavedThought(thought, data);
            this.patchRenderedThought(thoughtId);
            this.notifyThoughtAction('已添加标签');
        } catch (err) {
            console.error('Failed to accept AI tag:', err);
            this.enqueueThoughtOverwrite(thought, err);
            this.patchRenderedThought(thoughtId);
            this.app.toaster?.show('标签保存失败', 'error', false, 2200);
        }
    }

    async removeThoughtTag(thoughtId, rawTag) {
        const tag = this.normalizeTag(rawTag);
        if (!tag) return;

        const thought = this.thoughts.find(item => item.id === thoughtId);
        if (!thought) return;

        const originalTags = Array.isArray(thought.tags) ? [...thought.tags] : [];
        const nextTags = originalTags.filter(item => item.toLowerCase() !== tag.toLowerCase());
        if (nextTags.length === originalTags.length) return;

        thought.tags = nextTags;
        const clearedActiveTag = this.activeTag.toLowerCase() === tag.toLowerCase() && !this.isTagUsed(tag);
        if (clearedActiveTag) {
            this.activeTag = '';
        }
        if (clearedActiveTag) this.render();
        else this.patchRenderedThought(thoughtId);

        try {
            this.beginThoughtSync();
            const data = await this.apiClient.overwrite(thoughtId, {
                text: thought.text,
                subItems: thought.subItems || [],
                tags: nextTags,
                completed: thought.completed,
                pinned: thought.pinned,
                attachments: thought.attachments || [],
                version: thought.version
            });
            this.applySavedThought(thought, data);
            this.patchRenderedThought(thoughtId);
            this.notifyThoughtAction('已移除标签');
        } catch (err) {
            console.error('Failed to remove thought tag:', err);
            this.enqueueThoughtOverwrite(thought, err);
            this.patchRenderedThought(thoughtId);
            this.app.toaster?.show('标签移除失败', 'error', false, 2200);
        }
    }

    isTagUsed(rawTag) {
        return this.tagRegistry.isTagUsed(this.thoughts, rawTag);
    }

    normalizeAIStatus(status = '') {
        return normalizeAIStatus(status);
    }

    renderAIStatus(thought, status, relationCount = 0) {
        return renderAIStatusButton({
            thoughtId: thought.id,
            status,
            relationCount,
            errorMessage: thought.aiError?.message || '',
            escapeHtml: value => this.escapeHtml(value)
        });
    }

    async toggleAIStatusPanel(card, thought) {
        if (this.isDesktopInspectorEnabled()) {
            if (!thought?.id) return;
            const alreadyActive = this.inspectedThoughtId === thought.id
                && this.desktopInspectorTab === 'ai'
                && this.openAIStatusPanelIds.has(thought.id)
                && !this.inspectorEl?.hidden
                && this.isDesktopRightSidebarOpen();
            if (alreadyActive) {
                this.closeDesktopInspector();
                return;
            }
            await this.openDesktopInspectorThought(card, thought, 'ai');
            return;
        }

        const existing = card.querySelector('.thought-ai-detail-panel');

        if (existing) {
            this.closeAIStatusPanel(card, thought);
            return;
        }

        this.openAIStatusPanel(card, thought);
    }

    closeAIStatusPanel(card, thought) {
        const id = thought?.id || card?.dataset?.id;
        if (this.isDesktopInspectorActiveFor(id)) {
            this.closeDesktopInspector();
            return;
        }
        const existing = card?.querySelector('.thought-ai-detail-panel');
        const button = card?.querySelector('.thought-ai-status');
        this.closeThoughtAgentPanel(card, thought);
        existing?.remove();
        card?.classList.remove('ai-detail-open');
        button?.setAttribute('aria-expanded', 'false');
        if (id) this.openAIStatusPanelIds.delete(id);
    }

    async openAIStatusPanel(card, thought) {
        const thoughtId = thought?.id;
        const desktopHost = this.isDesktopInspectorActiveFor(thoughtId) ? this.inspectorAiSlot : null;
        const host = desktopHost || card;
        if (!thoughtId || !host || host.querySelector('.thought-ai-detail-panel')) return;
        const liveCard = this.getThoughtCardEl(thoughtId) || card;
        const button = liveCard?.querySelector('.thought-ai-status');
        const panel = document.createElement('div');
        panel.className = 'thought-ai-detail-panel';
        panel.innerHTML = renderAIStatusLoading();
        panel.addEventListener('click', (e) => {
            e.stopPropagation();
            const currentCard = this.getThoughtCardEl(thoughtId) || liveCard;
            const currentThought = this.thoughts.find(item => item.id === thoughtId) || thought;
            const retry = e.target.closest('.thought-ai-detail-retry');
            if (retry) {
                this.retryAIProcessing(thoughtId);
                return;
            }
            const insightRun = e.target.closest('.thought-ai-insight-run');
            if (insightRun) {
                this.generateThoughtInsight(panel, thoughtId);
                return;
            }
            const insightToggle = e.target.closest('[data-insight-toggle]');
            if (insightToggle && !e.target.closest('a')) {
                this.toggleAIInsight(panel);
                return;
            }
            if (e.target.closest('[data-agent-toggle]')) {
                this.toggleThoughtAgentPanel(currentCard, currentThought);
            }
        });
        panel.addEventListener('keydown', (e) => {
            const insightToggle = e.target.closest('[data-insight-toggle]');
            if (!insightToggle || !['Enter', ' '].includes(e.key)) return;
            e.preventDefault();
            this.toggleAIInsight(panel);
        });

        host.appendChild(panel);
        if (!desktopHost) {
            liveCard?.classList.add('ai-detail-open');
        }
        button?.setAttribute('aria-expanded', 'true');
        this.openAIStatusPanelIds.add(thoughtId);

        try {
            await this.refreshAIStatusPanel(panel, thoughtId);
        } catch (err) {
            console.error('Failed to fetch thought AI status:', err);
            if (!panel.isConnected) return;
            panel.innerHTML = renderAIStatusError();
        }
    }

    renderAIStatusDetail(detail = {}, renderedInsightHtml = '') {
        return renderAIStatusDetailHtml({
            detail,
            renderedInsightHtml,
            escapeHtml: value => this.escapeHtml(value)
        });
    }

    async refreshAIStatusPanel(panel, thoughtId) {
        const detail = await this.apiClient.getAIStatus(thoughtId);
        if (!panel.isConnected) return null;
        panel.innerHTML = this.renderAIStatusDetail(detail);
        await this.hydrateAIInsightMarkdown(panel, detail.insight);
        const card = this.getThoughtCardEl(thoughtId) || panel.closest('.thought-card');
        const thought = this.thoughts.find(item => item.id === thoughtId);
        if ((card || this.isDesktopInspectorActiveFor(thoughtId)) && thought && this.openAgentPanelIds.has(thoughtId)) {
            this.openThoughtAgentPanel(card, thought, { start: false });
        }
        return detail;
    }

    async renderAIInsightMarkdown(markdown = '') {
        this.markedLoader ||= import('/js/marked/marked.esm.js');
        const { marked } = await this.markedLoader;
        const safeMarkdown = String(markdown || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;');
        const container = document.createElement('div');
        container.innerHTML = marked.parse(safeMarkdown);
        container.querySelectorAll('script,style,iframe,object,embed').forEach(node => node.remove());
        container.querySelectorAll('a').forEach((link) => {
            const href = String(link.getAttribute('href') || '').trim();
            if (!/^(https?:|mailto:|#)/i.test(href)) {
                link.removeAttribute('href');
                return;
            }
            link.setAttribute('target', '_blank');
            link.setAttribute('rel', 'noopener noreferrer');
        });
        return container.innerHTML;
    }

    async hydrateAIInsightMarkdown(panel, insight = {}) {
        const target = panel?.querySelector('[data-ai-insight-markdown]');
        const markdown = insight?.status === 'ready' ? String(insight.markdown || '') : '';
        if (!target || !markdown) return;
        try {
            const html = await this.renderAIInsightMarkdown(markdown);
            if (!panel.isConnected) return;
            target.innerHTML = html;
        } catch (err) {
            console.warn('Failed to render thought AI insight markdown:', err);
        }
    }

    toggleAIInsight(panel) {
        const section = panel?.querySelector('.thought-ai-insight');
        const toggle = panel?.querySelector('[data-insight-toggle]');
        if (!section || !toggle) return;
        const expanded = !section.classList.contains('expanded');
        section.classList.toggle('expanded', expanded);
        toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    }

    setAIInsightPending(panel) {
        const section = panel?.querySelector('.thought-ai-insight');
        if (!section) return;
        section.classList.remove('missing', 'ready', 'error', 'expanded');
        section.classList.add('pending');
        section.dataset.aiInsightStatus = 'pending';
        const button = section.querySelector('.thought-ai-insight-run');
        if (button) button.disabled = true;
        const body = section.querySelector('.thought-ai-insight-body');
        if (body) body.innerHTML = '<div class="thought-ai-insight-state">正在思考...</div>';
    }

    renderAIInsightError(panel, message) {
        const section = panel?.querySelector('.thought-ai-insight');
        if (!section) return;
        section.classList.remove('missing', 'ready', 'pending', 'expanded');
        section.classList.add('error');
        section.dataset.aiInsightStatus = 'error';
        const button = section.querySelector('.thought-ai-insight-run');
        if (button) button.disabled = false;
        const body = section.querySelector('.thought-ai-insight-body');
        if (body) {
            body.innerHTML = `<div class="thought-ai-insight-state error">思考失败：${this.escapeHtml(message || '生成失败')}</div>`;
        }
    }

    async generateThoughtInsight(panel, thoughtId) {
        if (!thoughtId || !panel?.isConnected) return;
        this.setAIInsightPending(panel);
        try {
            await this.apiClient.generateInsight(thoughtId);
            await this.refreshAIStatusPanel(panel, thoughtId);
        } catch (err) {
            console.error('Failed to generate thought AI insight:', err);
            const message = this.formatAIInsightError(err);
            try {
                const detail = await this.refreshAIStatusPanel(panel, thoughtId);
                if (!detail?.insight || ['missing', 'pending'].includes(detail.insight.status)) {
                    this.renderAIInsightError(panel, message);
                }
            } catch (_refreshError) {
                this.renderAIInsightError(panel, message);
            }
        }
    }

    formatAIInsightError(err) {
        const raw = err?.body?.message || err?.body?.error || err?.message || '生成失败';
        if (raw.includes('must be configured separately')) {
            return 'AI 思考模型不能复用原 Chat 模型，请更换 AI_INSIGHT_MODEL';
        }
        if (err?.status === 503 || raw.includes('not configured')) {
            return 'AI 思考模型未配置，请设置 AI_INSIGHT_MODEL，并确保它不同于原 Chat 模型';
        }
        return `AI 思考扩展失败：${raw}`;
    }

    async retryAIProcessing(thoughtId) {
        const thought = this.thoughts.find(item => item.id === thoughtId);
        if (thought) {
            thought.aiStatus = 'pending';
            thought.aiError = null;
            this.patchRenderedThought(thoughtId);
        }

        try {
            await this.apiClient.retryAI(thoughtId);
            this.notifyThoughtAction('已重新提交 AI 处理');
        } catch (err) {
            console.error('Failed to retry thought AI processing:', err);
            if (thought) {
                thought.aiStatus = 'error';
                thought.aiError = { message: err.message };
                this.patchRenderedThought(thoughtId);
            }
            this.app.toaster?.show('AI 重试失败', 'error', false, 2500);
        }
    }

    async toggleRelationsPanel(card, thought) {
        if (this.isDesktopInspectorEnabled()) {
            if (!thought?.id) return;
            const alreadyActive = this.inspectedThoughtId === thought.id
                && this.desktopInspectorTab === 'relations'
                && this.openRelationsPanelIds.has(thought.id)
                && !this.inspectorEl?.hidden
                && this.isDesktopRightSidebarOpen();
            if (alreadyActive) {
                this.closeDesktopInspector();
                return;
            }
            await this.openDesktopInspectorThought(card, thought, 'relations');
            return;
        }

        const existing = card.querySelector('.thought-relations-panel');

        if (existing) {
            this.closeRelationsPanel(card, thought);
            return;
        }

        this.openRelationsPanel(card, thought);
    }

    closeRelationsPanel(card, thought) {
        const id = thought?.id || card?.dataset?.id;
        if (this.isDesktopInspectorActiveFor(id)) {
            this.closeDesktopInspector();
            return;
        }
        const existing = card?.querySelector('.thought-relations-panel');
        const button = card?.querySelector('.thought-relations-btn');
        existing?.remove();
        button?.classList.remove('active');
        button?.setAttribute('aria-expanded', 'false');
        if (id) this.openRelationsPanelIds.delete(id);
    }

    async openRelationsPanel(card, thought, { fetch = true } = {}) {
        const thoughtId = thought?.id;
        const desktopHost = this.isDesktopInspectorActiveFor(thoughtId) ? this.inspectorRelationsSlot : null;
        const host = desktopHost || card;
        if (!thoughtId || !host || host.querySelector('.thought-relations-panel')) return;
        const liveCard = this.getThoughtCardEl(thoughtId) || card;
        const button = liveCard?.querySelector('.thought-relations-btn');
        const panel = document.createElement('div');
        panel.className = 'thought-relations-panel';
        const cached = this.relationsPanelCache.get(thoughtId);
        if (cached) {
            panel.innerHTML = this.renderRelationsPanelContent(
                thoughtId,
                this.normalizeAIStatus(cached.status),
                cached.relations,
                cached.suggestions,
                cached.error
            );
        } else {
            panel.innerHTML = '<div class="thought-relations-state">正在加载关联...</div>';
        }
        this.bindRelationsPanelEvents(panel, liveCard, thought);
        host.appendChild(panel);
        button?.classList.add('active');
        button?.setAttribute('aria-expanded', 'true');
        this.openRelationsPanelIds.add(thoughtId);

        if (!fetch && cached) return;
        try {
            await this.refreshRelationsPanel(panel, thought);
        } catch (err) {
            console.warn('Failed to fetch thought relations:', err);
            // With cached content on screen a failed refresh must not wipe
            // it back to an error placeholder.
            if (!panel.isConnected || cached) return;
            panel.innerHTML = '<div class="thought-relations-state error">关联加载失败</div>';
        }
    }

    bindRelationsPanelEvents(panel, card, thought) {
        const thoughtId = thought?.id;
        panel.addEventListener('click', (e) => {
            e.stopPropagation();
            const liveCard = this.getThoughtCardEl(thoughtId) || card;
            const liveThought = this.thoughts.find(item => item.id === thoughtId) || thought;
            this.handleRelationsPanelClick(e, panel, liveCard, liveThought);
        });
        panel.addEventListener('input', (e) => {
            const input = e.target.closest('.thought-manual-relation-input');
            if (!input) return;
            this.queueManualRelationSearch(panel, thoughtId, input.value);
        });
    }

    handleRelationsPanelClick(event, panel, card, thought) {
        const confirmSuggestion = event.target.closest('.thought-relation-suggestion-confirm');
        if (confirmSuggestion) {
            this.createManualRelation(card, thought, confirmSuggestion.dataset.relationConfirmTarget, 'suggested');
            return;
        }

        const ignoreSuggestion = event.target.closest('.thought-relation-suggestion-ignore');
        if (ignoreSuggestion) {
            this.ignoreSuggestedRelation(card, thought.id, ignoreSuggestion.dataset.relationIgnoreTarget);
            return;
        }

        const deleteButton = event.target.closest('.thought-relation-delete');
        if (deleteButton) {
            this.deleteRelation(card, thought.id, deleteButton.dataset.relationDelete);
            return;
        }

        const moreButton = event.target.closest('.thought-relations-more');
        if (moreButton) {
            this.revealCollapsedRelations(moreButton);
            return;
        }

        const item = event.target.closest('.thought-relation-item');
        if (item) {
            this.jumpToRelationTarget(item.dataset.relationTarget, Number(item.dataset.relationCreatedAt || 0));
            return;
        }

        const suggestionMain = event.target.closest('.thought-relation-suggestion-main');
        if (suggestionMain) {
            this.jumpToRelationTarget(suggestionMain.dataset.relationTarget, Number(suggestionMain.dataset.relationCreatedAt || 0));
            return;
        }

        const manualTarget = event.target.closest('.thought-manual-relation-option');
        if (manualTarget) {
            this.createManualRelation(card, thought, manualTarget.dataset.manualRelationTarget);
        }
    }

    revealCollapsedRelations(moreButton) {
        const section = moreButton.closest('.thought-relations-section');
        section?.querySelectorAll('.relation-collapsed').forEach((item) => {
            item.classList.remove('relation-collapsed');
            item.removeAttribute('hidden');
        });
        moreButton.remove();
    }

    async refreshRelationsPanel(panel, thought) {
        if (!panel || !thought?.id) return;
        let data;
        try {
            data = await this.apiClient.getRelations(thought.id);
        } catch (err) {
            if (err.status !== 404) throw err;
            if (!panel.isConnected) return;
            panel.innerHTML = this.renderRelationsPanelContent(thought.id, 'ready', [], []);
            return;
        }
        this.cacheRelationsPanelData(thought.id, data);
        if (thought.id === this.inspectedThoughtId && this.inspectorRelCount) {
            this.inspectorRelCount.textContent = String(Array.isArray(data.relations) ? data.relations.length : 0);
        }
        if (!panel.isConnected) return;
        panel.innerHTML = this.renderRelationsPanelContent(
            thought.id,
            this.normalizeAIStatus(data.status),
            data.relations || [],
            data.suggestions || [],
            data.error || null
        );
    }

    cacheRelationsPanelData(thoughtId, data) {
        if (!thoughtId || !data) return;
        this.relationsPanelCache.set(thoughtId, {
            status: data.status,
            relations: Array.isArray(data.relations) ? data.relations : [],
            suggestions: Array.isArray(data.suggestions) ? data.suggestions : [],
            error: data.error || null
        });
        while (this.relationsPanelCache.size > 24) {
            this.relationsPanelCache.delete(this.relationsPanelCache.keys().next().value);
        }
    }

    // Local relation mutations (delete / ignore) patch the cached payload so
    // the next panel restore cannot resurrect a removed edge.
    pruneRelationsPanelCache(thoughtId, targetId) {
        const cached = this.relationsPanelCache.get(thoughtId);
        if (!cached) return;
        cached.relations = cached.relations.filter(item => item?.thought?.id !== targetId);
        cached.suggestions = cached.suggestions.filter(item => item?.thought?.id !== targetId);
    }

    renderRelationsPanelContent(thoughtId, status, relations, suggestions = [], error = null) {
        return renderRelationsPanelContentHtml({
            thoughtId,
            status,
            relations,
            suggestions,
            error,
            escapeHtml: value => this.escapeHtml(value)
        });
    }

    renderManualRelationControls(thoughtId) {
        return renderManualRelationControlsHtml(thoughtId, value => this.escapeHtml(value));
    }

    queueManualRelationSearch(panel, sourceId, query) {
        const resultsEl = panel.querySelector('.thought-manual-relation-results');
        if (!resultsEl) return;
        const q = String(query || '').trim();
        const searchSeq = ++this.manualRelationSearchSeq;
        clearTimeout(this.manualRelationSearchTimer);

        if (!q) {
            resultsEl.innerHTML = '';
            return;
        }

        resultsEl.innerHTML = '<div class="thought-manual-relation-empty">搜索中...</div>';
        this.manualRelationSearchTimer = setTimeout(() => {
            this.searchManualRelationTargets(panel, sourceId, q, searchSeq);
        }, 180);
    }

    async searchManualRelationTargets(panel, sourceId, query, searchSeq = this.manualRelationSearchSeq) {
        const resultsEl = panel.querySelector('.thought-manual-relation-results');
        if (!panel.isConnected || !resultsEl) return;
        const q = String(query || '').trim();
        if (!q) {
            resultsEl.innerHTML = '';
            return;
        }

        try {
            const page = await this.apiClient.searchTargets(q, 8);
            if (searchSeq !== this.manualRelationSearchSeq) return;
            if (!panel.isConnected || !resultsEl.isConnected) return;
            const thoughts = Array.isArray(page?.items) ? page.items : [];
            const linkedIds = new Set(
                Array.from(panel.querySelectorAll('.thought-relation-item'))
                    .map(item => item.dataset.relationTarget)
            );
            resultsEl.innerHTML = renderManualRelationSearchOptions({
                thoughts,
                sourceId,
                linkedIds,
                query: q,
                escapeHtml: value => this.escapeHtml(value)
            });
        } catch (err) {
            if (searchSeq !== this.manualRelationSearchSeq) return;
            if (!panel.isConnected || !resultsEl.isConnected) return;
            console.warn('Failed to search manual relation targets:', err);
            resultsEl.innerHTML = '<div class="thought-manual-relation-empty">搜索失败</div>';
        }
    }

    async createManualRelation(card, thought, targetId, relationType = 'manual') {
        if (!targetId || !thought?.id) return;
        const liveCard = this.getThoughtCardEl(thought.id) || card;
        const panel = this.getRelationsPanelEl(liveCard, thought.id);
        try {
            const data = await this.apiClient.createRelation(thought.id, targetId, relationType);
            const nextCount = applyManualRelationCreated(thought, data.relationCount);
            if (liveCard) this.updateThoughtToolCounts(liveCard, thought, 'ready', nextCount);
            if (thought.id === this.inspectedThoughtId && this.inspectorRelCount) {
                this.inspectorRelCount.textContent = String(nextCount);
            }
            if (Number.isFinite(Number(data.targetRelationCount))) {
                this.updateThoughtRelationCount(targetId, data.targetRelationCount, 'ready');
            }

            const relationsData = await this.apiClient.getRelations(thought.id);
            this.cacheRelationsPanelData(thought.id, relationsData);
            if (panel?.isConnected) {
                // Refresh the lists without destroying the manual search
                // input, so linking from search keeps the query and focus.
                const input = panel.querySelector('.thought-manual-relation-input');
                const query = input?.value ?? '';
                const hadFocus = input === document.activeElement;
                panel.innerHTML = this.renderRelationsPanelContent(
                    thought.id,
                    this.normalizeAIStatus(relationsData.status),
                    relationsData.relations || [],
                    relationsData.suggestions || [],
                    relationsData.error || null
                );
                const nextInput = panel.querySelector('.thought-manual-relation-input');
                if (nextInput && query) {
                    nextInput.value = query;
                    if (hadFocus) nextInput.focus();
                }
            }
            this.notifyThoughtAction('已添加关联');
        } catch (err) {
            console.error('Failed to create manual relation:', err);
            applyManualRelationCreateFailure(thought);
            this.handleOutboxResult(this.outbox.enqueueCreateRelation(thought.id, targetId, relationType));
            this.patchRenderedThought(thought.id);
            this.app.toaster?.show('手动链接失败', 'error', false, 2400);
        }
    }

    async ignoreSuggestedRelation(card, sourceId, targetId) {
        if (!sourceId || !targetId) return;
        const liveCard = this.getThoughtCardEl(sourceId) || card;
        const panel = this.getRelationsPanelEl(liveCard, sourceId);
        const scope = panel || liveCard;
        const item = scope?.querySelector(`.thought-relation-suggestion[data-relation-target="${CSS.escape(targetId)}"]`);
        const ignoreButton = item?.querySelector('.thought-relation-suggestion-ignore');
        ignoreButton?.classList.add('deleting');

        try {
            await this.apiClient.deleteRelation(sourceId, targetId);
            this.pruneRelationsPanelCache(sourceId, targetId);
            item?.remove();
            if (!scope?.querySelector('.thought-relation-item') && !scope?.querySelector('.thought-relation-suggestion')) {
                if (panel) panel.innerHTML = this.renderRelationsPanelContent(sourceId, 'ready', [], []);
            }
            this.notifyThoughtAction('已忽略推荐关联', 'success', 1600);
        } catch (err) {
            console.error('Failed to ignore suggested relation:', err);
            item?.remove();
            this.handleOutboxResult(this.outbox.enqueueDeleteRelation(sourceId, targetId));
            ignoreButton?.classList.remove('deleting');
            this.app.toaster?.show('忽略推荐失败', 'error', false, 2400);
        }
    }

    async jumpToRelationTarget(targetId, _createdAt) {
        if (!targetId) return false;
        return this.revealThoughtById(targetId);
    }

    async deleteRelation(card, sourceId, targetId) {
        if (!sourceId || !targetId) return;

        const liveCard = this.getThoughtCardEl(sourceId) || card;
        const panel = this.getRelationsPanelEl(liveCard, sourceId);
        const scope = panel || liveCard;
        const item = scope?.querySelector(`.thought-relation-item[data-relation-target="${CSS.escape(targetId)}"]`);
        const deleteButton = item?.querySelector('.thought-relation-delete');
        deleteButton?.classList.add('deleting');

        try {
            const data = await this.apiClient.deleteRelation(sourceId, targetId);
            this.pruneRelationsPanelCache(sourceId, targetId);

            item?.remove();
            const sourceThought = this.thoughts.find(thought => thought.id === sourceId);
            if (sourceThought) {
                applyRelationDeleted(sourceThought, data?.relationCount);
            }

            if (sourceThought && liveCard) {
                this.updateThoughtToolCounts(liveCard, sourceThought, sourceThought.aiStatus || 'ready', sourceThought.relationCount);
            }
            if (sourceId === this.inspectedThoughtId && this.inspectorRelCount && sourceThought) {
                this.inspectorRelCount.textContent = String(Math.max(0, Number(sourceThought.relationCount || 0)));
            }

            if (!scope?.querySelector('.thought-relation-item') && !scope?.querySelector('.thought-relation-suggestion')) {
                if (panel) panel.innerHTML = this.renderRelationsPanelContent(sourceId, 'ready', [], []);
            }

            this.notifyThoughtAction('已删除关联', 'success', 1600);
        } catch (err) {
            console.error('Failed to delete thought relation:', err);
            item?.remove();
            const sourceThought = this.thoughts.find(thought => thought.id === sourceId);
            if (sourceThought) {
                applyRelationDeleteFailure(sourceThought);
            }
            this.handleOutboxResult(this.outbox.enqueueDeleteRelation(sourceId, targetId));
            this.patchRenderedThought(sourceId);
            deleteButton?.classList.remove('deleting');
            this.app.toaster?.show('删除关联失败', 'error', false, 2500);
        }
    }

    renderTagFilters() {
        if (!this.tagsFilter) return;
        const tags = this.getAllTags();
        const compactDesktop = this.isDesktopInlineComposerActive();
        const expanded = !compactDesktop || this.desktopTagFiltersExpanded;
        const key = `${this.activeTag}\u0000${expanded ? '1' : '0'}\u0000${tags.join('\u0000')}`;
        if (this._lastTagFiltersKey === key && this.tagsFilter.childElementCount > 0) {
            return;
        }
        this._lastTagFiltersKey = key;
        this.tagsFilter.innerHTML = renderThoughtTagFilters({
            tags,
            activeTag: this.activeTag,
            collapsible: compactDesktop,
            expanded,
            maxCollapsed: 10,
            escapeHtml: value => this.escapeHtml(value)
        });
    }

    getAllTags() {
        return this.tagRegistry.getAllTags(this.thoughts);
    }

    saveTag(value) {
        return this.tagRegistry.saveTag(value);
    }

    syncTagsFromThoughts(thoughts) {
        this.tagRegistry.syncFromThoughts(thoughts);
    }

    normalizeTag(value) {
        return this.tagRegistry.normalize(value);
    }

    enterEditMode(card, thought) {
        if (card.classList.contains('editing')) return;
        card.classList.add('editing');
        this.setThoughtCardExpanded(card, thought.id, true, { collapseOthers: true });

        const textEl = card.querySelector('.thought-text');
        const attachmentDisplay = card.querySelector('.thought-attachments');
        const footer = card.querySelector('.thought-card-footer');

        const editable = getEditableThoughtParts(thought);
        let subtasks = editable.subtasks;
        const bodyText = editable.bodyText;
        let editAttachments = Array.isArray(thought.attachments) ? thought.attachments.map(a => ({ ...a })) : [];

        // --- 1. Body textarea ---
        const textarea = document.createElement('textarea');
        textarea.className = 'edit-textarea';
        textarea.value = bodyText;
        textarea.placeholder = '输入主要内容...';
        textEl.style.display = 'none';
        if (attachmentDisplay) attachmentDisplay.style.display = 'none';
        if (footer) footer.style.display = 'none';
        textEl.parentNode.insertBefore(textarea, textEl.nextSibling);

        const autoResize = () => {
            textarea.style.height = 'auto';
            textarea.style.height = textarea.scrollHeight + 'px';
        };
        const editAttachmentUploads = new Set();
        let editCommitted = false;
        let editSavePromise = Promise.resolve();
        const appendEditAttachments = async (fileList) => {
            const additions = await this.collectAttachmentFiles(fileList);
            if (!additions.length) return;
            if (!textarea.isConnected) {
                if (editCommitted) {
                    await editSavePromise;
                    await this.appendThoughtAttachments(thought, additions);
                }
                return;
            }
            editAttachments.push(...additions);
            renderAttachmentsEditor();
        };
        const queueEditAttachmentUpload = (fileList) => {
            const task = appendEditAttachments(fileList);
            editAttachmentUploads.add(task);
            task.finally(() => editAttachmentUploads.delete(task));
            return task;
        };
        textarea.focus();
        autoResize();
        textarea.addEventListener('input', autoResize);
        textarea.addEventListener('paste', event => {
            const files = this.getPastedImageFiles(event);
            if (!files.length) return;
            event.preventDefault();
            queueEditAttachmentUpload(files);
        });

        // --- 2. Subtask editor panel ---
        const existingList = card.querySelector('.subtask-list');
        if (existingList) existingList.style.display = 'none';

        const panel = document.createElement('div');
        panel.className = 'subtask-editor-panel';

        const renderSubtaskEditor = () => {
            panel.innerHTML = '';
            subtasks.forEach((st, i) => {
                const row = document.createElement('div');
                row.className = `subtask-edit-row ${st.completed ? 'completed' : ''}`;
                row.innerHTML = renderSubtaskEditRow(st, value => this.escapeHtml(value));
                row.querySelector('.subtask-check').onchange = (e) => {
                    subtasks[i].completed = e.target.checked;
                    row.classList.toggle('completed', e.target.checked);
                };
                row.querySelector('.subtask-edit-input').oninput = (e) => {
                    subtasks[i].text = e.target.value;
                };
                // Enter starts the next subtask instead of ending the flow; Ctrl/Cmd+Enter saves; Escape cancels.
                row.querySelector('.subtask-edit-input').onkeydown = (e) => {
                    if (e.isComposing) return;
                    if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        this.exitEditMode(card);
                        this.patchRenderedThought(thought.id);
                        return;
                    }
                    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                        e.preventDefault();
                        card._saveAndExit?.();
                        return;
                    }
                    if (e.key !== 'Enter') return;
                    e.preventDefault();
                    if (!subtasks[i].text.trim()) return;
                    subtasks.splice(i + 1, 0, { id: 'new_' + Date.now(), text: '', completed: false });
                    renderSubtaskEditor();
                    setTimeout(() => {
                        const inputs = panel.querySelectorAll('.subtask-edit-input');
                        if (inputs[i + 1]) inputs[i + 1].focus();
                    }, 50);
                };
                row.querySelector('.subtask-delete-btn').onclick = () => {
                    subtasks.splice(i, 1);
                    renderSubtaskEditor();
                };
                panel.appendChild(row);
            });

            // Add subtask button
            const addRow = document.createElement('div');
            addRow.className = 'subtask-add-row';
            addRow.innerHTML = renderSubtaskAddRow();
            addRow.querySelector('.subtask-add-btn').onclick = () => {
                subtasks.push({ id: 'new_' + Date.now(), text: '', completed: false });
                renderSubtaskEditor();
                setTimeout(() => {
                    const inputs = panel.querySelectorAll('.subtask-edit-input');
                    if (inputs.length) inputs[inputs.length - 1].focus();
                }, 50);
            };
            panel.appendChild(addRow);
        };

        renderSubtaskEditor();
        textarea.parentNode.insertBefore(panel, textarea.nextSibling);

        // --- Attachment editor panel ---
        const attPanel = document.createElement('div');
        attPanel.className = 'thought-edit-attachments';
        const attachmentItems = document.createElement('div');
        attachmentItems.className = 'thought-edit-attachment-items';
        attachmentItems.style.display = 'contents';
        attPanel.appendChild(attachmentItems);
        const renderAttachmentsEditor = () => {
            attachmentItems.innerHTML = '';
            attPanel.style.display = 'flex';
            editAttachments.forEach((att, i) => {
                const isImage = att.type && att.type.startsWith('image/');
                const item = document.createElement('div');
                const name = this.escapeHtml(att.name || '文件');
                item.className = `thought-edit-att-item ${isImage ? 'is-image' : 'is-file'}`;
                if (isImage) {
                    item.innerHTML = `<img src="${this.escapeHtml(getAssetPreviewUrl(att))}" alt="${name}" loading="lazy"><span class="thought-edit-att-name" title="点击重命名：${name}" role="button" tabindex="0">${name}</span><button type="button" class="thought-edit-att-remove" title="移除附件" aria-label="移除附件：${name}">×</button>`;
                } else {
                    item.innerHTML = `<span class="thought-edit-att-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><path d="M14 2v6h6"></path></svg></span><span class="thought-edit-att-name" title="点击重命名：${name}" role="button" tabindex="0">${name}</span><button type="button" class="thought-edit-att-remove" title="移除附件" aria-label="移除附件：${name}">×</button>`;
                }
                const nameTrigger = item.querySelector('.thought-edit-att-name');
                if (nameTrigger) {
                    nameTrigger.onclick = async (event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        const current = editAttachments[i];
                        if (!current) return;
                        const assetId = String(current.assetId || '').trim();
                        const kind = isImage ? 'image' : 'file';
                        let finalName = String(current.name || '文件');
                        let finalType = String(current.type || '');
                        const dialogResult = await openAttachmentRenamePopover({
                            anchorEl: nameTrigger,
                            align: 'start',
                            currentName: finalName,
                            kind,
                            mimeType: finalType,
                            title: '重命名附件',
                            showSyncOption: Boolean(assetId),
                            defaultSync: Boolean(assetId),
                            trigger: nameTrigger,
                            onConfirm: async ({ name: nextName, syncReferences }) => {
                                if (assetId && syncReferences) {
                                    const serverResult = typeof window.dumbpadRenameAsset === 'function'
                                        ? await window.dumbpadRenameAsset({
                                            assetId,
                                            currentName: finalName,
                                            kind,
                                            mimeType: finalType,
                                            nextName,
                                            syncReferences: true,
                                        })
                                        : await this.assetApi.renameAsset(assetId, nextName, { syncReferences: true });
                                    finalName = serverResult?.asset?.name || nextName;
                                    finalType = serverResult?.asset?.type || finalType;
                                    return serverResult;
                                }
                                finalName = nextName;
                                return { name: nextName };
                            },
                        });
                        if (!dialogResult || !editAttachments[i]) return;
                        editAttachments[i] = {
                            ...editAttachments[i],
                            name: finalName,
                            ...(finalType ? { type: finalType } : {}),
                        };
                        renderAttachmentsEditor();
                    };
                }
                item.querySelector('.thought-edit-att-remove').onclick = () => {
                    editAttachments.splice(i, 1);
                    renderAttachmentsEditor();
                };
                attachmentItems.appendChild(item);
            });
        };
        renderAttachmentsEditor();

        // Add attachment button in edit mode
        const editAttBtn = document.createElement('button');
        editAttBtn.className = 'thought-edit-att-add';
        editAttBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"></path></svg><span>添加附件</span>';
        const editFileInput = document.createElement('input');
        editFileInput.type = 'file';
        editFileInput.multiple = true;
        editFileInput.style.display = 'none';
        editFileInput.accept = 'image/*,video/*,audio/*,.pdf,.doc,.docx,.txt,.zip,.rar,.7z';
        editAttBtn.onclick = () => editFileInput.click();
        editFileInput.onchange = async () => {
            queueEditAttachmentUpload(editFileInput.files);
            editFileInput.value = '';
        };
        attPanel.appendChild(editAttBtn);
        attPanel.appendChild(editFileInput);
        textarea.parentNode.insertBefore(attPanel, panel.nextSibling);

        // --- Save logic ---
        let saveStarted = false;
        const saveAndExit = () => {
            if (saveStarted) return;
            if (!textarea) {
                saveStarted = true;
                return;
            }
            // Even when a background render() rebuilt the card and detached the
            // textarea, commit the captured working copies (text/subtasks/
            // attachments) instead of silently discarding the user's edits.
            saveStarted = true;
            editCommitted = true;
            const newText = textarea.value.trim();
            const nextSubItems = cleanSubItems(subtasks);
            const nextAttachments = editAttachments;

            const hasTextChanged = newText !== thought.text;
            const hasSubsChanged = JSON.stringify(nextSubItems) !== JSON.stringify(thought.subItems || []);
            const hasAttsChanged = JSON.stringify(nextAttachments) !== JSON.stringify(thought.attachments || []);

            if (hasTextChanged || hasSubsChanged || hasAttsChanged) {
                thought.text = newText;
                thought.subItems = nextSubItems;
                thought.attachments = nextAttachments;
                thought.updatedAt = Date.now();
                this.exitEditMode(card);
                this.patchRenderedThought(thought.id);
                this.beginThoughtSync();
                editSavePromise = this.apiClient.overwrite(thought.id, thought)
                    .then(data => {
                        this.applySavedThought(thought, data);
                        this.patchRenderedThought(thought.id);
                        this.notifyThoughtAction('已保存修改');
                    })
                    .catch(err => {
                        console.error('Failed to save thought:', err);
                        this.enqueueThoughtOverwrite(thought, err);
                        this.patchRenderedThought(thought.id);
                    });
                return;
            }
            this.exitEditMode(card);
            this.patchRenderedThought(thought.id);
        };

        // Ctrl+Enter to save
        textarea.onkeydown = (e) => {
            if (handleTimeCommandKeydown(e)) {
                return;
            }
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                saveAndExit();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                this.exitEditMode(card);
                this.patchRenderedThought(thought.id);
            }
        };

        const editActions = document.createElement('div');
        editActions.className = 'thought-edit-actions';
        const cancelEditBtn = document.createElement('button');
        cancelEditBtn.type = 'button';
        cancelEditBtn.className = 'btn-secondary thought-edit-cancel';
        cancelEditBtn.textContent = '取消';
        cancelEditBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.exitEditMode(card);
            this.patchRenderedThought(thought.id);
        });
        const saveEditBtn = document.createElement('button');
        saveEditBtn.type = 'button';
        saveEditBtn.className = 'btn-primary thought-edit-save';
        saveEditBtn.textContent = '保存';
        saveEditBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            saveAndExit();
        });
        editActions.append(cancelEditBtn, saveEditBtn);
        textarea.parentNode.insertBefore(editActions, attPanel.nextSibling);

        // Store save function on card for external access
        card._saveAndExit = saveAndExit;

        // Click outside card to save & exit
        const handleClickOutside = (e) => {
            if (!card.isConnected) {
                document.removeEventListener('click', handleClickOutside);
                card._clickOutsideHandler = null;
                // The card was rebuilt while editing; commit the captured
                // working copy so the in-progress edit is not lost.
                saveAndExit();
                return;
            }
            if (!e.target.isConnected) return;
            const popEl = document.getElementById('attachment-rename-popover');
            if (e.target.closest?.('.dumbpad-rename-popover') || (popEl && !popEl.hidden)) {
                return;
            }
            if (!card.contains(e.target)) {
                saveAndExit();
            }
        };
        setTimeout(() => {
            document.addEventListener('click', handleClickOutside);
        }, 100);
        card._clickOutsideHandler = handleClickOutside;
    }

    exitEditMode(card) {
        closeActiveAttachmentRename();
        card.classList.remove('editing');
        const textarea = card.querySelector('.edit-textarea');
        const panel = card.querySelector('.subtask-editor-panel');
        const attPanel = card.querySelector('.thought-edit-attachments');
        const editActions = card.querySelector('.thought-edit-actions');
        const attachmentDisplay = card.querySelector('.thought-attachments');
        const footer = card.querySelector('.thought-card-footer');
        const textEl = card.querySelector('.thought-text');
        const subtaskList = card.querySelector('.subtask-list');
        if (textarea) textarea.remove();
        if (panel) panel.remove();
        if (attPanel) attPanel.remove();
        if (editActions) editActions.remove();
        if (attachmentDisplay) attachmentDisplay.style.display = '';
        if (footer) footer.style.display = '';
        if (textEl) textEl.style.display = '';
        if (subtaskList) subtaskList.style.display = '';
        // Cleanup listeners
        if (card._clickOutsideHandler) {
            document.removeEventListener('click', card._clickOutsideHandler);
            card._clickOutsideHandler = null;
        }
        card._saveAndExit = null;
    }

    async quickAddSubtask(card, thought) {
        // On a collapsed card everything past the second subtask sits in the
        // hidden .subtask-extra zone, so a committed subtask would land out
        // of sight and the chained Enter input would look dead. Expand first
        // to keep the whole add flow visible.
        if (card.classList.contains('can-expand') && !card.classList.contains('expanded')) {
            this.setThoughtCardExpanded(card, thought.id, true, { collapseOthers: true });
        }
        const { sublist, createdSublist } = this.ensureSubtaskList(card);
        const addBtn = sublist.querySelector('.subtask-add-inline');
        const footerAddBtn = card.querySelector('.subtask-add-footer');

        if (addBtn) addBtn.style.display = 'none';
        if (footerAddBtn) footerAddBtn.style.display = 'none';
        const row = this.insertSubtaskInlineAddRow(sublist, addBtn);
        const input = row.querySelector('input[type="text"]');
        input.focus();

        const cleanup = () => {
            row.remove();
            if (addBtn) addBtn.style.display = '';
            if (footerAddBtn) footerAddBtn.style.display = '';
            if (createdSublist && !sublist.querySelector('.subtask')) {
                sublist.remove();
            }
        };

        let committedInSession = false;

        // Committed subtasks surface as a non-interactive preview row above
        // the input; patching this card once the field blurs replaces it
        // with the fully bound row (server-assigned subitem id included).
        const insertPreviewRow = (subItem) => {
            const previewRow = document.createElement('div');
            previewRow.className = 'subtask';
            previewRow.dataset.subid = subItem.id;
            previewRow.innerHTML = '<input type="checkbox" class="subtask-check" disabled><span class="subtask-text"></span>';
            previewRow.querySelector('.subtask-text').textContent = subItem.text;
            sublist.insertBefore(previewRow, row);
        };

        const commit = async ({ keepInput = false } = {}) => {
            const text = input.value.trim();
            if (!text) {
                if (!keepInput) {
                    cleanup();
                    if (committedInSession || this._deferredPatchIds?.has(thought.id)) {
                        this.patchRenderedThought(thought.id);
                    }
                }
                return;
            }
            // Consume the text immediately so a trailing blur cannot commit
            // it twice, and chain on the SAME input: focus (and the mobile
            // keyboard) never leaves the field between subtasks. A full
            // card rebuild here is what dropped focus and collapsed the
            // keyboard after every Enter.
            input.value = '';
            const subItem = appendLocalSubItem(thought, text);
            committedInSession = true;
            insertPreviewRow(subItem);
            if (!keepInput) {
                cleanup();
                this.patchRenderedThought(thought.id);
            }
            try {
                this.beginThoughtSync();
                await this.mutateThought(thought, () => this.apiClient.addSubitem(thought.id, text, thought.version));
                this.refreshThoughtSubtaskView(thought);
                this.reorderTimelineInPlace();
                const currentCard = this.timeline?.querySelector(`.thought-card[data-id="${CSS.escape(String(thought.id))}"]`);
                if (!keepInput && !currentCard?.querySelector('.subtask-inline-input')) {
                    this.patchRenderedThought(thought.id);
                }
                this.notifyThoughtAction('已添加子任务');
            } catch (err) {
                console.error('Failed to add subtask:', err);
                this.enqueueThoughtOverwrite(thought, err);
                this.patchRenderedThought(thought.id);
            }
        };

        input.addEventListener('keydown', (e) => {
            if (e.isComposing) return;
            if (handleTimeCommandKeydown(e)) return;
            if (e.key === 'Enter') { e.preventDefault(); commit({ keepInput: true }); }
            else if (e.key === 'Escape') {
                cleanup();
                if (committedInSession || this._deferredPatchIds?.has(thought.id)) {
                    this.patchRenderedThought(thought.id);
                }
            }
        });
        input.addEventListener('blur', () => {
            setTimeout(() => { if (row.parentNode) commit({ keepInput: false }); }, 100);
        });
    }

    ensureSubtaskList(card) {
        let sublist = card.querySelector('.subtask-list');
        let createdSublist = false;
        if (!sublist) {
            sublist = document.createElement('div');
            sublist.className = 'subtask-list transient-subtask-list';
            const footer = card.querySelector('.thought-card-footer');
            if (footer) {
                card.insertBefore(sublist, footer);
            } else {
                card.appendChild(sublist);
            }
            createdSublist = true;
        }
        return { sublist, createdSublist };
    }

    insertSubtaskInlineAddRow(sublist, addBtn) {
        const row = document.createElement('div');
        row.className = 'subtask';
        row.innerHTML = renderSubtaskInlineAddRow();
        if (addBtn) {
            sublist.insertBefore(row, addBtn);
        } else {
            sublist.appendChild(row);
        }
        return row;
    }

    inlineEditSubtask(card, thought, textSpan) {
        const subtaskEl = textSpan.closest('.subtask');
        const subId = subtaskEl.dataset.subid;
        const originalText = textSpan.textContent;

        const input = this.replaceSubtaskTextWithInlineInput(textSpan, originalText);

        let committed = false;
        const commit = async () => {
            if (committed) return;
            committed = true;
            await this.commitInlineSubtaskEdit({ input, textSpan, thought, subId, originalText });
        };

        input.addEventListener('keydown', (e) => {
            if (e.isComposing) return;
            if (handleTimeCommandKeydown(e)) return;
            if (e.key === 'Enter') { e.preventDefault(); commit(); }
            else if (e.key === 'Escape') {
                committed = true;
                input.replaceWith(textSpan);
                if (this._deferredPatchIds?.has(thought.id)) {
                    this.patchRenderedThought(thought.id);
                }
            }
        });
        input.addEventListener('blur', () => {
            setTimeout(() => { if (input.parentNode) commit(); }, 100);
        });
    }

    replaceSubtaskTextWithInlineInput(textSpan, originalText) {
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'subtask-inline-input';
        input.value = originalText;
        input.style.margin = '0';
        textSpan.replaceWith(input);
        input.focus();
        input.select();
        return input;
    }

    async commitInlineSubtaskEdit({ input, textSpan, thought, subId, originalText }) {
        const newText = input.value.trim();
        if (newText === originalText) {
            input.replaceWith(textSpan);
            if (this._deferredPatchIds?.has(thought.id)) {
                this.patchRenderedThought(thought.id);
            }
            return;
        }

        try {
            const edit = applyLocalSubItemTextEdit(thought, subId, newText);
            if (edit.action === 'delete') {
                this.patchRenderedThought(thought.id);
                this.beginThoughtSync();
                await this.mutateThought(thought, () => this.apiClient.deleteSubitem(thought.id, subId, thought.version), { rebase: false });
                this.patchRenderedThought(thought.id);
                this.notifyThoughtAction('已删除子任务');
                return;
            }
            this.patchRenderedThought(thought.id);
            this.beginThoughtSync();
            await this.mutateThought(thought, () => this.apiClient.updateSubitem(thought.id, subId, edit.text, thought.version));
            this.patchRenderedThought(thought.id);
            this.notifyThoughtAction('已保存子任务');
        } catch (err) {
            console.error('Failed to edit subtask:', err);
            this.enqueueThoughtOverwrite(thought, err);
            this.patchRenderedThought(thought.id);
        }
    }

    async toggleSubtask(id, subId) {
        const thought = this.thoughts.find(t => t.id === id);
        if (!thought) return;
        this.focusExpandedThought(id);

        // If legacy data (subtask parsed from text), migrate on toggle
        if (subId.startsWith('legacy_') && !(thought.subItems || []).length) {
            if (!migrateAndToggleLegacySubItem(thought, subId)) return;
            this.patchRenderedThought(id);
            try {
                this.beginThoughtSync();
                await this.mutateThought(thought, () => this.apiClient.overwrite(id, thought), { rebase: false });
                this.patchRenderedThought(id);
                this.notifyThoughtAction('已更新子任务');
            } catch (err) {
                console.error('Failed to toggle legacy subtask:', err);
                this.enqueueThoughtOverwrite(thought, err);
                this.patchRenderedThought(id);
            }
            return;
        }

        // Optimistic update — refresh only this card's rows in place; a full
        // timeline rebuild per checkbox tap is what made collapsed cards with
        // many subtasks feel laggy.
        if (!toggleLocalSubItemCompletion(thought, subId)) return;
        this.refreshThoughtSubtaskView(thought);

        try {
            this.beginThoughtSync();
            await this.mutateThought(thought, () => this.apiClient.toggleSubitem(id, subId, thought.version));
            this.refreshThoughtSubtaskView(thought);
            this.reorderTimelineInPlace();
            this.notifyThoughtAction('已更新子任务');
        } catch (err) {
            console.error('Failed to toggle subtask:', err);
            this.enqueueThoughtOverwrite(thought, err);
            this.patchRenderedThought(id);
        }
    }

    // In-place refresh of one card's subtask rows and progress summary.
    // Keeps checkbox state, row styling and the collapsed-card progress ring
    // in sync with the model without rebuilding the timeline.
    refreshThoughtSubtaskView(thought) {
        const card = this.timeline?.querySelector(`.thought-card[data-id="${CSS.escape(String(thought.id))}"]`);
        if (!card) return;
        const items = Array.isArray(thought.subItems) ? thought.subItems : [];
        card.querySelectorAll('.subtask[data-subid]').forEach((row) => {
            const item = items.find(candidate => String(candidate.id) === row.dataset.subid);
            if (!item) return;
            row.classList.toggle('completed', item.completed === true);
            const check = row.querySelector('.subtask-check');
            if (check) check.checked = item.completed === true;
        });
        if (items.length <= 2) {
            // The summary row only exists while more than two subtasks are
            // hidden; once the count drops back, show every row again.
            card.querySelector('.subtasks-summary-row')?.remove();
            card.querySelectorAll('.subtask.subtask-extra').forEach(row => row.classList.remove('subtask-extra'));
            return;
        }
        const done = items.filter(item => item.completed === true).length;
        const ring = card.querySelector('.progress-ring-fg');
        if (ring) {
            const dash = parseFloat(ring.getAttribute('stroke-dasharray'));
            if (Number.isFinite(dash) && dash > 0) {
                ring.setAttribute('stroke-dashoffset', String(dash - (done / items.length) * dash));
            }
        }
        const moreNum = card.querySelector('.summary-more-num');
        if (moreNum) moreNum.textContent = `+${items.length - 2}`;
    }

    // Move the already-rendered cards into the current sort order without
    // rebuilding them (open panels, swipe state and focus survive). Falls
    // back to the regular scheduled render whenever the DOM does not hold
    // the complete filtered set — lazy batches, empty states, stale ids —
    // so behavior stays identical to render().
    reorderTimelineInPlace() {
        if (!this.timeline) return;
        const sorted = this.getFilteredThoughts();
        const cards = Array.from(this.timeline.querySelectorAll('.thought-card[data-id]'));
        const byId = new Map(cards.map(card => [String(card.dataset.id), card]));
        const before = cards.map(card => String(card.dataset.id)).join('\u0000');

        const buffered = Array.isArray(this._lastFilteredIds)
            && Number.isInteger(this._renderedCount)
            && this._renderedCount < this._lastFilteredIds.length;
        if (buffered) {
            const visibleSorted = cards.length > 0 ? sorted.slice(0, cards.length) : [];
            if (visibleSorted.length > 0 && visibleSorted.every(thought => byId.has(String(thought.id)))) {
                const orderedVisible = visibleSorted.map(thought => byId.get(String(thought.id)));
                const visibleAfter = orderedVisible.map(card => String(card.dataset.id)).join('\u0000');
                if (before === visibleAfter) return;
                const anchor = this._captureViewportAnchor();
                const fragment = document.createDocumentFragment();
                orderedVisible.forEach(card => fragment.appendChild(card));
                this.timeline.insertBefore(fragment, this.timeline.querySelector('.thoughts-load-more'));
                this._restoreViewportAnchor(anchor);
                return;
            }
            this.scheduleRender();
            return;
        }

        if (cards.length !== sorted.length) { this.scheduleRender(); return; }
        const ordered = [];
        for (const thought of sorted) {
            const card = byId.get(String(thought.id));
            if (!card) { this.scheduleRender(); return; }
            ordered.push(card);
        }
        const after = ordered.map(card => String(card.dataset.id)).join('\u0000');
        if (before === after) return;
        const anchor = this._captureViewportAnchor();
        const fragment = document.createDocumentFragment();
        ordered.forEach(card => fragment.appendChild(card));
        this.timeline.insertBefore(fragment, this.timeline.querySelector('.thoughts-load-more'));
        this._restoreViewportAnchor(anchor);
    }

    // Row-level swipe-to-delete: mirrors the card gesture on a smaller
    // scale. Touch/pen only — the mouse keeps dblclick-to-edit, and rows
    // already opt out of text selection so a drag cannot start a selection.
    bindSubtaskSwipeDelete(row, thought) {
        const subId = row.dataset.subid;
        const swipeAction = row.querySelector?.('.subtask-swipe-action');
        let startX = 0;
        let startY = 0;
        let deltaX = 0;
        let tracking = false;
        let isDragging = false;
        let threshold = 0;
        let wasReady = false;
        let suppressNextClick = false;
        let pendingSwipeState = null;
        let swipeFrameScheduled = false;
        let activePointerId = null;
        let capturedPointerId = null;

        const releaseCapture = (event) => {
            const pointerId = event?.pointerId ?? capturedPointerId;
            if (pointerId === null || pointerId === undefined) return;
            try {
                if (row.hasPointerCapture?.(pointerId)) row.releasePointerCapture(pointerId);
            } catch { /* capture can already be gone */ }
            if (pointerId === capturedPointerId) capturedPointerId = null;
        };

        const reset = (event) => {
            releaseCapture(event);
            resetSubtaskSwipe(row);
            pendingSwipeState = null;
            swipeFrameScheduled = false;
            tracking = false;
            isDragging = false;
            deltaX = 0;
            wasReady = false;
            suppressNextClick = false;
            activePointerId = null;
        };

        row.addEventListener('pointerdown', (event) => {
            // Keep mouse pointers out of row swipe so dblclick on .subtask-text
            // never gets retargeted onto the parent row via pointer capture.
            if (event.pointerType === 'mouse') return;
            if (event.target.closest('button, input, textarea, a')) return;
            if (this.hasActiveThoughtSelection()) this.clearThoughtSelectionForSwipe();
            startX = event.clientX;
            startY = event.clientY;
            deltaX = 0;
            wasReady = false;
            threshold = Math.max(48, row.offsetWidth * 0.5);
            tracking = true;
            activePointerId = event.pointerId ?? null;
            // Keep the card-level swipe handler out of row drags.
            event.stopPropagation();
        });

        row.addEventListener('pointermove', (event) => {
            if (!tracking) return;
            deltaX = event.clientX - startX;
            const deltaY = Math.abs(event.clientY - startY);
            if (!isDragging && deltaX > 10 && deltaX > deltaY * 1.4) {
                isDragging = true;
                row.classList.add('swiping');
                const captureId = event.pointerId ?? activePointerId;
                if (captureId !== null && captureId !== undefined) {
                    try {
                        row.setPointerCapture?.(captureId);
                        capturedPointerId = captureId;
                    } catch {
                        capturedPointerId = null;
                    }
                }
            }
            if (!isDragging) return;
            event.preventDefault();
            // Same rAF coalescing as the card-level swipe: pointermove can
            // fire multiple times per frame and every style write here
            // invalidates the row subtree.
            pendingSwipeState = getThoughtSwipeState(deltaX, threshold, threshold + 18);
            if (swipeFrameScheduled) return;
            swipeFrameScheduled = true;
            requestAnimationFrame(() => {
                swipeFrameScheduled = false;
                const state = pendingSwipeState;
                pendingSwipeState = null;
                if (!tracking || !isDragging || !state) return;
                row.style.setProperty('--subtask-swipe-x', `${state.swipeX}px`);
                row.style.transform = `translate3d(${state.swipeX}px, 0, 0)`;
                row.style.setProperty('--subtask-swipe-progress', String(state.progress));
                row.style.setProperty('--subtask-swipe-opacity', String(state.actionOpacity));
                swipeAction?.style.setProperty('--subtask-swipe-x', `${state.swipeX}px`);
                swipeAction?.style.setProperty('--subtask-swipe-opacity', String(state.actionOpacity));
                row.classList.toggle('swipe-ready', state.ready);
                if (state.ready && !wasReady) navigator.vibrate?.(8);
                wasReady = state.ready;
            });
        });

        const finish = (event) => {
            if (!tracking) return;
            const shouldDelete = isDragging && deltaX >= threshold;
            if (isDragging) suppressNextClick = true;
            releaseCapture(event);
            if (!shouldDelete) { reset(event); return; }
            this.deleteSubtaskBySwipe(row, thought, subId);
        };

        row.addEventListener('pointerup', finish);
        row.addEventListener('pointercancel', reset);

        row.addEventListener('click', (event) => {
            if (!suppressNextClick) return;
            suppressNextClick = false;
            event.preventDefault();
            event.stopPropagation();
        }, true);
    }

    async deleteSubtaskBySwipe(row, thought, subId) {
        const previousSubItems = Array.isArray(thought.subItems) ? thought.subItems.map(item => ({ ...item })) : [];
        const edit = applyLocalSubItemTextEdit(thought, subId, '');
        if (edit.action !== 'delete') {
            resetSubtaskSwipe(row);
            return;
        }
        row.classList.add('swipe-deleting');
        await new Promise(resolve => setTimeout(resolve, 180));
        row.remove();
        this.refreshThoughtSubtaskView(thought);
        try {
            this.beginThoughtSync();
            await this.mutateThought(thought, () => this.apiClient.deleteSubitem(thought.id, subId, thought.version), { rebase: false });
            this.reorderTimelineInPlace();
            if (typeof window !== 'undefined' && typeof window.undoSnackbar?.show === 'function') {
                window.undoSnackbar.show({
                    message: '已删除子任务',
                    undoLabel: '撤销',
                    onUndo: async () => {
                        thought.subItems = previousSubItems;
                        thought.updatedAt = Date.now();
                        this.patchRenderedThought(thought.id);
                        this.beginThoughtSync();
                        await this.mutateThought(thought, () => this.apiClient.overwrite(thought.id, thought), { rebase: false });
                        this.patchRenderedThought(thought.id);
                        this.reorderTimelineInPlace();
                        this.notifyThoughtAction('已恢复子任务');
                    }
                });
            } else {
                this.notifyThoughtAction('已删除子任务');
            }
        } catch (err) {
            console.error('Failed to delete subtask:', err);
            this.enqueueThoughtOverwrite(thought, err);
            this.patchRenderedThought(thought.id);
        }
    }

    _parseLegacyText(text) {
        return parseLegacyText(text);
    }

    linkify(text) {
        return formatThoughtText(text, value => this.escapeHtml(value));
    }

    highlightSearch(htmlString, query) {
        if (!query) return htmlString;
        const template = document.createElement('div');
        template.innerHTML = htmlString;
        
        const walk = (node) => {
            if (node.nodeType === Node.TEXT_NODE) {
                const text = node.nodeValue;
                const lowerText = text.toLowerCase();
                const lowerQuery = query.toLowerCase();
                if (lowerText.includes(lowerQuery)) {
                    const fragment = document.createDocumentFragment();
                    let lastIdx = 0;
                    let idx = lowerText.indexOf(lowerQuery);
                    while (idx !== -1) {
                        if (idx > lastIdx) {
                            fragment.appendChild(document.createTextNode(text.substring(lastIdx, idx)));
                        }
                        const mark = document.createElement('mark');
                        mark.className = 'thought-highlight';
                        mark.textContent = text.substring(idx, idx + query.length);
                        fragment.appendChild(mark);
                        
                        lastIdx = idx + query.length;
                        idx = lowerText.indexOf(lowerQuery, lastIdx);
                    }
                    if (lastIdx < text.length) {
                        fragment.appendChild(document.createTextNode(text.substring(lastIdx)));
                    }
                    node.parentNode.replaceChild(fragment, node);
                }
            } else if (node.nodeType === Node.ELEMENT_NODE && node.tagName !== 'MARK') {
                const children = Array.from(node.childNodes);
                for (const child of children) {
                    walk(child);
                }
            }
        };
        
        Array.from(template.childNodes).forEach(walk);
        return template.innerHTML;
    }

    escapeHtml(text) {
        return escapeThoughtHtml(text);
    }

}
