/**
 * DumbPad Stage 2 人机共维前端控制器（方案 A · 极简零侵入）。
 * 管理右侧栏「大纲 | 记录 | 提案」切换、顶栏按需提案徽标与审阅抽屉、
 * 侧车关键点标注与目录回显、变更账本安全撤回、正文 AI/用户标记浮窗与侧栏治乱筛选。
 */

import { renderAiBrandIconHtml } from './ai-brand-icons.js';

const DISMISSED_MARKS_STORAGE_KEY = 'dumbpad_dismissed_ai_marks_v1';
const SHOW_HUMAN_MARKS_KEY = 'dumbpad_show_human_marks_v1';
const MAX_DISMISSED_IDS = 200;

const TAG_ICON_SVG = '<svg width="14" height="14" viewBox="29.51 4.01 990.48 990.48" fill="currentColor" aria-hidden="true"><path d="M842.666667 85.333333A96 96 0 0 1 938.666667 181.333333v233.045334a138.666667 138.666667 0 0 1-40.618667 98.048l-362.666667 362.794666a138.88 138.88 0 0 1-196.138666 0.042667L148.864 685.226667a138.666667 138.666667 0 0 1-0.170667-196.096l362.666667-363.093334a138.666667 138.666667 0 0 1 98.133333-40.661333h233.173334z m0 64h-233.216c-19.797333 0-38.826667 7.893333-52.821334 21.888l-363.178666 363.648a74.666667 74.666667 0 0 0 0.64 105.045334l190.336 190.037333a74.88 74.88 0 0 0 105.685333 0l362.666667-362.794667a74.666667 74.666667 0 0 0 21.888-52.778666V181.333333a32 32 0 0 0-32-32zM725.333333 234.752a64 64 0 1 1 0 128 64 64 0 0 1 0-128z"/></svg>';

const DOC_TYPE_OPTIONS = [
    { value: 'scratch', label: '草稿', hint: '随手草稿：AI 默认仅提交提案，不直接改写正文' },
    { value: 'project', label: '项目', hint: '项目文档：适合持续演进的方案与架构，支持按项目归类' },
    { value: 'reference', label: '参考', hint: '参考资料：沉淀的规范或资料，建议经提案审阅后再更新' },
    { value: 'log', label: '日志', hint: '只增日志：按时间追加记录，保护历史内容不被改写' }
];

const DOC_STATUS_OPTIONS = [
    { value: 'inbox', label: '收件箱' },
    { value: 'active', label: '活跃' },
    { value: 'archived', label: '已归档' }
];

function escapeHtml(value = '') {
    return String(value).replace(/[&<>"']/g, ch => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[ch]);
}

function formatRelativeTime(ts) {
    const ms = Number(ts) || 0;
    if (!ms) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 60) return '刚刚';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
    return `${Math.floor(diffSec / 86400)} 天前`;
}

function formatExactTime(ts) {
    const ms = Number(ts) || 0;
    if (!ms) return '—';
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '—';
    const pad2 = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function countReadableChars(text) {
    return String(text || '').replace(/\s+/g, '').length;
}

function readDismissedSet() {
    try {
        const raw = JSON.parse(localStorage.getItem(DISMISSED_MARKS_STORAGE_KEY) || '[]');
        return new Set(Array.isArray(raw) ? raw.slice(-MAX_DISMISSED_IDS) : []);
    } catch {
        return new Set();
    }
}

function writeDismissedSet(set) {
    try {
        const list = Array.from(set).slice(-MAX_DISMISSED_IDS);
        localStorage.setItem(DISMISSED_MARKS_STORAGE_KEY, JSON.stringify(list));
    } catch {
        // Ignore storage quota / private mode errors
    }
}

function readShowHumanFlag() {
    try {
        return localStorage.getItem(SHOW_HUMAN_MARKS_KEY) === 'true';
    } catch {
        return false;
    }
}

function writeShowHumanFlag(val) {
    try {
        localStorage.setItem(SHOW_HUMAN_MARKS_KEY, val ? 'true' : 'false');
    } catch {
        // Ignore storage errors
    }
}

function readInitialAiMarkStyle() {
    if (document.documentElement.dataset.aiMarkStyle) {
        return normalizeAiMarkStyle(document.documentElement.dataset.aiMarkStyle);
    }
    try {
        const saved = JSON.parse(localStorage.getItem('dumbpad_settings') || 'null');
        if (saved && typeof saved.aiMarkStyle === 'string') {
            return normalizeAiMarkStyle(saved.aiMarkStyle);
        }
    } catch {
        // Ignore storage errors
    }
    return 'underline';
}

export function normalizeAiMarkStyle(value) {
    const clean = String(value || '').trim().toLowerCase();
    if (clean === 'heading-chip' || clean === 'off' || clean === 'underline') return clean;
    return 'underline';
}

export class CoauthorManager {
    constructor({
        getCurrentNotepad = () => null,
        getAllNotepads = () => [],
        getEditor = () => null,
        getCurrentNoteText = () => '',
        getLastToc = () => [],
        onNoteMutated = async () => {},
        onNotepadsRefresh = async () => {},
        onOrgFilterChange = () => {},
        onOpenNotepad = async () => {},
        onStyleChanged = () => {},
        onJumpToHeading = () => {},
        onTogglePin = async () => {},
        onRenameNotepad = async () => {},
        onDeleteNotepad = async () => {},
        onCopyLink = () => {},
        getActiveSectionSlug = () => '',
        onEnsureRightPanelOpen = () => {},
        onOpenThought = null,
        toaster = window.toaster
    } = {}) {
        this.getCurrentNotepad = getCurrentNotepad;
        this.getAllNotepads = getAllNotepads;
        this.getEditor = getEditor;
        this.getCurrentNoteText = getCurrentNoteText;
        this.getLastToc = getLastToc;
        this.onNoteMutated = onNoteMutated;
        this.onNotepadsRefresh = onNotepadsRefresh;
        this.onOrgFilterChange = onOrgFilterChange;
        this.onOpenNotepad = onOpenNotepad;
        this.onStyleChanged = onStyleChanged;
        this.onJumpToHeading = onJumpToHeading;
        this.onTogglePin = onTogglePin;
        this.onRenameNotepad = onRenameNotepad;
        this.onDeleteNotepad = onDeleteNotepad;
        this.onCopyLink = onCopyLink;
        this.getActiveSectionSlug = getActiveSectionSlug;
        this.onEnsureRightPanelOpen = onEnsureRightPanelOpen;
        this.onOpenThought = typeof onOpenThought === 'function' ? onOpenThought : null;
        this.toaster = toaster;
        this._drawerReturnFocus = null;
        this._kpReturnFocus = null;
        this._inFlightProposalIds = new Set();

        this.articleAiPanel = null;
        this.articleAiPanelPromise = null;

        this.markStyle = readInitialAiMarkStyle();
        document.documentElement.dataset.aiMarkStyle = this.markStyle;
        this.showHumanMarks = readShowHumanFlag();
        this.dismissedMarks = readDismissedSet();

        this.activeRightTab = 'outline'; // outline | ledger | proposals
        this.orgFilter = 'all';          // all | inbox | project | archived
        this.selectedProject = '';
        this.archivedNotepadsCache = null;
        this.orgProjectsCache = [];
        this.selectedProjectCrossItems = null;
        this.projectPickerTarget = null;

        this.currentNoteId = null;
        this.keypoints = [];
        this.ledgerEntries = [];
        this.proposals = [];

        this.focusedLedgerId = '';
        this.xraySectionSlug = '';
        this.drawerOpen = false;
        this.editingProposalId = null;
        this.popoverLedgerId = null;
        this.docMenuNoteId = null;
        this.docMenuAnchorRect = null;
        this.docMenuSource = 'topbar';
        this.kpDraft = null;
        this.noteFetchSeq = 0;

        this.bound = false;
        this.bindDom();
    }

    notify(message, type = 'success', timeoutMs = 2400) {
        const t = this.toaster || window.toaster;
        t?.show?.(message, type, false, timeoutMs);
    }

    bindDom() {
        if (this.bound) return;
        this.bound = true;

        this.rightTabsEl = document.getElementById('coauthor-right-tabs');
        this.tocStatusBarEl = document.getElementById('article-toc-status-bar');
        this.tocListEl = document.getElementById('article-toc-list');
        this.ledgerPaneEl = document.getElementById('coauthor-ledger-pane');
        this.proposalsPaneEl = document.getElementById('coauthor-proposals-pane');
        this.aiPaneEl = document.getElementById('coauthor-ai-pane');
        this.proposalTabBadgeEl = document.getElementById('coauthor-tab-proposals-badge');
        this.topbarProposalBtn = document.getElementById('coauthor-proposals-btn');
        this.topbarProposalCountEl = document.getElementById('coauthor-proposals-count');
        this.topbarDocMenuBtn = document.getElementById('coauthor-doc-menu-btn');
        this.orgFiltersEl = document.getElementById('directory-org-filters');

        this.ensureOverlayElements();

        // Right-panel 3-tab switching
        this.rightTabsEl?.addEventListener('click', (event) => {
            const btn = event.target?.closest?.('[data-coauthor-tab]');
            if (!btn) return;
            const tab = btn.dataset.coauthorTab;
            if (!tab) return;
            this.setRightTab(tab);
        });

        // Topbar & mobile proposal pill click -> toggle slide-over drawer
        const toggleDrawerFromTrigger = (trigger) => {
            if (this.drawerOpen) {
                this.closeProposalDrawer();
                return;
            }
            this.openProposalDrawer(trigger);
        };
        this.topbarProposalBtn?.addEventListener('click', () => toggleDrawerFromTrigger(this.topbarProposalBtn));
        this.mobilePillBtn?.addEventListener('click', () => toggleDrawerFromTrigger(this.mobilePillBtn));

        // Topbar ⋯ document settings & actions popover
        this.topbarDocMenuBtn?.addEventListener('click', (event) => {
            event.stopPropagation();
            const activeId = this.getCurrentNotepad()?.id || this.currentNoteId;
            if (!activeId) return;
            if (this.docMenuEl && !this.docMenuEl.hidden && this.docMenuNoteId === activeId) {
                this.closeDocMenu();
                return;
            }
            this.openDocMenu(activeId, this.topbarDocMenuBtn.getBoundingClientRect(), 'topbar');
        });

        // Left-sidebar org filters (单行清爽：全部 | 收件箱 | 归档 + 右侧紧凑 # 项目 浮层触发)
        this.orgFiltersEl?.addEventListener('click', async (event) => {
            const clearProjBtn = event.target?.closest?.('[data-org-project-clear]');
            if (clearProjBtn) {
                event.stopPropagation();
                this.closeOrgProjectMenu();
                await this.setOrgFilter('all', '');
                return;
            }
            const triggerBtn = event.target?.closest?.('[data-org-project-trigger]');
            if (triggerBtn) {
                event.stopPropagation();
                if (this.orgProjectMenuEl && !this.orgProjectMenuEl.hidden) {
                    this.closeOrgProjectMenu();
                    return;
                }
                this.openOrgProjectMenu(triggerBtn.getBoundingClientRect());
                return;
            }
            const pill = event.target?.closest?.('[data-org-filter]');
            if (!pill) return;
            const next = pill.dataset.orgFilter;
            if (!next) return;
            this.closeOrgProjectMenu();
            await this.setOrgFilter(next, '');
        });

        // Event delegation for Ledger pane
        this.ledgerPaneEl?.addEventListener('click', (event) => {
            const styleBtn = event.target?.closest?.('[data-mark-style-choice]');
            if (styleBtn) {
                this.setMarkStyle(styleBtn.dataset.markStyleChoice, { persistSetting: true });
                return;
            }
            const revertBtn = event.target?.closest?.('[data-revert-entry]');
            if (revertBtn) {
                void this.revertLedgerEntry(revertBtn.dataset.revertEntry);
                return;
            }
            const locateBtn = event.target?.closest?.('[data-locate-entry]');
            if (locateBtn) {
                this.locateLedgerEntry(locateBtn.dataset.locateEntry);
                return;
            }
            const kpDelBtn = event.target?.closest?.('[data-delete-kp]');
            if (kpDelBtn) {
                void this.deleteKeypoint(kpDelBtn.dataset.deleteKp, kpDelBtn);
            }
        });
        this.ledgerPaneEl?.addEventListener('change', (event) => {
            if (event.target?.id === 'coauthor-show-human-toggle') {
                this.showHumanMarks = Boolean(event.target.checked);
                writeShowHumanFlag(this.showHumanMarks);
                this.syncEditorDecorations();
                return;
            }
            if (event.target?.id === 'coauthor-mark-style-inline') {
                const next = normalizeAiMarkStyle(event.target.value);
                this.setMarkStyle(next, { persistSetting: true });
            }
        });
        this.ledgerPaneEl?.addEventListener('mouseover', (event) => {
            const card = event.target?.closest?.('[data-ledger-card]');
            const id = card?.dataset?.ledgerCard || '';
            if (id !== this.focusedLedgerId) {
                this.focusedLedgerId = id;
                this.syncEditorDecorations();
            }
        });
        this.ledgerPaneEl?.addEventListener('mouseleave', () => {
            if (this.focusedLedgerId) {
                this.focusedLedgerId = '';
                this.syncEditorDecorations();
            }
        });

        // Event delegation for Proposals pane & Drawer
        const handleProposalClick = (event) => {
            const acceptBtn = event.target?.closest?.('[data-accept-proposal]');
            if (acceptBtn) {
                if (acceptBtn.disabled) return;
                void this.acceptProposal(acceptBtn.dataset.acceptProposal, { triggerBtn: acceptBtn });
                return;
            }
            const editBtn = event.target?.closest?.('[data-edit-proposal]');
            if (editBtn) {
                const pid = editBtn.dataset.editProposal;
                this.editingProposalId = this.editingProposalId === pid ? null : pid;
                this.renderProposalsPane();
                if (this.drawerOpen) this.renderProposalDrawer();
                return;
            }
            const cancelEditBtn = event.target?.closest?.('[data-cancel-edit-proposal]');
            if (cancelEditBtn) {
                this.editingProposalId = null;
                this.renderProposalsPane();
                if (this.drawerOpen) this.renderProposalDrawer();
                return;
            }
            const confirmEditBtn = event.target?.closest?.('[data-confirm-edit-proposal]');
            if (confirmEditBtn) {
                if (confirmEditBtn.disabled) return;
                const pid = confirmEditBtn.dataset.confirmEditProposal;
                const card = confirmEditBtn.closest('.coauthor-card');
                const editedText = card?.querySelector?.('[data-edit-proposal-input]')?.value;
                if (typeof editedText === 'string') {
                    void this.acceptProposal(pid, { editedText, triggerBtn: confirmEditBtn });
                }
                return;
            }
            const rejectBtn = event.target?.closest?.('[data-reject-proposal]');
            if (rejectBtn) {
                if (rejectBtn.disabled) return;
                void this.rejectProposal(rejectBtn.dataset.rejectProposal, { triggerBtn: rejectBtn });
                return;
            }
            const openAllBtn = event.target?.closest?.('[data-open-proposal-drawer]');
            if (openAllBtn) {
                this.openProposalDrawer();
                return;
            }
            const jumpNoteBtn = event.target?.closest?.('[data-jump-proposal-note]');
            if (jumpNoteBtn) {
                this.closeProposalDrawer();
                void this.onOpenNotepad(jumpNoteBtn.dataset.jumpProposalNote);
                return;
            }
            const citeBtn = event.target?.closest?.('[data-jump-citation-id]');
            if (citeBtn) {
                this.jumpToCitation(citeBtn.dataset.jumpCitationType, citeBtn.dataset.jumpCitationId);
            }
        };
        this.proposalsPaneEl?.addEventListener('click', handleProposalClick);
        this.drawerEl?.addEventListener('click', handleProposalClick);

        // Editor decoration & selection menu custom events
        window.addEventListener('dumbpad:coauthor-mark-click', (event) => {
            const { ledgerId, rect } = event.detail || {};
            if (ledgerId) this.openProvenancePopover(ledgerId, rect);
        });
        window.addEventListener('dumbpad:coauthor-xray', (event) => {
            const slug = String(event.detail?.sectionSlug || '');
            if (slug !== this.xraySectionSlug) {
                this.xraySectionSlug = slug;
                this.syncEditorDecorations();
            }
        });
        window.addEventListener('dumbpad:open-keypoint-dialog', (event) => {
            const quote = String(event.detail?.quote || '').trim();
            if (!quote) return;
            this.openKeypointDialog(quote);
        });
        window.addEventListener('dumbpad:ask-article-ai', (event) => {
            const quote = String(event.detail?.quote || '').trim();
            void this.openArticleAiWithQuote(quote);
        });
        window.addEventListener('dumbpad:open-doc-menu', (event) => {
            const noteId = event.detail?.noteId;
            if (!noteId) return;
            if (this.docMenuEl && !this.docMenuEl.hidden && this.docMenuNoteId === noteId) {
                this.closeDocMenu();
                return;
            }
            this.openDocMenu(noteId, event.detail?.rect, 'sidebar');
        });
        window.addEventListener('dumbpad:open-project-picker', (event) => {
            const detail = event.detail || {};
            if (!detail.kind || !detail.id) return;
            this.openProjectPicker(detail);
        });
        window.addEventListener('proposals_update', () => {
            void this.refreshProposals();
        });
        document.addEventListener('click', (event) => {
            const thoughtProjBtn = event.target?.closest?.('[data-thought-project-btn]');
            if (thoughtProjBtn) {
                event.stopPropagation();
                let projects = [];
                try { projects = JSON.parse(thoughtProjBtn.dataset.thoughtProjects || '[]'); } catch {}
                this.openProjectPicker({
                    kind: 'thought',
                    id: thoughtProjBtn.dataset.thoughtProjectBtn,
                    title: '碎碎念',
                    projects,
                    rect: thoughtProjBtn.getBoundingClientRect()
                });
                return;
            }
            if (this.popoverEl && !this.popoverEl.hidden
                && !this.popoverEl.contains(event.target)
                && !event.target?.closest?.('.dumbpad-prov-span, .dumbpad-heading-prov-chip')) {
                this.closeProvenancePopover();
            }
            if (this.docMenuEl && !this.docMenuEl.hidden
                && !this.docMenuEl.contains(event.target)
                && !event.target?.closest?.('#coauthor-doc-menu-btn')
                && !event.target?.closest?.('.item-more-btn')) {
                this.closeDocMenu();
            }
            if (this.projectPickerEl && !this.projectPickerEl.hidden
                && !this.projectPickerEl.contains(event.target)
                && !event.target?.closest?.('[data-canvas-action="projects"]')
                && !event.target?.closest?.('[data-thought-project-btn]')) {
                this.closeProjectPicker();
            }
            if (this.orgProjectMenuEl && !this.orgProjectMenuEl.hidden
                && !this.orgProjectMenuEl.contains(event.target)
                && !event.target?.closest?.('[data-org-project-trigger]')) {
                this.closeOrgProjectMenu();
            }
        });
        document.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape') return;
            if (this.orgProjectMenuEl && !this.orgProjectMenuEl.hidden) {
                event.preventDefault();
                event.stopPropagation();
                this.closeOrgProjectMenu();
                return;
            }
            if (this.projectPickerEl && !this.projectPickerEl.hidden) {
                event.preventDefault();
                event.stopPropagation();
                this.closeProjectPicker();
                return;
            }
            if (this.docMenuEl && !this.docMenuEl.hidden) {
                event.preventDefault();
                event.stopPropagation();
                this.closeDocMenu();
                return;
            }
            if (this.popoverEl && !this.popoverEl.hidden) {
                event.preventDefault();
                event.stopPropagation();
                this.closeProvenancePopover();
                return;
            }
            if (this.kpModalEl && !this.kpModalEl.hidden) {
                event.preventDefault();
                event.stopPropagation();
                this.closeKeypointDialog();
                return;
            }
            if (this.drawerOpen && this.drawerEl && !this.drawerEl.hidden) {
                event.preventDefault();
                event.stopPropagation();
                this.closeProposalDrawer();
            }
        });
        const dismissAnchoredPopovers = () => {
            if (this.popoverEl && !this.popoverEl.hidden) this.closeProvenancePopover();
            if (this.docMenuEl && !this.docMenuEl.hidden) this.closeDocMenu();
            if (this.projectPickerEl && !this.projectPickerEl.hidden) this.closeProjectPicker();
            if (this.orgProjectMenuEl && !this.orgProjectMenuEl.hidden) this.closeOrgProjectMenu();
        };
        window.addEventListener('resize', dismissAnchoredPopovers, { passive: true });
        window.addEventListener('scroll', (event) => {
            const target = event?.target;
            if (target && (this.docMenuEl?.contains(target) || this.projectPickerEl?.contains(target) || this.orgProjectMenuEl?.contains(target) || this.popoverEl?.contains(target))) {
                return;
            }
            dismissAnchoredPopovers();
        }, { capture: true, passive: true });
    }

    ensureOverlayElements() {
        // Mobile floating proposal pill
        let mobilePill = document.getElementById('coauthor-mobile-pill');
        if (!mobilePill) {
            mobilePill = document.createElement('button');
            mobilePill.id = 'coauthor-mobile-pill';
            mobilePill.type = 'button';
            mobilePill.className = 'coauthor-mobile-pill';
            mobilePill.hidden = true;
            document.body.appendChild(mobilePill);
        }
        this.mobilePillBtn = mobilePill;

        // Slide-over Proposal Review Drawer
        let drawerBackdrop = document.getElementById('coauthor-proposal-drawer');
        if (!drawerBackdrop) {
            drawerBackdrop = document.createElement('div');
            drawerBackdrop.id = 'coauthor-proposal-drawer';
            drawerBackdrop.className = 'coauthor-drawer-backdrop';
            drawerBackdrop.hidden = true;
            drawerBackdrop.innerHTML = `
                <div class="coauthor-drawer" role="dialog" aria-modal="true" aria-label="待确认 AI 修改提案">
                    <div class="coauthor-drawer-head">
                        <div>
                            <div class="coauthor-drawer-title">✦ 待确认 AI 修改提案</div>
                            <div class="coauthor-drawer-sub">审阅对比后再决定是否写入正文，接受后自动记入可撤回账本</div>
                        </div>
                        <button type="button" class="coauthor-btn" data-close-drawer>关闭</button>
                    </div>
                    <div id="coauthor-drawer-body" class="coauthor-drawer-body"></div>
                </div>
            `;
            drawerBackdrop.addEventListener('click', (event) => {
                if (event.target === drawerBackdrop || event.target?.closest?.('[data-close-drawer]')) {
                    this.closeProposalDrawer();
                }
            });
            document.body.appendChild(drawerBackdrop);
        }
        this.drawerEl = drawerBackdrop;
        this.drawerBodyEl = drawerBackdrop.querySelector('#coauthor-drawer-body');

        // Provenance click popover
        let popover = document.getElementById('coauthor-prov-popover');
        if (!popover) {
            popover = document.createElement('div');
            popover.id = 'coauthor-prov-popover';
            popover.className = 'coauthor-popover';
            popover.hidden = true;
            popover.addEventListener('click', (event) => {
                event.stopPropagation();
                const dismissBtn = event.target?.closest?.('[data-dismiss-mark]');
                if (dismissBtn) {
                    this.dismissMark(dismissBtn.dataset.dismissMark);
                    return;
                }
                const revertBtn = event.target?.closest?.('[data-popover-revert]');
                if (revertBtn) {
                    const entryId = revertBtn.dataset.popoverRevert;
                    this.closeProvenancePopover();
                    void this.revertLedgerEntry(entryId);
                }
            });
            document.body.appendChild(popover);
        }
        this.popoverEl = popover;

        // Keypoint quick-create modal
        let kpModal = document.getElementById('coauthor-kp-dialog');
        if (!kpModal) {
            kpModal = document.createElement('div');
            kpModal.id = 'coauthor-kp-dialog';
            kpModal.className = 'coauthor-modal-backdrop';
            kpModal.hidden = true;
            kpModal.innerHTML = `
                <div class="coauthor-modal" role="dialog" aria-modal="true" aria-label="标为侧车关键点">
                    <div style="font-weight:700;font-size:14px;">标为关键点</div>
                    <div id="coauthor-kp-quote" class="coauthor-modal-quote"></div>
                    <input id="coauthor-kp-label" type="text" maxlength="120" placeholder="输入简短关键点标签" />
                    <select id="coauthor-kp-role" aria-label="关键点角色">
                        <option value="decision">decision（决策结论）</option>
                        <option value="fact">fact（关键事实）</option>
                        <option value="todo">todo（行动待办）</option>
                        <option value="keypoint" selected>keypoint（一般要点）</option>
                    </select>
                    <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px;">
                        <button type="button" class="coauthor-btn" data-kp-cancel>取消</button>
                        <button type="button" class="coauthor-btn is-primary" data-kp-save>保存关键点</button>
                    </div>
                </div>
            `;
            kpModal.addEventListener('click', (event) => {
                if (event.target === kpModal || event.target?.closest?.('[data-kp-cancel]')) {
                    this.closeKeypointDialog();
                    return;
                }
                if (event.target?.closest?.('[data-kp-save]')) {
                    void this.submitKeypointDialog();
                }
            });
            kpModal.querySelector('#coauthor-kp-label')?.addEventListener('keydown', (event) => {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    void this.submitKeypointDialog();
                }
            });
            document.body.appendChild(kpModal);
        }
        this.kpModalEl = kpModal;

        // Flomo-inspired Document Settings & Actions Popover (⋯)
        let docMenu = document.getElementById('coauthor-doc-menu');
        if (!docMenu) {
            docMenu = document.createElement('div');
            docMenu.id = 'coauthor-doc-menu';
            docMenu.className = 'coauthor-doc-menu';
            docMenu.setAttribute('role', 'dialog');
            docMenu.setAttribute('aria-label', '文档设置与操作');
            docMenu.hidden = true;
            docMenu.addEventListener('click', (event) => {
                event.stopPropagation();
                void this.handleDocMenuClick(event);
            });
            docMenu.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' && event.target?.id === 'coauthor-doc-proj-input') {
                    event.preventDefault();
                    void this.submitDocMenuProjectInput();
                }
            });
            document.body.appendChild(docMenu);
        }
        this.docMenuEl = docMenu;

        // Compact Cross-Domain Project Picker Popover (for Canvases & Thoughts)
        let projectPicker = document.getElementById('coauthor-project-picker');
        if (!projectPicker) {
            projectPicker = document.createElement('div');
            projectPicker.id = 'coauthor-project-picker';
            projectPicker.className = 'coauthor-doc-menu';
            projectPicker.setAttribute('role', 'dialog');
            projectPicker.setAttribute('aria-label', '设置归属项目');
            projectPicker.hidden = true;
            projectPicker.addEventListener('click', (event) => {
                event.stopPropagation();
                void this.handleProjectPickerClick(event);
            });
            projectPicker.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' && event.target?.id === 'coauthor-picker-proj-input') {
                    event.preventDefault();
                    void this.submitProjectPickerInput();
                }
            });
            document.body.appendChild(projectPicker);
        }
        this.projectPickerEl = projectPicker;

        // Custom Apple-style #Project filter popover anchored to left-sidebar single-row bar
        let orgProjectMenu = document.getElementById('coauthor-org-project-menu');
        if (!orgProjectMenu) {
            orgProjectMenu = document.createElement('div');
            orgProjectMenu.id = 'coauthor-org-project-menu';
            orgProjectMenu.className = 'coauthor-org-project-menu';
            orgProjectMenu.setAttribute('role', 'menu');
            orgProjectMenu.setAttribute('aria-label', '按项目筛选');
            orgProjectMenu.hidden = true;
            orgProjectMenu.addEventListener('click', async (event) => {
                event.stopPropagation();
                const item = event.target?.closest?.('[data-org-project]');
                if (!item) return;
                const project = item.dataset.orgProject || '';
                const isSame = this.orgFilter === 'project' && this.selectedProject === project;
                this.closeOrgProjectMenu();
                await this.setOrgFilter(isSame ? 'all' : 'project', isSame ? '' : project);
            });
            document.body.appendChild(orgProjectMenu);
        }
        this.orgProjectMenuEl = orgProjectMenu;

        // Cross-domain project items container right under #directory-tree
        const treeEl = document.getElementById('directory-tree');
        let crossEl = document.getElementById('coauthor-project-cross-items');
        if (!crossEl && treeEl && treeEl.parentElement) {
            crossEl = document.createElement('div');
            crossEl.id = 'coauthor-project-cross-items';
            crossEl.className = 'coauthor-project-cross';
            crossEl.hidden = true;
            crossEl.addEventListener('click', (event) => {
                const btn = event.target?.closest?.('[data-cross-kind]');
                if (!btn) return;
                this.jumpToCitation(btn.dataset.crossKind, btn.dataset.crossId);
            });
            treeEl.insertAdjacentElement('afterend', crossEl);
        }
        this.projectCrossEl = crossEl;
    }

    setMarkStyle(style, { persistSetting = false } = {}) {
        const next = normalizeAiMarkStyle(style);
        this.markStyle = next;
        document.documentElement.dataset.aiMarkStyle = next;
        if (persistSetting) {
            this.onStyleChanged(next);
        }
        this.syncEditorDecorations();
        this.renderLedgerPane();
    }

    async ensureArticleAiPanel() {
        if (this.articleAiPanel) return this.articleAiPanel;
        if (!this.articleAiPanelPromise) {
            this.articleAiPanelPromise = import('./article-ai-panel.js').then(({ ArticleAiPanel }) => {
                this.articleAiPanel = new ArticleAiPanel({
                    paneEl: this.aiPaneEl,
                    coauthorManager: this,
                    getCurrentNotepad: () => this.getCurrentNotepad(),
                    getActiveSectionSlug: () => this.getActiveSectionSlug(),
                    notify: (msg, type, timeout) => this.notify(msg, type, timeout)
                });
                return this.articleAiPanel;
            }).catch((err) => {
                this.articleAiPanelPromise = null;
                throw err;
            });
        }
        return this.articleAiPanelPromise;
    }

    async openArticleAiWithQuote(quote = '') {
        this.onEnsureRightPanelOpen();
        this.setRightTab('ai');
        try {
            const panel = await this.ensureArticleAiPanel();
            await panel.mount();
            if (quote) {
                panel.attachSelection(quote);
            } else {
                this.aiPaneEl?.querySelector('#coauthor-ai-input')?.focus?.();
            }
        } catch (_err) {
            this.notify('内置 AI 面板加载失败', 'error');
        }
    }

    setRightTab(tab) {
        if (!['outline', 'ledger', 'proposals', 'ai'].includes(tab)) return;
        this.activeRightTab = tab;
        this.rightTabsEl?.querySelectorAll('[data-coauthor-tab]').forEach(btn => {
            const active = btn.dataset.coauthorTab === tab;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-selected', String(active));
        });
        if (this.tocStatusBarEl) this.tocStatusBarEl.hidden = tab !== 'outline';
        if (this.tocListEl) this.tocListEl.hidden = tab !== 'outline';
        if (this.ledgerPaneEl) this.ledgerPaneEl.hidden = tab !== 'ledger';
        if (this.proposalsPaneEl) this.proposalsPaneEl.hidden = tab !== 'proposals';
        if (this.aiPaneEl) this.aiPaneEl.hidden = tab !== 'ai';
        const sidebarRight = document.getElementById('sidebar-right');
        if (sidebarRight) sidebarRight.dataset.coauthorTab = tab;

        if (tab === 'ledger') this.renderLedgerPane();
        if (tab === 'proposals') this.renderProposalsPane();
        if (tab === 'ai') {
            void this.ensureArticleAiPanel().then(panel => panel.mount()).catch(() => {});
        }
    }

    onActiveSectionChanged(slug) {
        this.articleAiPanel?.updateActiveSectionBadge?.(String(slug || ''));
    }

    async onNoteOpened(noteId) {
        this.currentNoteId = noteId || null;
        this.closeProvenancePopover();
        this.closeDocMenu();
        this.articleAiPanel?.onNoteChanged();
        if (!noteId) {
            this.keypoints = [];
            this.ledgerEntries = [];
            this.syncEditorDecorations();
            this.renderLedgerPane();
            this.renderProposalsPane();
            return;
        }
        await this.refreshCurrentNoteSidecar(noteId);
    }

    async refreshCurrentNoteSidecar(noteId = this.currentNoteId) {
        if (!noteId) return;
        const seq = ++this.noteFetchSeq;
        try {
            const [kpRes, ledRes] = await Promise.all([
                fetch(`/api/notes/${encodeURIComponent(noteId)}/keypoints`, { cache: 'no-store', credentials: 'same-origin' }),
                fetch(`/api/notes/${encodeURIComponent(noteId)}/ledger?limit=50`, { cache: 'no-store', credentials: 'same-origin' })
            ]);
            if (seq !== this.noteFetchSeq || noteId !== this.currentNoteId) return;
            const kpData = kpRes.ok ? await kpRes.json() : { keypoints: [] };
            const ledData = ledRes.ok ? await ledRes.json() : { entries: [] };
            this.keypoints = Array.isArray(kpData.keypoints) ? kpData.keypoints : [];
            this.ledgerEntries = Array.isArray(ledData.entries) ? ledData.entries : [];
            this.syncEditorDecorations();
            this.decorateTocList(this.tocListEl);
            this.renderLedgerPane();
            this.renderProposalsPane();
        } catch (_err) {
            // Silent degrade: offline or unauthenticated state never blocks editing
        }
    }

    async refreshProposals() {
        try {
            const res = await fetch('/api/proposals?status=pending&limit=50', {
                cache: 'no-store',
                credentials: 'same-origin'
            });
            if (!res.ok) return;
            const data = await res.json();
            this.proposals = Array.isArray(data.proposals) ? data.proposals : [];
            this.updateProposalBadges();
            this.renderProposalsPane();
            if (this.activeRightTab === 'ai') this.articleAiPanel?.render();
            if (this.drawerOpen) this.renderProposalDrawer();
        } catch (_err) {
            // Non-blocking
        }
    }

    updateProposalBadges() {
        const count = this.proposals.length;
        if (this.topbarProposalBtn) {
            this.topbarProposalBtn.hidden = count === 0;
        }
        if (this.topbarProposalCountEl) {
            this.topbarProposalCountEl.textContent = String(count);
        }
        if (this.mobilePillBtn) {
            this.mobilePillBtn.hidden = count === 0;
            this.mobilePillBtn.textContent = `✦ AI 提案 ${count}`;
        }
        if (this.proposalTabBadgeEl) {
            this.proposalTabBadgeEl.hidden = count === 0;
            this.proposalTabBadgeEl.textContent = String(count);
        }
    }

    syncEditorDecorations() {
        const editor = this.getEditor();
        if (!editor || typeof editor.setCoauthorDecorations !== 'function') return;
        const toc = this.getLastToc() || [];
        editor.setCoauthorDecorations({
            style: this.markStyle,
            showHuman: this.showHumanMarks,
            dismissedSet: this.dismissedMarks,
            focusedLedgerId: this.focusedLedgerId,
            xraySectionSlug: this.xraySectionSlug,
            ledgerEntries: this.ledgerEntries,
            keypoints: this.keypoints,
            headingIds: toc.map(item => item.id)
        });
    }

    // Inject sidecar Keypoint sub-items under their matching heading inside #article-toc-list
    decorateTocList(tocList = this.tocListEl) {
        if (!tocList) return;
        tocList.querySelectorAll('.toc-item.keypoint-entry').forEach(el => el.remove());
        if (!this.keypoints.length) return;

        const roleLabelMap = { decision: '决策', fact: '事实', todo: '待办', keypoint: '要点' };
        const headingRows = new Map();
        tocList.querySelectorAll('.toc-item[data-heading-id]').forEach(el => {
            headingRows.set(el.dataset.headingId, el);
        });

        for (const kp of this.keypoints) {
            const slug = kp?.located?.sectionSlug || kp?.sectionSlug || '';
            const anchorRow = headingRows.get(slug) || tocList.querySelector('.toc-item[data-heading-id]');
            if (!anchorRow) continue;

            const row = document.createElement('div');
            row.className = 'toc-item keypoint-entry';
            row.dataset.kpId = kp.id;
            row.title = `关键点 (${roleLabelMap[kp.role] || '要点'})：${kp.quote || ''}`;
            row.innerHTML = `
                <span class="toc-level-badge kp-badge" aria-hidden="true">${escapeHtml(roleLabelMap[kp.role] || '要点')}</span>
                <span class="toc-item-text">${escapeHtml(kp.label || kp.quote || '')}</span>
            `;
            row.addEventListener('click', () => {
                const targetText = kp?.located?.currentText || kp?.located?.text || kp?.quote || '';
                const editor = this.getEditor();
                if (editor?.jumpToCoauthorRange?.(targetText)) return;
                if (slug) this.onJumpToHeading(slug);
            });
            anchorRow.insertAdjacentElement('afterend', row);
        }
    }

    async refreshOrgProjects() {
        try {
            const res = await fetch('/api/organization/projects', { cache: 'no-store', credentials: 'same-origin' });
            if (!res.ok) return;
            const data = await res.json();
            this.orgProjectsCache = Array.isArray(data.projects) ? data.projects : [];
            this.renderOrgFilters();
            if (this.orgFilter === 'project' && this.selectedProject) {
                this.renderProjectCrossItems();
            }
        } catch {
            // Non-blocking
        }
    }

    collectOrgProjectCounts(notepads = this.getAllNotepads()) {
        const list = Array.isArray(notepads) ? notepads : [];
        const projectCounts = new Map();
        for (const np of list) {
            for (const p of Array.isArray(np?.projects) ? np.projects : []) {
                if (p) projectCounts.set(p, (projectCounts.get(p) || 0) + 1);
            }
        }
        for (const bucket of Array.isArray(this.orgProjectsCache) ? this.orgProjectsCache : []) {
            if (!bucket?.name) continue;
            const existing = projectCounts.get(bucket.name) || 0;
            projectCounts.set(bucket.name, Math.max(existing, Number(bucket.total) || existing));
        }
        return projectCounts;
    }

    openOrgProjectMenu(rect) {
        if (!this.orgProjectMenuEl) return;
        this.closeDocMenu();
        this.closeProjectPicker();
        const projectCounts = this.collectOrgProjectCounts();
        const projects = Array.from(projectCounts.keys()).sort((a, b) => a.localeCompare(b));
        if (!projects.length) return;
        this.orgProjectMenuEl.innerHTML = `
            <div class="org-proj-menu-head">按项目筛选（含文章 · 画布 · 碎碎念）</div>
            ${projects.map(p => {
                const active = this.orgFilter === 'project' && this.selectedProject === p;
                const cnt = projectCounts.get(p) || 0;
                return `<button type="button" class="org-proj-menu-item ${active ? 'is-active' : ''}" role="menuitemradio" aria-checked="${active}" data-org-project="${escapeHtml(p)}">
                    <span class="org-proj-menu-name">${TAG_ICON_SVG}<span>${escapeHtml(p)}</span></span>
                    <span class="org-proj-menu-count">${cnt}</span>
                </button>`;
            }).join('')}
        `;
        this.orgProjectMenuEl.hidden = false;
        const menuW = this.orgProjectMenuEl.offsetWidth || 210;
        const left = Math.max(10, Math.min((window.innerWidth || 1280) - menuW - 10, (rect?.right || 220) - menuW));
        const top = (rect?.bottom || 84) + 6;
        this.orgProjectMenuEl.style.left = `${Math.round(left)}px`;
        this.orgProjectMenuEl.style.top = `${Math.round(top)}px`;
    }

    closeOrgProjectMenu() {
        if (this.orgProjectMenuEl) this.orgProjectMenuEl.hidden = true;
    }

    renderOrgFilters(notepads = this.getAllNotepads()) {
        if (!this.orgFiltersEl) return;
        const list = Array.isArray(notepads) ? notepads : [];
        const inboxCount = list.filter(n => (n?.status || 'active') === 'inbox').length;
        const projectCounts = this.collectOrgProjectCounts(list);
        const projects = Array.from(projectCounts.keys()).sort((a, b) => a.localeCompare(b));
        const hasActiveProj = this.orgFilter === 'project' && Boolean(this.selectedProject);

        let projectBtnHtml = '';
        if (projects.length) {
            if (hasActiveProj) {
                projectBtnHtml = `
                    <span class="org-proj-active-group">
                        <button type="button" class="org-project-trigger is-active" data-org-project-trigger title="切换筛选项目">${TAG_ICON_SVG}<span>${escapeHtml(this.selectedProject)}</span></button>
                        <button type="button" class="org-project-clear" data-org-project-clear aria-label="清除项目筛选" title="清除项目筛选">×</button>
                    </span>`;
            } else {
                projectBtnHtml = `<button type="button" class="org-project-trigger is-icon-only" data-org-project-trigger aria-haspopup="menu" aria-label="按项目筛选（${projects.length} 个项目）" title="按项目筛选（${projects.length} 个项目）">${TAG_ICON_SVG}</button>`;
            }
        }

        this.orgFiltersEl.innerHTML = `
            <div class="org-filter-tabs-row">
                <div class="org-filter-primary-group">
                    <button type="button" class="org-filter-pill ${this.orgFilter === 'all' ? 'is-active' : ''}" data-org-filter="all" title="查看所有活跃文章">全部</button>
                    <button type="button" class="org-filter-pill ${this.orgFilter === 'inbox' ? 'is-active' : ''}" data-org-filter="inbox" title="刚记录、尚未整理归类的收件箱文章">收件箱${inboxCount ? ` ${inboxCount}` : ''}</button>
                    <button type="button" class="org-filter-pill ${this.orgFilter === 'archived' ? 'is-active' : ''}" data-org-filter="archived" title="已完结收起的归档文章">归档</button>
                </div>
                ${projectBtnHtml}
            </div>
        `;
    }

    renderProjectCrossItems() {
        if (!this.projectCrossEl) return;
        if (this.orgFilter !== 'project' || !this.selectedProject) {
            this.projectCrossEl.hidden = true;
            this.projectCrossEl.innerHTML = '';
            return;
        }
        const target = this.selectedProject.toLowerCase();
        const bucket = (this.orgProjectsCache || []).find(b => String(b?.name || '').toLowerCase() === target);
        const items = Array.isArray(bucket?.items) ? bucket.items : [];
        const canvases = items.filter(i => i.kind === 'canvas');
        const thoughts = items.filter(i => i.kind === 'thought');
        if (!canvases.length && !thoughts.length) {
            this.projectCrossEl.hidden = true;
            this.projectCrossEl.innerHTML = '';
            return;
        }
        const canvasHtml = canvases.length
            ? `<div class="coauthor-cross-group">
                <div class="coauthor-cross-head"><span>关联画布</span><span>${canvases.length}</span></div>
                ${canvases.map(c => `<button type="button" class="coauthor-cross-item" data-cross-kind="canvas" data-cross-id="${escapeHtml(c.id)}"><span aria-hidden="true">🎨</span><span class="coauthor-cross-title">${escapeHtml(c.title || '未命名画布')}</span></button>`).join('')}
               </div>`
            : '';
        const thoughtHtml = thoughts.length
            ? `<div class="coauthor-cross-group">
                <div class="coauthor-cross-head"><span>关联碎碎念</span><span>${thoughts.length}</span></div>
                ${thoughts.map(t => `<button type="button" class="coauthor-cross-item" data-cross-kind="thought" data-cross-id="${escapeHtml(t.id)}"><span aria-hidden="true">💡</span><span class="coauthor-cross-title">${escapeHtml(t.title || '碎碎念')}</span></button>`).join('')}
               </div>`
            : '';
        this.projectCrossEl.innerHTML = canvasHtml + thoughtHtml;
        this.projectCrossEl.hidden = false;
    }

    async setOrgFilter(filter, project = '') {
        this.orgFilter = filter || 'all';
        this.selectedProject = filter === 'project' ? project : '';
        if (this.orgFilter === 'archived') {
            try {
                const res = await fetch('/api/notepads?status=archived', { cache: 'no-store', credentials: 'same-origin' });
                if (res.ok) {
                    const data = await res.json();
                    this.archivedNotepadsCache = Array.isArray(data.notepads_list) ? data.notepads_list : [];
                }
            } catch {
                this.archivedNotepadsCache = [];
            }
        }
        if (this.orgFilter === 'project' && this.selectedProject) {
            await this.refreshOrgProjects();
        }
        this.renderOrgFilters();
        this.onOrgFilterChange({ filter: this.orgFilter, project: this.selectedProject });
        this.renderProjectCrossItems();
    }

    filterNotepadsForSidebar(notepads = []) {
        if (this.orgFilter === 'archived') {
            return Array.isArray(this.archivedNotepadsCache) ? this.archivedNotepadsCache : [];
        }
        const list = Array.isArray(notepads) ? notepads : [];
        if (this.orgFilter === 'inbox') {
            return list.filter(n => (n?.status || 'active') === 'inbox');
        }
        if (this.orgFilter === 'project' && this.selectedProject) {
            const target = this.selectedProject.toLowerCase();
            return list.filter(n => Array.isArray(n?.projects) && n.projects.some(p => String(p).toLowerCase() === target));
        }
        return list;
    }

    getSidebarFilterResult(notepads = []) {
        const list = this.filterNotepadsForSidebar(notepads);
        const key = `${this.orgFilter}:${this.selectedProject || ''}`;
        let groupLabel = '';
        if (this.orgFilter === 'inbox') groupLabel = '待整理收件箱';
        else if (this.orgFilter === 'project' && this.selectedProject) groupLabel = `#${this.selectedProject}`;
        else if (this.orgFilter === 'archived') groupLabel = '已归档文章';
        return { list, key, groupLabel };
    }

    findNotepadById(noteId) {
        if (!noteId) return null;
        const active = (this.getAllNotepads() || []).find(item => item?.id === noteId);
        if (active) return active;
        const archived = (this.archivedNotepadsCache || []).find(item => item?.id === noteId);
        return archived || null;
    }

    getAllWorkspaceProjects() {
        const set = new Set();
        for (const np of this.getAllNotepads() || []) {
            for (const p of Array.isArray(np?.projects) ? np.projects : []) {
                if (p) set.add(p);
            }
        }
        for (const bucket of Array.isArray(this.orgProjectsCache) ? this.orgProjectsCache : []) {
            if (bucket?.name) set.add(bucket.name);
        }
        return Array.from(set).sort((a, b) => a.localeCompare(b));
    }

    openProjectPicker({ kind, id, title = '', projects = [], rect = null }) {
        if (!this.projectPickerEl || !kind || !id) return;
        this.closeDocMenu();
        this.closeProvenancePopover();
        this.projectPickerTarget = {
            kind,
            id,
            title,
            projects: Array.isArray(projects) ? [...projects] : [],
            rect
        };
        this.renderProjectPicker();
        this.projectPickerEl.hidden = false;
        const menuWidth = this.projectPickerEl.offsetWidth || 260;
        const menuHeight = this.projectPickerEl.offsetHeight || 200;
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 800;
        const left = rect
            ? Math.max(12, Math.min(vw - menuWidth - 12, vw < 768 ? Math.round((vw - menuWidth) / 2) : rect.right + 10))
            : Math.round((vw - menuWidth) / 2);
        const top = rect
            ? Math.max(12, Math.min(vh - menuHeight - 12, rect.top))
            : 120;
        this.projectPickerEl.style.left = `${Math.round(left)}px`;
        this.projectPickerEl.style.top = `${Math.round(top)}px`;
    }

    closeProjectPicker() {
        this.projectPickerTarget = null;
        if (this.projectPickerEl) this.projectPickerEl.hidden = true;
    }

    renderProjectPicker() {
        if (!this.projectPickerEl || !this.projectPickerTarget) return;
        const { kind, title, projects } = this.projectPickerTarget;
        const lower = new Set(projects.map(p => String(p).toLowerCase()));
        const quickPick = this.getAllWorkspaceProjects().filter(p => !lower.has(p.toLowerCase())).slice(0, 6);
        const kindLabel = kind === 'canvas' ? '画布' : '碎碎念';
        this.projectPickerEl.innerHTML = `
            <div class="doc-menu-section" style="border-bottom:none;padding-bottom:2px;">
                <div class="doc-menu-section-label">归属项目 · ${kindLabel}${title ? `（${escapeHtml(title.slice(0, 18))}）` : ''}</div>
                <div class="doc-menu-projects-wrap">
                    ${projects.length
                        ? projects.map(p => `<span class="doc-menu-proj-chip">#${escapeHtml(p)}<button type="button" data-picker-remove-project="${escapeHtml(p)}" aria-label="移除项目 ${escapeHtml(p)}">×</button></span>`).join('')
                        : '<span class="doc-menu-hint" style="padding:0;">未关联项目</span>'}
                </div>
                ${quickPick.length ? `<div class="doc-menu-projects-wrap" style="margin-top:2px;">${quickPick.map(p => `<button type="button" class="coauthor-btn" style="padding:2px 7px;font-size:10.5px;" data-picker-pick-project="${escapeHtml(p)}">+ #${escapeHtml(p)}</button>`).join('')}</div>` : ''}
                <div class="doc-menu-proj-add">
                    <input id="coauthor-picker-proj-input" class="doc-menu-proj-input" type="text" placeholder="输入项目名回车添加" aria-label="添加归属项目" />
                    <button type="button" class="coauthor-btn" data-picker-add-project>添加</button>
                </div>
            </div>
        `;
    }

    async saveProjectPickerProjects(nextProjects) {
        const target = this.projectPickerTarget;
        if (!target) return;
        const url = target.kind === 'canvas'
            ? `/api/canvases/${encodeURIComponent(target.id)}`
            : `/api/thoughts/${encodeURIComponent(target.id)}/meta`;
        try {
            const res = await fetch(url, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({ projects: nextProjects })
            });
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                this.notify(err.error || '更新归属项目失败', 'error', 2200);
                return;
            }
            target.projects = nextProjects;
            this.renderProjectPicker();
            this.notify('已更新归属项目', 'success', 1500);
            void this.refreshOrgProjects();
        } catch (err) {
            this.notify(`更新归属项目失败：${err.message}`, 'error', 2200);
        }
    }

    async handleProjectPickerClick(event) {
        const target = this.projectPickerTarget;
        if (!target) return;
        const rem = event.target?.closest?.('[data-picker-remove-project]');
        if (rem) {
            const name = rem.dataset.pickerRemoveProject;
            await this.saveProjectPickerProjects(target.projects.filter(p => p !== name));
            return;
        }
        const pick = event.target?.closest?.('[data-picker-pick-project]');
        if (pick) {
            const name = String(pick.dataset.pickerPickProject || '').trim();
            if (name && !target.projects.some(p => p.toLowerCase() === name.toLowerCase())) {
                await this.saveProjectPickerProjects([...target.projects, name]);
            }
            return;
        }
        if (event.target?.closest?.('[data-picker-add-project]')) {
            await this.submitProjectPickerInput();
        }
    }

    async submitProjectPickerInput() {
        const target = this.projectPickerTarget;
        if (!target || !this.projectPickerEl) return;
        const input = this.projectPickerEl.querySelector('#coauthor-picker-proj-input');
        const raw = String(input?.value || '').trim();
        if (!raw) return;
        const additions = raw.split(/[,，]/).map(s => s.trim().replace(/^#+/, '')).filter(Boolean);
        const next = [...target.projects];
        const lower = new Set(next.map(p => p.toLowerCase()));
        for (const item of additions) {
            if (!lower.has(item.toLowerCase())) {
                next.push(item);
                lower.add(item.toLowerCase());
            }
        }
        if (input) input.value = '';
        await this.saveProjectPickerProjects(next);
    }

    openDocMenu(noteId, rect = null, source = 'topbar') {
        if (!this.docMenuEl || !noteId) return;
        const pad = this.findNotepadById(noteId);
        if (!pad) return;
        this.closeProvenancePopover();
        this.docMenuNoteId = noteId;
        this.docMenuAnchorRect = rect || null;
        this.docMenuSource = source || 'topbar';
        this.renderDocMenu();
        this.docMenuEl.hidden = false;
        this.topbarDocMenuBtn?.setAttribute('aria-expanded', source === 'topbar' ? 'true' : 'false');
        this.positionDocMenu(rect, this.docMenuSource);
    }

    positionDocMenu(rect, source = this.docMenuSource) {
        if (!this.docMenuEl) return;
        const menuWidth = this.docMenuEl.offsetWidth || 268;
        const menuHeight = this.docMenuEl.offsetHeight || 380;
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 800;
        const margin = 12;

        let left;
        let top;
        if (vw < 768) {
            left = Math.max(margin, Math.round((vw - menuWidth) / 2));
            top = rect ? rect.bottom + 8 : 64;
            if (top + menuHeight > vh - margin) {
                const aboveTop = rect ? rect.top - menuHeight - 8 : Math.round((vh - menuHeight) / 2);
                top = aboveTop >= margin ? aboveTop : Math.max(margin, Math.round((vh - menuHeight) / 2));
            }
        } else if (source === 'sidebar' && rect) {
            left = rect.right + 14;
            if (left + menuWidth > vw - margin) {
                left = Math.max(margin, rect.left - menuWidth - 10);
            }
            top = Math.max(margin, Math.min(vh - menuHeight - margin, rect.top - 8));
        } else {
            left = rect ? rect.right - menuWidth : (vw - menuWidth - 16);
            left = Math.max(margin, Math.min(vw - menuWidth - margin, left));
            top = rect ? rect.bottom + 6 : 52;
            if (top + menuHeight > vh - margin) {
                const aboveTop = rect ? rect.top - menuHeight - 6 : (vh - menuHeight - margin);
                top = aboveTop >= margin ? aboveTop : Math.max(margin, vh - menuHeight - margin);
            }
        }
        this.docMenuEl.style.left = `${Math.round(left)}px`;
        this.docMenuEl.style.top = `${Math.round(top)}px`;
    }

    closeDocMenu() {
        this.docMenuNoteId = null;
        this.docMenuAnchorRect = null;
        this.docMenuSource = 'topbar';
        if (this.docMenuEl) this.docMenuEl.hidden = true;
        this.topbarDocMenuBtn?.setAttribute('aria-expanded', 'false');
    }

    renderDocMenu() {
        if (!this.docMenuEl || !this.docMenuNoteId) return;
        const pad = this.findNotepadById(this.docMenuNoteId);
        if (!pad) {
            this.closeDocMenu();
            return;
        }
        const isPinned = pad.pinned === true;
        const noteType = String(pad.type || 'scratch').toLowerCase();
        const noteStatus = String(pad.status || 'active').toLowerCase();
        const isArchived = noteStatus === 'archived';
        const projects = Array.isArray(pad.projects) ? pad.projects : [];
        const lowerProjs = new Set(projects.map(p => String(p).toLowerCase()));
        const quickPickProjects = this.getAllWorkspaceProjects()
            .filter(p => !lowerProjs.has(p.toLowerCase()))
            .slice(0, 6);
        const typeMeta = DOC_TYPE_OPTIONS.find(o => o.value === noteType) || DOC_TYPE_OPTIONS[0];
        const isCurrent = pad.id === this.currentNoteId;
        const charCount = isCurrent ? countReadableChars(this.getCurrentNoteText()) : null;
        const canDelete = pad.id !== 'default';

        this.docMenuEl.innerHTML = `
            <div class="doc-menu-quick-grid">
                <button type="button" class="doc-menu-quick-btn ${isPinned ? 'is-active' : ''}" data-doc-quick="pin" title="${isPinned ? '取消置顶' : '置顶文章'}">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"></path><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 1-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"></path></svg>
                    <span>${isPinned ? '取消置顶' : '置顶'}</span>
                </button>
                <button type="button" class="doc-menu-quick-btn" data-doc-quick="rename" title="重命名文章">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path></svg>
                    <span>重命名</span>
                </button>
                <button type="button" class="doc-menu-quick-btn ${isArchived ? 'is-active' : ''}" data-doc-quick="archive" title="${isArchived ? '取消归档恢复活跃' : '移入归档抽屉'}">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="4" rx="1"></rect><path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8"></path><path d="M10 12h4"></path></svg>
                    <span>${isArchived ? '取消归档' : '归档'}</span>
                </button>
                <button type="button" class="doc-menu-quick-btn" data-doc-quick="copy-link" title="复制文章链接">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>
                    <span>复制链接</span>
                </button>
            </div>
            <div class="doc-menu-section">
                <div class="doc-menu-section-label">文档类型</div>
                <div class="doc-menu-pill-row">
                    ${DOC_TYPE_OPTIONS.map(opt => `<button type="button" class="doc-menu-pill ${noteType === opt.value ? 'is-active' : ''}" data-doc-type="${opt.value}">${opt.label}</button>`).join('')}
                </div>
                <div class="doc-menu-hint">${escapeHtml(typeMeta.hint)}</div>
            </div>
            <div class="doc-menu-section">
                <div class="doc-menu-section-label">状态</div>
                <div class="doc-menu-pill-row">
                    ${DOC_STATUS_OPTIONS.map(opt => `<button type="button" class="doc-menu-pill ${noteStatus === opt.value ? 'is-active' : ''}" data-doc-status="${opt.value}">${opt.label}</button>`).join('')}
                </div>
            </div>
            <div class="doc-menu-section">
                <div class="doc-menu-section-label">归属项目</div>
                <div class="doc-menu-projects-wrap">
                    ${projects.length
                        ? projects.map(p => `<span class="doc-menu-proj-chip">#${escapeHtml(p)}<button type="button" data-doc-remove-project="${escapeHtml(p)}" aria-label="移除项目 ${escapeHtml(p)}">×</button></span>`).join('')
                        : '<span class="doc-menu-hint" style="padding:0;">未关联项目</span>'}
                </div>
                ${quickPickProjects.length ? `<div class="doc-menu-projects-wrap" style="margin-top:2px;">${quickPickProjects.map(p => `<button type="button" class="coauthor-btn" style="padding:2px 7px;font-size:10.5px;" data-doc-pick-project="${escapeHtml(p)}">+ #${escapeHtml(p)}</button>`).join('')}</div>` : ''}
                <div class="doc-menu-proj-add">
                    <input id="coauthor-doc-proj-input" class="doc-menu-proj-input" type="text" placeholder="添加项目，如 dumbpad" aria-label="添加归属项目" />
                    <button type="button" class="coauthor-btn" data-doc-add-project>添加</button>
                </div>
            </div>
            <button type="button" class="doc-menu-danger-btn" data-doc-delete ${canDelete ? '' : 'disabled title="默认文章不可删除"'}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"></path></svg>
                <span>移入垃圾桶</span>
            </button>
            <div class="doc-menu-footer">
                ${charCount !== null ? `<div>字数统计：${charCount} 字</div>` : ''}
                <div>创建时间：${escapeHtml(formatExactTime(pad.createdAt))}</div>
                <div>最后编辑：${escapeHtml(formatExactTime(pad.updatedAt || pad.createdAt))} · v${Number(pad.version || 1)}</div>
            </div>
        `;
    }

    async handleDocMenuClick(event) {
        const noteId = this.docMenuNoteId;
        if (!noteId) return;
        const pad = this.findNotepadById(noteId);
        if (!pad) return;

        const quickBtn = event.target?.closest?.('[data-doc-quick]');
        if (quickBtn) {
            const action = quickBtn.dataset.docQuick;
            if (action === 'pin') {
                await this.onTogglePin(noteId, !pad.pinned);
                this.renderDocMenu();
                return;
            }
            if (action === 'rename') {
                this.closeDocMenu();
                void this.onRenameNotepad(noteId);
                return;
            }
            if (action === 'archive') {
                const nextStatus = (pad.status || 'active') === 'archived' ? 'active' : 'archived';
                await this.handleMetaFieldUpdate(noteId, 'status', nextStatus);
                return;
            }
            if (action === 'copy-link') {
                const url = `${window.location.origin}/?id=${encodeURIComponent(noteId)}`;
                if (navigator.clipboard?.writeText) {
                    try {
                        await navigator.clipboard.writeText(url);
                        this.notify('已复制文章链接', 'success', 1600);
                    } catch {
                        this.onCopyLink(noteId);
                    }
                } else {
                    this.onCopyLink(noteId);
                }
                this.closeDocMenu();
                return;
            }
        }

        const typeBtn = event.target?.closest?.('[data-doc-type]');
        if (typeBtn) {
            await this.handleMetaFieldUpdate(noteId, 'type', typeBtn.dataset.docType);
            return;
        }

        const statusBtn = event.target?.closest?.('[data-doc-status]');
        if (statusBtn) {
            await this.handleMetaFieldUpdate(noteId, 'status', statusBtn.dataset.docStatus);
            return;
        }

        const removeProjBtn = event.target?.closest?.('[data-doc-remove-project]');
        if (removeProjBtn) {
            const target = removeProjBtn.dataset.docRemoveProject;
            const current = Array.isArray(pad.projects) ? pad.projects : [];
            const next = current.filter(p => p !== target);
            await this.handleMetaFieldUpdate(noteId, 'projects', next);
            return;
        }

        const pickProjBtn = event.target?.closest?.('[data-doc-pick-project]');
        if (pickProjBtn) {
            const name = String(pickProjBtn.dataset.docPickProject || '').trim();
            if (!name) return;
            const current = Array.isArray(pad.projects) ? pad.projects : [];
            if (!current.some(p => p.toLowerCase() === name.toLowerCase())) {
                await this.handleMetaFieldUpdate(noteId, 'projects', [...current, name]);
            }
            return;
        }

        if (event.target?.closest?.('[data-doc-add-project]')) {
            await this.submitDocMenuProjectInput();
            return;
        }

        if (event.target?.closest?.('[data-doc-delete]')) {
            if (noteId === 'default') return;
            this.closeDocMenu();
            void this.onDeleteNotepad(noteId);
        }
    }

    async submitDocMenuProjectInput() {
        const noteId = this.docMenuNoteId;
        if (!noteId || !this.docMenuEl) return;
        const pad = this.findNotepadById(noteId);
        const input = this.docMenuEl.querySelector('#coauthor-doc-proj-input');
        const raw = String(input?.value || '').trim();
        if (!pad || !raw) return;
        const additions = raw.split(/[,，]/).map(s => s.trim().replace(/^#+/, '')).filter(Boolean);
        if (!additions.length) return;
        const current = Array.isArray(pad.projects) ? [...pad.projects] : [];
        const existingLower = new Set(current.map(p => p.toLowerCase()));
        for (const item of additions) {
            if (!existingLower.has(item.toLowerCase())) {
                current.push(item);
                existingLower.add(item.toLowerCase());
            }
        }
        if (input) input.value = '';
        await this.handleMetaFieldUpdate(noteId, 'projects', current);
    }

    renderLedgerPane() {
        if (!this.ledgerPaneEl) return;
        const notepad = this.getCurrentNotepad() || this.findNotepadById(this.currentNoteId);
        if (!notepad) {
            this.ledgerPaneEl.innerHTML = '<div class="coauthor-empty">打开文章后查看变更记录</div>';
            return;
        }

        const controlsHtml = `
            <div class="coauthor-toggle-row">
                <span style="color:var(--muted-text);">正文标记</span>
                <div id="coauthor-mark-style-inline" class="coauthor-seg-group" role="radiogroup" aria-label="正文 AI 修改标记样式">
                    <button type="button" class="coauthor-seg-btn ${this.markStyle === 'underline' ? 'is-active' : ''}" data-mark-style-choice="underline" aria-pressed="${this.markStyle === 'underline'}">细虚线</button>
                    <button type="button" class="coauthor-seg-btn ${this.markStyle === 'heading-chip' ? 'is-active' : ''}" data-mark-style-choice="heading-chip" aria-pressed="${this.markStyle === 'heading-chip'}">标题胶囊</button>
                    <button type="button" class="coauthor-seg-btn ${this.markStyle === 'off' ? 'is-active' : ''}" data-mark-style-choice="off" aria-pressed="${this.markStyle === 'off'}">关闭</button>
                </div>
            </div>
            <div class="coauthor-toggle-row">
                <label>
                    <input id="coauthor-show-human-toggle" type="checkbox" ${this.showHumanMarks ? 'checked' : ''} />
                    同时显示「我」的修改标记
                </label>
            </div>
        `;

        const entriesHtml = this.ledgerEntries.length
            ? this.ledgerEntries.map(entry => {
                const isAi = String(entry.actor || '').startsWith('agent:');
                const reverted = Boolean(entry.revertedAt);
                const actorName = entry.actorLabel || entry.actor || 'Owner';
                const iconHtml = isAi
                    ? renderAiBrandIconHtml([entry.actorLabel, entry.actor], { size: 12, fallback: '✦' })
                    : '<span aria-hidden="true">✎</span>';
                return `
                    <div class="coauthor-card ${reverted ? 'is-muted' : ''}" data-ledger-card="${escapeHtml(entry.entryId)}">
                        <div class="coauthor-card-head">
                            <span class="coauthor-tag ${isAi ? 'is-accent' : ''}">${iconHtml}<span>${escapeHtml(actorName)}</span></span>
                            <span style="color:var(--muted-text);">v${entry.baseVersion}→v${entry.version} · ${formatRelativeTime(entry.createdAt)}</span>
                        </div>
                        <div class="coauthor-card-sub">${escapeHtml(entry.summary || entry.op || '编辑')}</div>
                        <div class="coauthor-card-actions">
                            ${reverted
                                ? '<span class="coauthor-tag">已撤回</span>'
                                : `<button type="button" class="coauthor-btn" data-revert-entry="${escapeHtml(entry.entryId)}">↩ 安全撤回</button>`}
                            <button type="button" class="coauthor-btn" data-locate-entry="${escapeHtml(entry.entryId)}">定位</button>
                        </div>
                    </div>
                `;
            }).join('')
            : '<div class="coauthor-empty">本文暂无旁路变更记录</div>';

        this.ledgerPaneEl.innerHTML = controlsHtml + entriesHtml;
    }

    jumpToCitation(type, id) {
        const cleanType = String(type || '').toLowerCase();
        const cleanId = String(id || '').trim();
        if (!cleanId) return;
        this.closeProposalDrawer();
        if (cleanType === 'notepad' || cleanType === 'note' || cleanType === 'article') {
            void this.onOpenNotepad(cleanId);
            return;
        }
        if (cleanType === 'canvas') {
            window.location.hash = `#canvas/${encodeURIComponent(cleanId)}`;
            return;
        }
        if (cleanType === 'thought') {
            if (this.onOpenThought) {
                void this.onOpenThought(cleanId);
            } else {
                window.location.hash = '#thoughts';
            }
            this.notify('已切换到碎碎念查看引用来源', 'info', 1800);
        }
    }

    renderProposalCardHtml(prop, { showNoteJump = false, compact = false } = {}) {
        const hunk = prop?.previewDiff?.hunks?.[0] || null;
        const removedText = hunk?.removed?.length ? hunk.removed.join('\n') : '';
        const addedText = hunk?.added?.length ? hunk.added.join('\n') : '';
        const diffHtml = (removedText || addedText)
            ? `<div class="coauthor-diff">${removedText ? `<div class="coauthor-diff-del">- ${escapeHtml(removedText)}</div>` : ''}${addedText ? `<div class="coauthor-diff-add">+ ${escapeHtml(addedText)}</div>` : ''}</div>`
            : '';

        const propIconHtml = renderAiBrandIconHtml([prop.actorLabel, prop.actor], { size: 12, fallback: '✦' });

        const citations = Array.isArray(prop.citations) ? prop.citations : [];
        const citeIconMap = { thought: '💡', canvas: '🎨', notepad: '📄', note: '📄', article: '📄' };
        const citationsHtml = citations.length
            ? `<div class="coauthor-citations-row">${citations.map(c => {
                const icon = citeIconMap[String(c.type || '').toLowerCase()] || '🔗';
                const label = c.label || c.excerpt || c.id;
                return `<button type="button" class="coauthor-citation-chip" data-jump-citation-type="${escapeHtml(c.type)}" data-jump-citation-id="${escapeHtml(c.id)}" title="${escapeHtml(c.excerpt || label)}">${icon} ${escapeHtml(label)}</button>`;
            }).join('')}</div>`
            : '';

        const singleEdit = Array.isArray(prop.edits) && prop.edits.length === 1 ? prop.edits[0] : null;
        const editableText = singleEdit
            ? String(singleEdit.action === 'replace' || singleEdit.action === 'replace_first' ? (singleEdit.replacement ?? '') : (singleEdit.text ?? ''))
            : null;
        const isEditing = this.editingProposalId === prop.id && editableText !== null;

        const editorHtml = isEditing
            ? `<div class="coauthor-prop-editor">
                <textarea class="coauthor-prop-textarea" data-edit-proposal-input rows="4" aria-label="微调提案内容">${escapeHtml(editableText)}</textarea>
                <div class="coauthor-card-actions">
                    <button type="button" class="coauthor-btn is-primary" data-confirm-edit-proposal="${escapeHtml(prop.id)}">✓ 写入修改版</button>
                    <button type="button" class="coauthor-btn" data-cancel-edit-proposal>取消</button>
                </div>
               </div>`
            : '';

        const headHtml = compact
            ? `<div class="coauthor-card-head is-compact">
                    <span class="coauthor-tag is-accent">待确认 · v${prop.baseVersion || 1}</span>
                    <button type="button" class="coauthor-link-btn" data-open-proposal-drawer title="在宽屏抽屉中完整对比">宽屏对比 ↗</button>
               </div>`
            : `<div class="coauthor-card-head">
                    <span class="coauthor-tag is-accent">${propIconHtml}<span>${escapeHtml(prop.actorLabel || prop.actor || 'Agent')}</span></span>
                    <span style="color:var(--muted-text);white-space:nowrap;">v${prop.baseVersion || 1} · ${formatRelativeTime(prop.createdAt)}</span>
               </div>`;

        return `
            <div class="coauthor-card ${compact ? 'is-compact-card' : ''}">
                ${headHtml}
                <div class="coauthor-card-title">${escapeHtml(prop.summary || '修改提案')}</div>
                ${showNoteJump ? `<div class="coauthor-card-sub">文档：<strong>${escapeHtml(prop.targetTitle || prop.targetId)}</strong></div>` : ''}
                ${citationsHtml}
                ${isEditing ? editorHtml : diffHtml}
                ${isEditing ? '' : `<div class="coauthor-card-actions ${compact ? 'is-compact-actions' : ''}">
                    <button type="button" class="coauthor-btn is-primary" data-accept-proposal="${escapeHtml(prop.id)}">${compact ? '✓ 接受' : '✓ 接受并写入'}</button>
                    ${editableText !== null ? `<button type="button" class="coauthor-btn" data-edit-proposal="${escapeHtml(prop.id)}">${compact ? '✎ 微调' : '✎ 修改后接受'}</button>` : ''}
                    <button type="button" class="coauthor-btn is-danger" data-reject-proposal="${escapeHtml(prop.id)}">✕ 拒绝</button>
                    ${showNoteJump ? `<button type="button" class="coauthor-btn" data-jump-proposal-note="${escapeHtml(prop.targetId)}">打开原文</button>` : ''}
                </div>`}
            </div>
        `;
    }

    renderProposalsPane() {
        if (!this.proposalsPaneEl) return;
        const forNote = this.proposals.filter(p => p.targetId === this.currentNoteId);
        const otherCount = this.proposals.length - forNote.length;
        const headerHtml = otherCount > 0
            ? `<button type="button" class="coauthor-btn" style="justify-content:center;" data-open-proposal-drawer>查看全部 ${this.proposals.length} 条待审提案 →</button>`
            : '';
        const listHtml = forNote.length
            ? forNote.map(p => this.renderProposalCardHtml(p, { showNoteJump: false })).join('')
            : '<div class="coauthor-empty">当前文章没有待确认 AI 提案</div>';
        this.proposalsPaneEl.innerHTML = headerHtml + listHtml;
    }

    openProposalDrawer(trigger = null) {
        this._drawerReturnFocus = trigger instanceof HTMLElement
            ? trigger
            : (document.activeElement instanceof HTMLElement ? document.activeElement : null);
        this.drawerOpen = true;
        this.topbarProposalBtn?.setAttribute('aria-expanded', 'true');
        this.mobilePillBtn?.setAttribute('aria-expanded', 'true');
        if (this.drawerEl) this.drawerEl.hidden = false;
        this.renderProposalDrawer();
        requestAnimationFrame(() => {
            this.drawerEl?.querySelector('[data-close-drawer]')?.focus?.({ preventScroll: true });
        });
    }

    closeProposalDrawer() {
        const hadOpen = this.drawerOpen || (this.drawerEl && !this.drawerEl.hidden);
        this.drawerOpen = false;
        this.topbarProposalBtn?.setAttribute('aria-expanded', 'false');
        this.mobilePillBtn?.setAttribute('aria-expanded', 'false');
        if (this.drawerEl) this.drawerEl.hidden = true;
        if (hadOpen && this._drawerReturnFocus?.isConnected) {
            this._drawerReturnFocus.focus?.({ preventScroll: true });
        }
        this._drawerReturnFocus = null;
    }

    renderProposalDrawer() {
        if (!this.drawerBodyEl) return;
        this.drawerBodyEl.innerHTML = this.proposals.length
            ? this.proposals.map(p => this.renderProposalCardHtml(p, { showNoteJump: true })).join('')
            : '<div class="coauthor-empty">太棒了，当前没有待确认的 AI 修改提案</div>';
    }

    openProvenancePopover(ledgerId, rect) {
        const entry = this.ledgerEntries.find(item => item.entryId === ledgerId);
        if (!entry || !this.popoverEl) return;
        this.popoverLedgerId = ledgerId;
        const isAi = String(entry.actor || '').startsWith('agent:');
        const x = Math.max(12, Math.min(window.innerWidth - 296, (rect?.left || 80)));
        const y = Math.max(12, Math.min(window.innerHeight - 160, (rect?.bottom || 80) + 8));
        this.popoverEl.style.left = `${x}px`;
        this.popoverEl.style.top = `${y}px`;
        const popIconHtml = isAi
            ? renderAiBrandIconHtml([entry.actorLabel, entry.actor], { size: 13, fallback: '✦' })
            : '<span aria-hidden="true">✎</span>';
        this.popoverEl.innerHTML = `
            <div class="coauthor-card-head">
                <span class="coauthor-tag ${isAi ? 'is-accent' : ''}">${popIconHtml}<span>${isAi ? 'AI 修改 · ' : '用户修改 · '}${escapeHtml(entry.actorLabel || 'Owner')}</span></span>
                <span style="color:var(--muted-text);">${formatRelativeTime(entry.createdAt)}</span>
            </div>
            <div class="coauthor-card-sub">${escapeHtml(entry.summary || entry.op || '编辑')}</div>
            <div class="coauthor-card-actions" style="justify-content:flex-end;">
                <button type="button" class="coauthor-btn" data-dismiss-mark="${escapeHtml(entry.entryId)}">✓ 已阅隐藏</button>
                ${!entry.revertedAt ? `<button type="button" class="coauthor-btn is-danger" data-popover-revert="${escapeHtml(entry.entryId)}">↩ 安全撤回</button>` : ''}
            </div>
        `;
        this.popoverEl.hidden = false;
    }

    closeProvenancePopover() {
        this.popoverLedgerId = null;
        if (this.popoverEl) this.popoverEl.hidden = true;
    }

    dismissMark(ledgerId) {
        if (!ledgerId) return;
        this.dismissedMarks.add(ledgerId);
        writeDismissedSet(this.dismissedMarks);
        this.closeProvenancePopover();
        this.syncEditorDecorations();
        this.notify('已隐藏正文标记（记录仍保留在变更账本中）', 'info', 1800);
    }

    locateLedgerEntry(entryId) {
        const entry = this.ledgerEntries.find(item => item.entryId === entryId);
        if (!entry) return;
        this.focusedLedgerId = entryId;
        this.syncEditorDecorations();
        const editor = this.getEditor();
        const firstTarget = (Array.isArray(entry.reverseEdits) && entry.reverseEdits[0]?.target) || entry.reverseEdit?.target || '';
        const jumped = firstTarget && editor?.jumpToCoauthorRange?.(firstTarget);
        if (!jumped && entry.sectionSlug) {
            this.onJumpToHeading(entry.sectionSlug);
        }
        setTimeout(() => {
            if (this.focusedLedgerId === entryId) {
                this.focusedLedgerId = '';
                this.syncEditorDecorations();
            }
        }, 1800);
    }

    async revertLedgerEntry(entryId) {
        if (!this.currentNoteId || !entryId) return;
        try {
            const res = await fetch(`/api/notes/${encodeURIComponent(this.currentNoteId)}/ledger/${encodeURIComponent(entryId)}/revert`, {
                method: 'POST',
                credentials: 'same-origin'
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                if (res.status === 409 && data.code === 'REVERT_CONFLICT') {
                    this.notify('撤回冲突：该片段已被后续人工修改，已拦截以防误覆盖', 'error', 3600);
                } else {
                    this.notify(data.error || '撤回失败', 'error', 2800);
                }
                return;
            }
            this.notify(`已安全撤回至 v${data.version}，其他手写段落不受影响`, 'success', 2400);
            await this.onNoteMutated(this.currentNoteId);
            await this.refreshCurrentNoteSidecar(this.currentNoteId);
        } catch (err) {
            this.notify(`撤回失败：${err.message}`, 'error', 2800);
        }
    }

    async acceptProposal(proposalId, { editedText, triggerBtn = null } = {}) {
        if (!proposalId || this._inFlightProposalIds.has(proposalId)) return;
        this._inFlightProposalIds.add(proposalId);
        if (triggerBtn) triggerBtn.disabled = true;
        try {
            const payload = typeof editedText === 'string' ? { editedText } : {};
            const res = await fetch(`/api/proposals/${encodeURIComponent(proposalId)}/accept`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify(payload)
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                if (res.status === 409 && (data.code === 'PROPOSAL_STALE' || data.code === 'PROPOSAL_CONFLICT')) {
                    this.notify('该提案已因后续人工修改过期，未覆盖你的内容', 'error', 3600);
                    await this.refreshProposals();
                } else {
                    this.notify(data.error || '接受提案失败', 'error', 2800);
                }
                return;
            }
            this.editingProposalId = null;
            const targetId = data?.proposal?.targetId;
            this.notify(
                typeof editedText === 'string'
                    ? `已写入微调后的版本 v${data.version}（已记入变更账本）`
                    : `已接受提案并写入 v${data.version}（已记入变更账本）`,
                'success',
                2600
            );
            await this.refreshProposals();
            if (targetId && targetId === this.currentNoteId) {
                await this.onNoteMutated(targetId);
                await this.refreshCurrentNoteSidecar(targetId);
            }
        } catch (err) {
            this.notify(`接受提案失败：${err.message}`, 'error', 2800);
        } finally {
            this._inFlightProposalIds.delete(proposalId);
            if (triggerBtn?.isConnected) triggerBtn.disabled = false;
        }
    }

    async rejectProposal(proposalId, { triggerBtn = null } = {}) {
        if (!proposalId || this._inFlightProposalIds.has(proposalId)) return;
        this._inFlightProposalIds.add(proposalId);
        if (triggerBtn) triggerBtn.disabled = true;
        try {
            const res = await fetch(`/api/proposals/${encodeURIComponent(proposalId)}/reject`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({})
            });
            if (!res.ok) {
                const data = await res.json().catch(() => ({}));
                this.notify(data.error || '拒绝提案失败', 'error', 2400);
                return;
            }
            this.notify('已拒绝提案，原文未改动', 'info', 2000);
            await this.refreshProposals();
        } catch (err) {
            this.notify(`拒绝提案失败：${err.message}`, 'error', 2400);
        } finally {
            this._inFlightProposalIds.delete(proposalId);
            if (triggerBtn?.isConnected) triggerBtn.disabled = false;
        }
    }

    openKeypointDialog(quote) {
        if (!this.currentNoteId || !this.kpModalEl) return;
        this._kpReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        this.kpDraft = { quote };
        const quoteEl = this.kpModalEl.querySelector('#coauthor-kp-quote');
        const labelInput = this.kpModalEl.querySelector('#coauthor-kp-label');
        const roleSelect = this.kpModalEl.querySelector('#coauthor-kp-role');
        if (quoteEl) quoteEl.textContent = `“${quote}”`;
        if (labelInput) labelInput.value = quote.replace(/\s+/g, ' ').slice(0, 20);
        if (roleSelect) roleSelect.value = 'keypoint';
        this.kpModalEl.hidden = false;
        setTimeout(() => labelInput?.focus?.(), 20);
    }

    closeKeypointDialog() {
        const wasOpen = this.kpModalEl && !this.kpModalEl.hidden;
        this.kpDraft = null;
        if (this.kpModalEl) this.kpModalEl.hidden = true;
        if (wasOpen && this._kpReturnFocus?.isConnected) {
            this._kpReturnFocus.focus?.({ preventScroll: true });
        }
        this._kpReturnFocus = null;
    }

    async submitKeypointDialog() {
        if (!this.currentNoteId || !this.kpDraft?.quote || !this.kpModalEl) return;
        const label = this.kpModalEl.querySelector('#coauthor-kp-label')?.value?.trim() || this.kpDraft.quote.slice(0, 20);
        const role = this.kpModalEl.querySelector('#coauthor-kp-role')?.value || 'keypoint';
        const quote = this.kpDraft.quote;
        try {
            const res = await fetch(`/api/notes/${encodeURIComponent(this.currentNoteId)}/keypoints`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({ label, role, quote })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                this.notify(data.error || '标记关键点失败', 'error', 2600);
                return;
            }
            this.closeKeypointDialog();
            this.notify('已标记关键点', 'success', 1600);
            await this.refreshCurrentNoteSidecar(this.currentNoteId);
        } catch (err) {
            this.notify(`标记关键点失败：${err.message}`, 'error', 2600);
        }
    }

    async deleteKeypoint(kpId, triggerBtn = null) {
        if (!this.currentNoteId || !kpId) return;
        if (triggerBtn?.disabled) return;
        if (triggerBtn) triggerBtn.disabled = true;
        try {
            const res = await fetch(`/api/notes/${encodeURIComponent(this.currentNoteId)}/keypoints/${encodeURIComponent(kpId)}`, {
                method: 'DELETE',
                credentials: 'same-origin'
            });
            if (!res.ok) {
                const data = await res.json().catch(() => ({}));
                this.notify(data.error || '删除关键点失败', 'error', 2400);
                return;
            }
            this.notify('已删除关键点', 'info', 1600);
            await this.refreshCurrentNoteSidecar(this.currentNoteId);
        } catch (err) {
            this.notify(`删除关键点失败：${err.message}`, 'error', 2400);
        } finally {
            if (triggerBtn?.isConnected) triggerBtn.disabled = false;
        }
    }

    async handleMetaFieldUpdate(noteId, field, rawValue) {
        const notepad = this.findNotepadById(noteId);
        if (!notepad?.id) return;
        const payload = {};
        if (field === 'type') payload.type = rawValue;
        else if (field === 'status') payload.status = rawValue;
        else if (field === 'projects') {
            payload.projects = Array.isArray(rawValue)
                ? rawValue.map(s => String(s).trim()).filter(Boolean)
                : String(rawValue || '').split(/[,，]/).map(s => s.trim()).filter(Boolean);
        }
        try {
            const res = await fetch(`/api/notepads/${encodeURIComponent(notepad.id)}/meta`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify(payload)
            });
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                this.notify(err.error || '更新属性失败', 'error', 2200);
                return;
            }
            const updated = await res.json();
            notepad.type = updated.type;
            notepad.status = updated.status;
            notepad.projects = updated.projects;
            if (Array.isArray(this.archivedNotepadsCache)) {
                const cached = this.archivedNotepadsCache.find(n => n?.id === notepad.id);
                if (cached) {
                    cached.type = updated.type;
                    cached.status = updated.status;
                    cached.projects = updated.projects;
                }
                if (field === 'status') {
                    this.archivedNotepadsCache = this.archivedNotepadsCache.filter(n => (n?.status || 'active') === 'archived');
                }
            }
            this.notify('已更新文档属性（不升正文版本）', 'success', 1600);
            if (this.orgFilter === 'archived') {
                await this.setOrgFilter('archived');
            }
            await this.onNotepadsRefresh();
            void this.refreshOrgProjects();
            this.renderOrgFilters();
            if (this.docMenuEl && !this.docMenuEl.hidden && this.docMenuNoteId === noteId) {
                if (this.findNotepadById(noteId)) {
                    this.renderDocMenu();
                    this.positionDocMenu(this.docMenuAnchorRect);
                } else {
                    this.closeDocMenu();
                }
            }
        } catch (err) {
            this.notify(`更新属性失败：${err.message}`, 'error', 2200);
        }
    }
}
