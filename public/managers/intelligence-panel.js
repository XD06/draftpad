/*
 * Lazy-loaded Stage 3C Plan & Reflections modal workspace controller.
 * Powers #toggle-plan (cross-domain todo & keypoint aggregation) and
 * #toggle-reflections (rule-based inbox clustering, 1-click triage, and optional AI review).
 */

const ICON_BELL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.73 21a2 2 0 0 1-3.46 0"></path></svg>';
const ICON_PLAN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="17" rx="2.5"></rect><path d="M8 2v4M16 2v4M3 10h18"></path><path d="m9 15 2 2 4-4"></path></svg>';
const ICON_REFLECT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M9.5 14.5A4.5 4.5 0 0 1 14 7.5"></path></svg>';
const ICON_REFRESH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><path d="M21 3v6h-6"></path></svg>';
const ICON_CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"></path></svg>';
const ICON_SPARK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.9 5.6L19.5 10.5l-5.6 1.9L12 18l-1.9-5.6L4.5 10.5l5.6-1.9z"></path></svg>';
const ICON_INBOX = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"></polyline><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"></path></svg>';
const ICON_CLUSTER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="2.5"></circle><circle cx="18" cy="6" r="2.5"></circle><circle cx="12" cy="18" r="2.5"></circle><path d="M8.2 7.3 10.8 15.6M15.8 7.3 13.2 15.6M8.5 6h7"></path></svg>';
const ICON_DECISION = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2l3 7h7l-5.5 4.2L18.5 21 12 16.8 5.5 21l2-7.8L2 9h7z"></path></svg>';
const ICON_HISTORY = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 15 14"></polyline></svg>';

function escapeHtml(raw) {
    return String(raw ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatRelTime(ts) {
    const ms = Number(ts) || 0;
    if (!ms) return '';
    const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60000));
    if (diffMin < 1) return '刚刚';
    if (diffMin < 60) return `${diffMin} 分钟前`;
    if (diffMin < 1440) return `${Math.floor(diffMin / 60)} 小时前`;
    return `${Math.floor(diffMin / 1440)} 天前`;
}

function renderSimpleMarkdown(md) {
    const lines = String(md || '').split(/\r?\n/);
    const out = [];
    let inList = false;
    const inline = (text) => escapeHtml(text)
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) {
            if (inList) {
                out.push('</ul>');
                inList = false;
            }
            continue;
        }
        const hMatch = line.match(/^(#{1,3})\s+(.+)$/);
        if (hMatch) {
            if (inList) {
                out.push('</ul>');
                inList = false;
            }
            const tag = `h${hMatch[1].length}`;
            out.push(`<${tag}>${inline(hMatch[2])}</${tag}>`);
            continue;
        }
        const liMatch = line.match(/^(?:[-*+]|\d+\.)\s+(.+)$/);
        if (liMatch) {
            if (!inList) {
                out.push('<ul>');
                inList = true;
            }
            out.push(`<li>${inline(liMatch[1])}</li>`);
            continue;
        }
        if (inList) {
            out.push('</ul>');
            inList = false;
        }
        out.push(`<p>${inline(line)}</p>`);
    }
    if (inList) out.push('</ul>');
    return out.join('');
}

function domainLabel(domain) {
    if (domain === 'notepad') return '文章';
    if (domain === 'canvas') return '画布';
    if (domain === 'thought') return '想法';
    return domain || '';
}

function sourceLabel(source) {
    if (source === 'article_todo') return '文章待办';
    if (source === 'keypoint_todo') return '关键待办';
    if (source === 'thought') return '想法';
    if (source === 'today_draft') return '即时草稿';
    return '';
}

export function createIntelligencePanel(options = {}) {
    const {
        onOpenNotepad = () => {},
        onOpenCanvas = () => {},
        onOpenThoughts = () => {},
        onOpenTodayDrafts = () => {},
        onCreateMemoArticle = null,
        onDataMutated = () => {},
        onToast = () => {}
    } = options;

    let backdropEl = null;
    let bodyEl = null;
    let filterBarEl = null;
    let tabButtons = {};
    let activeTab = 'notifications'; // 'notifications' | 'triage' | 'todos'
    let activeProject = '';
    let planSourceFilter = 'all'; // 'all' | 'article_todo' | 'keypoint_todo' | 'thought' | 'today_draft'
    let activityActorFilter = 'all'; // 'all' | 'agent' | 'human'
    let reflectionDays = 14;
    let planData = null;
    let reflectionsData = null;
    let aiSummaryState = { loading: false, content: '', model: '', error: '' };
    let loading = false;
    let assigningKey = '';
    const expandedLists = new Set();
    let returnFocusEl = null;

    function localDateKey(ts = Date.now()) {
        const d = new Date(ts);
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    }

    function ensureDom() {
        if (backdropEl) return;
        backdropEl = document.createElement('div');
        backdropEl.id = 'intelligence-modal-backdrop';
        backdropEl.className = 'dp-intel-backdrop';
        backdropEl.hidden = true;
        backdropEl.setAttribute('role', 'dialog');
        backdropEl.setAttribute('aria-modal', 'true');
        backdropEl.setAttribute('aria-label', '通知与整理中心');

        backdropEl.innerHTML = `
            <div class="dp-intel-modal">
                <div class="dp-intel-header">
                    <div class="dp-intel-header-bar">
                        <span class="dp-intel-mobile-title">通知与整理</span>
                        <div class="dp-intel-header-actions">
                            <button type="button" class="dp-intel-icon-btn" data-intel-action="refresh" title="刷新" aria-label="刷新">
                                ${ICON_REFRESH}
                            </button>
                            <button type="button" class="dp-intel-icon-btn" data-intel-action="close" title="关闭 (Esc)" aria-label="关闭">
                                ${ICON_CLOSE}
                            </button>
                        </div>
                    </div>
                    <div class="dp-intel-tabs" role="tablist">
                        <button type="button" class="dp-intel-tab" data-intel-tab="notifications" role="tab">
                            ${ICON_BELL}<span class="dp-intel-tab-label-full">通知与 AI 动态</span><span class="dp-intel-tab-label-short">动态</span>
                        </button>
                        <button type="button" class="dp-intel-tab" data-intel-tab="triage" role="tab">
                            ${ICON_INBOX}<span class="dp-intel-tab-label-full">收件箱与整理</span><span class="dp-intel-tab-label-short">收件箱</span>
                        </button>
                        <button type="button" class="dp-intel-tab" data-intel-tab="todos" role="tab">
                            ${ICON_PLAN}<span class="dp-intel-tab-label-full">待办汇总</span><span class="dp-intel-tab-label-short">待办</span>
                        </button>
                    </div>
                </div>
                <div class="dp-intel-filterbar" id="dp-intel-filterbar"></div>
                <div class="dp-intel-body" id="dp-intel-body"></div>
            </div>
        `;

        document.body.appendChild(backdropEl);
        filterBarEl = backdropEl.querySelector('#dp-intel-filterbar');
        bodyEl = backdropEl.querySelector('#dp-intel-body');
        tabButtons = {
            notifications: backdropEl.querySelector('[data-intel-tab="notifications"]'),
            triage: backdropEl.querySelector('[data-intel-tab="triage"]'),
            todos: backdropEl.querySelector('[data-intel-tab="todos"]')
        };

        backdropEl.addEventListener('click', (event) => {
            if (event.target === backdropEl) {
                close();
                return;
            }
            const tabBtn = event.target.closest('[data-intel-tab]');
            if (tabBtn) {
                const nextTab = tabBtn.dataset.intelTab;
                if (nextTab && nextTab !== activeTab) {
                    activeTab = nextTab;
                    assigningKey = '';
                    syncTabStyles();
                    void refreshActiveTab();
                }
                return;
            }
            const actionBtn = event.target.closest('[data-intel-action]');
            if (actionBtn) {
                void handleAction(actionBtn);
            }
        });

        backdropEl.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' && event.target.classList?.contains('dp-intel-inline-input')) {
                event.preventDefault();
                const submitBtn = event.target.closest('.dp-intel-inline-assign')?.querySelector('[data-intel-action="confirm-assign"]');
                if (submitBtn) void handleAction(submitBtn);
            }
        });

        document.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape' || !backdropEl || backdropEl.hidden) return;
            event.preventDefault();
            event.stopPropagation();
            if (assigningKey) {
                assigningKey = '';
                renderCurrentView();
                return;
            }
            close();
        });
    }

    function syncTabStyles() {
        for (const [key, btn] of Object.entries(tabButtons)) {
            if (!btn) continue;
            const active = key === activeTab;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-selected', String(active));
        }
    }

    async function fetchPlan() {
        const qs = activeProject ? `?project=${encodeURIComponent(activeProject)}` : '';
        const res = await fetch(`/api/intelligence/plan${qs}`, {
            cache: 'no-store',
            credentials: 'same-origin'
        });
        if (!res.ok) throw new Error(`加载计划失败 (${res.status})`);
        return res.json();
    }

    async function fetchReflections() {
        const params = new URLSearchParams({ days: String(reflectionDays) });
        if (activeProject) params.set('project', activeProject);
        const res = await fetch(`/api/intelligence/reflections?${params.toString()}`, {
            cache: 'no-store',
            credentials: 'same-origin'
        });
        if (!res.ok) throw new Error(`加载反思数据失败 (${res.status})`);
        return res.json();
    }

    async function refreshActiveTab() {
        loading = true;
        backdropEl?.querySelector('[data-intel-action="refresh"]')?.classList.add('is-spinning');
        renderCurrentView();
        try {
            if (activeTab === 'todos') {
                planData = await fetchPlan();
            } else {
                reflectionsData = await fetchReflections();
                const hideDot = !(Number(reflectionsData?.stats?.pendingProposalsCount) > 0);
                const dot = document.getElementById('reminders-badge-dot');
                if (dot) dot.hidden = hideDot;
                const mobileDot = document.getElementById('mobile-menu-reminders-dot');
                if (mobileDot) mobileDot.hidden = hideDot;
            }
        } catch (err) {
            console.error('[intelligence-panel] refresh error:', err);
            onToast(err.message || '加载失败', 'error');
        } finally {
            loading = false;
            backdropEl?.querySelector('[data-intel-action="refresh"]')?.classList.remove('is-spinning');
            renderCurrentView();
        }
    }

    function renderFilterBar() {
        if (!filterBarEl) return;
        const data = activeTab === 'todos' ? planData : reflectionsData;
        const projects = Array.isArray(data?.availableProjects) ? data.availableProjects.slice(0, 8) : [];

        const projectChips = [
            `<button type="button" class="dp-intel-chip ${!activeProject ? 'is-active' : ''}" data-intel-action="filter-project" data-project="">全部项目</button>`,
            ...projects.map(p => `
                <button type="button" class="dp-intel-chip ${activeProject.toLowerCase() === p.name.toLowerCase() ? 'is-active' : ''}" data-intel-action="filter-project" data-project="${escapeHtml(p.name)}">#${escapeHtml(p.name)}</button>
            `)
        ].join('');

        let rightControls = '';
        if (activeTab === 'todos') {
            const sources = [
                ['all', '全部'],
                ['article_todo', '文章待办'],
                ['keypoint_todo', '关键待办'],
                ['thought', '想法'],
                ['today_draft', '即时草稿']
            ];
            rightControls = `<div class="dp-intel-chip-row">${sources.map(([key, label]) => `
                <button type="button" class="dp-intel-chip ${planSourceFilter === key ? 'is-active' : ''}" data-intel-action="filter-source" data-source="${key}">${label}</button>
            `).join('')}</div>`;
        } else if (activeTab === 'notifications') {
            const actorModes = [
                ['all', '全部动态'],
                ['agent', '仅 AI 操作'],
                ['human', '仅手动']
            ];
            const windows = [7, 14, 30];
            rightControls = `<div class="dp-intel-chip-row">
                ${actorModes.map(([key, label]) => `
                    <button type="button" class="dp-intel-chip ${activityActorFilter === key ? 'is-active' : ''}" data-intel-action="filter-actor" data-actor="${key}">${label}</button>
                `).join('')}
                <span class="dp-intel-chip-sep" aria-hidden="true"></span>
                ${windows.map(d => `
                    <button type="button" class="dp-intel-chip ${reflectionDays === d ? 'is-active' : ''}" data-intel-action="filter-days" data-days="${d}">近 ${d} 天</button>
                `).join('')}
            </div>`;
        } else {
            const windows = [7, 14, 30];
            rightControls = `<div class="dp-intel-chip-row">${windows.map(d => `
                <button type="button" class="dp-intel-chip ${reflectionDays === d ? 'is-active' : ''}" data-intel-action="filter-days" data-days="${d}">近 ${d} 天</button>
            `).join('')}</div>`;
        }

        filterBarEl.innerHTML = `<div class="dp-intel-chip-row">${projectChips}</div>${rightControls}`;
    }

    function renderPlanView() {
        if (loading && !planData) {
            return '<div class="dp-intel-empty">正在聚合待办与行动清单…</div>';
        }
        const data = planData;
        if (!data) {
            return '<div class="dp-intel-empty">暂无计划数据</div>';
        }

        const stats = data.stats || {};
        const kpiHtml = `
            <div class="dp-intel-kpi-grid">
                <div class="dp-intel-kpi">
                    <span class="dp-intel-kpi-label">${ICON_PLAN}文章待办</span>
                    <span class="dp-intel-kpi-value">${stats.openArticleTodos || 0}</span>
                </div>
                <div class="dp-intel-kpi">
                    <span class="dp-intel-kpi-label">${ICON_SPARK}进行中</span>
                    <span class="dp-intel-kpi-value">${stats.inProgressArticleTodos || 0}</span>
                </div>
                <div class="dp-intel-kpi">
                    <span class="dp-intel-kpi-label">${ICON_DECISION}关键待办</span>
                    <span class="dp-intel-kpi-value">${stats.keypointTodos || 0}</span>
                </div>
                <div class="dp-intel-kpi">
                    <span class="dp-intel-kpi-label">${ICON_INBOX}想法与草稿</span>
                    <span class="dp-intel-kpi-value">${(stats.openThoughts || 0) + (stats.todayDrafts || 0)}</span>
                </div>
            </div>
        `;

        if (planSourceFilter === 'today_draft') {
            const drafts = Array.isArray(data.todayDrafts) ? data.todayDrafts : [];
            const listHtml = drafts.length
                ? `<div class="dp-intel-list">${drafts.map(d => `
                    <div class="dp-intel-row">
                        <div class="dp-intel-row-main" data-intel-action="jump-today">
                            <div class="dp-intel-row-text"><span class="dp-intel-dot"></span><span>${escapeHtml(d.text)}</span></div>
                            <div class="dp-intel-row-meta"><span>即时草稿</span>${d.day ? `<span>${escapeHtml(d.day)}</span>` : ''}${d.updatedAt ? `<span>${formatRelTime(d.updatedAt)}</span>` : ''}</div>
                        </div>
                    </div>
                `).join('')}</div>`
                : '<div class="dp-intel-empty">今日暂无未处理即时草稿</div>';
            return `${kpiHtml}<section class="dp-intel-section"><div class="dp-intel-section-head"><h3 class="dp-intel-section-title">今日即时草稿</h3><span class="dp-intel-badge">${drafts.length}</span></div>${listHtml}</section>`;
        }

        const groups = Array.isArray(data.groups) ? data.groups : [];
        const renderedGroups = [];
        for (const group of groups) {
            const items = (group.items || []).filter(it => planSourceFilter === 'all' || it.source === planSourceFilter);
            if (!items.length) continue;
            renderedGroups.push(`
                <section class="dp-intel-section">
                    <div class="dp-intel-section-head">
                        <h3 class="dp-intel-section-title">${escapeHtml(group.label)}</h3>
                        <span class="dp-intel-badge">${items.length}</span>
                    </div>
                    <div class="dp-intel-list">
                        ${items.map(item => {
                            const jumpAttr = item.source === 'thought'
                                ? `data-intel-action="jump-thoughts" data-thought-id="${escapeHtml(item.id || '')}"`
                                : `data-intel-action="jump-note" data-note-id="${escapeHtml(item.noteId || '')}" data-section-slug="${escapeHtml(item.sectionSlug || '')}"`;
                            const dotClass = item.state === 'in_progress' ? 'dp-intel-dot is-progress' : 'dp-intel-dot';
                            const metaBits = [
                                `<span class="dp-intel-badge">${sourceLabel(item.source)}</span>`,
                                item.state === 'in_progress' ? '<span class="dp-intel-badge is-accent">进行中</span>' : '',
                                item.noteName ? `<span>${escapeHtml(item.noteName)}</span>` : '',
                                item.sectionTitle ? `<span>§ ${escapeHtml(item.sectionTitle)}</span>` : '',
                                item.subTasksOpen ? `<span>${item.subTasksOpen} 条未完子项</span>` : '',
                                item.updatedAt ? `<span>${formatRelTime(item.updatedAt)}</span>` : ''
                            ].filter(Boolean).join('');
                            return `
                                <div class="dp-intel-row">
                                    <div class="dp-intel-row-main" ${jumpAttr}>
                                        <div class="dp-intel-row-text"><span class="${dotClass}"></span><span>${escapeHtml(item.text)}</span></div>
                                        <div class="dp-intel-row-meta">${metaBits}</div>
                                    </div>
                                    <div class="dp-intel-row-actions">
                                        <button type="button" class="dp-intel-btn" ${jumpAttr}>前往</button>
                                    </div>
                                </div>
                            `;
                        }).join('')}
                    </div>
                </section>
            `);
        }

        if (planSourceFilter === 'all' && Array.isArray(data.todayDrafts) && data.todayDrafts.length > 0) {
            const draftsAll = data.todayDrafts;
            const draftsExpanded = expandedLists.has('todayDrafts');
            const draftsSlice = draftsExpanded ? draftsAll : draftsAll.slice(0, 5);
            const draftsExtra = draftsAll.length - draftsSlice.length;
            renderedGroups.push(`
                <section class="dp-intel-section">
                    <div class="dp-intel-section-head">
                        <h3 class="dp-intel-section-title">今日即时草稿</h3>
                        <span class="dp-intel-badge">${draftsAll.length}</span>
                    </div>
                    <div class="dp-intel-list">
                        ${draftsSlice.map(d => `
                            <div class="dp-intel-row">
                                <div class="dp-intel-row-main" data-intel-action="jump-today">
                                    <div class="dp-intel-row-text"><span class="dp-intel-dot"></span><span>${escapeHtml(d.text)}</span></div>
                                    <div class="dp-intel-row-meta"><span>即时草稿</span>${d.day ? `<span>${escapeHtml(d.day)}</span>` : ''}</div>
                                </div>
                                <div class="dp-intel-row-actions">
                                    <button type="button" class="dp-intel-btn" data-intel-action="jump-today">查看</button>
                                </div>
                            </div>
                        `).join('')}
                    </div>
                    ${draftsAll.length > 5 ? `<div class="dp-intel-expand-wrap"><button type="button" class="dp-intel-btn dp-intel-expand-btn" data-intel-action="toggle-expand" data-expand-key="todayDrafts">${draftsExpanded ? '收起' : `展开剩余 ${draftsExtra} 项`}</button></div>` : ''}
                </section>
            `);
        }

        const bodyContent = renderedGroups.length
            ? renderedGroups.join('')
            : '<div class="dp-intel-empty">当前筛选下暂无未完成待办，一切井井有条 ✨</div>';

        return `${kpiHtml}${bodyContent}`;
    }

    function renderReflectionsView() {
        if (loading && !reflectionsData) {
            return '<div class="dp-intel-empty">正在扫描收件箱、规则聚类与近期演进…</div>';
        }
        const data = reflectionsData;
        if (!data) {
            return '<div class="dp-intel-empty">暂无反思数据</div>';
        }

        const reminders = Array.isArray(data.reminders) ? data.reminders : [];
        const remindersHtml = reminders.length
            ? `<div class="dp-intel-reminders">${reminders.map(rem => `
                <div class="dp-intel-reminder ${rem.severity === 'attention' ? 'is-attention' : ''}">
                    <div class="dp-intel-reminder-copy">
                        <span class="dp-intel-reminder-title">${escapeHtml(rem.title)}</span>
                        <span class="dp-intel-reminder-detail">${escapeHtml(rem.detail || '')}</span>
                    </div>
                    ${rem.target?.domain === 'notepad' ? `
                        <button type="button" class="dp-intel-btn is-primary" data-intel-action="jump-note" data-note-id="${escapeHtml(rem.target.id)}" data-open-tab="${escapeHtml(rem.target.tab || '')}">去处理</button>
                    ` : ''}
                </div>
            `).join('')}</div>`
            : '';

        // Inbox triage list
        const inbox = Array.isArray(data.inbox) ? data.inbox : [];
        const inboxExpanded = expandedLists.has('inbox');
        const visibleInbox = inboxExpanded ? inbox : inbox.slice(0, 12);
        const inboxExtra = inbox.length - visibleInbox.length;
        const availableProjList = Array.isArray(data.availableProjects) ? data.availableProjects : [];
        const projDatalistHtml = availableProjList.length
            ? `<datalist id="dp-intel-projects-list">${availableProjList.map(p => `<option value="${escapeHtml(p)}"></option>`).join('')}</datalist>`
            : '';
        const inboxHtml = `
            <section class="dp-intel-section">
                ${projDatalistHtml}
                <div class="dp-intel-section-head">
                    <h3 class="dp-intel-section-title">${ICON_INBOX}收件箱与待归类条目</h3>
                    <span class="dp-intel-badge ${inbox.length > 0 ? 'is-accent' : ''}">${inbox.length}</span>
                </div>
                ${inbox.length ? `<div class="dp-intel-list">${visibleInbox.map(item => {
                    const itemKey = `${item.domain}:${item.id}`;
                    const isAssigning = assigningKey === itemKey;
                    const jumpAttr = item.domain === 'notepad'
                        ? `data-intel-action="jump-note" data-note-id="${escapeHtml(item.id)}"`
                        : (item.domain === 'canvas'
                            ? `data-intel-action="jump-canvas" data-canvas-id="${escapeHtml(item.id)}"`
                            : `data-intel-action="jump-thoughts" data-thought-id="${escapeHtml(item.id || '')}"`);
                    const quickProjChips = availableProjList.slice(0, 4).map(p => (
                        `<button type="button" class="dp-intel-chip dp-intel-chip-mini" data-intel-action="quick-assign-project" data-project="${escapeHtml(p)}">#${escapeHtml(p)}</button>`
                    )).join('');
                    return `
                        <div class="dp-intel-row">
                            <div class="dp-intel-row-main" ${jumpAttr}>
                                <div class="dp-intel-row-text"><span>${escapeHtml(item.title)}</span></div>
                                <div class="dp-intel-row-meta is-flush">
                                    <span class="dp-intel-badge">${domainLabel(item.domain)}</span>
                                    ${item.stale ? '<span class="dp-intel-badge is-warn">超3天未整理</span>' : ''}
                                    ${(item.tags || []).slice(0, 3).map(t => `<span>#${escapeHtml(t)}</span>`).join('')}
                                    ${item.updatedAt ? `<span>${formatRelTime(item.updatedAt)}</span>` : ''}
                                </div>
                            </div>
                            <div class="dp-intel-row-actions">
                                ${isAssigning ? `
                                    <span class="dp-intel-inline-assign">
                                        <input type="text" class="dp-intel-inline-input" list="dp-intel-projects-list" placeholder="输入或选择项目名" value="${escapeHtml(activeProject || '')}" />
                                        ${quickProjChips ? `<span class="dp-intel-quick-projects">${quickProjChips}</span>` : ''}
                                        <button type="button" class="dp-intel-btn is-primary" data-intel-action="confirm-assign" data-domain="${escapeHtml(item.domain)}" data-id="${escapeHtml(item.id)}">确定</button>
                                        <button type="button" class="dp-intel-btn" data-intel-action="cancel-assign">取消</button>
                                    </span>
                                ` : `
                                    <button type="button" class="dp-intel-btn" data-intel-action="start-assign" data-key="${escapeHtml(itemKey)}">#归入项目</button>
                                    <button type="button" class="dp-intel-btn" data-intel-action="triage-one" data-domain="${escapeHtml(item.domain)}" data-id="${escapeHtml(item.id)}" data-triage="activate">移入活跃</button>
                                    <button type="button" class="dp-intel-btn" data-intel-action="triage-one" data-domain="${escapeHtml(item.domain)}" data-id="${escapeHtml(item.id)}" data-triage="archive">归档</button>
                                `}
                            </div>
                        </div>
                    `;
                }).join('')}</div>${inbox.length > 12 ? `<div class="dp-intel-expand-wrap"><button type="button" class="dp-intel-btn dp-intel-expand-btn" data-intel-action="toggle-expand" data-expand-key="inbox">${inboxExpanded ? '收起' : `展开剩余 ${inboxExtra} 项`}</button></div>` : ''}` : '<div class="dp-intel-empty">收件箱已清空，所有条目均已归属 ✨</div>'}
            </section>
        `;

        // Rule-based clusters
        const clusters = Array.isArray(data.clusters) ? data.clusters : [];
        const clustersHtml = clusters.length ? `
            <section class="dp-intel-section">
                <div class="dp-intel-section-head">
                    <h3 class="dp-intel-section-title">${ICON_CLUSTER}规则主题聚类发现（离线可用）</h3>
                    <span class="dp-intel-badge">${clusters.length} 组</span>
                </div>
                <div class="dp-intel-grid-2">
                    ${clusters.map((cluster, idx) => `
                        <div class="dp-intel-card">
                            <div class="dp-intel-section-head">
                                <span class="dp-intel-section-title">#${escapeHtml(cluster.suggestedProject)}</span>
                                <span class="dp-intel-badge">${escapeHtml(cluster.reason)}</span>
                            </div>
                            <div class="dp-intel-cluster-pills">
                                ${(cluster.items || []).map(it => {
                                    const jumpAttr = it.domain === 'notepad'
                                        ? `data-intel-action="jump-note" data-note-id="${escapeHtml(it.id)}"`
                                        : (it.domain === 'canvas'
                                            ? `data-intel-action="jump-canvas" data-canvas-id="${escapeHtml(it.id)}"`
                                            : `data-intel-action="jump-thoughts" data-thought-id="${escapeHtml(it.id || '')}"`);
                                    return `<button type="button" class="dp-intel-pill-link" ${jumpAttr} title="${escapeHtml(it.title)}">${domainLabel(it.domain)} · ${escapeHtml(it.title)}</button>`;
                                }).join('')}
                            </div>
                            <div>
                                <button type="button" class="dp-intel-btn" data-intel-action="apply-cluster" data-cluster-index="${idx}">全部归入 #${escapeHtml(cluster.suggestedProject)}</button>
                            </div>
                        </div>
                    `).join('')}
                </div>
            </section>
        ` : '';

        // Decisions + recent human/AI activity
        const allDecisions = Array.isArray(data.decisions) ? data.decisions : [];
        const decisionsExpanded = expandedLists.has('decisions');
        const decisions = decisionsExpanded ? allDecisions : allDecisions.slice(0, 6);
        const allRecentActivity = Array.isArray(data.recentActivity) ? data.recentActivity : [];
        const activityExpanded = expandedLists.has('activity');
        const activity = activityExpanded ? allRecentActivity : allRecentActivity.slice(0, 6);
        const insightsGridHtml = `
            <div class="dp-intel-grid-2">
                <div class="dp-intel-card">
                    <div class="dp-intel-section-head">
                        <h3 class="dp-intel-section-title">${ICON_DECISION}近期关键决策</h3>
                        <span class="dp-intel-badge">${data.stats?.decisionCount || 0}</span>
                    </div>
                    ${decisions.length ? `<div class="dp-intel-list">${decisions.map(d => `
                        <div class="dp-intel-row">
                            <div class="dp-intel-row-main" data-intel-action="jump-note" data-note-id="${escapeHtml(d.noteId)}" data-section-slug="${escapeHtml(d.sectionSlug || '')}">
                                <div class="dp-intel-row-text"><span>${escapeHtml(d.label)}</span></div>
                                <div class="dp-intel-row-meta is-flush">
                                    <span class="dp-intel-badge ${d.role === 'decision' ? 'is-accent' : ''}">${d.role === 'decision' ? '决策' : '要点'}</span>
                                    <span>${escapeHtml(d.noteName)}</span>
                                </div>
                            </div>
                        </div>
                    `).join('')}</div>${allDecisions.length > 6 ? `<div class="dp-intel-expand-wrap"><button type="button" class="dp-intel-btn dp-intel-expand-btn" data-intel-action="toggle-expand" data-expand-key="decisions">${decisionsExpanded ? '收起' : `展开剩余 ${allDecisions.length - decisions.length} 项`}</button></div>` : ''}` : '<div class="dp-intel-empty">尚未标注决策型关键点</div>'}
                </div>
                <div class="dp-intel-card">
                    <div class="dp-intel-section-head">
                        <h3 class="dp-intel-section-title">${ICON_HISTORY}近 ${data.windowDays || reflectionDays} 天协作演进</h3>
                        <span class="dp-intel-badge">人 ${data.stats?.humanEditCount || 0} · AI ${data.stats?.aiEditCount || 0}</span>
                    </div>
                    ${activity.length ? `<div class="dp-intel-list">${activity.map(act => `
                        <div class="dp-intel-row">
                            <div class="dp-intel-row-main" data-intel-action="jump-note" data-note-id="${escapeHtml(act.noteId)}" data-section-slug="${escapeHtml(act.sectionSlug || '')}">
                                <div class="dp-intel-row-text"><span>${escapeHtml(act.summary)}</span></div>
                                <div class="dp-intel-row-meta is-flush">
                                    <span class="dp-intel-badge ${act.actorKind === 'agent' ? 'is-accent' : ''}">${act.actorKind === 'agent' ? 'AI 协作' : '手动'}</span>
                                    <span>${escapeHtml(act.noteName)}</span>
                                    <span>${formatRelTime(act.createdAt)}</span>
                                </div>
                            </div>
                        </div>
                    `).join('')}</div>${allRecentActivity.length > 6 ? `<div class="dp-intel-expand-wrap"><button type="button" class="dp-intel-btn dp-intel-expand-btn" data-intel-action="toggle-expand" data-expand-key="activity">${activityExpanded ? '收起' : `展开剩余 ${allRecentActivity.length - activity.length} 项`}</button></div>` : ''}` : '<div class="dp-intel-empty">近期待查看的账本修订记录为空</div>'}
                </div>
            </div>
        `;

        // Optional AI periodic review card
        const aiCardHtml = `
            <section class="dp-intel-ai-card">
                <div class="dp-intel-section-head">
                    <h3 class="dp-intel-section-title">${ICON_SPARK}AI 周期复盘与整理建议（可选）</h3>
                    <div class="dp-intel-row-actions">
                        ${aiSummaryState.content ? `
                            <button type="button" class="dp-intel-btn" data-intel-action="copy-ai-summary">复制</button>
                            ${typeof onCreateMemoArticle === 'function' ? '<button type="button" class="dp-intel-btn" data-intel-action="save-ai-summary">存为复盘文章</button>' : ''}
                        ` : ''}
                        <button type="button" class="dp-intel-btn is-primary" data-intel-action="generate-ai-summary" ${aiSummaryState.loading || !data.aiAvailable ? 'disabled' : ''}>
                            ${ICON_SPARK}<span>${aiSummaryState.loading ? '正在生成复盘…' : (aiSummaryState.content ? '重新生成' : '生成周期复盘')}</span>
                        </button>
                    </div>
                </div>
                ${!data.aiAvailable ? '<div class="dp-intel-reminder-detail">当前未配置 AI 模型，上方的离线规则聚类与一键收件箱整理仍可完整使用。</div>' : ''}
                ${aiSummaryState.error ? `<div class="dp-intel-reminder-detail" style="color:#dc2626;">${escapeHtml(aiSummaryState.error)}</div>` : ''}
                ${aiSummaryState.content ? `<div class="dp-intel-ai-output">${renderSimpleMarkdown(aiSummaryState.content)}</div>` : ''}
            </section>
        `;

        return `${remindersHtml}${inboxHtml}${clustersHtml}${insightsGridHtml}${aiCardHtml}`;
    }

    function renderNotificationsView() {
        if (loading && !reflectionsData) {
            return '<div class="dp-intel-empty">正在加载通知与 AI 操作记录…</div>';
        }
        const data = reflectionsData;
        if (!data) {
            return '<div class="dp-intel-empty">暂无通知动态</div>';
        }

        const stats = data.stats || {};
        const kpiHtml = `
            <div class="dp-intel-kpi-grid">
                <div class="dp-intel-kpi">
                    <span class="dp-intel-kpi-label">${ICON_BELL}待审 AI 提案</span>
                    <span class="dp-intel-kpi-value">${stats.pendingProposalsCount || 0}</span>
                </div>
                <div class="dp-intel-kpi">
                    <span class="dp-intel-kpi-label">${ICON_SPARK}AI 协作修订</span>
                    <span class="dp-intel-kpi-value">${stats.aiEditCount || 0}</span>
                </div>
                <div class="dp-intel-kpi">
                    <span class="dp-intel-kpi-label">${ICON_HISTORY}手动修订</span>
                    <span class="dp-intel-kpi-value">${stats.humanEditCount || 0}</span>
                </div>
                <div class="dp-intel-kpi">
                    <span class="dp-intel-kpi-label">${ICON_INBOX}待整理收件箱</span>
                    <span class="dp-intel-kpi-value">${stats.inboxCount || 0}</span>
                </div>
            </div>
        `;

        const pendingProposals = Array.isArray(data.pendingProposals) ? data.pendingProposals : [];
        const proposalsHtml = `
            <section class="dp-intel-section">
                <div class="dp-intel-section-head">
                    <h3 class="dp-intel-section-title">${ICON_SPARK}待你确认的 AI 修改提案</h3>
                    <span class="dp-intel-badge ${pendingProposals.length > 0 ? 'is-warn' : ''}">${pendingProposals.length}</span>
                </div>
                ${pendingProposals.length ? `<div class="dp-intel-list">${pendingProposals.map(p => `
                    <div class="dp-intel-row">
                        <div class="dp-intel-row-main" data-intel-action="jump-note" data-note-id="${escapeHtml(p.noteId)}" data-section-slug="${escapeHtml(p.sectionSlug || '')}" data-open-tab="proposals">
                            <div class="dp-intel-row-text"><span>${escapeHtml(p.summary)}</span></div>
                            <div class="dp-intel-row-meta is-flush">
                                <span class="dp-intel-badge is-warn">待审阅</span>
                                <span class="dp-intel-badge is-accent">${escapeHtml(String(p.actor || 'AI').replace(/^agent:/, ''))}</span>
                                <span>${escapeHtml(p.noteName)}</span>
                                ${p.sectionSlug ? `<span>§ ${escapeHtml(p.sectionSlug)}</span>` : ''}
                                ${p.createdAt ? `<span>${formatRelTime(p.createdAt)}</span>` : ''}
                            </div>
                        </div>
                        <div class="dp-intel-row-actions">
                            <button type="button" class="dp-intel-btn is-primary" data-intel-action="jump-note" data-note-id="${escapeHtml(p.noteId)}" data-section-slug="${escapeHtml(p.sectionSlug || '')}" data-open-tab="proposals">去审阅</button>
                        </div>
                    </div>
                `).join('')}</div>` : '<div class="dp-intel-empty">暂无待确认的 AI 修改提案</div>'}
            </section>
        `;

        const allActivity = Array.isArray(data.recentActivity) ? data.recentActivity : [];
        const filteredActivity = allActivity.filter(act => activityActorFilter === 'all' || act.actorKind === activityActorFilter);
        const activityHtml = `
            <section class="dp-intel-section">
                <div class="dp-intel-section-head">
                    <h3 class="dp-intel-section-title">${ICON_HISTORY}跨文章 AI 与人工操作记录（近 ${data.windowDays || reflectionDays} 天）</h3>
                    <span class="dp-intel-badge">${filteredActivity.length}</span>
                </div>
                ${filteredActivity.length ? `<div class="dp-intel-list">${filteredActivity.map(act => {
                    const actorLabel = act.actorKind === 'agent'
                        ? String(act.actor || 'agent').replace(/^agent:/, '')
                        : '手动编辑';
                    const verLabel = act.baseVersion !== null && act.baseVersion !== undefined
                        ? `v${act.baseVersion}→v${act.version}`
                        : (act.version ? `v${act.version}` : '');
                    return `
                        <div class="dp-intel-row">
                            <div class="dp-intel-row-main" data-intel-action="jump-note" data-note-id="${escapeHtml(act.noteId)}" data-section-slug="${escapeHtml(act.sectionSlug || '')}" data-open-tab="ledger">
                                <div class="dp-intel-row-text"><span>${escapeHtml(act.summary)}</span></div>
                                <div class="dp-intel-row-meta is-flush">
                                    <span class="dp-intel-badge ${act.actorKind === 'agent' ? 'is-accent' : ''}">${escapeHtml(actorLabel)}</span>
                                    ${verLabel ? `<span class="dp-intel-badge">${escapeHtml(verLabel)}</span>` : ''}
                                    ${act.reverted ? '<span class="dp-intel-badge is-warn">已撤回</span>' : ''}
                                    <span>${escapeHtml(act.noteName)}</span>
                                    ${act.sectionSlug ? `<span>§ ${escapeHtml(act.sectionSlug)}</span>` : ''}
                                    ${act.createdAt ? `<span>${formatRelTime(act.createdAt)}</span>` : ''}
                                </div>
                            </div>
                            <div class="dp-intel-row-actions">
                                <button type="button" class="dp-intel-btn" data-intel-action="jump-note" data-note-id="${escapeHtml(act.noteId)}" data-section-slug="${escapeHtml(act.sectionSlug || '')}" data-open-tab="ledger">查看</button>
                            </div>
                        </div>
                    `;
                }).join('')}</div>` : '<div class="dp-intel-empty">当前筛选下暂无操作记录</div>'}
            </section>
        `;

        const nonProposalReminders = (Array.isArray(data.reminders) ? data.reminders : [])
            .filter(r => r.kind !== 'pending_proposals');
        const remindersHtml = nonProposalReminders.length
            ? `<div class="dp-intel-reminders">${nonProposalReminders.map(rem => `
                <div class="dp-intel-reminder">
                    <div class="dp-intel-reminder-copy">
                        <span class="dp-intel-reminder-title">${escapeHtml(rem.title)}</span>
                        <span class="dp-intel-reminder-detail">${escapeHtml(rem.detail || '')}</span>
                    </div>
                    <button type="button" class="dp-intel-btn" data-intel-tab="triage">去整理</button>
                </div>
            `).join('')}</div>`
            : '';

        return `${kpiHtml}${proposalsHtml}${activityHtml}${remindersHtml}`;
    }

    function renderCurrentView() {
        syncTabStyles();
        renderFilterBar();
        if (!bodyEl) return;
        const prevScrollTop = bodyEl.scrollTop;
        if (activeTab === 'todos') {
            bodyEl.innerHTML = renderPlanView();
        } else if (activeTab === 'triage') {
            bodyEl.innerHTML = renderReflectionsView();
        } else {
            bodyEl.innerHTML = renderNotificationsView();
        }
        if (assigningKey) {
            const input = bodyEl.querySelector('.dp-intel-inline-input');
            if (input) {
                input.focus();
                input.select();
            }
        } else {
            bodyEl.scrollTop = prevScrollTop;
        }
    }

    async function runTriageRequest(payload, successToast) {
        const res = await fetch('/api/intelligence/triage', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify(payload)
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new Error(data?.error || `操作失败 (${res.status})`);
        onToast(successToast, 'success');
        onDataMutated();
        await refreshActiveTab();
    }

    async function handleAction(btn) {
        const action = btn.dataset.intelAction;
        if (action === 'close') {
            close();
            return;
        }
        if (action === 'refresh') {
            await refreshActiveTab();
            return;
        }
        if (action === 'filter-project') {
            activeProject = btn.dataset.project || '';
            await refreshActiveTab();
            return;
        }
        if (action === 'filter-source') {
            planSourceFilter = btn.dataset.source || 'all';
            renderCurrentView();
            return;
        }
        if (action === 'filter-actor') {
            activityActorFilter = btn.dataset.actor || 'all';
            renderCurrentView();
            return;
        }
        if (action === 'filter-days') {
            reflectionDays = Number(btn.dataset.days) || 14;
            await refreshActiveTab();
            return;
        }
        if (action === 'jump-note') {
            const noteId = btn.dataset.noteId || '';
            const sectionSlug = btn.dataset.sectionSlug || '';
            const openTab = btn.dataset.openTab || '';
            close();
            if (noteId) onOpenNotepad(noteId, { sectionSlug, openTab });
            return;
        }
        if (action === 'jump-canvas') {
            const canvasId = btn.dataset.canvasId || '';
            close();
            if (canvasId) onOpenCanvas(canvasId);
            return;
        }
        if (action === 'toggle-expand') {
            const key = btn.dataset.expandKey || '';
            if (key) {
                if (expandedLists.has(key)) expandedLists.delete(key);
                else expandedLists.add(key);
                renderCurrentView();
            }
            return;
        }
        if (action === 'quick-assign-project') {
            const input = btn.closest('.dp-intel-inline-assign')?.querySelector('.dp-intel-inline-input');
            if (input) {
                input.value = btn.dataset.project || '';
                input.focus();
            }
            return;
        }
        if (action === 'jump-thoughts') {
            const thoughtId = btn.dataset.thoughtId || '';
            close();
            void onOpenThoughts({ thoughtId });
            return;
        }
        if (action === 'jump-today') {
            close();
            onOpenTodayDrafts();
            return;
        }
        if (action === 'start-assign') {
            assigningKey = btn.dataset.key || '';
            renderCurrentView();
            return;
        }
        if (action === 'cancel-assign') {
            assigningKey = '';
            renderCurrentView();
            return;
        }
        if (action === 'confirm-assign') {
            const input = btn.closest('.dp-intel-inline-assign')?.querySelector('.dp-intel-inline-input');
            const project = String(input?.value || '').trim().replace(/^#/, '');
            if (!project) {
                onToast('请输入项目名', 'info');
                return;
            }
            assigningKey = '';
            try {
                await runTriageRequest({
                    domain: btn.dataset.domain,
                    id: btn.dataset.id,
                    action: 'assign_project',
                    project
                }, `已归入 #${project}`);
            } catch (err) {
                onToast(err.message || '归入项目失败', 'error');
            }
            return;
        }
        if (action === 'triage-one') {
            if (btn.disabled) return;
            const triageAction = btn.dataset.triage;
            btn.disabled = true;
            try {
                await runTriageRequest({
                    domain: btn.dataset.domain,
                    id: btn.dataset.id,
                    action: triageAction
                }, triageAction === 'archive' ? '已归档' : '已移入活跃');
            } catch (err) {
                onToast(err.message || '整理操作失败', 'error');
            } finally {
                if (btn.isConnected) btn.disabled = false;
            }
            return;
        }
        if (action === 'apply-cluster') {
            const idx = Number(btn.dataset.clusterIndex);
            const cluster = reflectionsData?.clusters?.[idx];
            if (!cluster || !Array.isArray(cluster.items) || !cluster.items.length) return;
            btn.disabled = true;
            try {
                await runTriageRequest({
                    action: 'assign_project',
                    project: cluster.suggestedProject,
                    items: cluster.items.map(it => ({ domain: it.domain, id: it.id }))
                }, `已将 ${cluster.items.length} 条归入 #${cluster.suggestedProject}`);
            } catch (err) {
                onToast(err.message || '批量归类失败', 'error');
                btn.disabled = false;
            }
            return;
        }
        if (action === 'generate-ai-summary') {
            aiSummaryState = { loading: true, content: aiSummaryState.content, model: '', error: '' };
            renderCurrentView();
            try {
                const res = await fetch('/api/intelligence/reflections/summarize', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    credentials: 'same-origin',
                    body: JSON.stringify({ days: reflectionDays, project: activeProject })
                });
                const data = await res.json().catch(() => null);
                if (!res.ok) throw new Error(data?.error || `生成失败 (${res.status})`);
                aiSummaryState = {
                    loading: false,
                    content: data.summary || '',
                    model: data.model || '',
                    error: ''
                };
            } catch (err) {
                aiSummaryState = {
                    loading: false,
                    content: aiSummaryState.content,
                    model: '',
                    error: err.message || '生成复盘失败'
                };
            }
            renderCurrentView();
            return;
        }
        if (action === 'copy-ai-summary') {
            if (!aiSummaryState.content) return;
            try {
                await navigator.clipboard.writeText(aiSummaryState.content);
                onToast('已复制复盘内容', 'success');
            } catch {
                onToast('复制失败', 'error');
            }
            return;
        }
        if (action === 'save-ai-summary') {
            if (!aiSummaryState.content || typeof onCreateMemoArticle !== 'function') return;
            const today = localDateKey();
            const title = `周期复盘 ${today}`;
            close();
            await onCreateMemoArticle({
                title,
                content: `# ${title}\n\n${aiSummaryState.content}\n`,
                projects: activeProject ? [activeProject] : []
            });
        }
    }

    async function open(tab = 'notifications') {
        ensureDom();
        returnFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        if (tab === 'todos' || tab === 'plan') activeTab = 'todos';
        else if (tab === 'triage' || tab === 'reflections') activeTab = 'triage';
        else activeTab = 'notifications';
        assigningKey = '';
        backdropEl.hidden = false;
        requestAnimationFrame(() => backdropEl?.classList.add('is-open'));
        syncTabStyles();
        backdropEl.querySelector('[data-intel-tab].is-active')?.focus?.({ preventScroll: true });
        await refreshActiveTab();
    }

    function close() {
        if (!backdropEl || backdropEl.hidden) return;
        backdropEl.classList.remove('is-open');
        backdropEl.hidden = true;
        assigningKey = '';
        if (returnFocusEl?.isConnected) {
            returnFocusEl.focus?.({ preventScroll: true });
        }
        returnFocusEl = null;
    }

    return {
        open,
        close,
        isOpen: () => Boolean(backdropEl && !backdropEl.hidden)
    };
}
