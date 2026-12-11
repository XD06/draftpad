/*
 * Unified non-blocking Undo Snackbar for reversible deletes across workspaces.
 * Pops synchronously on data commit (never waits for exit animations), batches
 * rapid consecutive deletes within a scope, and pauses countdown on hover/focus.
 */

export function formatDeleteSnippet(raw = '', maxChars = 12) {
    const clean = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    if (clean.length <= maxChars) return clean;
    return `${clean.slice(0, maxChars)}…`;
}

export class UndoSnackbarManager {
    constructor({ host = null, durationMs = 5200 } = {}) {
        this.defaultDurationMs = durationMs;
        this.host = host;
        this.active = null;
        this._timer = null;
        this._removeTimer = null;
        this._remainingMs = 0;
        this._startedAt = 0;
        this._paused = false;
        this._onKeyDown = (event) => {
            if (!this.active) return;
            if (event.key === 'Escape' && !document.querySelector('.modal.visible')) {
                event.preventDefault();
                event.stopPropagation();
                this.dismiss({ commit: true });
                return;
            }
            if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'z') {
                const target = document.activeElement;
                const inEditable = Boolean(
                    target && (target.matches?.('input, textarea, select') || target.isContentEditable)
                );
                if (!inEditable && this.active?.undoBtn && !this.active.undoing) {
                    event.preventDefault();
                    this.active.undoBtn.click();
                }
            }
        };
        this._onVisibilityChange = () => {
            if (!this.active) return;
            if (document.hidden) this._pauseCountdown();
            else this._resumeCountdown();
        };
    }

    _ensureHost() {
        if (this.host && this.host.isConnected) return this.host;
        let host = document.getElementById('undo-snackbar-host');
        if (!host) {
            host = document.createElement('div');
            host.id = 'undo-snackbar-host';
            host.className = 'undo-snackbar-host';
            host.setAttribute('aria-live', 'polite');
            host.setAttribute('aria-atomic', 'true');
            document.body.appendChild(host);
        }
        this.host = host;
        return host;
    }

    _clearTimers() {
        if (this._timer) {
            clearTimeout(this._timer);
            this._timer = null;
        }
        if (this._removeTimer) {
            clearTimeout(this._removeTimer);
            this._removeTimer = null;
        }
    }

    _startCountdown(ms) {
        this._clearTimers();
        const duration = Math.max(400, Number(ms) || this.defaultDurationMs);
        this._remainingMs = duration;
        this._startedAt = Date.now();
        this._paused = false;
        this._syncProgressBar(duration, true);
        this._timer = setTimeout(() => {
            this.dismiss({ commit: true });
        }, duration);
    }

    _pauseCountdown() {
        if (!this.active || this._paused || !this._timer) return;
        this._paused = true;
        clearTimeout(this._timer);
        this._timer = null;
        const elapsed = Date.now() - this._startedAt;
        this._remainingMs = Math.max(400, this._remainingMs - elapsed);
        if (this.active.progressEl) {
            const pct = Math.max(0, Math.min(100, (this._remainingMs / this.active.durationMs) * 100));
            this.active.progressEl.style.transition = 'none';
            this.active.progressEl.style.transform = `scaleX(${(pct / 100).toFixed(4)})`;
        }
    }

    _resumeCountdown() {
        if (!this.active || !this._paused) return;
        this._startCountdown(this._remainingMs);
    }

    _syncProgressBar(duration, reset = false) {
        const bar = this.active?.progressEl;
        if (!bar) return;
        if (reset) {
            const pct = Math.max(0, Math.min(1, duration / (this.active.durationMs || duration)));
            bar.style.transition = 'none';
            bar.style.transform = `scaleX(${pct.toFixed(4)})`;
            void bar.offsetWidth;
        }
        bar.style.transition = `transform ${duration}ms linear`;
        bar.style.transform = 'scaleX(0)';
    }

    /**
     * Shows or merges into an active Undo Snackbar immediately on delete commit.
     */
    show({
        scope = 'default',
        item = null,
        items = null,
        message = '',
        formatMessage = null,
        undoLabel = '撤销',
        durationMs = this.defaultDurationMs,
        onUndo = null,
        onCommit = null
    } = {}) {
        const incoming = Array.isArray(items)
            ? items.filter(Boolean)
            : (item ? [item] : []);

        // Merge rapid consecutive deletes within the same scope into one active batch
        if (this.active && this.active.scope === scope && !this.active.undoing) {
            this.active.items.push(...incoming);
            if (typeof onUndo === 'function') this.active.onUndo = onUndo;
            if (typeof onCommit === 'function') this.active.onCommit = onCommit;
            if (typeof formatMessage === 'function') this.active.formatMessage = formatMessage;
            this.active.durationMs = durationMs;
            const nextText = typeof this.active.formatMessage === 'function'
                ? this.active.formatMessage(this.active.items.length, this.active.items[this.active.items.length - 1])
                : (message || `已删除 ${this.active.items.length} 项`);
            this.active.textEl.textContent = nextText;
            this.active.el.classList.remove('is-leaving');
            this.active.el.classList.add('is-visible');
            this._startCountdown(durationMs);
            return this.active.el;
        }

        // Different scope replaces existing snackbar (committing previous batch cleanly)
        if (this.active) {
            this.dismiss({ commit: true, immediate: true });
        }

        const host = this._ensureHost();
        host.querySelectorAll('.undo-snackbar.is-leaving').forEach(node => node.remove());
        const el = document.createElement('div');
        el.className = 'undo-snackbar';
        el.setAttribute('role', 'status');
        el.dataset.scope = scope;

        const iconEl = document.createElement('span');
        iconEl.className = 'undo-snackbar-icon';
        iconEl.setAttribute('aria-hidden', 'true');
        iconEl.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"></path><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"></path><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>';

        const textEl = document.createElement('span');
        textEl.className = 'undo-snackbar-text';
        textEl.textContent = typeof formatMessage === 'function'
            ? formatMessage(incoming.length, incoming[incoming.length - 1])
            : (message || '已删除');

        const undoBtn = document.createElement('button');
        undoBtn.type = 'button';
        undoBtn.className = 'undo-snackbar-action';
        undoBtn.dataset.undoSnackbarAction = 'undo';
        undoBtn.textContent = undoLabel;

        const progressTrack = document.createElement('span');
        progressTrack.className = 'undo-snackbar-progress-track';
        progressTrack.setAttribute('aria-hidden', 'true');
        const progressEl = document.createElement('span');
        progressEl.className = 'undo-snackbar-progress';
        progressTrack.appendChild(progressEl);

        el.append(iconEl, textEl, undoBtn, progressTrack);
        host.appendChild(el);

        const state = {
            scope,
            items: [...incoming],
            durationMs,
            formatMessage,
            onUndo,
            onCommit,
            el,
            textEl,
            undoBtn,
            progressEl,
            undoing: false
        };
        this.active = state;

        undoBtn.addEventListener('click', async () => {
            if (!this.active || this.active !== state || state.undoing) return;
            state.undoing = true;
            undoBtn.disabled = true;
            const toRestore = [...state.items];
            const undoCb = state.onUndo;
            this.dismiss({ commit: false });
            if (typeof undoCb === 'function') {
                await undoCb(toRestore);
            }
        });

        // Follow-through swipe-down dismiss on touch with 1:1 damped finger tracking
        let touchStartY = null;
        let lastDy = 0;
        el.addEventListener('touchstart', (event) => {
            if (event.touches?.length === 1) {
                touchStartY = event.touches[0].clientY;
                lastDy = 0;
                this._pauseCountdown();
            }
        }, { passive: true });
        el.addEventListener('touchmove', (event) => {
            if (touchStartY === null || event.touches?.length !== 1 || this.active !== state) return;
            const rawDy = event.touches[0].clientY - touchStartY;
            const dy = rawDy >= 0 ? Math.min(84, rawDy) : -Math.min(10, Math.sqrt(Math.abs(rawDy)) * 1.5);
            lastDy = dy;
            el.style.transition = 'none';
            el.style.transform = `translate3d(0, ${Math.round(dy)}px, 0) scale(1)`;
            if (dy > 0) {
                el.style.opacity = String(Math.max(0.25, 1 - dy / 96));
            }
        }, { passive: true });
        const finishTouch = (cancelled = false) => {
            if (touchStartY === null) return;
            const dy = lastDy;
            touchStartY = null;
            lastDy = 0;
            el.style.transition = '';
            el.style.transform = '';
            el.style.opacity = '';
            if (!cancelled && dy > 26 && this.active === state) {
                this.dismiss({ commit: true });
                return;
            }
            this._resumeCountdown();
        };
        el.addEventListener('touchend', () => finishTouch(false), { passive: true });
        el.addEventListener('touchcancel', () => finishTouch(true), { passive: true });

        el.addEventListener('mouseenter', () => this._pauseCountdown());
        el.addEventListener('mouseleave', () => this._resumeCountdown());
        el.addEventListener('focusin', () => this._pauseCountdown());
        el.addEventListener('focusout', () => this._resumeCountdown());

        document.addEventListener('keydown', this._onKeyDown);
        document.addEventListener('visibilitychange', this._onVisibilityChange);

        // Commit initial hidden frame then animate in with shared motion tokens
        void el.offsetHeight;
        el.classList.add('is-visible');
        this._startCountdown(durationMs);
        return el;
    }

    dismiss({ commit = true, immediate = false } = {}) {
        const current = this.active;
        if (!current) return;
        this.active = null;
        this._clearTimers();
        document.removeEventListener('keydown', this._onKeyDown);
        document.removeEventListener('visibilitychange', this._onVisibilityChange);

        if (commit && typeof current.onCommit === 'function') {
            try {
                current.onCommit([...current.items]);
            } catch (error) {
                console.warn('UndoSnackbar onCommit failed:', error);
            }
        }

        const el = current.el;
        if (!el) return;
        if (immediate) {
            el.remove();
            return;
        }
        el.classList.remove('is-visible');
        el.classList.add('is-leaving');
        this._removeTimer = setTimeout(() => {
            el.remove();
            this._removeTimer = null;
        }, 240);
    }

    isVisible() {
        return Boolean(this.active && this.active.el?.isConnected);
    }

    getActiveCount() {
        return this.active ? this.active.items.length : 0;
    }
}
