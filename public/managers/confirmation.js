/**
 * 通用非阻塞确认弹窗管理器：支持 Escape 取消、焦点管理与高危操作默认聚焦取消按钮，
 * 并提供 alertdialog 无障碍语义及单实例并发防护。
 */
export default class ConfirmationManager {
  constructor() {
    this.modal = null;
    this._activeResolve = null;
    this._activeCleanup = null;
    this._previouslyFocused = null;
    this.init();
  }

  init() {
    // Create modal structure if it doesn't exist
    const existing = document.getElementById('universal-confirmation-modal');
    if (existing) {
      this.modal = existing;
      return;
    }

    const modalHtml = `
      <div id="universal-confirmation-modal" class="modal confirmation-modal-overlay">
        <div class="confirmation-dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirmation-title" aria-describedby="confirmation-message">
          <div class="confirmation-body">
            <div class="confirmation-icon-wrapper" aria-hidden="true">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>
                <line x1="12" y1="9" x2="12" y2="13"></line>
                <line x1="12" y1="17" x2="12.01" y2="17"></line>
              </svg>
            </div>
            <div class="confirmation-text">
              <h3 id="confirmation-title">确认删除</h3>
              <p id="confirmation-message">确定要永久删除这条灵感记录吗？此操作无法撤销。</p>
            </div>
          </div>
          <div class="confirmation-actions">
            <button id="confirmation-cancel" type="button" class="conf-btn-secondary">取消</button>
            <button id="confirmation-confirm" type="button" class="conf-btn-danger">确定删除</button>
          </div>
        </div>
      </div>
    `;
    document.body.insertAdjacentHTML('beforeend', modalHtml);
    this.modal = document.getElementById('universal-confirmation-modal');
  }

  async show(options) {
    if (!this.modal) this.init();
    if (this._activeCleanup) {
      this._activeCleanup();
      this._activeCleanup = null;
    }
    if (this._activeResolve) {
      const prevResolve = this._activeResolve;
      this._activeResolve = null;
      prevResolve(false);
    }

    let message = '';
    let title = '确认操作';
    let confirmText = '确定';
    let cancelText = '取消';
    let type = 'danger';

    if (typeof options === 'string') {
        message = options;
    } else if (options && typeof options === 'object') {
        message = options.message || '';
        title = options.title || title;
        confirmText = options.confirmText || confirmText;
        cancelText = options.cancelText || cancelText;
        type = options.confirmType || type;
    }

    const dialogEl = this.modal.querySelector('.confirmation-dialog');
    const titleEl = document.getElementById('confirmation-title');
    const messageEl = document.getElementById('confirmation-message');
    const confirmBtn = document.getElementById('confirmation-confirm');
    const cancelBtn = document.getElementById('confirmation-cancel');

    this._previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    titleEl.textContent = title;
    messageEl.textContent = message;
    confirmBtn.textContent = confirmText;
    cancelBtn.textContent = cancelText;
    confirmBtn.className = type === 'danger' ? 'danger-btn' : 'primary-btn';
    if (dialogEl) dialogEl.dataset.confirmType = type;

    // Force initial layout so first-mount transitions animate cleanly into view.
    void this.modal.offsetWidth;
    this.modal.classList.add('visible');

    const initialTarget = type === 'danger' ? cancelBtn : confirmBtn;
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (this.modal?.classList.contains('visible')) {
          initialTarget?.focus({ preventScroll: true });
        }
      });
    } else {
      initialTarget?.focus({ preventScroll: true });
    }

    return new Promise((resolve) => {
      this._activeResolve = resolve;

      const finish = (accepted) => {
        if (this._activeCleanup) {
          this._activeCleanup();
          this._activeCleanup = null;
        }
        this._activeResolve = null;
        this.close();
        resolve(accepted);
      };

      const handleConfirm = () => finish(true);
      const handleCancel = () => finish(false);
      const handleBackdropClick = (e) => {
        if (e.target === this.modal) handleCancel();
      };
      const handleKeyDown = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation?.();
          handleCancel();
          return;
        }
        if (e.key === 'Tab') {
          const focusables = [cancelBtn, confirmBtn].filter(Boolean);
          if (focusables.length < 2) return;
          if (e.shiftKey && document.activeElement === focusables[0]) {
            e.preventDefault();
            focusables[1].focus();
          } else if (!e.shiftKey && document.activeElement === focusables[1]) {
            e.preventDefault();
            focusables[0].focus();
          }
        }
      };

      const cleanup = () => {
        confirmBtn.removeEventListener('click', handleConfirm);
        cancelBtn.removeEventListener('click', handleCancel);
        this.modal.removeEventListener('click', handleBackdropClick);
        document.removeEventListener('keydown', handleKeyDown, true);
      };

      this._activeCleanup = cleanup;
      confirmBtn.addEventListener('click', handleConfirm);
      cancelBtn.addEventListener('click', handleCancel);
      this.modal.addEventListener('click', handleBackdropClick);
      document.addEventListener('keydown', handleKeyDown, true);
    });
  }

  close() {
    this.modal?.classList.remove('visible');
    const prev = this._previouslyFocused;
    this._previouslyFocused = null;
    if (prev && document.contains(prev)) {
      try {
        prev.focus({ preventScroll: true });
      } catch (_err) {}
    }
  }
}