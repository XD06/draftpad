import { createInstantDraft, dayWindowKeys, localDayKey, InstantDraftsStore } from './today-drafts-store.js';
import { escapeInstantDraftHtml, formatInstantDraftTime, renderArchivedDraftItems, renderInstantDraftItem, renderInstantDrafts } from './today-drafts-renderer.js';
import { isInstantDraftPagerEdge } from './today-drafts-swipe.js';
import { INSTANT_DRAFT_LINE_UNIT, findInstantDraftPageByRow, flattenInstantDraftPages, paginateInstantDraftRows } from './today-drafts-paging.js';
import InstantDraftsApiClient from './today-drafts-api-client.js';
import InstantDraftsOutbox from './today-drafts-outbox.js';
import { InstantDraftActionMenu } from './today-draft-action-menu.js';
import { animateIn, animateOut, batchDelay } from '../list-delete-motion.js';

const DAY_LABELS = ['2d ago', 'yest', 'today'];
const DAY_TAB_KEYS = ['2d', 'yest', 'today'];
const DAY_TAB_TEXT = { '2d': '前天', yest: '昨天', today: '今天' };
// 行程达纸宽 25% 判落页（older 折痕左缘→右缘、newer 反向）
const FLIP_COMMIT_RATIO = 0.25;
const FLIP_RELEASE_MS = 340;
// 快速轻扫手势（未过 25% 但末段速度足够快且距离达标）同样落页。
const FLIP_FLICK_MIN_DISTANCE = 28;
const FLIP_FLICK_VELOCITY = 0.45;
const FLIP_FLICK_WINDOW_MS = 90;
const FLIP_FLICK_STALE_MS = 70;
// 长按唤出操作菜单：按住不动 DRAFT_LONG_PRESS_MS 后开菜单；任一方向移动超过
// DRAFT_LONG_PRESS_TOLERANCE 像素即取消，把这次按压让回翻页 / 纵向滚动。
const DRAFT_LONG_PRESS_MS = 480;
const DRAFT_PRESS_PENDING_MS = 110;
const DRAFT_LONG_PRESS_TOLERANCE = 10;
// 卷起窄条的最大宽度（占纸宽比例）：起手与落页时收拢为 0，中段最宽
const FLIP_CURL_RATIO = 0.22;
// 折痕两侧羽化落影的宽度（占纸宽比例，上限 56px）
const FLIP_FEATHER_RATIO = 0.07;
// 长页的纸背只保留纸面，不再复制整棵草稿 DOM，避免移动端翻页时同时栅格化
// 三份长内容。
const FLIP_LITE_CARD_HTML_LIMIT = 9000;
const ITEM_LINE_CACHE_MAX = 400;
const ARCHIVE_CACHE_KEY = 'dumbpad_today_drafts_archive_cache_v1';

function prefersReducedMotion() {
    return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
}

function formatDayDate(dayKey) {
    const [, month, day] = String(dayKey).split('-');
    return `${Number(month)}/${Number(day)}`;
}

function draftVisualEqual(left, right) {
    if (left === right) return true;
    if (!left || !right) return false;
    return String(left.id || '') === String(right.id || '')
        && String(left.text || '') === String(right.text || '')
        && (left.completed === true) === (right.completed === true)
        && String(left.day || '') === String(right.day || '')
        && formatInstantDraftTime(left.createdAt ?? left.updatedAt) === formatInstantDraftTime(right.createdAt ?? right.updatedAt);
}

function draftRecordEqual(left, right) {
    return draftVisualEqual(left, right)
        && Number(left.version) === Number(right.version)
        && Number(left.createdAt) === Number(right.createdAt)
        && Number(left.updatedAt) === Number(right.updatedAt);
}

function draftListsEqual(left, right, eqFn = draftRecordEqual) {
    if (left === right) return true;
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
        if (!eqFn(left[index], right[index])) return false;
    }
    return true;
}

function readArchiveSessionCache() {
    try {
        const raw = globalThis.sessionStorage?.getItem(ARCHIVE_CACHE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || !Array.isArray(parsed.items) || parsed.items.length === 0) return null;
        return parsed.items;
    } catch {
        return null;
    }
}

function writeArchiveSessionCache(items) {
    if (!Array.isArray(items)) return;
    try {
        globalThis.sessionStorage?.setItem(ARCHIVE_CACHE_KEY, JSON.stringify({
            savedAt: Date.now(),
            items
        }));
    } catch {
        // Session storage may be unavailable in private mode.
    }
}

function archiveSnapshotKey(items) {
    if (!Array.isArray(items)) return '';
    return items
        .map(item => `${item?.id || ''}:${item?.updatedAt || ''}:${item?.completed === true ? 1 : 0}:${item?.text || ''}`)
        .join('\n');
}

function computeFlipReleaseVelocity(samples, now) {
    if (!Array.isArray(samples) || samples.length < 2) return 0;
    const latest = samples[samples.length - 1];
    if (now - latest.t > FLIP_FLICK_STALE_MS) return 0;
    const windowStart = now - FLIP_FLICK_WINDOW_MS;
    let anchor = samples[0];
    for (let index = samples.length - 2; index >= 0; index -= 1) {
        anchor = samples[index];
        if (samples[index].t <= windowStart) break;
    }
    const dt = latest.t - anchor.t;
    if (dt < 8) return 0;
    return (latest.x - anchor.x) / dt;
}

export class InstantDraftsManager {
    constructor({
        store = new InstantDraftsStore(),
        apiClient = new InstantDraftsApiClient(),
        outbox = new InstantDraftsOutbox(),
        onMoveToThought = async () => false,
        onMoveToArticle = async () => false,
        confirmationManager = null,
        undoSnackbar = null,
        adjustTrashCount = null,
        restoreTrashItemSilently = null,
        toaster = null,
        syncRetryBaseMs = 3000,
        syncRetryMaxMs = 60000
    } = {}) {
        this.store = store;
        this.apiClient = apiClient;
        this.outbox = outbox;
        this.onMoveToThought = onMoveToThought;
        this.onMoveToArticle = onMoveToArticle;
        this.confirmationManager = confirmationManager;
        this.undoSnackbar = undoSnackbar;
        this.adjustTrashCount = adjustTrashCount;
        this.restoreTrashItemSilently = restoreTrashItemSilently;
        this.toaster = toaster;
        this.exitingDrafts = new Map();
        this._restoringDraftIds = new Set();
        this._lastDeleteTrashIds = new Map();
        this.view = document.getElementById('today-drafts-view');
        this.writingArea = document.getElementById('today-drafts-writing-area');
        this.list = document.getElementById('today-drafts-list');
        this.input = document.getElementById('today-drafts-input');
        this.form = document.getElementById('today-drafts-form');
        this.toggleButton = document.getElementById('toggle-today-drafts');
        this.pager = document.getElementById('today-drafts-pager');
        this.base = document.getElementById('today-drafts-base');
        this.flipStatic = document.getElementById('today-drafts-flip-static');
        this.flipFlap = document.getElementById('today-drafts-flip-flap');
        this.flipCurl = document.getElementById('today-drafts-flip-curl');
        this.flipShadow = document.getElementById('today-drafts-flip-shadow');
        this.flipCrease = document.getElementById('today-drafts-flip-crease');
        this.eyebrow = document.getElementById('today-drafts-eyebrow');
        this.dayPillsRoot = document.getElementById('today-drafts-day-pills');
        this.archiveBtn = document.getElementById('today-drafts-archive-btn');
        this.archiveModal = document.getElementById('today-drafts-archive-modal');
        this.archiveSearch = document.getElementById('today-drafts-archive-search');
        this.archiveCount = document.getElementById('today-drafts-archive-count');
        this.archiveList = document.getElementById('today-drafts-archive-list');
        this.archiveItems = [];
        this.archiveLoaded = false;
        this.archiveLoading = false;
        this.archiveError = '';
        this.items = this.store.load().items;
        // 翻页的当前视图日；历史日只读（长按菜单里的「加入今日」可复制回今天），只有今天可以编辑。
        this.viewDay = localDayKey();
        // 一天的内容超过一张纸时按页纵向切开，viewPageIndex 是当天内的页码（0 起）。
        // pageList / pagesByDay 每次 render 都在真实布局里量出来。
        this.viewPageIndex = 0;
        this.pageList = [];
        this.pagesByDay = {};
        this._cachedLineCounts = null;
        this._cachedLineWidth = 0;
        this._cachedPageModelKey = null;
        this._lastPaintedModelKey = null;
        this._itemLineCache = new Map();
        this._enteringDraftId = null;
        this._lastCountText = null;
        this._suppressCountAnimation = false;
        this._tabSwitchAnim = null;
        this._eyebrowAnim = null;
        this._archiveExitAnim = null;
        this._archivePanelExitAnim = null;
        this._archiveClosing = false;
        this._archiveNeedsRerender = true;
        this.activeFlipCurrent = null;
        this.resizeRenderQueued = false;
        this.pagerInteraction = null;
        this.flipAnim = null;
        this.flipFrameRaf = null;
        this.pendingFlipFrame = null;
        this.movingDraftIds = new Set();
        // 长按行唤出的操作菜单（横向图标条），portaled 到 body，靠行的 rect 定位。
        this.menu = new InstantDraftActionMenu();
        this.menuRow = null;
        // 进行中的长按候选：{ row, id, pointerId, startX, startY, timer }。
        this.draftPress = null;
        this.isActive = false;
        this.dayTimer = null;
        this.syncTimer = null;
        this.syncInFlight = false;
        this.syncQueued = false;
        // 离线/服务器不可达时失败同步轮次的指数退避（基值与上限可注入，测试用）。
        this.syncRetryBaseMs = syncRetryBaseMs;
        this.syncRetryMaxMs = syncRetryMaxMs;
        this.syncBackoffMs = syncRetryBaseMs;
        this.isComposingDraft = false;
        this.isRendering = false;
        this.pendingRender = false;
        this.copyFeedbackTimer = null;
        // 长按成立后抑制紧随其后的 click（桌面鼠标抬起仍会补一个原生 click），
        // 避免顺势把该行切成行内编辑。由捕获阶段的 click 监听消费，另留安全兜底时限。
        this.suppressDraftClick = false;
        this.suppressDraftClickTimer = null;
        // 菜单锚定的草稿 id：整页重铺后按它把浮层重新锚到同一行上。
        this.menuAnchorId = null;
        this.flipFrameBudget = 0;
        this.flipSlowFrames = 0;
        this._waitingStylesheetLoad = false;
        this._retriedStylesheetHref = '';
        this.ensureStylesheetReady();
        this.bindEvents();
        window.addEventListener('instant_drafts_update', event => this.handleSocketUpdate(event.detail || {}));
        // 移动端切后台/来电/切应用时浏览器可以吞掉 pointerup：翻页图层会卡在
        // 半开状态（is-flipping 的 user-select 与图层栈还挂着），回到前台就
        // 表现为「页面卡死」。可见性丢失与窗口失焦时无条件清场，代价为零——
        // 正常路径下这些时刻不会有进行中的手势。
        const abortFlipSession = () => {
            this.cancelDraftLongPress();
            this.menu.close();
            if (!this.pagerInteraction && !this.flipAnim && !this.flipFrameRaf && !this.activeFlipCurrent) return;
            if (this.flipAnim && this.activeFlipCurrent?.ready && this.activeFlipCurrent?.targetPage) {
                this.viewDay = this.activeFlipCurrent.targetPage.day;
                this.viewPageIndex = this.activeFlipCurrent.targetPage.index;
            }
            this.pagerInteraction = null;
            this.pendingRender = false;
            this.hideFlipLayers();
            this.pager?.style.setProperty('transform', '');
            this.pager?.style.setProperty('transition', '');
            if (this.isActive) this.render();
        };
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) abortFlipSession();
        });
        window.addEventListener('blur', abortFlipSession);
        // 长按候选的兜底取消：指针在任何地方抬起或被系统取消都要收掉计时器，
        // 否则一次中途离开纸面的按压会在纸外凭空弹出菜单。
        document.addEventListener('pointerup', () => this.cancelDraftLongPress(), true);
        document.addEventListener('pointercancel', () => this.cancelDraftLongPress(), true);
        // On (re)connect, flush anything queued while offline AND pull the
        // retention window from the server: updates pushed by other devices
        // while this client was disconnected never arrived, so without a
        // refetch the local list stays stale until the user re-enters the tab.
        window.addEventListener('ws_connected', () => {
            this.retryOutbox();
            if (!this.isActive) return;
            if (this._isRefreshingWindowDrafts) return;
            if (this._lastRemoteRefreshAt && (Date.now() - this._lastRemoteRefreshAt) < 2500) return;
            this.refreshWindowDrafts();
        });
        // 分页预算来自真实纸高与真实换行，视口一变两者都会变：转屏 / 分屏 /
        // 桌面拖窗口都要重算，否则页里会留着上一尺寸的排版。拖边缘会连发几十个
        // resize，一帧只重排一次。
        window.addEventListener('resize', () => {
            if (!this.isActive || this.resizeRenderQueued) return;
            this.resizeRenderQueued = true;
            this.invalidateLineMeasurements();
            requestAnimationFrame(() => {
                this.resizeRenderQueued = false;
                this.render();
            });
        });
        if (typeof document !== 'undefined' && document.fonts?.ready?.then) {
            document.fonts.ready.then(() => {
                this._itemLineCache.clear();
                this.invalidateLineMeasurements();
                if (this.isActive && !this.pagerInteraction && !this.flipAnim && !this.flipFrameRaf && !this.hasActiveDraftInput()) {
                    this.render();
                }
            }).catch(() => {});
        }
        this.render();
    }

    bindEvents() {
        // 页眉的「N/M」是翻页入口：草稿铺满整页时，纸边热区之外还需要一个看得见、
        // 点得中的落点，方向与左滑一致（翻向更新的一页）。
        this.eyebrow?.addEventListener('click', () => this.flipToAdjacentPage());
        this.dayPillsRoot?.addEventListener('click', event => {
            const button = event.target.closest('[data-today-day-tab]');
            if (button) this.switchToDayTab(button.dataset.todayDayTab);
        });
        this.archiveBtn?.addEventListener('click', () => {
            if (this.archiveModal && !this.archiveModal.hidden && !this._archiveClosing) {
                this.closeArchiveModal();
                return;
            }
            void this.openArchiveModal();
        });
        this.archiveModal?.addEventListener('click', event => this.handleArchiveModalClick(event));
        this.archiveSearch?.addEventListener('input', () => this.renderArchiveList());
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape' && this.archiveModal && !this.archiveModal.hidden) {
                event.preventDefault();
                this.closeArchiveModal();
            }
        });
        // 新增草稿输入框是 textarea：随内容自动增高，输入时实时软换行。
        const autoResizeInput = () => {
            if (!this.input) return;
            this.input.style.height = 'auto';
            this.input.style.height = `${Math.max(44, this.input.scrollHeight)}px`;
            this.form?.classList.toggle('has-value', Boolean(this.input.value.trim()));
            // 分页预算按折叠高度预留，输入行自己长高时靠这一页纵向滚动兜底。
            this.syncPageOverflow();
        };
        this.input?.addEventListener('input', autoResizeInput);
        this.input?.addEventListener('keydown', event => {
            // Enter 提交；Shift+Enter 留给软换行；中文输入法确认回车不提交。
            if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
            event.preventDefault();
            // requestSubmit 走 form submit 单一路径；只有缺该 API 的旧浏览器才直接 add。
            if (this.form?.requestSubmit) {
                this.form.requestSubmit();
                return;
            }
            this.add(this.input.value);
        });
        this.form?.addEventListener('submit', event => {
            event.preventDefault();
            const value = this.input?.value || '';
            if (!value.trim()) {
                this.input?.focus();
                return;
            }
            const created = this.add(value);
            if (created) this.toaster?.show('已保存草稿', 'success', false, 1400);
        });
        this.list?.addEventListener('click', event => {
            if (event.target.closest('[data-today-draft-link]')) return;
            // 复制与「···」按钮不顺势进入编辑。
            if (event.target.closest('[data-today-draft-copy], [data-today-draft-more]')) return;
            const display = event.target.closest('[data-today-draft-text-display]');
            const row = display?.closest('[data-today-draft-id]');
            if (row) this.beginEditingDraft(row);
        });
        // 桌面端悬停「···」按钮：点一次开行操作菜单，再点同一行「···」收起。
        this.list?.addEventListener('click', event => {
            const button = event.target.closest('[data-today-draft-more]');
            if (!button) return;
            const row = button.closest('[data-today-draft-id]');
            const id = row?.dataset.todayDraftId;
            if (!row || !id) return;
            event.preventDefault();
            event.stopPropagation();
            if (this.menu.isOpen && this.menuAnchorId === id) {
                this.menu.close();
                return;
            }
            this.openDraftMenu({ row, id, fromLongPress: false });
        });
        // 行尾复制按钮：点击把草稿全文写进剪贴板（历史只读行同样可用）。
        this.list?.addEventListener('click', event => {
            const button = event.target.closest('[data-today-draft-copy]');
            if (!button) return;
            const row = button.closest('[data-today-draft-id]');
            const item = row ? this.items.find(candidate => candidate.id === row.dataset.todayDraftId) : null;
            if (!item) return;
            event.preventDefault();
            event.stopPropagation();
            void this.copyDraftText(item.text, row);
        });
        // 桌面端右键（含键盘 ContextMenu 键 / Shift+F10）唤出与长按同一套操作菜单：
        // 长按是触摸端入口、右键是桌面端入口，两条路径都落到 openDraftMenu。
        this.list?.addEventListener('contextmenu', event => {
            if (event.target.closest('input, textarea, a, [data-today-draft-copy], [data-today-draft-more], [data-today-draft-check]')) return;
            const row = event.target.closest('[data-today-draft-id]');
            if (!row) return;
            event.preventDefault();
            this.openDraftMenu({ row, id: row.dataset.todayDraftId, fromLongPress: false });
        });
        this.list?.addEventListener('change', event => {
            const row = event.target.closest('[data-today-draft-id]');
            if (!row || !event.target.matches('[data-today-draft-complete]')) return;
            this.update(row.dataset.todayDraftId, { completed: event.target.checked });
        });
        this.list?.addEventListener('input', event => {
            const row = event.target.closest('[data-today-draft-id]');
            if (!row || !event.target.matches('[data-today-draft-text]')) return;
            event.target.style.height = 'auto';
            event.target.style.height = `${Math.max(44, event.target.scrollHeight)}px`;
            this.update(row.dataset.todayDraftId, { text: event.target.value }, { render: false });
            row.classList.toggle('is-empty', !event.target.value.trim());
            // 编辑中的行会实时长高，超出纸面的部分必须能滚，否则用户看不见自己在打什么。
            this.syncPageOverflow();
        });
        this.list?.addEventListener('compositionstart', event => {
            if (event.target.matches('[data-today-draft-text]')) this.isComposingDraft = true;
        });
        this.list?.addEventListener('compositionend', event => {
            if (!event.target.matches('[data-today-draft-text]')) return;
            this.isComposingDraft = false;
        });
        this.list?.addEventListener('keydown', event => {
            if (event.target.closest('[data-today-draft-link]')) return;
            const display = event.target.closest('[data-today-draft-text-display]');
            if (display && (event.key === 'Enter' || event.key === ' ')) {
                event.preventDefault();
                this.beginEditingDraft(display.closest('[data-today-draft-id]'));
                return;
            }
            const input = event.target.closest('[data-today-draft-text]');
            if (input && event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                const initialText = input.dataset.initialText ?? '';
                const row = input.closest('[data-today-draft-id]');
                if (row) {
                    this.update(row.dataset.todayDraftId, { text: initialText }, { render: false });
                }
                input.value = initialText;
                input.dataset.revertedByEscape = 'true';
                input.blur();
                return;
            }
            if (event.key !== 'Enter') return;
            // Shift+Enter 在编辑器里软换行；中文输入法确认回车不拆行。
            if (event.shiftKey || event.isComposing || this.isComposingDraft) return;
            if (!input) return;
            event.preventDefault();
            if (!input.value.trim()) return;
            this.addAfter(input.closest('[data-today-draft-id]')?.dataset.todayDraftId);
        });
        this.list?.addEventListener('focusout', event => {
            if (this.isRendering) return;
            const input = event.target.closest('[data-today-draft-text]');
            if (!input) return;
            const row = input.closest('[data-today-draft-id]');
            if (!row) return;
            // 失焦后的清场（删空草稿 / 编辑态还原成展示态）必须让出当前任务：
            // focusout 由 mousedown 触发，此时指针序列还在半途，同步重绘会换掉
            // mouseup 落点下的元素，click 直接丢失——表现为复选框点不上、
            // 链接点不动。先让 click 完成，再在独立任务里收尾。
            const draftId = row.dataset.todayDraftId;
            const value = input.value;
            const initialText = input.dataset.initialText ?? value;
            const revertedByEscape = input.dataset.revertedByEscape === 'true';
            setTimeout(() => {
                if (this.isRendering) return;
                if (revertedByEscape) {
                    if (!initialText.trim()) {
                        this.remove(draftId);
                        return;
                    }
                    this.render({ force: true });
                    return;
                }
                if (!value.trim()) {
                    if (initialText.trim()) {
                        this.update(draftId, { text: initialText }, { render: false });
                        void this.confirmRemoveDraft(draftId);
                        return;
                    }
                    this.remove(draftId);
                    return;
                }
                this.render({ force: true });
                if (value !== initialText) this.toaster?.show('已保存修改', 'success', false, 1400);
            }, 0);
        });
        this.bindPagerFlipActions();
    }

pagerBox() {
        const rect = this.pager?.getBoundingClientRect();
        return {
            left: rect?.left || 0,
            top: rect?.top || 0,
            width: this.pager?.clientWidth || 1,
            height: this.pager?.clientHeight || 1
        };
    }

    // 整页仿真翻页：右滑（deltaX > 0）掀页看更早历史，左滑（deltaX < 0）
    // 拉回更新日期（阅读类 App 方向语义）。动页由两份拷贝渲染：flip-static
    // 露出已落定部分，flip-flap 镜像出纸背，flip-fx 三件套负责折痕亮线与
    // 两侧羽化落影。拖拽逐帧跟手，松手 rAF 补间落页或回弹。
    bindPagerFlipActions() {
        let suppressNextClick = false;

        const setReady = (current, ready) => {
            const wasReady = current.ready;
            current.ready = ready;
            if (ready && !wasReady) navigator.vibrate?.(8);
        };

        this.view?.addEventListener('pointerdown', event => {
            if (!event.isPrimary) return;
            // 上一页的落页/回弹补间还没收尾时，新手势直接接管并提交已决定的落页再清场复原
            if (this.flipAnim) {
                this.settleActiveFlip();
            }
            if (this.pagerInteraction) return;
            // 页眉的「N/M」是点按入口，不参与拖拽：手势一旦认领就会 setPointerCapture，
            // 浏览器会把随后的 click 改派到捕获元素上，按钮自己的点击就丢了（真机实测）。
            // 复选框的视觉方块是 label 里的 span，不在这份名单里，但它落在纸边翻页
            // 热区内——同样不认领，否则普通点按也会被捕获改派，勾选永远点不上。
            if (event.target.closest('input, textarea, button, a, .today-draft-check, [contenteditable]')) return;
            // 行操作已从横滑改为长按（见 startDraftLongPress）：按住不动唤出图标菜单，
            // 横向拖动一概归翻页，两者不再争抢同一个手势。
            const rowUnderPointer = event.target.closest('[data-today-draft-id]');
            if (rowUnderPointer) this.startDraftLongPress(event, rowUnderPointer);
            // 从草稿两侧边缘区域起笔才认领翻页；中间正文区不认领，保住原生点击
            // （点正文进编辑）——长按候选不依赖认领，上面已经起好了计时器。
            if (rowUnderPointer && !isInstantDraftPagerEdge({
                clientX: event.clientX,
                rect: rowUnderPointer.getBoundingClientRect()
            })) return;
            const now = Date.now();
            this.pagerInteraction = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                deltaX: 0,
                dir: null,
                progress: 0,
                isDragging: false,
                ready: false,
                invalid: false,
                releaseVelocity: 0,
                samples: [{ x: event.clientX, t: now }],
                box: this.pagerBox()
            };
            // 认领即捕获：捕获让整条指针流（含 up/cancel）稳定落到 view 上，
            // Chrome 的原生手势（文字选择等）无法中途 pointercancel 抢走指针。
            // 代价是 click 被改派到 view，所以上面必须排除一切需要原生点击语义的
            // 元素（输入框/按钮/链接/复选框）；被认领的普通点按不再触发原生失焦，
            // 行编辑器要在这里手动 blur（点空白纸面收起编辑态、清掉空草稿的路径）。
            try {
                this.view?.setPointerCapture?.(event.pointerId);
            } catch {
                // Pointer capture is an enhancement.
            }
            if (document.activeElement?.matches?.('[data-today-draft-text]')) document.activeElement.blur();
        });

        this.view?.addEventListener('pointermove', event => {
            // 长按候选：任一方向移动超过容差就取消，把这次按压让回翻页 / 纵向滚动。
            if (this.draftPress && event.pointerId === this.draftPress.pointerId
                && (Math.abs(event.clientX - this.draftPress.startX) > DRAFT_LONG_PRESS_TOLERANCE
                    || Math.abs(event.clientY - this.draftPress.startY) > DRAFT_LONG_PRESS_TOLERANCE)) {
                this.cancelDraftLongPress();
            }
            const current = this.pagerInteraction;
            if (!current || event.pointerId !== current.pointerId) return;
            const now = Date.now();
            current.samples.push({ x: event.clientX, t: now });
            if (current.samples.length > 4) current.samples.shift();
            current.deltaX = event.clientX - current.startX;
            const deltaY = event.clientY - current.startY;
            if (!current.isDragging && !current.invalid && Math.abs(current.deltaX) > 14 && Math.abs(current.deltaX) > Math.abs(deltaY) * 1.3) {
                current.dir = current.deltaX > 0 ? 'older' : 'newer';
                event.preventDefault();
                window.getSelection?.()?.removeAllRanges();
                this.beginFlip(current);
                if (current.invalid) return;
                current.isDragging = true;
                if (document.activeElement?.matches?.('[data-today-draft-text]')) document.activeElement.blur();
            }
            if (!current.isDragging) {
                if (current.invalid && !prefersReducedMotion()) {
                    // 边界橡皮筋：渐近阻尼推开，越界越远阻力越大，松手弹回
                    const absX = Math.abs(current.deltaX);
                    const overDrag = Math.sign(current.deltaX) * ((22 * absX) / (absX + 180));
                    if (this.pager) this.pager.style.transform = `translate3d(${overDrag.toFixed(1)}px, 0, 0)`;
                }
                return;
            }

            event.preventDefault();
            const box = current.box;
            // 行程驱动：older 折痕从左缘扫向右缘，newer 反向
            current.progress = Math.min(1, Math.abs(current.deltaX) / box.width);
            setReady(current, current.progress >= FLIP_COMMIT_RATIO);
            this.scheduleFlipFrame(current);
        });

        const finishFlipGesture = event => {
            if (this.draftPress && event.pointerId === this.draftPress.pointerId) this.cancelDraftLongPress();
            const current = this.pagerInteraction;
            if (!current || event.pointerId !== current.pointerId) return;
            this.pagerInteraction = null;
            try {
                if (this.view?.hasPointerCapture?.(event.pointerId)) this.view.releasePointerCapture(event.pointerId);
            } catch {
                // A cancelled pointer can release capture before its cleanup event.
            }
            if (!current.isDragging) {
                // 未成形的拖拽（含边界橡皮筋）弹回原位
                if (this.pager) {
                    this.pager.style.transition = 'transform 200ms cubic-bezier(0.25, 1, 0.5, 1)';
                    this.pager.style.transform = '';
                    setTimeout(() => {
                        if (!this.pagerInteraction) this.pager.style.transition = '';
                    }, 220);
                }
                // 手势期间被记账的异步刷新在这里补上（finishFlip 走 animate 后自带 render）。
                if (this.pendingRender && !this.isComposingDraft && !this.hasActiveDraftInput()) this.render();
                return;
            }
            suppressNextClick = true;
            setTimeout(() => {
                suppressNextClick = false;
            }, 0);
            const now = Date.now();
            const velocity = computeFlipReleaseVelocity(current.samples, now);
            const dirSign = current.dir === 'older' ? 1 : -1;
            const directedVelocity = velocity * dirSign;
            current.releaseVelocity = Math.max(0, directedVelocity);
            if (!current.ready && Math.abs(current.deltaX) >= FLIP_FLICK_MIN_DISTANCE && directedVelocity >= FLIP_FLICK_VELOCITY) {
                setReady(current, true);
            }
            this.animateFlipRelease(current);
        };

        this.view?.addEventListener('pointerup', finishFlipGesture);
        this.view?.addEventListener('pointercancel', event => {
            if (this.draftPress && event.pointerId === this.draftPress.pointerId) this.cancelDraftLongPress();
            const current = this.pagerInteraction;
            if (!current || event.pointerId !== current.pointerId) return;
            this.pagerInteraction = null;
            if (current.isDragging) {
                this.animateFlipRelease(current);
            } else {
                if (this.pager) this.pager.style.transform = '';
                this.hideFlipLayers();
                if (this.pendingRender && !this.isComposingDraft && !this.hasActiveDraftInput()) this.render();
            }
        });
        this.view?.addEventListener('click', event => {
            if (!suppressNextClick && !this.suppressDraftClick) return;
            suppressNextClick = false;
            this.clearDraftClickSuppression();
            event.preventDefault();
            event.stopPropagation();
        }, true);
    }

    // 抑制/解除长按后补发的 click。**不能**用 setTimeout(0) 立刻解除：桌面鼠标
    // 的 click 在 pointerup 之后的独立任务里才到，0ms 定时器会赶在它前面把标志清掉，
    // 于是长按抬手的 click 照样把该行切成编辑态（真机复现）。
    suppressTrailingDraftClick() {
        this.suppressDraftClick = true;
        clearTimeout(this.suppressDraftClickTimer);
        // 兜底：若那个 click 一直没来（例如指针被系统取消），别把用户之后的正常点击也吞掉。
        this.suppressDraftClickTimer = setTimeout(() => this.clearDraftClickSuppression(), 800);
    }

    clearDraftClickSuppression() {
        this.suppressDraftClick = false;
        clearTimeout(this.suppressDraftClickTimer);
        this.suppressDraftClickTimer = null;
    }

    // ---- 长按行的操作菜单 --------------------------------------------------

    // 长按候选：按下即起计时器。是否认领指针不影响它（未认领时事件照常冒泡到
    // view），但被认领的按压后续事件会改派到 view——所以取消动作同时挂在
    // view 的 move/up/cancel 与 document 的兜底监听上。
    startDraftLongPress(event, row) {
        this.cancelDraftLongPress();
        const press = {
            row,
            id: row.dataset.todayDraftId,
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            pendingTimer: null,
            timer: null
        };
        press.pendingTimer = setTimeout(() => {
            if (this.draftPress !== press) return;
            row.classList.add('is-press-pending');
        }, DRAFT_PRESS_PENDING_MS);
        press.timer = setTimeout(() => {
            if (this.draftPress !== press) return;
            this.draftPress = null;
            this.openDraftMenu({ ...press, fromLongPress: true });
        }, DRAFT_LONG_PRESS_MS);
        this.draftPress = press;
    }

    cancelDraftLongPress() {
        if (!this.draftPress) return;
        clearTimeout(this.draftPress.timer);
        clearTimeout(this.draftPress.pendingTimer);
        this.draftPress.row?.classList.remove('is-press-pending');
        this.draftPress = null;
    }

    // 长按成立：收掉这次按压的尾巴（抑制随后的 click，别顺势进编辑），把还没成形的
    // 翻页手势让给菜单，然后浮出图标条。动作集合按当前日是「今天」还是历史只读分叉。
    openDraftMenu(press) {
        clearTimeout(press.pendingTimer);
        press.row?.classList.remove('is-press-pending');
        const item = this.items.find(candidate => candidate.id === press.id);
        if (!item) return;
        if (this.pagerInteraction && !this.pagerInteraction.isDragging) {
            const pointerId = this.pagerInteraction.pointerId;
            this.pagerInteraction = null;
            try {
                if (this.view?.hasPointerCapture?.(pointerId)) this.view.releasePointerCapture(pointerId);
            } catch {
                // A cancelled pointer can release capture before its cleanup event.
            }
        }
        navigator.vibrate?.(8);
        const isHistory = (item.day || localDayKey()) !== localDayKey();
        this.menuAnchorId = press.id;
        // 先开菜单再挂高亮/抑制：open() 内部会先 close() 上一个菜单，而 close 会
        // 触发 onClose 清场——若反过来，刚挂上的高亮与 click 抑制都会被自己清掉。
        this.menu.open({
            anchorEl: press.row,
            actionIds: isHistory
                ? ['today', 'copy', 'thought', 'article']
                : ['copy', 'thought', 'article', 'plan', 'delete'],
            onSelect: actionId => this.handleDraftMenuAction(actionId, item, press.row),
            onClose: () => {
                this.menuRow?.classList.remove('is-menu-target');
                this.menuRow = null;
                this.menuAnchorId = null;
                this.clearDraftClickSuppression();
            }
        });
        if (press.fromLongPress) this.suppressTrailingDraftClick();
        this.menuRow = press.row;
        press.row.classList.add('is-menu-target');
    }

    handleDraftMenuAction(action, item, row) {
        switch (action) {
            case 'copy':
                return this.copyDraftText(item.text, row);
            case 'today':
                return this.copyDraftToToday(item.id);
            // 转为 Thought / 文章都是**复制**语义：内容进 Thought / 新建文章，
            // 但即时草稿本里的原记录必须保留（用户明确要求，今天页与历史页一致）。
            case 'thought':
                return this.copyDraftToThought(item.id);
            case 'article':
                return this.copyDraftToArticle(item.id);
            case 'plan':
                // 占位：计划功能尚未实现，提示语与全局「反思」占位一致。
                this.toaster?.show('计划功能开发中', 'info', false, 2200);
                return undefined;
            case 'delete':
                return this.confirmRemoveDraft(item.id);
            default:
                return undefined;
        }
    }

    // 「转为 Thought」只复制不删除：原记录留在草稿本里（今天页与历史页同语义）。
    async copyDraftToThought(id) {
        const item = this.items.find(candidate => candidate.id === id);
        if (!item || this.movingDraftIds.has(id)) return false;
        this.movingDraftIds.add(id);
        try {
            const moved = await this.onMoveToThought({ ...item });
            if (moved) {
                this.flashCopiedRow(id);
                this.toaster?.show('已转为 Thought，草稿保留', 'success', false, 2400);
            } else {
                this.toaster?.show('转为 Thought 失败，请稍后重试', 'error', false, 2400);
            }
            return moved;
        } catch (error) {
            console.warn('Failed to copy draft into Thought:', error);
            this.toaster?.show(error?.message || '转为 Thought 失败，请稍后重试', 'error', false, 2400);
            return false;
        } finally {
            this.movingDraftIds.delete(id);
        }
    }

    // 「转为文章」同样只复制不删除：新建的 Notepad 拿到正文，草稿本里的记录保留。
    async copyDraftToArticle(id) {
        const item = this.items.find(candidate => candidate.id === id);
        if (!item || this.movingDraftIds.has(id)) return false;
        this.movingDraftIds.add(id);
        try {
            const moved = await this.onMoveToArticle({ ...item });
            if (moved) {
                this.flashCopiedRow(id);
                this.toaster?.show('已转为文章，草稿保留', 'success', false, 2400);
            } else {
                this.toaster?.show('转为文章失败，请稍后重试', 'error', false, 2400);
            }
            return moved;
        } catch (error) {
            console.warn('Failed to copy draft into an article:', error);
            this.toaster?.show(error?.message || '转为文章失败，请稍后重试', 'error', false, 2400);
            return false;
        } finally {
            this.movingDraftIds.delete(id);
        }
    }

    // 乐观删除 + 可撤销 Snackbar + 模块 C 退出动画（不弹窗拦截，数据与计数即时提交）。
    async confirmRemoveDraft(id) {
        const draft = this.items.find(item => item.id === id);
        if (!draft) return false;
        const snapshot = { ...draft };
        const row = this.list?.querySelector(`[data-today-draft-id="${CSS.escape(id)}"]`) || null;

        // 业务状态、统计与回收站计数立即提交，不等退出动画完成
        this.items = this.items.filter(item => item.id !== id);
        this.persist();
        this._lastDeleteTrashIds.delete(id);
        this.outbox.enqueueDelete(snapshot);
        this.scheduleSync(0);
        this.adjustTrashCount?.(1);

        const today = localDayKey();
        const todayItems = this.items.filter(item => (item.day || today) === today);
        this.writingArea?.classList.toggle('is-empty', todayItems.length === 0);
        this.setHeaderStats(this.viewDay);
        this.syncDayTabs(this.viewDay);

        // Snackbar 在数据提交瞬间弹出，不等动画结束
        if (this.undoSnackbar) {
            const compactLabel = (raw) => {
                const s = String(raw || '').replace(/\s+/g, ' ').trim();
                return s.length > 12 ? `${s.slice(0, 12)}…` : s;
            };
            void this.undoSnackbar.show({
                scope: 'today-drafts',
                item: snapshot,
                formatMessage: (count, latest) => {
                    if (count > 1) return `已删除 ${count} 条草稿`;
                    const snippet = compactLabel(latest?.text);
                    return snippet ? `已删除「${snippet}」` : '已删除草稿';
                },
                onUndo: (snapshots) => this.restoreDeletedDrafts(snapshots)
            });
        } else {
            this.toaster?.show('已删除草稿', 'success', false, 1600);
        }

        // 视图层保留 ghost 节点并播退出动画；finished 后才卸载 ghost
        if (row && typeof row.animate === 'function' && !prefersReducedMotion()) {
            const staggerIndex = this.exitingDrafts.size;
            const ctl = animateOut(row, {
                delay: batchDelay(staggerIndex),
                listContainer: this.list,
                rowSelector: '.today-draft-row'
            });
            this.exitingDrafts.set(id, { item: snapshot, ctl, rowEl: row });
            ctl.finished.then(({ cancelled } = {}) => {
                if (cancelled) return;
                const current = this.exitingDrafts.get(id);
                if (!current || current.ctl !== ctl) return;
                this.exitingDrafts.delete(id);
                if (row.isConnected) row.remove();
                if (this.exitingDrafts.size === 0) {
                    this.render({ force: true });
                } else {
                    this.syncPageOverflow();
                }
            });
        } else {
            this.render({ force: true });
        }
        return true;
    }

    async restoreDeletedDrafts(snapshots = []) {
        const list = (Array.isArray(snapshots) ? snapshots : [snapshots]).filter(Boolean);
        if (list.length === 0) return;

        // 按原始时间排序恢复，保证每条落回原索引且 stagger 从上到下自然展开
        const ordered = [...list].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || String(a.id).localeCompare(String(b.id)));
        this.adjustTrashCount?.(-ordered.length);
        const midExitRestores = [];
        const freshRestores = [];

        for (const snapshot of ordered) {
            this._restoringDraftIds.add(snapshot.id);
            const pending = this.exitingDrafts.get(snapshot.id);
            if (pending) {
                const fromState = pending.ctl?.captureVisualState?.() || null;
                pending.ctl?.cancel?.();
                this.exitingDrafts.delete(snapshot.id);
                midExitRestores.push({ snapshot, rowEl: pending.rowEl, fromState });
            } else {
                freshRestores.push({ snapshot });
            }
            if (!this.items.some(item => item.id === snapshot.id)) {
                this.items.push({ ...snapshot });
            }
        }

        this.items.sort((left, right) => (left.createdAt || 0) - (right.createdAt || 0) || String(left.id).localeCompare(String(right.id)));
        this.persist();

        const today = localDayKey();
        const targetDay = ordered[0]?.day || today;
        const needDaySwitch = this.viewDay !== targetDay && dayWindowKeys().includes(targetDay);
        if (needDaySwitch) {
            this.viewDay = targetDay;
            this.viewPageIndex = 0;
        }

        // 仅当存在已卸载项或需切换日期时更新列表；全为退出中途撤销时保留现存 live DOM 零闪跳
        if (needDaySwitch || (freshRestores.length > 0 && this.exitingDrafts.size === 0 && midExitRestores.length === 0)) {
            this.render({ force: true });
        } else if (freshRestores.length > 0 && this.list) {
            // 混合批次（部分中途取消、部分已卸载）：按排序原位插回已卸载行，不动正在平滑反转的 live DOM
            const dayItems = this.itemsForDay(this.viewDay);
            const readonly = this.viewDay !== today;
            for (const { snapshot } of freshRestores) {
                if ((snapshot.day || today) !== this.viewDay) continue;
                if (this.list.querySelector(`[data-today-draft-id="${CSS.escape(snapshot.id)}"]`)) continue;
                const holder = document.createElement('ol');
                holder.innerHTML = renderInstantDraftItem(snapshot, readonly ? { readonly: true } : {});
                const newRow = holder.firstElementChild;
                if (!newRow) continue;
                const targetIdx = dayItems.findIndex(item => item.id === snapshot.id);
                let beforeNode = null;
                for (let j = targetIdx + 1; j < dayItems.length; j += 1) {
                    const candidate = this.list.querySelector(`[data-today-draft-id="${CSS.escape(dayItems[j].id)}"]`);
                    if (candidate) {
                        beforeNode = candidate;
                        break;
                    }
                }
                this.list.insertBefore(newRow, beforeNode);
            }
            this.setHeaderStats(this.viewDay);
            this.syncDayTabs(this.viewDay);
            this.syncPageOverflow();
        } else {
            const todayItems = this.items.filter(item => (item.day || today) === today);
            this.writingArea?.classList.toggle('is-empty', todayItems.length === 0);
            this.setHeaderStats(this.viewDay);
            this.syncDayTabs(this.viewDay);
            this.syncPageOverflow();
        }

        const midExitMap = new Map(midExitRestores.map(entry => [entry.snapshot.id, entry]));
        ordered.forEach((snapshot, idx) => {
            const mid = midExitMap.get(snapshot.id);
            const rowEl = (mid?.rowEl?.isConnected ? mid.rowEl : null)
                || this.list?.querySelector(`[data-today-draft-id="${CSS.escape(snapshot.id)}"]`);
            if (!rowEl) return;
            animateIn(rowEl, {
                delay: batchDelay(idx),
                fromState: mid?.fromState || null,
                listContainer: this.list,
                rowSelector: '.today-draft-row',
                scrollContainer: this.writingArea
            });
        });

        // 服务端无竞态恢复：若删除尚未发出直接取消队列项；若已在途/已落盘则优先从垃圾桶原样还原（同步清理垃圾桶备份）
        try {
            const needsServerRestore = [];
            for (const snapshot of ordered) {
                const cancelledLocally = typeof this.outbox.cancelPendingDelete === 'function'
                    && this.outbox.cancelPendingDelete(snapshot.id);
                if (!cancelledLocally) {
                    needsServerRestore.push(snapshot);
                }
            }
            if (needsServerRestore.length > 0) {
                if (this.syncPromise) {
                    await this.syncPromise.catch(() => {});
                }
                const fallbackUpserts = [];
                for (const snapshot of needsServerRestore) {
                    const trashId = this._lastDeleteTrashIds.get(snapshot.id);
                    if (trashId && typeof this.restoreTrashItemSilently === 'function') {
                        this._lastDeleteTrashIds.delete(snapshot.id);
                        try {
                            const res = await this.restoreTrashItemSilently(trashId);
                            const restoredDraft = res?.restored?.item;
                            if (restoredDraft?.id) {
                                const idx = this.items.findIndex(item => item.id === snapshot.id);
                                if (idx >= 0) this.items[idx] = restoredDraft;
                                this.persist({ keepMeasurements: true });
                            }
                            continue;
                        } catch (err) {
                            console.warn('Trash restore fallback to upsert for instant draft:', err);
                        }
                    }
                    fallbackUpserts.push(snapshot);
                }
                if (fallbackUpserts.length > 0) {
                    for (const snapshot of fallbackUpserts) {
                        const liveItem = this.items.find(item => item.id === snapshot.id);
                        if (liveItem) {
                            this.outbox.enqueueUpsert({ ...liveItem, version: 0 });
                        }
                    }
                    this.scheduleSync(0);
                }
            }
        } finally {
            setTimeout(() => {
                ordered.forEach(snapshot => this._restoringDraftIds.delete(snapshot.id));
            }, 1500);
        }
    }

    // ---- 分页：一张纸 = 书写区高度 ÷ 44px 纸纹行 ---------------------------

    pageLinesFor(day) {
        const height = this.writingArea?.clientHeight || 0;
        if (!height) return 0;
        // 历史页不渲染输入行，整幅纸都是正文；今天要先扣掉输入行的真实高度
        // （44px 纸纹 + 3px 收边 + 1px 分隔线），否则整幅纸排满时输入行会被挤出纸面。
        const reserved = day === localDayKey() ? (this.form?.offsetHeight || INSTANT_DRAFT_LINE_UNIT) : 0;
        return Math.floor((height - reserved) / INSTANT_DRAFT_LINE_UNIT);
    }

    currentKey() {
        return `${this.viewDay}#${this.viewPageIndex}`;
    }

    currentPage() {
        return this.pageList.find(page => page.key === this.currentKey()) || null;
    }

    pageAt(offset) {
        const position = this.pageList.findIndex(page => page.key === this.currentKey());
        if (position < 0) return null;
        return this.pageList[position + offset] || null;
    }

    pageIndexForDraft(id) {
        const draft = this.items.find(item => item.id === id);
        if (!draft) return null;
        const day = draft.day || localDayKey();
        const rowIndex = this.itemsForDay(day).findIndex(item => item.id === id);
        if (rowIndex < 0) return null;
        const page = findInstantDraftPageByRow(this.pagesByDay[day], rowIndex);
        return page ? page.index : null;
    }

    // 条目落在哪一页就翻到哪一页：同一天内换页只重绘，不重新拉数据。
    goToDraft(id) {
        const pageIndex = this.pageIndexForDraft(id);
        if (pageIndex === null) return false;
        const draft = this.items.find(item => item.id === id);
        const day = draft?.day || localDayKey();
        if (this.viewDay === day && this.viewPageIndex === pageIndex) return false;
        this.viewDay = day;
        this.viewPageIndex = pageIndex;
        this.render({ force: true });
        return true;
    }

    // 点页眉「N/M」翻向更新的一页：借手势同一套 beginFlip / animateFlipRelease，
    // 只是进度由补间从 0 推到 1，落页与记账路径完全共用。手势进行中不插手，补间进行中先落定上一页。
    flipToAdjacentPage() {
        if (this.pagerInteraction) return false;
        if (this.flipAnim || this.activeFlipCurrent) this.settleActiveFlip();
        const page = this.currentPage();
        if (!page || page.pageCount <= 1) return false;
        const target = this.pageAt(1);
        if (!target) {
            // 已经是全序列最后一页：回到当天第 1 页，没有相邻页可掀，直接重排。
            this.viewPageIndex = 0;
            this.render({ force: true });
            return true;
        }
        const current = {
            dir: 'newer',
            progress: 0,
            isDragging: true,
            ready: true,
            invalid: false,
            box: { width: this.pager?.clientWidth || 1 }
        };
        this.beginFlip(current);
        if (current.invalid) {
            this.hideFlipLayers();
            return false;
        }
        this.animateFlipRelease(current);
        return true;
    }

    invalidateLineMeasurements() {
        this._cachedLineCounts = null;
        this._cachedLineWidth = 0;
        this._cachedPageModelKey = null;
    }

    // 每条草稿实际吃掉几条纸纹只能在真实布局里量（换行取决于宽度与标点）。
    // 按宽度 + 只读态 + 文本做行高缓存，只把未命中的行铺进隐藏 sizer 量一次，
    // 增删改单条时无需全量重排；内容与容器宽度未变时直接复用页模型缓存。
    measureLineCounts(groups) {
        if (!this.base || !this.list) return groups.map(items => items.map(() => 1));
        const width = this.list.clientWidth;
        if (!width) return groups.map(items => items.map(() => 1));
        if (this._cachedLineCounts && this._cachedLineWidth === width) {
            return this._cachedLineCounts;
        }
        const today = localDayKey();
        const uncached = [];
        const seenKeys = new Set();
        groups.forEach((items, groupIndex) => {
            const readonly = this.pageDays[groupIndex] !== today;
            items.forEach(item => {
                const key = `${width}|${readonly ? 1 : 0}|${item.text || ''}`;
                if (!this._itemLineCache.has(key) && !seenKeys.has(key)) {
                    seenKeys.add(key);
                    uncached.push({ item, readonly, key });
                }
            });
        });
        if (uncached.length > 0) {
            if (this._itemLineCache.size + uncached.length > ITEM_LINE_CACHE_MAX) {
                this._itemLineCache.clear();
            }
            const sizer = document.createElement('ol');
            sizer.className = 'today-drafts-list today-drafts-sizer';
            sizer.setAttribute('aria-hidden', 'true');
            sizer.style.width = `${width}px`;
            sizer.innerHTML = uncached
                .map(({ item, readonly }) => renderInstantDrafts([item], readonly ? { readonly: true } : {}))
                .join('');
            this.base.appendChild(sizer);
            const heights = [...sizer.children].map(node => node.offsetHeight);
            sizer.remove();
            uncached.forEach(({ key }, index) => {
                const lines = Math.max(1, Math.round(heights[index] / INSTANT_DRAFT_LINE_UNIT) || 1);
                this._itemLineCache.set(key, lines);
            });
        }
        const result = groups.map((items, groupIndex) => {
            const readonly = this.pageDays[groupIndex] !== today;
            return items.map(item => {
                const key = `${width}|${readonly ? 1 : 0}|${item.text || ''}`;
                return this._itemLineCache.get(key) || 1;
            });
        });
        this._cachedLineCounts = result;
        this._cachedLineWidth = width;
        return result;
    }

    measurePageModel() {
        const days = dayWindowKeys();
        this.pageDays = days;
        const width = this.list?.clientWidth || 0;
        const height = this.writingArea?.clientHeight || 0;
        const formHeight = this.form?.offsetHeight || 0;
        const modelKey = `${days.join(',')}#${width}#${height}#${formHeight}`;
        if (this._cachedPageModelKey === modelKey && this.pageList.length > 0) {
            return;
        }
        const groups = days.map(day => this.itemsForDay(day));
        const lineCounts = this.measureLineCounts(groups);
        const pagesByDay = {};
        days.forEach((day, index) => {
            // 量不到纸高或排版宽度（视图还没铺开）时不猜页边界：整日留作一页，
            // 宁可暂时超出纸面由纵向滚动兜底，也不要按假数据把内容打散成几十页。
            const budget = this.pageLinesFor(day);
            pagesByDay[day] = paginateInstantDraftRows(lineCounts[index], budget || Number.POSITIVE_INFINITY);
        });
        this.pagesByDay = pagesByDay;
        this.pageList = flattenInstantDraftPages({ dayKeys: days, pagesByDay });
        this._cachedPageModelKey = modelKey;
    }

    clampView() {
        if (!dayWindowKeys().includes(this.viewDay)) this.viewDay = localDayKey();
        const pages = this.pagesByDay[this.viewDay] || [];
        this.viewPageIndex = Math.min(Math.max(0, this.viewPageIndex || 0), Math.max(0, pages.length - 1));
    }

    // 单条草稿比一页还高（粘贴长文）时不再把内容吞掉，让这一页能纵向滚。
    syncPageOverflow() {
        const area = this.writingArea;
        if (!area || !area.clientHeight) return;
        const content = (this.list?.scrollHeight || 0) + (this.form?.offsetHeight || 0);
        area.classList.toggle('is-overflowing', content > area.clientHeight + 1);
    }

    eyebrowText(page) {
        const label = this.dayLabel(page.day);
        return page.pageCount > 1 ? `${label} · ${page.index + 1}/${page.pageCount}` : label;
    }

    dayLabel(day) {
        const pages = dayWindowKeys();
        return `${DAY_LABELS[pages.indexOf(day)] || ''} · ${formatDayDate(day)}`;
    }

    setEyebrow(page) {
        if (!this.eyebrow || !page) return;
        this.eyebrow.textContent = this.eyebrowText(page);
        const paged = page.pageCount > 1;
        // 一页可翻时它不是按钮，而是纯日期标注：禁用比藏起来稳（藏起来标题行会跳位）。
        this.eyebrow.disabled = !paged;
        this.eyebrow.title = paged
            ? `第 ${page.index + 1}/${page.pageCount} 页 · 点这里${this.pageAt(1) ? '翻到下一页' : '回到第 1 页'}`
            : '';
    }

    // 状态栏统计与 3 天胶囊高亮同步到当前查看的日期。
    setHeaderStats(day) {
        const items = this.itemsForDay(day);
        const completed = items.filter(item => item.completed).length;
        const count = document.getElementById('today-drafts-count');
        const nextText = items.length ? `${completed}/${items.length} 已完成` : '用完即走';
        if (count) {
            const prevText = this._lastCountText;
            const changed = prevText !== null && prevText !== nextText;
            if (count.textContent !== nextText) count.textContent = nextText;
            this._lastCountText = nextText;
            if (changed && !this._suppressCountAnimation && !this.pagerInteraction && !this.flipAnim
                && typeof count.animate === 'function' && !prefersReducedMotion()) {
                count.animate(
                    [
                        { opacity: 0.55, transform: 'translate3d(0, -2px, 0)' },
                        { opacity: 1, transform: 'translate3d(0, 0, 0)' }
                    ],
                    { duration: 160, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
                );
            }
        }
        const EventCtor = typeof window !== 'undefined' && typeof window.CustomEvent === 'function'
            ? window.CustomEvent
            : null;
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && EventCtor) {
            const keys = dayWindowKeys();
            const dayCounts = {};
            const dayCompleted = {};
            DAY_TAB_KEYS.forEach((tabKey, idx) => {
                const list = keys[idx] ? this.itemsForDay(keys[idx]) : [];
                dayCounts[tabKey] = list.length;
                dayCompleted[tabKey] = list.filter(item => item.completed).length;
            });
            const activeTab = DAY_TAB_KEYS[keys.indexOf(day)] || 'today';
            window.dispatchEvent(new EventCtor('dumbpad:drafts-updated', {
                detail: {
                    activeDayKey: day,
                    activeTab,
                    dayCounts,
                    dayCompleted,
                    activeCount: items.length,
                    activeCompleted: completed
                }
            }));
        }
    }

    syncDayTabs(day, { instant = false } = {}) {
        if (!this.dayPillsRoot) return;
        const activeTab = DAY_TAB_KEYS[dayWindowKeys().indexOf(day)] || 'today';
        let activeBtn = null;
        this.dayPillsRoot.querySelectorAll('[data-today-day-tab]').forEach(btn => {
            const active = btn.dataset.todayDayTab === activeTab;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-pressed', String(active));
            if (active) activeBtn = btn;
        });
        if (!activeBtn) return;
        const width = activeBtn.offsetWidth || 0;
        const left = activeBtn.offsetLeft || 0;
        if (width <= 0) {
            this.dayPillsRoot.classList.remove('has-thumb');
            return;
        }
        let thumb = this.dayPillsRoot.querySelector('.today-day-pill-thumb');
        const isFirstThumb = !thumb || !this.dayPillsRoot.classList.contains('has-thumb');
        if (!thumb) {
            thumb = document.createElement('span');
            thumb.className = 'today-day-pill-thumb';
            thumb.setAttribute('aria-hidden', 'true');
            this.dayPillsRoot.prepend(thumb);
        }
        if (instant || isFirstThumb) {
            this.dayPillsRoot.classList.add('is-thumb-instant');
        }
        thumb.style.setProperty('--pill-x', `${left}px`);
        thumb.style.setProperty('--pill-w', `${width}px`);
        this.dayPillsRoot.classList.add('has-thumb');
        if (instant || isFirstThumb) {
            void thumb.offsetWidth;
            requestAnimationFrame(() => this.dayPillsRoot?.classList.remove('is-thumb-instant'));
        }
    }

    switchToDayTab(tabId) {
        const idx = DAY_TAB_KEYS.indexOf(tabId);
        if (idx < 0) return false;
        const targetDay = dayWindowKeys()[idx];
        if (!targetDay) return false;
        if (this.pagerInteraction) return false;
        if (this.flipAnim || this.activeFlipCurrent) this.settleActiveFlip();
        if (this.viewDay === targetDay && this.viewPageIndex === 0) return false;
        const prevDay = this.viewDay;
        const prevPageIndex = this.viewPageIndex;
        this.cancelDraftLongPress();
        this.menu.close();
        this.viewDay = targetDay;
        this.viewPageIndex = 0;
        this.render({ force: true });
        if (!prefersReducedMotion() && (prevDay !== targetDay || prevPageIndex !== 0)) {
            const dir = (targetDay < prevDay || (targetDay === prevDay && prevPageIndex > 0)) ? 'older' : 'newer';
            const offset = dir === 'older' ? '-10px' : '10px';
            if (typeof this.list?.animate === 'function') {
                try { this._tabSwitchAnim?.cancel(); } catch {}
                this._tabSwitchAnim = this.list.animate(
                    [
                        { opacity: 0.28, transform: `translate3d(${offset}, 0, 0)` },
                        { opacity: 1, transform: 'translate3d(0, 0, 0)' }
                    ],
                    { duration: 180, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
                );
            }
            if (typeof this.eyebrow?.animate === 'function') {
                try { this._eyebrowAnim?.cancel(); } catch {}
                this._eyebrowAnim = this.eyebrow.animate(
                    [
                        { opacity: 0.4, transform: `translate3d(${dir === 'older' ? '-4px' : '4px'}, 0, 0)` },
                        { opacity: 1, transform: 'translate3d(0, 0, 0)' }
                    ],
                    { duration: 160, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
                );
            }
        }
        return true;
    }

    // 翻页拷贝用的整卡静态 HTML：与 index.html 的纸卡同构（页眉 + 书写区），
    // 但不带任何 id、不绑事件——纯视觉镜像，指针事件由图层 pointer-events 关掉。
    buildFlipCardHtml(page, { activeDay = page.day } = {}) {
        const isToday = page.day === localDayKey();
        const dayItems = this.itemsForDay(page.day);
        const items = page.indexes.map(index => dayItems[index]).filter(Boolean);
        const completed = items.filter(item => item.completed).length;
        const countText = items.length ? `${completed}/${items.length} 已完成` : '用完即走';
        const activeTab = DAY_TAB_KEYS[dayWindowKeys().indexOf(activeDay)] || 'today';
        const hasDraftValue = Boolean(this.input?.value?.trim());
        const pillsHtml = `<div class="today-day-pills" aria-hidden="true">${DAY_TAB_KEYS.map(key =>
            `<span class="today-day-pill${key === activeTab ? ' is-active' : ''}">${DAY_TAB_TEXT[key]}</span>`
        ).join('')}</div>`;
        const archiveBtnHtml = this.archiveBtn
            ? `<span class="today-drafts-archive-btn" aria-hidden="true">${this.archiveBtn.innerHTML}</span>`
            : '';
        const inputRow = isToday
            ? `<div class="today-drafts-input-row${hasDraftValue ? ' has-value' : ''}" aria-hidden="true">
                    <span class="today-drafts-input-marker" aria-hidden="true">+</span>
                    <textarea rows="1" readonly tabindex="-1" placeholder="写下一件现在要做的事"${this.input?.style.height ? ` style="height:${this.input.style.height}"` : ''}>${escapeInstantDraftHtml(this.input?.value || '')}</textarea>
                    <span class="today-drafts-submit" aria-hidden="true">${this.form?.querySelector('.today-drafts-submit')?.innerHTML || ''}</span>
                </div>`
            : '';
        return `<div class="today-drafts-header">
                <div class="today-drafts-title-row">
                    <h2>即时草稿<span class="today-drafts-eyebrow">${escapeInstantDraftHtml(this.eyebrowText(page))}</span></h2>
                    <div class="today-drafts-meta">
                        <span>${escapeInstantDraftHtml(countText)}</span>${archiveBtnHtml}
                    </div>
                </div>
                <div class="today-drafts-sub-row">
                    <p class="today-drafts-subtitle">近 3 天 · 滑页/长按操作</p>
                    ${pillsHtml}
                </div>
            </div>
            <div class="today-drafts-writing-area${items.length === 0 ? ' is-empty' : ''}">
                <ol class="today-drafts-list">${renderInstantDrafts(items, isToday ? {} : { readonly: true })}</ol>
                ${inputRow}
            </div>`;
    }

    flipElements() {
        return [this.flipStatic, this.flipFlap, this.flipCurl, this.flipShadow, this.flipCrease];
    }

    stopFlipAnim() {
        if (this.flipAnim) {
            cancelAnimationFrame(this.flipAnim);
            this.flipAnim = null;
        }
    }

    scheduleFlipFrame(current) {
        this.pendingFlipFrame = current;
        if (this.flipFrameRaf) return;
        const scheduledAt = performance.now();
        this.flipFrameRaf = requestAnimationFrame(() => {
            this.flipFrameRaf = null;
            const frame = this.pendingFlipFrame;
            this.pendingFlipFrame = null;
            // 帧预算自适应：rAF 排队间隔持续超过 34ms（<30fps，低端真机上
            // clip-path 逐帧重绘的开销）时进入降级——跳过装饰层（卷曲光影/
            // 羽化落影/折痕亮线三件套）的更新，只保留核心翻页（动页裁剪 +
            // 纸背镜像），paint 面积砍掉近半；帧率恢复后自动退出，观感回升。
            const interval = performance.now() - scheduledAt;
            this.flipSlowFrames = interval > 34 ? Math.min(6, this.flipSlowFrames + 1) : Math.max(0, this.flipSlowFrames - 2);
            this.flipFrameBudget = this.flipSlowFrames >= 2 ? 1 : 0;
            if (frame) this.applyFlipFrame(frame);
        });
    }

    stopFlipFrame() {
        if (this.flipFrameRaf) cancelAnimationFrame(this.flipFrameRaf);
        this.flipFrameRaf = null;
        this.pendingFlipFrame = null;
    }

    hideFlipLayers() {
        this.stopFlipAnim();
        this.stopFlipFrame();
        this.activeFlipCurrent = null;
        this.pager?.classList.remove('is-flipping');
        for (const layer of this.flipElements()) {
            if (!layer) continue;
            layer.hidden = true;
            layer.style.clipPath = '';
            layer.style.transform = '';
            layer.style.left = '';
            layer.style.width = '';
            layer.style.opacity = '';
        }
        if (this.flipStatic) this.flipStatic.innerHTML = '';
        if (this.flipFlap) this.flipFlap.innerHTML = '';
    }

    beginFlip(current) {
        const targetPage = this.pageAt(current.dir === 'older' ? -1 : 1);
        if (!targetPage || !this.pager || !this.flipStatic || !this.flipFlap) {
            current.invalid = true;
            return;
        }
        const targetDay = targetPage.day;
        current.targetPage = targetPage;
        // 动页：older 掀起的是当前页（露出底下的目标页），newer 拉回来盖的是目标页
        const movingPage = current.dir === 'older' ? this.currentPage() : targetPage;
        const isHistory = movingPage.day !== localDayKey();
        const cardHtml = this.buildFlipCardHtml(movingPage, { activeDay: this.viewDay });
        const liteFlap = cardHtml.length > FLIP_LITE_CARD_HTML_LIMIT;
        this.flipStatic.hidden = false;
        this.flipStatic.innerHTML = cardHtml;
        this.flipStatic.classList.toggle('is-history', isHistory);
        this.flipStatic.style.clipPath = '';
        this.flipStatic.style.transform = '';

        this.flipFlap.hidden = false;
        this.flipFlap.replaceChildren();
        if (!liteFlap) {
            for (const child of this.flipStatic.children) {
                this.flipFlap.append(child.cloneNode(true));
            }
        }
        this.flipFlap.classList.toggle('is-history', isHistory);
        this.flipFlap.classList.toggle('is-lite', liteFlap);
        this.flipFlap.style.clipPath = '';
        this.flipFlap.style.transform = '';
        if (current.dir === 'older') {
            // 掀页前先把目标整卡（含页眉）铺进文档流底层，随折痕推进逐渐露出；
            // 3 天胶囊高亮留在当前页（this.viewDay），等落页 finishFlip 再统一切过去，
            // 避免左扫刚过半格就提前露底或双边同亮、回弹时跳闪。
            this.applyPageToBase(targetPage);
            this.setEyebrow(targetPage);
            this._suppressCountAnimation = true;
            this.setHeaderStats(targetDay);
            this._suppressCountAnimation = false;
        }
        this.flipCurl?.classList.toggle('is-toward-right', current.dir === 'older');
        this.flipCurl?.classList.toggle('is-toward-left', current.dir === 'newer');
        for (const layer of this.flipElements()) {
            if (layer) layer.hidden = false;
        }
        this.pager?.classList.add('is-flipping');
        this.applyFlipFrame(current);
    }

    // 每帧渲染：折痕位置由滑动进度直接驱动，older 从左缘扫向右缘，
    // newer 从右缘拉回左缘。卷起窄条宽度随进度呈正弦起伏（起手与落页时
    // 收拢为 0），投影恒在纸面内。
    applyFlipFrame(current) {
        const width = Math.max(1, current.box?.width || this.pager?.clientWidth || 1);
        const dir = current.dir;
        const p = Math.max(0, Math.min(1, current.progress || 0));
        const crease = (dir === 'older' ? p : 1 - p) * width;
        const curl = width * FLIP_CURL_RATIO * Math.sin(Math.PI * p);
        const feather = Math.min(width * FLIP_FEATHER_RATIO, 56);
        const strength = Math.min(1, curl / (width * 0.1));

        if (this.flipStatic) {
            // 未掀部分：折痕一侧的动页正脸
            this.flipStatic.hidden = false;
            this.flipStatic.style.clipPath = crease >= width - 0.5
                ? 'inset(0 0 0 100%)'
                : `inset(0 0 0 ${crease.toFixed(2)}px)`;
        }
        if (this.flipFlap) {
            // 纸背：local 坐标里裁出折痕旁的窄条，再绕折痕线反射到对侧
            const localLeft = dir === 'older' ? crease - curl : crease;
            this.flipFlap.hidden = false;
            this.flipFlap.style.clipPath = curl > 0.5
                ? `inset(0 ${(width - localLeft - curl).toFixed(2)}px 0 ${Math.max(0, localLeft).toFixed(2)}px)`
                : 'inset(0 0 0 100%)';
            this.flipFlap.style.transform = `translate3d(${(2 * crease).toFixed(2)}px, 0, 0) scaleX(-1)`;
        }
        if (this.flipShadow) {
            this.flipShadow.hidden = this.flipFrameBudget ? true : false;
            if (!this.flipFrameBudget) {
                this.flipShadow.style.transform = `translate3d(${(crease - feather).toFixed(2)}px, 0, 0)`;
                this.flipShadow.style.width = `${(feather * 2).toFixed(2)}px`;
                this.flipShadow.style.opacity = strength.toFixed(3);
            }
        }
        if (this.flipCrease) {
            // 折痕亮线很细（3px），paint 成本可忽略，降级时也保留——落页方向感靠它。
            this.flipCrease.hidden = false;
            this.flipCrease.style.transform = `translate3d(${(crease - 1.5).toFixed(2)}px, 0, 0)`;
            this.flipCrease.style.width = '3px';
            this.flipCrease.style.opacity = strength.toFixed(3);
        }
        if (this.flipCurl) {
            this.flipCurl.hidden = this.flipFrameBudget ? true : false;
            if (!this.flipFrameBudget) {
                this.flipCurl.style.transform = `translate3d(${(dir === 'older' ? crease : crease - curl).toFixed(2)}px, 0, 0)`;
                this.flipCurl.style.width = `${Math.max(0, curl).toFixed(2)}px`;
                this.flipCurl.style.opacity = curl > 0.5 ? '1' : '0';
            }
        }
    }

    settleActiveFlip() {
        if (!this.flipAnim && !this.activeFlipCurrent) return false;
        const settled = this.activeFlipCurrent;
        if (settled?.ready && settled?.targetPage) {
            this.viewDay = settled.targetPage.day;
            this.viewPageIndex = settled.targetPage.index;
        }
        this.hideFlipLayers();
        this.render({ force: true });
        return true;
    }

    animateFlipRelease(current) {
        this.stopFlipFrame();
        const from = current.progress || 0;
        const target = current.ready ? 1 : 0;
        const distance = Math.abs(target - from);
        const apply = t => {
            current.progress = from + (target - from) * t;
            this.applyFlipFrame(current);
        };
        const velocityFactor = current.ready && current.releaseVelocity
            ? Math.max(0.55, 1 - Math.min(0.45, current.releaseVelocity * 0.25))
            : 1;
        const duration = prefersReducedMotion()
            ? 0
            : Math.max(130, Math.min(280, Math.round(FLIP_RELEASE_MS * distance * velocityFactor)));
        if (duration <= 0) {
            apply(1);
            this.finishFlip(current);
            return;
        }
        this.stopFlipAnim();
        this.activeFlipCurrent = current;
        const startedAt = performance.now();
        const easeOut = t => 1 - Math.pow(1 - t, 3.6);
        const step = now => {
            const t = Math.min(1, (now - startedAt) / duration);
            apply(easeOut(t));
            if (t < 1) {
                this.flipAnim = requestAnimationFrame(step);
                return;
            }
            this.flipAnim = null;
            this.finishFlip(current);
        };
        this.flipAnim = requestAnimationFrame(step);
    }

    finishFlip(current) {
        if (current.ready && current.targetPage) {
            this.viewDay = current.targetPage.day;
            this.viewPageIndex = current.targetPage.index;
        }
        this.hideFlipLayers();
        this.render({ force: true });
    }

    itemsForDay(day) {
        const today = localDayKey();
        return this.items.filter(item => (item.day || today) === day);
    }

    applyPageToBase(page) {
        const isToday = page.day === localDayKey();
        const dayItems = this.itemsForDay(page.day);
        const items = page.indexes.map(index => dayItems[index]).filter(Boolean);
        if (this.list) this.list.innerHTML = renderInstantDrafts(items, isToday ? {} : { readonly: true });
        this.base?.classList.toggle('is-history', !isToday);
    }

    ensureStylesheetReady() {
        if (typeof document === 'undefined' || !document.documentElement) return;
        const root = document.documentElement;
        const link = document.getElementById('today-drafts-stylesheet');
        if (!link) {
            root.dataset.todayDraftsStylesReady = 'true';
            return;
        }
        if (link.media !== 'all') link.media = 'all';
        if (link.sheet) {
            root.dataset.todayDraftsStylesReady = 'true';
            return;
        }
        const markReadyAndRerender = () => {
            this._waitingStylesheetLoad = false;
            root.dataset.todayDraftsStylesReady = 'true';
            this.invalidateLineMeasurements();
            if (this.isActive) this.render({ force: true });
        };
        const retryStylesheetLoad = () => {
            const rawHref = link.getAttribute('href') || 'Assets/today-drafts.css';
            if (!rawHref || this._retriedStylesheetHref === rawHref) {
                root.dataset.todayDraftsStylesReady = 'true';
                return;
            }
            if (typeof navigator !== 'undefined' && navigator.onLine === false) {
                root.dataset.todayDraftsStylesReady = 'true';
                return;
            }
            this._retriedStylesheetHref = rawHref;
            const cleanBase = rawHref.replace(/([?&])retry=\d+/g, '$1').replace(/[?&]$/, '');
            const retryUrl = `${cleanBase}${cleanBase.includes('?') ? '&' : '?'}retry=${Date.now()}`;
            const replacement = document.createElement('link');
            replacement.id = 'today-drafts-stylesheet';
            replacement.rel = 'stylesheet';
            replacement.media = 'all';
            replacement.href = retryUrl;
            replacement.addEventListener('load', markReadyAndRerender, { once: true });
            replacement.addEventListener('error', () => {
                root.dataset.todayDraftsStylesReady = 'true';
            }, { once: true });
            if (link.parentNode) {
                link.parentNode.replaceChild(replacement, link);
            } else {
                document.head?.appendChild(replacement);
            }
            setTimeout(() => {
                root.dataset.todayDraftsStylesReady = 'true';
            }, 1200);
        };
        if (!this._waitingStylesheetLoad) {
            this._waitingStylesheetLoad = true;
            link.addEventListener('load', markReadyAndRerender, { once: true });
            link.addEventListener('error', retryStylesheetLoad, { once: true });
        }
        setTimeout(() => {
            const currentLink = document.getElementById('today-drafts-stylesheet');
            if (!currentLink || currentLink.sheet) {
                if (root.dataset.todayDraftsStylesReady !== 'true') markReadyAndRerender();
                return;
            }
            if (this.isActive) retryStylesheetLoad();
            else root.dataset.todayDraftsStylesReady = 'true';
        }, 600);
    }

    activate() {
        this.isActive = true;
        this.ensureStylesheetReady();
        void this.refreshWindowDrafts();
        this.toggleButton?.classList.add('active');
        this.scheduleDayBoundary();
    }

    deactivate() {
        this.isActive = false;
        this.toggleButton?.classList.remove('active');
        this.hideFlipLayers();
        this.pagerInteraction = null;
        this.cancelDraftLongPress();
        this.menu.close();
        this.closeArchiveModal({ immediate: true });
        if (this.pager) {
            this.pager.style.transform = '';
            this.pager.style.transition = '';
        }
        clearTimeout(this.dayTimer);
        this.dayTimer = null;
        clearTimeout(this.syncTimer);
        this.syncTimer = null;
        // Leaving the Today tab must not strand a pending edit in the outbox
        // (the timer above may have been the only thing about to send it).
        // Flush now; retryOutbox is idempotent and safe to run in background.
        if (this.outbox.load().length > 0) this.retryOutbox();
    }

    async refreshWindowDrafts() {
        const state = this.store.load();
        const days = dayWindowKeys();
        const width = this.list?.clientWidth || 0;
        const height = this.writingArea?.clientHeight || 0;
        const formHeight = this.form?.offsetHeight || 0;
        const expectedModelKey = `${days.join(',')}#${width}#${height}#${formHeight}`;
        const itemsChanged = !draftListsEqual(this.items, state.items, draftRecordEqual);
        if (itemsChanged || this._lastPaintedModelKey !== expectedModelKey) {
            this.items = state.items;
            if (itemsChanged) this.invalidateLineMeasurements();
            this.render();
        }
        this._isRefreshingWindowDrafts = true;
        try {
            const remote = await this.apiClient.list();
            this._lastRemoteRefreshAt = Date.now();
            this.mergeRemoteItems(remote?.items);
            await this.retryOutbox();
        } catch (error) {
            console.info('Instant drafts are currently using local storage:', error?.message || error);
        } finally {
            this._isRefreshingWindowDrafts = false;
        }
    }

    // Global-search jump: search covers the whole 3-day window, so the target
    // may live on a history page — switch the pager to that day, then flash
    // the row. The caller (app.js) is responsible for navigating to the
    // today workspace first; activate() synchronously renders the local
    // store, so items are populated by the time this runs.
    async revealDraftById(targetId) {
        const id = String(targetId || '').trim();
        if (!id) throw new Error('revealDraftById requires an id');
        if (!this.items.some(item => item.id === id)) {
            await this.refreshWindowDrafts();
        }
        const draft = this.items.find(item => item.id === id);
        if (!draft) throw new Error('该草稿已不存在');

        const day = draft.day || localDayKey();
        if (this.viewDay !== day) {
            this.viewDay = day;
            this.render({ force: true });
        }
        // 一屏只渲染当前页的行，同一天更早页上的记录要先落到它所在的那一页。
        this.goToDraft(id);
        const row = this.base?.querySelector(`[data-today-draft-id="${CSS.escape(id)}"]`);
        if (!row) throw new Error('无法定位该草稿');
        row.scrollIntoView({ behavior: 'smooth', block: 'center' });
        row.classList.add('reveal-focus');
        setTimeout(() => row.classList.remove('reveal-focus'), 1800);
        return true;
    }

    scheduleDayBoundary() {
        clearTimeout(this.dayTimer);
        const now = new Date();
        const nextDay = new Date(now);
        nextDay.setHours(24, 0, 2, 0);
        this.dayTimer = setTimeout(() => {
            // 跨日不再清空：窗口整体右移一天，只有滑出窗口的最老一天需要
            // 排队删除，昨天与前天降级为历史页。
            const windowKeys = new Set(dayWindowKeys());
            const stale = this.items.filter(item => !windowKeys.has(item.day || localDayKey()));
            this.items = this.items.filter(item => windowKeys.has(item.day || localDayKey()));
            stale.forEach(item => this.outbox.enqueueDelete(item));
            this.viewDay = localDayKey();
            this.viewPageIndex = 0;
            this.persist();
            this.render();
            if (stale.length > 0) this.scheduleSync(0);
            if (this.isActive) this.scheduleDayBoundary();
        }, Math.max(1000, nextDay.getTime() - now.getTime()));
    }

    add(text, { focus = false, afterId = null, keepView = false, completed = false } = {}) {
        const draft = createInstantDraft(text);
        draft.completed = completed === true;
        if (!draft.text && !focus) return null;
        if (afterId) {
            const index = this.items.findIndex(item => item.id === afterId);
            this.items.splice(index < 0 ? this.items.length : index + 1, 0, draft);
        } else {
            this.items.push(draft);
        }
        if (!keepView) this.viewDay = draft.day;
        if (!focus) this._enteringDraftId = draft.id;
        this.persist();
        this.render({ force: true });
        this.queueUpsert(draft, 0);
        if (this.input) {
            this.input.value = '';
            this.input.style.height = '';
        }
        this.form?.classList.remove('has-value');
        // 新条目可能被排到下一页（当天写满时），跟着跳过去，否则用户会觉得
        // 「按了回车什么都没发生」。copyDraftToToday 传 keepView，留在历史页不打断浏览。
        if (!keepView) this.goToDraft(draft.id);
        this._enteringDraftId = null;
        if (focus) {
            requestAnimationFrame(() => this.beginEditingDraft(this.list?.querySelector(`[data-today-draft-id="${draft.id}"]`)));
        } else if (!this.archiveModal || this.archiveModal.hidden) {
            this.input?.focus();
        }
        return draft;
    }

    addAfter(id) {
        return this.add('', { focus: true, afterId: id });
    }

    addImportedText(text) {
        const created = this.add(text);
        if (created) this.toaster?.show('已保存草稿', 'success', false, 1600);
        return created;
    }

    // 历史页菜单「加入今日」：把同一行文本复制成一条今天的草稿，原记录留在历史日。
    // 完成状态原样保留；短暂高亮源行 + toast 作为落点反馈（不跳页，不打断浏览）。
    copyDraftToToday(id) {
        const item = this.items.find(candidate => candidate.id === id);
        if (!item) return null;
        const added = this.add(item.text, { keepView: true, completed: item.completed === true });
        if (!added) return null;
        this.flashCopiedRow(id);
        this.toaster?.show(item.completed ? '已重新加入即时草稿（已完成）' : '已重新加入即时草稿', 'success', false, 2200);
        return added;
    }

    flashCopiedRow(id) {
        requestAnimationFrame(() => {
            const row = this.list?.querySelector(`[data-today-draft-id="${id}"]`);
            if (!row) return;
            row.classList.add('is-copied');
            setTimeout(() => row.classList.remove('is-copied'), 900);
        });
    }

    // 复制草稿全文到剪贴板：clipboard API 优先；非安全上下文（如局域网 http 访问）
    // 没有 navigator.clipboard，降级为隐藏 textarea + execCommand。
    async copyDraftText(text, row = null) {
        const value = String(text || '');
        if (!value) return false;
        let copied = false;
        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(value);
                copied = true;
            }
        } catch {
            copied = false;
        }
        if (!copied) {
            try {
                const helper = document.createElement('textarea');
                helper.value = value;
                helper.setAttribute('readonly', '');
                helper.style.position = 'fixed';
                helper.style.opacity = '0';
                document.body.appendChild(helper);
                helper.select();
                copied = document.execCommand('copy');
                helper.remove();
            } catch {
                copied = false;
            }
        }
        if (!copied) {
            this.toaster?.show('复制失败', 'error', false, 1800);
            return false;
        }
        if (row) {
            // 反馈前按 id 重新定位：await 剪贴板期间列表可能已被异步刷新重铺，
            // 拿点击时捕获的节点加类会落在已脱离文档的旧元素上。
            const liveRow = this.list?.querySelector(`[data-today-draft-id="${CSS.escape(row.dataset.todayDraftId)}"]`) || row;
            liveRow.classList.add('is-copied');
            setTimeout(() => liveRow.classList.remove('is-copied'), 900);
            const button = liveRow.querySelector('[data-today-draft-copy]');
            if (button) {
                clearTimeout(this.copyFeedbackTimer);
                button.classList.add('is-copy-success');
                this.copyFeedbackTimer = setTimeout(() => button.classList.remove('is-copy-success'), 900);
            }
        }
        this.toaster?.show('已复制到剪贴板', 'success', false, 1600);
        return true;
    }

    update(id, patch, { render = true } = {}) {
        const item = this.items.find(candidate => candidate.id === id);
        if (!item) return;
        const isCompletionOnly = patch.text === undefined && patch.completed !== undefined;
        item.text = patch.text === undefined ? item.text : String(patch.text);
        item.completed = patch.completed === undefined ? item.completed : Boolean(patch.completed);
        item.updatedAt = Date.now();
        if (isCompletionOnly && render && !this.pagerInteraction && !this.flipAnim && !this.flipFrameRaf) {
            const row = this.list?.querySelector(`[data-today-draft-id="${CSS.escape(id)}"]`);
            if (row) {
                this.persist({ keepMeasurements: true });
                this.queueUpsert(item, 0);
                row.classList.toggle('is-completed', item.completed);
                const checkbox = row.querySelector('[data-today-draft-complete]');
                if (checkbox && checkbox.checked !== item.completed) checkbox.checked = item.completed;
                this.setHeaderStats(this.viewDay);
                return;
            }
        }
        this.persist();
        this.queueUpsert(item, render ? 0 : 450);
        if (render) this.render();
    }

    remove(id) {
        const removed = this.items.find(item => item.id === id);
        this.items = this.items.filter(item => item.id !== id);
        this.persist();
        this.render({ force: true });
        if (removed) {
            this.outbox.enqueueDelete(removed);
            this.scheduleSync(0);
        }
    }

    persist({ keepMeasurements = false } = {}) {
        if (!keepMeasurements) this.invalidateLineMeasurements();
        this.store.save({ day: localDayKey(), items: this.items });
    }

    queueUpsert(draft, delay) {
        this.outbox.enqueueUpsert(draft);
        this.scheduleSync(delay);
    }

    scheduleSync(delay = 350) {
        clearTimeout(this.syncTimer);
        this.syncTimer = setTimeout(() => this.retryOutbox(), delay);
    }

    // 已滑出窗口的 day 即过期：合法但早于窗口最旧一天。明天（快时钟宽容）
    // 与缺失/非法 day 不算过期，沿用旧路径（服务端盖章今天），避免误丢离线新建。
    isRetiredDraftDay(day) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) return false;
        return String(day) < dayWindowKeys()[0];
    }

    // 已过期的 upsert 不得重放：服务端会把窗口外新建盖章成今天，等于把本该
    // 清除的旧文本复活成今天。delete 保留（服务端 404 即视为成功，不会复活）。
    pruneRetiredOutbox() {
        const queued = this.outbox.load();
        const kept = queued.filter(item => item.kind !== 'upsert' || !this.isRetiredDraftDay(item.draft?.day));
        if (kept.length !== queued.length) this.outbox.save(kept);
    }

    mergeRemoteItems(remoteItems) {
        const localById = new Map(this.items.map(item => [item.id, item]));
        // 远端里已滑出本地窗口的直接丢弃：多设备时钟差会让服务端窗口比本地宽，
        // 收下它们只会让"昨天/前天"混入别处的旧数据。
        const remoteById = new Map((Array.isArray(remoteItems) ? remoteItems : [])
            .filter(item => !this.isRetiredDraftDay(item?.day))
            .map(item => [item.id, item]));
        const merged = [];
        let enqueuedAny = false;

        for (const remote of remoteById.values()) {
            const local = localById.get(remote.id);
            if (this.outbox.hasPending(remote.id) && local) {
                merged.push({ ...local, version: remote.version, day: remote.day });
            } else {
                merged.push(remote);
            }
            localById.delete(remote.id);
        }

        for (const local of localById.values()) {
            // 本地独有但已过期：直接丢弃，绝不重新上传。上报即复活（服务端盖章今天），
            // 正是"该清除的旧草稿出现在昨天/今天"的来源。队列里的同 id upsert 由下面的 prune 清掉。
            if (this.isRetiredDraftDay(local?.day)) continue;
            merged.push(local);
            this.outbox.enqueueUpsert(local);
            enqueuedAny = true;
        }

        merged.sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
        const sameRecord = draftListsEqual(this.items, merged, draftRecordEqual);
        const sameVisual = sameRecord || draftListsEqual(this.items, merged, draftVisualEqual);
        this.items = merged;
        this.pruneRetiredOutbox();
        if (sameRecord && !enqueuedAny) return;
        if (sameVisual) {
            this.persist({ keepMeasurements: true });
            return;
        }
        this.persist();
        this.render();
    }

    async retryOutbox() {
        // 先清过期：store.load 已把过期条目滤出内存，但 outbox 是独立存储，
        // 不清就会把它们带着旧 day 重放，服务端盖章今天后复活。
        this.pruneRetiredOutbox();
        // A sync already running: remember that another run was requested and
        // let the in-flight one chain it in its finally block. Returning here
        // without rescheduling is what used to strand edits queued while a
        // request was in flight (the caller's timer had already fired).
        if (this.syncInFlight) {
            this.syncQueued = true;
            return this.syncPromise || Promise.resolve();
        }
        if (this.outbox.load().length === 0) {
            this.syncBackoffMs = this.syncRetryBaseMs;
            return Promise.resolve();
        }
        this.syncInFlight = true;
        this.syncQueued = false;
        const runSync = (async () => {
        let progressed = false;
        let anyItemUpdated = false;
        let anyVisualChange = false;
        try {
            const result = await this.outbox.retry(this.apiClient);
            progressed = result.saved.length > 0;
            for (const saved of result.saved) {
                if (saved.item.kind === 'delete') {
                    const trashId = saved.result?.trashItem?.trashId;
                    if (trashId) this._lastDeleteTrashIds.set(saved.item.draftId, trashId);
                    continue;
                }
                const remote = saved.result?.draft;
                const index = this.items.findIndex(item => item.id === saved.item.draftId);
                if (!remote || index < 0) continue;
                const prev = this.items[index];
                const next = Number(prev.updatedAt) <= Number(saved.item.draft.updatedAt)
                    ? remote
                    : { ...prev, version: remote.version, day: remote.day };
                if (!draftRecordEqual(prev, next)) {
                    anyItemUpdated = true;
                    if (!draftVisualEqual(prev, next)) anyVisualChange = true;
                    this.items[index] = next;
                }
            }
            if (anyVisualChange) {
                this.persist();
                this.render();
            } else if (anyItemUpdated) {
                this.persist({ keepMeasurements: true });
            }
        } catch (error) {
            console.info('Instant drafts sync will retry later:', error?.message || error);
        } finally {
            this.syncInFlight = false;
            this.syncPromise = null;
            const pending = this.outbox.load().length;
            if (pending > 0) {
                // outbox.retry 把每一项的网络错误吞进 remaining 而非抛出，所以失败的
                // 轮次必须在这里自己安排下一轮，否则队列要搁浅到下一次按键 / ws 重连 /
                // 切页才有人管。连续全败按指数退避封顶；有进展则回到基值。
                if (progressed) this.syncBackoffMs = this.syncRetryBaseMs;
                this.scheduleSync(this.syncBackoffMs);
                if (!progressed) {
                    this.syncBackoffMs = Math.min(this.syncRetryMaxMs, this.syncBackoffMs * 2);
                }
            } else {
                this.syncBackoffMs = this.syncRetryBaseMs;
            }
            if (this.syncQueued && pending > 0) {
                this.syncQueued = false;
                this.scheduleSync(0);
            }
        }
        })();
        this.syncPromise = runSync;
        return runSync;
    }

    handleSocketUpdate({ action, payload } = {}) {
        const draft = payload && typeof payload === 'object' ? payload : null;
        if (!draft?.id || this.outbox.hasPending(draft.id) || this._restoringDraftIds?.has(draft.id)) return;
        if (action === 'delete') {
            const previousLength = this.items.length;
            this.items = this.items.filter(item => item.id !== draft.id);
            if (this.items.length === previousLength) return;
        } else if (dayWindowKeys().includes(draft.day || localDayKey())) {
            const index = this.items.findIndex(item => item.id === draft.id);
            if (index >= 0) {
                if (draftRecordEqual(this.items[index], draft)) return;
                const sameVisual = draftVisualEqual(this.items[index], draft);
                this.items[index] = draft;
                this.items.sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
                if (sameVisual) {
                    this.persist({ keepMeasurements: true });
                    return;
                }
            } else {
                this.items.push(draft);
                this.items.sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
            }
        } else {
            return;
        }
        this.persist();
        this.render();
    }

    hasActiveDraftInput() {
        if (typeof document === 'undefined') return false;
        const active = document.activeElement;
        return Boolean(active && active.matches?.('[data-today-draft-text]') && this.list?.contains(active));
    }

    captureActiveDraftInput() {
        const input = this.hasActiveDraftInput()
            ? document.activeElement
            : null;
        const row = input?.closest('[data-today-draft-id]');
        if (!input || !row || !this.list?.contains(input)) return null;
        return {
            id: row.dataset.todayDraftId,
            value: input.value,
            initialText: input.dataset.initialText ?? input.value,
            selectionStart: input.selectionStart,
            selectionEnd: input.selectionEnd,
            selectionDirection: input.selectionDirection
        };
    }

    restoreActiveDraftInput(state) {
        if (!state || !this.list) return;
        const row = [...this.list.querySelectorAll('[data-today-draft-id]')]
            .find(candidate => candidate.dataset.todayDraftId === state.id);
        const input = this.beginEditingDraft(row, { focus: false });
        if (!input) return;
        input.value = state.value;
        if (state.initialText !== undefined) input.dataset.initialText = state.initialText;
        input.style.height = 'auto';
        input.style.height = `${Math.max(44, input.scrollHeight)}px`;
        try {
            input.focus({ preventScroll: true });
        } catch {
            input.focus();
        }
        if (typeof state.selectionStart !== 'number' || typeof state.selectionEnd !== 'number') return;
        const start = Math.min(state.selectionStart, input.value.length);
        const end = Math.min(state.selectionEnd, input.value.length);
        try {
            input.setSelectionRange(start, end, state.selectionDirection || 'none');
        } catch {
            // Some browser input implementations do not accept a selection direction.
        }
    }

    beginEditingDraft(row, { focus = true } = {}) {
        if (!row) return null;
        const existingInput = row.querySelector('[data-today-draft-text]');
        if (existingInput) return existingInput;
        const display = row.querySelector('[data-today-draft-text-display]');
        if (!display) return null;
        const item = this.items.find(candidate => candidate.id === row.dataset.todayDraftId);
        // 行内编辑器用 textarea：编辑时与展示态一样自动换行，共用 44px 纸纹节奏。
        const editor = document.createElement('textarea');
        editor.className = 'today-draft-text';
        editor.rows = 1;
        editor.dataset.todayDraftText = '';
        editor.value = item?.text || '';
        editor.dataset.initialText = editor.value;
        editor.setAttribute('aria-label', '草稿内容');
        editor.autocomplete = 'off';
        display.replaceWith(editor);
        editor.style.height = 'auto';
        editor.style.height = `${Math.max(44, editor.scrollHeight)}px`;
        if (!focus) return editor;
        try {
            editor.focus({ preventScroll: true });
        } catch {
            editor.focus();
        }
        editor.setSelectionRange(editor.value.length, editor.value.length);
        return editor;
    }

    render({ force = false } = {}) {
        if (this.isComposingDraft) {
            this.pendingRender = true;
            return;
        }
        // 翻页手势或释放动画进行中不重铺底页：beginFlip 已铺好底层等待露出，
        // 此时任何异步刷新（远端合并/outbox 回填）进来 render 都会把它刷回
        // 当前页或提前掀动胶囊。先记账，手势与动画结束 finishFlip 会重绘。
        if (this.pagerInteraction || this.flipAnim || this.flipFrameRaf) {
            this.pendingRender = true;
            return;
        }
        // 正在编辑草稿行时，异步刷新（网络回填/WebSocket 推送等）不得重排撕扯 DOM，
        // 否则会造成输入中断、虚拟键盘收起或重入报错。记为待渲染，失焦或提交时再刷。
        if (!force && this.hasActiveDraftInput()) {
            this.pendingRender = true;
            return;
        }
        // 退出动画播放期间避免异步重绘提前卸载 ghost 节点，等退出完成后统一收口。
        if (!force && this.exitingDrafts?.size > 0) {
            this.pendingRender = true;
            return;
        }
        if (this.isRendering) return;
        this.isRendering = true;
        try {
            const activeInput = this.captureActiveDraftInput();
            const today = localDayKey();
            this.measurePageModel();
            this.clampView();
            if (activeInput) {
                const targetPageIndex = this.pageIndexForDraft(activeInput.id);
                if (targetPageIndex !== null) {
                    this.viewPageIndex = targetPageIndex;
                }
            }
            const page = this.currentPage() || this.pageList[0];
            this.viewDay = page.day;
            this.viewPageIndex = page.index;
            this.applyPageToBase(page);
            this.setEyebrow(page);
            this.restoreActiveDraftInput(activeInput);
            this.pendingRender = false;
            this._lastPaintedModelKey = this._cachedPageModelKey;
            if (this._enteringDraftId && this.list) {
                const enteredRow = this.list.querySelector(`[data-today-draft-id="${CSS.escape(this._enteringDraftId)}"]`);
                if (enteredRow) {
                    this._enteringDraftId = null;
                    if (typeof enteredRow.animate === 'function' && !prefersReducedMotion()) {
                        enteredRow.animate(
                            [
                                { opacity: 0, transform: 'translate3d(0, -5px, 0)' },
                                { opacity: 1, transform: 'translate3d(0, 0, 0)' }
                            ],
                            { duration: 180, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
                        );
                    }
                }
            }
            const todayItems = this.items.filter(item => (item.day || today) === today);
            this.writingArea?.classList.toggle('is-empty', todayItems.length === 0);
            this.setHeaderStats(this.viewDay);
            this.syncDayTabs(this.viewDay);
            this.syncPageOverflow();
            // 菜单锚在行上，整页重铺会替换掉那一行：按 id 把浮层重新锚到同一行上，
            // 而不是收掉菜单——收掉会把正在被点击的按钮一起清掉，click 直接丢失
            // （桌面端「点菜单没反应」的真机根因）。行真的不在了才关闭。
            if (this.menu.isOpen && this.menuAnchorId) {
                const anchor = this.list?.querySelector(`[data-today-draft-id="${CSS.escape(this.menuAnchorId)}"]`);
                if (anchor) {
                    this.menuRow?.classList.remove('is-menu-target');
                    this.menuRow = anchor;
                    anchor.classList.add('is-menu-target');
                    this.menu.reanchor(anchor);
                } else {
                    this.menu.close();
                }
            }
        } finally {
            this.isRendering = false;
        }
    }

    // ---- 过往只读记录抽屉（服务端 3 天外只读记录） -------------------------

    _cancelArchiveExitAnim() {
        this._archiveClosing = false;
        try {
            this._archiveExitAnim?.cancel();
        } catch {}
        try {
            this._archivePanelExitAnim?.cancel();
        } catch {}
        this._archiveExitAnim = null;
        this._archivePanelExitAnim = null;
    }

    async openArchiveModal() {
        if (!this.archiveModal) return;
        this._cancelArchiveExitAnim();
        this.cancelDraftLongPress();
        this.menu.close();
        if (!this.archiveLoaded) {
            const cached = readArchiveSessionCache();
            if (cached) {
                this.archiveItems = cached;
                this.archiveLoaded = true;
            }
        }
        this._archiveReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        this.archiveBtn?.setAttribute('aria-expanded', 'true');
        this.archiveModal.hidden = false;
        if (this.archiveSearch) this.archiveSearch.value = '';
        this.renderArchiveList();
        requestAnimationFrame(() => this.archiveSearch?.focus());
        await this.loadArchive({ force: true });
    }

    closeArchiveModal({ immediate = false } = {}) {
        if (!this.archiveModal || this.archiveModal.hidden) return false;
        const restoreFocus = () => {
            this.archiveBtn?.setAttribute('aria-expanded', 'false');
            const target = this._archiveReturnFocus;
            this._archiveReturnFocus = null;
            if (target?.isConnected && typeof target.focus === 'function') {
                target.focus({ preventScroll: true });
            } else {
                this.archiveBtn?.focus?.({ preventScroll: true });
            }
        };
        if (this._archiveClosing) {
            if (immediate) {
                this._cancelArchiveExitAnim();
                this.archiveModal.hidden = true;
                restoreFocus();
            }
            return false;
        }
        const panel = this.archiveModal.querySelector('.today-drafts-archive-panel');
        if (immediate || typeof this.archiveModal.animate !== 'function' || prefersReducedMotion()) {
            this._cancelArchiveExitAnim();
            this.archiveModal.hidden = true;
            restoreFocus();
            return true;
        }
        this._archiveClosing = true;
        this.archiveBtn?.setAttribute('aria-expanded', 'false');
        const isBottomSheet = (window.innerWidth || 0) <= 640;
        const easing = 'cubic-bezier(0.32, 0.72, 0, 1)';
        const duration = 210;
        const backdropAnim = this.archiveModal.animate(
            [{ opacity: 1 }, { opacity: 0 }],
            { duration, easing, fill: 'forwards' }
        );
        const panelAnim = panel?.animate(
            isBottomSheet
                ? [
                    { opacity: 1, transform: 'translate3d(0, 0, 0)' },
                    { opacity: 0, transform: 'translate3d(0, 18px, 0)' }
                ]
                : [
                    { opacity: 1, transform: 'scale(1) translate3d(0, 0, 0)' },
                    { opacity: 0, transform: 'scale(0.97) translate3d(0, 8px, 0)' }
                ],
            { duration, easing, fill: 'forwards' }
        ) || null;
        this._archiveExitAnim = backdropAnim;
        this._archivePanelExitAnim = panelAnim;
        backdropAnim.onfinish = () => {
            if (!this._archiveClosing) return;
            this.archiveModal.hidden = true;
            this._cancelArchiveExitAnim();
            restoreFocus();
        };
        return true;
    }

    async loadArchive({ force = false } = {}) {
        if (!this.archiveModal || this.archiveLoading) return;
        if (this.archiveLoaded && !force) return;
        this.archiveLoading = true;
        const hadError = Boolean(this.archiveError);
        this.archiveError = '';
        const prevSnapshot = archiveSnapshotKey(this.archiveItems);
        let needsRerender = true;
        if (!this.archiveLoaded) this.renderArchiveList();
        try {
            if (typeof this.apiClient?.listArchive !== 'function') {
                throw new Error('过往记录接口暂不可用');
            }
            const result = await this.apiClient.listArchive({ limit: 200 });
            const nextItems = Array.isArray(result?.items) ? result.items : [];
            this.archiveItems = nextItems;
            this.archiveLoaded = true;
            writeArchiveSessionCache(nextItems);
            const nextSnapshot = archiveSnapshotKey(nextItems);
            needsRerender = !prevSnapshot || prevSnapshot !== nextSnapshot || hadError;
        } catch (error) {
            this.archiveError = error?.message || '读取过往记录失败';
            needsRerender = !this.archiveLoaded;
        } finally {
            this.archiveLoading = false;
            if (needsRerender) this.renderArchiveList();
        }
    }

    renderArchiveList() {
        if (!this.archiveList) return;
        const query = (this.archiveSearch?.value || '').trim().toLowerCase();
        const total = this.archiveItems.length;
        if (this.archiveLoading && !this.archiveLoaded) {
            if (this.archiveCount) this.archiveCount.textContent = '载入中…';
            this.archiveList.setAttribute('aria-busy', 'true');
            this.archiveList.innerHTML = Array.from({ length: 3 }, () =>
                '<div class="today-drafts-archive-skeleton" aria-hidden="true">'
                + '<span class="today-drafts-archive-skeleton-line is-short"></span>'
                + '<span class="today-drafts-archive-skeleton-line is-long"></span>'
                + '</div>'
            ).join('');
            return;
        }
        this.archiveList.removeAttribute('aria-busy');
        if (this.archiveError && total === 0) {
            if (this.archiveCount) this.archiveCount.textContent = '载入失败';
            this.archiveList.innerHTML = `<div class="today-drafts-archive-empty">
                <div>无法读取过往记录：${escapeInstantDraftHtml(this.archiveError)}</div>
                <button type="button" class="today-drafts-archive-retry" data-today-archive-retry>重试</button>
            </div>`;
            return;
        }
        const filtered = query
            ? this.archiveItems.filter(item =>
                String(item.text || '').toLowerCase().includes(query)
                || String(item.day || '').toLowerCase().includes(query))
            : this.archiveItems;
        if (this.archiveCount) {
            this.archiveCount.textContent = query ? `匹配 ${filtered.length} / ${total} 条` : `共 ${total} 条`;
        }
        if (!filtered.length) {
            const msg = total === 0
                ? '暂无滑出最近 3 天窗口的历史草稿'
                : `未找到包含 “${escapeInstantDraftHtml(this.archiveSearch?.value || '')}” 的历史记录`;
            this.archiveList.innerHTML = `<div class="today-drafts-archive-empty">${msg}</div>`;
            return;
        }
        this.archiveList.innerHTML = renderArchivedDraftItems(filtered);
    }

    handleArchiveModalClick(event) {
        if (event.target === this.archiveModal || event.target.closest('[data-today-archive-close]')) {
            this.closeArchiveModal();
            return;
        }
        if (event.target.closest('[data-today-archive-retry]')) {
            void this.loadArchive({ force: true });
            return;
        }
        const flashArchiveButton = button => {
            if (!button) return;
            button.classList.add('is-done');
            setTimeout(() => button.classList.remove('is-done'), 900);
        };
        const copyBtn = event.target.closest('[data-today-archive-copy]');
        if (copyBtn) {
            const item = this.archiveItems.find(candidate => candidate.id === copyBtn.dataset.todayArchiveCopy);
            if (item) {
                void this.copyDraftText(item.text).then(ok => {
                    if (ok) flashArchiveButton(copyBtn);
                });
            }
            return;
        }
        const readdBtn = event.target.closest('[data-today-archive-readd]');
        if (readdBtn) {
            if (readdBtn.disabled) return;
            const item = this.archiveItems.find(candidate => candidate.id === readdBtn.dataset.todayArchiveReadd);
            if (!item) return;
            readdBtn.disabled = true;
            const added = this.add(item.text, { keepView: true, completed: item.completed === true });
            if (added) {
                flashArchiveButton(readdBtn);
                this.toaster?.show(item.completed ? '已重新加入即时草稿（已完成）' : '已重新加入即时草稿', 'success', false, 2200);
            }
            setTimeout(() => {
                if (readdBtn.isConnected) readdBtn.disabled = false;
            }, 400);
        }
    }
}
