/*
 * Renders the notepad directory tree and recent-files list in the sidebar.
 * Uses container-level event delegation, cached Intl formatters, and lazy
 * collapsed-group hydration to keep large libraries fast on mobile PWA.
 */

const RECENTS_KEY = 'dumbpad_recents';
const COLLAPSED_KEY = 'dumbpad_collapsed_days';
const MAX_RECENTS = 8;

const dayDateFormatter = typeof Intl !== 'undefined'
    ? new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', weekday: 'short' })
    : null;
const itemTimeFormatter = typeof Intl !== 'undefined'
    ? new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : null;

const containerStates = new WeakMap();
let sidebarFilterProvider = null;

export function setSidebarFilterProvider(fn) {
    sidebarFilterProvider = typeof fn === 'function' ? fn : null;
}

const NOTE_TYPE_SHORT_LABELS = {
    project: '项目',
    reference: '参考',
    log: '日志'
};

function getContainerState(container) {
    let state = containerStates.get(container);
    if (!state) {
        state = {
            bound: false,
            callbacks: {},
            collapsed: new Set(),
            lazyGroups: new Map(),
            currentNotepadId: null,
            lastListSig: '',
            lastQuery: '',
            lastDayKey: 0,
            lastSelectedId: null,
            longPressTimer: null
        };
        containerStates.set(container, state);
    }
    return state;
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

function getPadTime(pad) {
    return Number(pad.updatedAt || pad.createdAt || Date.now());
}

function compareByNewest(left, right, ...fields) {
    for (const field of fields) {
        const leftTime = Number(left?.[field] || 0);
        const rightTime = Number(right?.[field] || 0);
        if (leftTime !== rightTime) return rightTime - leftTime;
    }
    return String(left?.id || '').localeCompare(String(right?.id || ''));
}

function readRecents() {
    try {
        const value = JSON.parse(localStorage.getItem(RECENTS_KEY) || '[]');
        return Array.isArray(value) ? value : [];
    } catch {
        return [];
    }
}

export function getRecentNotepadId(notepads = []) {
    const ids = new Set(notepads.map(notepad => notepad?.id).filter(Boolean));
    return readRecents()
        .filter(item => item?.id && ids.has(item.id))
        .sort((left, right) => Number(right.touchedAt || 0) - Number(left.touchedAt || 0))[0]?.id || null;
}

export function getPinnedNotepadId(notepads = []) {
    return [...notepads]
        .filter(notepad => notepad?.pinned === true)
        .sort((left, right) => compareByNewest(left, right, 'pinnedAt', 'updatedAt', 'createdAt'))[0]?.id || null;
}

export function getNewestCreatedNotepadId(notepads = []) {
    return [...notepads]
        .sort((left, right) => compareByNewest(left, right, 'createdAt'))[0]?.id || null;
}

export function getStartupNotepadId(notepads = []) {
    return getRecentNotepadId(notepads)
        || getPinnedNotepadId(notepads)
        || getNewestCreatedNotepadId(notepads)
        || null;
}

function getTodayStartMs() {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return today.getTime();
}

function formatDay(timestamp, todayStartMs = getTodayStartMs()) {
    const target = new Date(timestamp);
    target.setHours(0, 0, 0, 0);
    const diffDays = Math.floor((todayStartMs - target.getTime()) / 86400000);
    if (diffDays === 0) return '今天';
    if (diffDays === 1) return '昨天';
    if (diffDays > 1 && diffDays < 7) return '近 7 天';
    return `${target.getFullYear()}年${target.getMonth() + 1}月`;
}

function formatTime(timestamp) {
    const date = new Date(timestamp);
    return itemTimeFormatter
        ? itemTimeFormatter.format(date)
        : date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

function getCollapsedGroups() {
    try {
        const parsed = JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '[]');
        return new Set(Array.isArray(parsed) ? parsed : []);
    } catch {
        return new Set();
    }
}

function saveCollapsedGroups(groups) {
    try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...groups]));
    } catch {
        // Ignore quota / private browsing errors.
    }
}

function pinIcon() {
    return `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"></path><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 1-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"></path></svg>`;
}

function moreIcon() {
    return `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2"></circle><circle cx="12" cy="12" r="2"></circle><circle cx="19" cy="12" r="2"></circle></svg>`;
}

function renderItemActions(pad) {
    return `<div class="item-actions">
        <button class="item-action-btn item-more-btn" type="button" data-id="${escapeHtml(pad.id)}" title="文档设置与操作" aria-label="文档设置与操作">
            ${moreIcon()}
        </button>
    </div>`;
}

function renderNotepadItem(pad, currentNotepadId, itemClass = 'dir-item') {
    const time = getPadTime(pad);
    const isPinned = pad.pinned === true;
    const typeKey = String(pad?.type || 'scratch').toLowerCase();
    const typeLabel = NOTE_TYPE_SHORT_LABELS[typeKey] || '';
    const typeBadgeHtml = typeLabel
        ? `<span class="item-type-pill is-${escapeHtml(typeKey)}" title="文档类型：${escapeHtml(typeLabel)}">${typeLabel}</span>`
        : '';
    return `<div class="sidebar-item-wrapper ${pad.id === currentNotepadId ? 'active' : ''} ${isPinned ? 'is-pinned' : ''}">
        <button class="${itemClass}" type="button" data-id="${escapeHtml(pad.id)}">
            <span class="item-name">${isPinned ? `<span class="item-pin-indicator" title="已置顶">${pinIcon()}</span>` : ''}<span class="item-name-text">${escapeHtml(pad.name)}</span>${typeBadgeHtml}</span>
            <span class="item-time">${formatTime(time)}</span>
        </button>
        ${renderItemActions(pad)}
    </div>`;
}

function buildListSignature(notepads, filterKey = '') {
    if (!Array.isArray(notepads) || notepads.length === 0) return `empty:${filterKey}`;
    const parts = new Array(notepads.length + 1);
    parts[0] = filterKey;
    for (let i = 0; i < notepads.length; i += 1) {
        const pad = notepads[i];
        const projs = Array.isArray(pad?.projects) ? pad.projects.join(',') : '';
        parts[i + 1] = `${pad?.id || ''}\x1f${pad?.name || ''}\x1f${pad?.pinned ? 1 : 0}\x1f${pad?.pinnedAt || 0}\x1f${pad?.updatedAt || 0}\x1f${pad?.createdAt || 0}\x1f${pad?.type || ''}\x1f${pad?.status || ''}\x1f${projs}`;
    }
    return parts.join('\x1e');
}

function ensureContainerDelegation(container, callbacks) {
    const state = getContainerState(container);
    state.callbacks = callbacks;
    if (state.bound) return state;
    state.bound = true;

    const cancelLongPress = () => {
        if (state.longPressTimer) {
            clearTimeout(state.longPressTimer);
            state.longPressTimer = null;
        }
    };

    container.addEventListener('touchstart', (event) => {
        const wrapper = event.target instanceof Element
            ? event.target.closest('.sidebar-item-wrapper')
            : null;
        if (!wrapper || !container.contains(wrapper)) return;
        cancelLongPress();
        state.longPressTimer = setTimeout(() => {
            state.longPressTimer = null;
            document.querySelectorAll('.sidebar-item-wrapper.show-actions').forEach(el => {
                if (el !== wrapper) el.classList.remove('show-actions');
            });
            wrapper.classList.toggle('show-actions');
        }, 600);
    }, { passive: true });

    container.addEventListener('touchend', cancelLongPress, { passive: true });
    container.addEventListener('touchmove', cancelLongPress, { passive: true });
    container.addEventListener('touchcancel', cancelLongPress, { passive: true });

    container.addEventListener('click', (event) => {
        const target = event.target instanceof Element ? event.target : null;
        if (!target) return;

        const groupTitle = target.closest('.dir-group-title');
        if (groupTitle && container.contains(groupTitle)) {
            const group = groupTitle.closest('.dir-group');
            if (!group) return;
            const name = group.dataset.group;
            const nextCollapsed = !group.classList.contains('is-collapsed');
            if (!nextCollapsed) {
                const itemsContainer = group.querySelector('.dir-items');
                if (itemsContainer && itemsContainer.dataset.lazy === 'true') {
                    const lazyPads = state.lazyGroups.get(name) || [];
                    itemsContainer.innerHTML = lazyPads
                        .map(pad => renderNotepadItem(pad, state.currentNotepadId))
                        .join('');
                    delete itemsContainer.dataset.lazy;
                }
            }
            group.classList.toggle('is-collapsed', nextCollapsed);
            groupTitle.setAttribute('aria-expanded', String(!nextCollapsed));
            if (nextCollapsed) state.collapsed.add(name);
            else state.collapsed.delete(name);
            saveCollapsedGroups(state.collapsed);
            return;
        }

        const moreBtn = target.closest('.item-more-btn');
        if (moreBtn && container.contains(moreBtn)) {
            event.stopPropagation();
            if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
                window.dispatchEvent(new CustomEvent('dumbpad:open-doc-menu', {
                    detail: {
                        noteId: moreBtn.getAttribute('data-id'),
                        rect: moreBtn.getBoundingClientRect()
                    }
                }));
            }
            return;
        }

        const pinBtn = target.closest('.item-pin-btn');
        if (pinBtn && container.contains(pinBtn)) {
            event.stopPropagation();
            state.callbacks.onPin?.(pinBtn.getAttribute('data-id'), pinBtn.dataset.pinned !== 'true');
            return;
        }

        const renameBtn = target.closest('.item-rename-btn');
        if (renameBtn && container.contains(renameBtn)) {
            event.stopPropagation();
            state.callbacks.onRename?.(renameBtn.getAttribute('data-id'));
            return;
        }

        const deleteBtn = target.closest('.item-delete-btn');
        if (deleteBtn && container.contains(deleteBtn)) {
            event.stopPropagation();
            state.callbacks.onDelete?.(deleteBtn.getAttribute('data-id'));
            return;
        }

        const itemBtn = target.closest('.dir-item, .recent-item');
        if (itemBtn && container.contains(itemBtn)) {
            itemBtn.closest('.sidebar-item-wrapper')?.classList.remove('show-actions');
            state.callbacks.onSelect?.(itemBtn.getAttribute('data-id'));
        }
    });

    return state;
}

export function renderSidebar(notepads, currentNotepadId, onSelect, onDelete, onRename, onPin, titleQuery = '') {
    const treeContainer = document.getElementById('directory-tree');
    if (!treeContainer) return;

    const state = ensureContainerDelegation(treeContainer, { onSelect, onDelete, onRename, onPin });
    const query = String(titleQuery || '').trim().toLocaleLowerCase();
    const todayStartMs = getTodayStartMs();
    const filterResult = sidebarFilterProvider ? sidebarFilterProvider(notepads) : null;
    const sourceNotepads = Array.isArray(filterResult?.list) ? filterResult.list : notepads;
    const filterKey = String(filterResult?.key || '');
    const flatGroupLabel = String(filterResult?.groupLabel || '');
    const listSig = buildListSignature(sourceNotepads, filterKey);
    state.currentNotepadId = currentNotepadId;

    if (treeContainer.childElementCount > 0
        && state.lastListSig === listSig
        && state.lastQuery === query
        && state.lastDayKey === todayStartMs
        && state.lastSelectedId === currentNotepadId) {
        return;
    }

    const visibleNotepads = query
        ? sourceNotepads.filter(pad => String(pad?.name || '').toLocaleLowerCase().includes(query))
        : sourceNotepads;

    const pinned = flatGroupLabel
        ? []
        : [...visibleNotepads]
            .filter(pad => pad?.pinned === true)
            .sort((left, right) => compareByNewest(left, right, 'pinnedAt', 'updatedAt', 'createdAt'));
    const sorted = (flatGroupLabel
        ? [...visibleNotepads]
        : [...visibleNotepads].filter(pad => pad?.pinned !== true))
        .sort((a, b) => getPadTime(b) - getPadTime(a));
    const groups = new Map();
    if (flatGroupLabel) {
        if (sorted.length > 0) groups.set(flatGroupLabel, sorted);
    } else {
        sorted.forEach(pad => {
            const key = formatDay(getPadTime(pad), todayStartMs);
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(pad);
        });
    }

    const collapsed = getCollapsedGroups();
    state.collapsed = collapsed;
    state.lazyGroups = new Map();
    const autoExpandGroups = ['今天', '昨天', ...(flatGroupLabel ? [flatGroupLabel] : [])];
    let html = '';
    if (pinned.length > 0) {
        html += `<div class="dir-group dir-group-pinned" data-group="置顶">
            <button class="dir-group-title" type="button" aria-expanded="true">
                <span class="chevron">›</span>
                <span>置顶</span>
                <span class="dir-count">${pinned.length}</span>
            </button>
            <div class="dir-items">
                ${pinned.map(pad => renderNotepadItem(pad, currentNotepadId)).join('')}
            </div>
        </div>`;
    }
    groups.forEach((pads, groupName) => {
        const hasActive = pads.some(p => p.id === currentNotepadId);
        // Auto-expand if it's recent (last 3 days) OR contains active notepad.
        const isRecent = autoExpandGroups.includes(groupName);
        const isCollapsed = query ? false : (collapsed.has(groupName) || (!isRecent && !hasActive));
        if (isCollapsed) {
            state.lazyGroups.set(groupName, pads);
        }

        html += `<div class="dir-group ${isCollapsed ? 'is-collapsed' : ''}" data-group="${escapeHtml(groupName)}">
            <button class="dir-group-title" type="button" aria-expanded="${!isCollapsed}">
                <span class="chevron">›</span>
                <span>${escapeHtml(groupName)}</span>
                <span class="dir-count">${pads.length}</span>
            </button>
            <div class="dir-items"${isCollapsed ? ' data-lazy="true"' : ''}>
                ${isCollapsed ? '' : pads.map(pad => renderNotepadItem(pad, currentNotepadId)).join('')}
            </div>
        </div>`;
    });

    treeContainer.innerHTML = html || `<div class="empty-state">${query ? '未找到匹配文章' : '还没有草稿'}</div>`;
    state.lastListSig = listSig;
    state.lastQuery = query;
    state.lastDayKey = todayStartMs;
    state.lastSelectedId = currentNotepadId;
}

export function renderRecentFiles(currentNotepadId, notepads, onSelect, onDelete, onRename, onPin) {
    const containers = [
        document.getElementById('recent-files-panel')
    ].filter(c => c !== null);

    if (containers.length === 0) return;

    const notepadById = new Map();
    for (let i = 0; i < notepads.length; i += 1) {
        const pad = notepads[i];
        if (pad?.id) notepadById.set(pad.id, pad);
    }
    let recents = readRecents();

    // Filter out deleted files
    const originalLength = recents.length;
    recents = recents.filter(p => notepadById.has(p.id));
    if (recents.length !== originalLength) {
        try {
            localStorage.setItem(RECENTS_KEY, JSON.stringify(recents));
        } catch {
            // Ignore storage errors.
        }
    }

    const recentSig = recents.map(recent => {
        const pad = notepadById.get(recent.id);
        return `${recent.id}\x1f${recent.touchedAt || 0}\x1f${pad?.name || ''}\x1f${pad?.pinned ? 1 : 0}\x1f${pad?.updatedAt || 0}`;
    }).join('\x1e');

    let html = null;
    containers.forEach(container => {
        const state = ensureContainerDelegation(container, { onSelect, onDelete, onRename, onPin });
        state.currentNotepadId = currentNotepadId;
        if (container.childElementCount > 0
            && state.lastListSig === recentSig
            && state.lastSelectedId === currentNotepadId) {
            return;
        }
        if (html === null) {
            html = recents.length === 0
                ? '<div class="empty-state">暂无编辑记录</div>'
                : `<div class="recent-stack">
                    ${recents.map(recent => {
                        const notepad = notepadById.get(recent.id);
                        return renderNotepadItem({ ...notepad, updatedAt: recent.touchedAt || notepad.updatedAt }, currentNotepadId, 'recent-item');
                    }).join('')}
                </div>`;
        }
        container.innerHTML = html;
        state.lastListSig = recentSig;
        state.lastSelectedId = currentNotepadId;
    });
}

export function updateSidebarSelection(currentNotepadId) {
    let matchedInTree = false;
    const treeContainer = document.getElementById('directory-tree');
    const treeState = treeContainer ? containerStates.get(treeContainer) : null;
    if (treeState) {
        treeState.currentNotepadId = currentNotepadId;
    }

    document.querySelectorAll('.sidebar-item-wrapper').forEach(item => {
        const id = item.querySelector('.dir-item, .recent-item')?.getAttribute('data-id');
        const isActive = id === currentNotepadId;
        item.classList.toggle('active', isActive);
        if (isActive && treeContainer && treeContainer.contains(item)) {
            matchedInTree = true;
        }
    });

    if (treeState) {
        if (matchedInTree) {
            treeState.lastSelectedId = currentNotepadId;
        } else {
            treeState.lastSelectedId = null;
        }
    }

    const recentPanel = document.getElementById('recent-files-panel');
    const recentState = recentPanel ? containerStates.get(recentPanel) : null;
    if (recentState) {
        recentState.currentNotepadId = currentNotepadId;
        recentState.lastSelectedId = currentNotepadId;
    }
}

export function trackRecentFile(notepad) {
    let recents = readRecents();
    recents = recents.filter(p => p.id !== notepad.id);
    recents.unshift({
        id: notepad.id,
        name: notepad.name,
        touchedAt: Date.now()
    });
    if (recents.length > MAX_RECENTS) recents = recents.slice(0, MAX_RECENTS);
    try {
        localStorage.setItem(RECENTS_KEY, JSON.stringify(recents));
    } catch {
        // Ignore storage errors.
    }
}

function formatCanvasUpdatedTime(ts) {
    const num = Number(ts) || 0;
    if (!num) return '';
    const d = new Date(num);
    const now = new Date();
    const sameDay = d.getFullYear() === now.getFullYear()
        && d.getMonth() === now.getMonth()
        && d.getDate() === now.getDate();
    if (sameDay && itemTimeFormatter) {
        return `今天 ${itemTimeFormatter.format(d)}`;
    }
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${mm}-${dd}`;
}

export function renderCanvasSidebarList(canvases = [], activeCanvasId = null, callbacks = {}, titleQuery = '') {
    const container = document.getElementById('canvases-list-panel');
    if (!container) return;

    const state = getContainerState(container);
    state.callbacks = callbacks || {};

    if (!state.bound) {
        state.bound = true;
        container.addEventListener('click', (event) => {
            const target = event.target instanceof Element ? event.target : null;
            if (!target) return;

            const createBtn = target.closest('[data-canvas-empty-create]');
            if (createBtn && container.contains(createBtn)) {
                state.callbacks.onCreate?.();
                return;
            }

            const actionBtn = target.closest('[data-canvas-action]');
            if (actionBtn && container.contains(actionBtn)) {
                event.stopPropagation();
                const id = actionBtn.getAttribute('data-canvas-id');
                const action = actionBtn.getAttribute('data-canvas-action');
                if (action === 'pin') {
                    state.callbacks.onPin?.(id, actionBtn.dataset.pinned !== 'true');
                } else if (action === 'rename') {
                    state.callbacks.onRename?.(id);
                } else if (action === 'projects') {
                    if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
                        let projects = [];
                        try { projects = JSON.parse(actionBtn.dataset.canvasProjects || '[]'); } catch {}
                        window.dispatchEvent(new CustomEvent('dumbpad:open-project-picker', {
                            detail: {
                                kind: 'canvas',
                                id,
                                title: actionBtn.dataset.canvasTitle || '画布',
                                projects,
                                rect: actionBtn.getBoundingClientRect()
                            }
                        }));
                    }
                } else if (action === 'delete') {
                    state.callbacks.onDelete?.(id, actionBtn.closest('.canvas-sidebar-card'));
                }
                return;
            }

            const card = target.closest('.canvas-sidebar-card');
            if (card && container.contains(card)) {
                state.callbacks.onSelect?.(card.getAttribute('data-canvas-id'));
            }
        });
        container.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            const card = e.target.closest?.('.canvas-sidebar-card');
            if (!card || e.target !== card || !container.contains(card)) return;
            e.preventDefault();
            state.callbacks.onSelect?.(card.getAttribute('data-canvas-id'));
        });
    }

    const query = String(titleQuery || '').trim().toLocaleLowerCase();
    const list = Array.isArray(canvases) ? canvases : [];
    const filtered = query
        ? list.filter(item => String(item?.name || '').toLocaleLowerCase().includes(query))
        : list;

    if (filtered.length === 0) {
        container.innerHTML = query
            ? '<div class="canvas-sidebar-empty"><div>没有匹配的画布</div></div>'
            : `<div class="canvas-sidebar-empty">
                    <div>还没有画布</div>
                    <button type="button" class="canvas-sidebar-empty-btn" data-canvas-empty-create="1">+ 新建画布</button>
               </div>`;
        return;
    }

    container.innerHTML = filtered.map(canvas => {
        const id = escapeHtml(canvas.id);
        const name = escapeHtml(canvas.name || '未命名画布');
        const isActive = canvas.id === activeCanvasId;
        const isPinned = canvas.pinned === true;
        const stamp = Number(canvas.previewUpdatedAt || canvas.updatedAt || canvas.version || 0);
        const previewSrc = `/api/canvases/${encodeURIComponent(canvas.id)}/preview${stamp ? `?v=${stamp}` : ''}`;
        const timeText = formatCanvasUpdatedTime(canvas.updatedAt || canvas.createdAt);
        const countText = `${Number(canvas.elementCount) || 0} 元素`;
        const subText = [countText, timeText].filter(Boolean).join(' · ');

        const projects = Array.isArray(canvas.projects) ? canvas.projects : [];
        const projChipsHtml = projects.length
            ? `<div class="canvas-sidebar-projects">${projects.map(p => `<span class="canvas-sidebar-proj-chip">#${escapeHtml(p)}</span>`).join('')}</div>`
            : '';

        return `
            <div class="canvas-sidebar-card${isActive ? ' is-active' : ''}" data-canvas-id="${id}" role="button" tabindex="0">
                <div class="canvas-sidebar-thumb-wrap">
                    <img class="canvas-sidebar-thumb" src="${previewSrc}" alt="${name}" loading="lazy" decoding="async" />
                    ${isPinned ? '<span class="canvas-sidebar-pin-badge">置顶</span>' : ''}
                </div>
                <div class="canvas-sidebar-body">
                    <div class="canvas-sidebar-meta">
                        <div class="canvas-sidebar-title" title="${name}">${name}</div>
                        <div class="canvas-sidebar-sub">${escapeHtml(subText)}</div>
                        ${projChipsHtml}
                    </div>
                    <div class="canvas-sidebar-actions">
                        <button type="button" class="canvas-card-action-btn" data-canvas-action="projects" data-canvas-id="${id}" data-canvas-title="${name}" data-canvas-projects="${escapeHtml(JSON.stringify(projects))}" title="设置归属项目" aria-label="设置归属项目">
                            <span style="font-size:12px;font-weight:700;line-height:1;" aria-hidden="true">#</span>
                        </button>
                        <button type="button" class="canvas-card-action-btn" data-canvas-action="pin" data-canvas-id="${id}" data-pinned="${isPinned ? 'true' : 'false'}" title="${isPinned ? '取消置顶' : '置顶'}" aria-label="${isPinned ? '取消置顶' : '置顶'}">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="${isPinned ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                <path d="M12 17v5"></path>
                                <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"></path>
                            </svg>
                        </button>
                        <button type="button" class="canvas-card-action-btn" data-canvas-action="rename" data-canvas-id="${id}" title="重命名" aria-label="重命名">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                <path d="M12 20h9"></path>
                                <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"></path>
                            </svg>
                        </button>
                        <button type="button" class="canvas-card-action-btn is-danger" data-canvas-action="delete" data-canvas-id="${id}" title="删除" aria-label="删除">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                <path d="M3 6h18"></path>
                                <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"></path>
                                <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"></path>
                            </svg>
                        </button>
                    </div>
                </div>
            </div>
        `;
    }).join('');
}
