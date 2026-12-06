const HASH_BY_WORKSPACE = Object.freeze({
    editor: '#editor',
    thoughts: '#thoughts',
    today: '#today'
});
const LAST_WORKSPACE_KEY = 'dumbpad_last_workspace_v1';
const WORKSPACES = new Set(Object.keys(HASH_BY_WORKSPACE));

function isWorkspace(value) {
    return WORKSPACES.has(value);
}

function workspaceFromHash(hash = '', fallback = 'editor') {
    if (hash === HASH_BY_WORKSPACE.editor) return 'editor';
    if (hash === HASH_BY_WORKSPACE.thoughts) return 'thoughts';
    if (hash === HASH_BY_WORKSPACE.today) return 'today';
    if (typeof hash === 'string' && hash.startsWith('#canvas/')) return 'editor';
    return isWorkspace(fallback) ? fallback : 'editor';
}

export function readLastWorkspace(storage) {
    try {
        const workspace = storage?.getItem(LAST_WORKSPACE_KEY);
        return isWorkspace(workspace) ? workspace : 'editor';
    } catch (_error) {
        return 'editor';
    }
}

export function persistLastWorkspace(storage, workspace) {
    if (!isWorkspace(workspace)) return false;
    try {
        storage?.setItem(LAST_WORKSPACE_KEY, workspace);
        return true;
    } catch (_error) {
        return false;
    }
}

export function resolveWorkspace({ hash = '', search = '', storage } = {}) {
    if (hash === HASH_BY_WORKSPACE.editor || hash === HASH_BY_WORKSPACE.thoughts || hash === HASH_BY_WORKSPACE.today || (typeof hash === 'string' && hash.startsWith('#canvas/'))) {
        return workspaceFromHash(hash);
    }
    if (new URLSearchParams(search).has('id')) return 'editor';
    return readLastWorkspace(storage);
}

/**
 * Coordinates which top-level workspace owns the app shell. Feature managers
 * render only inside their own view and never compete over `main` visibility.
 */
export class WorkspaceRouter {
    constructor({ editorView, editorMain = null, thoughtsView, todayView, floatingActions, ensureThoughts, ensureToday, openEditorView, isUnifiedWorkbench = null, onBeforeWorkspaceChange = null, onWorkspaceChange = null, onHashRouteChange = null, storage = globalThis.localStorage }) {
        this.editorView = editorView;
        this.editorMain = editorMain;
        this.thoughtsView = thoughtsView;
        this.todayView = todayView;
        this.floatingActions = floatingActions;
        this.ensureThoughts = ensureThoughts;
        this.ensureToday = ensureToday;
        this.openEditorView = openEditorView;
        this.isUnifiedWorkbench = isUnifiedWorkbench;
        this.onBeforeWorkspaceChange = onBeforeWorkspaceChange;
        this.onWorkspaceChange = onWorkspaceChange;
        this.onHashRouteChange = onHashRouteChange;
        this.storage = storage;
        this.thoughtsToggle = document.getElementById('toggle-thoughts');
        this.todayToggle = document.getElementById('toggle-today-drafts');
        this.activeWorkspace = null;
        this._lastHash = null;
        this._routeSequence = 0;
        this._onHashChange = () => this.syncFromLocation();
    }

    init() {
        this.thoughtsToggle?.addEventListener('click', () => {
            this.navigate(this.activeWorkspace === 'thoughts' ? 'editor' : 'thoughts');
        });
        this.todayToggle?.addEventListener('click', () => {
            this.navigate(this.activeWorkspace === 'today' ? 'editor' : 'today');
        });
        window.addEventListener('hashchange', this._onHashChange);
        return this.syncFromLocation();
    }

    getWorkspaceFromLocation() {
        return resolveWorkspace({
            hash: window.location.hash,
            search: window.location.search,
            storage: this.storage
        });
    }

    navigate(workspace) {
        const hash = HASH_BY_WORKSPACE[workspace] ?? HASH_BY_WORKSPACE.editor;
        if (window.location.hash === hash) return this.syncFromLocation({ force: true });
        window.location.hash = hash;
        return this.syncFromLocation({ force: true });
    }

    async syncFromLocation({ force = false } = {}) {
        const currentHash = window.location.hash || '';
        const workspace = this.getWorkspaceFromLocation();
        if (!force && workspace === this.activeWorkspace) {
            if (currentHash !== this._lastHash) {
                this._lastHash = currentHash;
                await this.onHashRouteChange?.(currentHash, workspace);
            }
            return;
        }
        this._lastHash = currentHash;

        const token = ++this._routeSequence;
        const previousWorkspace = this.activeWorkspace;
        if (previousWorkspace && previousWorkspace !== workspace) {
            this.onBeforeWorkspaceChange?.(previousWorkspace, workspace);
        }
        this.activeWorkspace = workspace;
        persistLastWorkspace(this.storage, workspace);
        this.applyShellState(workspace);

        if (previousWorkspace === 'thoughts' && workspace !== 'thoughts') {
            const manager = await this.ensureThoughts();
            if (token !== this._routeSequence) return;
            await manager.deactivate?.();
        }
        if (previousWorkspace === 'today' && workspace !== 'today') {
            const manager = await this.ensureToday();
            if (token !== this._routeSequence) return;
            manager.deactivate?.();
        }

        if (workspace === 'editor') {
            if (currentHash.startsWith('#canvas/')) {
                await this.onHashRouteChange?.(currentHash, workspace);
            } else {
                await this.openEditorView?.();
                await this.onHashRouteChange?.(currentHash, workspace);
            }
            return;
        }
        if (workspace === 'thoughts') {
            await this.onHashRouteChange?.(currentHash, workspace);
            const manager = await this.ensureThoughts();
            if (token !== this._routeSequence) return;
            await manager.activate?.();
            return;
        }

        await this.onHashRouteChange?.(currentHash, workspace);
        const manager = await this.ensureToday();
        if (token !== this._routeSequence) return;
        manager.activate?.();
    }

    applyShellState(workspace) {
        const isEditor = workspace === 'editor';
        const isThoughts = workspace === 'thoughts';
        const isToday = workspace === 'today';

        // 切入对应工作区前同步激活其样式表，避免非首屏工作区在冷启动时参与样式重算、
        // 同时保证切换瞬间零无样式闪烁。
        if (isThoughts) {
            const thoughtsLink = document.getElementById('thoughts-stylesheet');
            if (thoughtsLink && thoughtsLink.media !== 'all') thoughtsLink.media = 'all';
        } else if (isToday) {
            const todayLink = document.getElementById('today-drafts-stylesheet');
            if (todayLink && todayLink.media !== 'all') todayLink.media = 'all';
        }

        document.body.classList.toggle('thoughts-mode', isThoughts);
        document.body.classList.toggle('today-drafts-mode', isToday);
        const unified = Boolean(this.isUnifiedWorkbench?.());
        if (unified) {
            if (this.editorView) this.editorView.style.display = 'flex';
            if (this.editorMain) this.editorMain.style.display = isEditor ? 'flex' : 'none';
        } else {
            if (this.editorView) this.editorView.style.display = isEditor ? 'flex' : 'none';
            if (this.editorMain) this.editorMain.style.display = '';
        }
        if (this.thoughtsView) this.thoughtsView.style.display = isThoughts ? 'flex' : 'none';
        // Let the responsive stylesheet choose block on mobile and flex on desktop.
        if (this.todayView) this.todayView.style.display = isToday ? '' : 'none';
        // 同理：收起时不写死 flex。展开态的移动端布局是 grid（styles.css 的
        // `body.fab-expanded:not(.thoughts-mode) .floating-actions`），行内
        // `display: flex` 优先级高于任何样式表规则，会把折行网格压回单行
        // ——9 个按钮横向溢出视口（393px 屏实测溢出 10px）。
        if (this.floatingActions) this.floatingActions.style.display = isEditor ? '' : 'none';
        document.documentElement.removeAttribute('data-initial-workspace');
        this.onWorkspaceChange?.(workspace);
    }
}

export { workspaceFromHash };
