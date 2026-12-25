/**
 * Uygulama temasına (açık/koyu/özel) tam uyumlu merkezi onay ve metin giriş pencereleri.
 * Tarayıcının varsayılan confirm() ve prompt() pencerelerinin yerine kullanılır.
 */

const DIALOG_FALLBACK_I18N = {
  tr: {
    confirmTitle: 'Onay',
    promptTitle: 'Bilgi Girişi',
    ok: 'Onayla',
    cancel: 'İptal',
    close: 'Kapat',
    placeholder: ''
  },
  en: {
    confirmTitle: 'Confirm',
    promptTitle: 'Input',
    ok: 'Confirm',
    cancel: 'Cancel',
    close: 'Close',
    placeholder: ''
  },
  de: {
    confirmTitle: 'Bestätigen',
    promptTitle: 'Eingabe',
    ok: 'Bestätigen',
    cancel: 'Abbrechen',
    close: 'Schließen',
    placeholder: ''
  },
  es: {
    confirmTitle: 'Confirmar',
    promptTitle: 'Entrada',
    ok: 'Confirmar',
    cancel: 'Cancelar',
    close: 'Cerrar',
    placeholder: ''
  },
  pt: {
    confirmTitle: 'Confirmar',
    promptTitle: 'Entrada',
    ok: 'Confirmar',
    cancel: 'Cancelar',
    close: 'Fechar',
    placeholder: ''
  },
  ru: {
    confirmTitle: 'Подтверждение',
    promptTitle: 'Ввод',
    ok: 'Подтвердить',
    cancel: 'Отмена',
    close: 'Закрыть',
    placeholder: ''
  },
  ar: {
    confirmTitle: 'تأكيد',
    promptTitle: 'إدخال',
    ok: 'تأكيد',
    cancel: 'إلغاء',
    close: 'إغلاق',
    placeholder: ''
  }
};

function getDialogLabels() {
  const lang = (window.localDb?.settings?.lang) || window.currentLang || 'tr';
  const t = window.translations?.[lang] || window.translations?.tr || {};
  const fb = DIALOG_FALLBACK_I18N[lang] || DIALOG_FALLBACK_I18N.tr;
  return {
    confirmTitle: t.dialog_confirm_title || fb.confirmTitle,
    promptTitle: t.dialog_prompt_title || fb.promptTitle,
    ok: t.dialog_btn_confirm || fb.ok,
    cancel: t.dialog_btn_cancel || fb.cancel,
    close: t.dialog_btn_close || fb.close,
    placeholder: t.dialog_prompt_placeholder || fb.placeholder
  };
}

function detectDangerTone(message) {
  if (!message || typeof message !== 'string') return false;
  const lower = message.toLowerCase();
  return /\b(sil|silinecek|kaldır|kaldırılacak|kalıcı|temizle|iptal et|sıfırla|üzerine yaz|delete|remove|permanently|clear|cancel all|overwrite|reset|discard|löschen|supprimer|eliminar|excluir|удалить|حذف)\b/i.test(lower);
}

function renderLucideIcon(wrapper, iconName, colorVar) {
  if (!wrapper) return;
  wrapper.innerHTML = `<i data-lucide="${iconName}" style="width:18px; height:18px; color:${colorVar};"></i>`;
  if (window.lucide && typeof window.lucide.createIcons === 'function') {
    window.lucide.createIcons({ nodes: [wrapper] });
  }
}

function ensureConfirmModal() {
  let modal = document.getElementById('haytool-themed-confirm-modal');
  if (modal) return modal;

  modal = document.createElement('div');
  modal.id = 'haytool-themed-confirm-modal';
  modal.className = 'modal hidden ht-dialog-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-labelledby', 'ht-confirm-title-text');
  modal.style.zIndex = '10030';
  modal.innerHTML = `
    <div class="modal-content card ht-dialog-card">
      <div class="modal-header ht-dialog-header">
        <h3 id="ht-confirm-title" class="ht-dialog-title">
          <span id="ht-confirm-icon-wrap" class="ht-dialog-icon-wrap"></span>
          <span id="ht-confirm-title-text"></span>
        </h3>
        <button type="button" class="modal-close-btn" id="ht-confirm-close-btn" aria-label="Kapat">
          <i data-lucide="x"></i>
        </button>
      </div>
      <div class="modal-body ht-dialog-body">
        <div id="ht-confirm-video-title" class="ht-dialog-highlight" style="display:none;"></div>
        <p id="ht-confirm-msg" class="ht-dialog-message"></p>
      </div>
      <div class="modal-actions ht-dialog-actions">
        <button type="button" class="btn btn-secondary" id="ht-confirm-cancel-btn"></button>
        <button type="button" class="btn btn-primary" id="ht-confirm-ok-btn"></button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  if (window.lucide && typeof window.lucide.createIcons === 'function') {
    window.lucide.createIcons({ nodes: [modal.querySelector('#ht-confirm-close-btn')] });
  }
  return modal;
}

function ensurePromptModal() {
  let modal = document.getElementById('haytool-themed-prompt-modal');
  if (modal) return modal;

  modal = document.createElement('div');
  modal.id = 'haytool-themed-prompt-modal';
  modal.className = 'modal hidden ht-dialog-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-labelledby', 'ht-prompt-title-text');
  modal.style.zIndex = '10035';
  modal.innerHTML = `
    <div class="modal-content card ht-dialog-card">
      <div class="modal-header ht-dialog-header">
        <h3 id="ht-prompt-title" class="ht-dialog-title">
          <span id="ht-prompt-icon-wrap" class="ht-dialog-icon-wrap"></span>
          <span id="ht-prompt-title-text"></span>
        </h3>
        <button type="button" class="modal-close-btn" id="ht-prompt-close-btn" aria-label="Kapat">
          <i data-lucide="x"></i>
        </button>
      </div>
      <div class="modal-body ht-dialog-body">
        <p id="ht-prompt-msg" class="ht-dialog-message"></p>
        <input type="text" id="ht-prompt-input" class="ht-dialog-input" autocomplete="off" spellcheck="false" />
      </div>
      <div class="modal-actions ht-dialog-actions">
        <button type="button" class="btn btn-secondary" id="ht-prompt-cancel-btn"></button>
        <button type="button" class="btn btn-primary" id="ht-prompt-ok-btn"></button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  if (window.lucide && typeof window.lucide.createIcons === 'function') {
    window.lucide.createIcons({ nodes: [modal.querySelector('#ht-prompt-close-btn')] });
  }
  return modal;
}

/**
 * Temalı onay penceresi açar.
 * Hem obje ({ title, message, videoTitle, confirmLabel, cancelLabel, variant, icon })
 * hem de doğrudan string mesaj kabul eder.
 */
export function showThemedConfirmDialog(optionsOrMessage) {
  const opts = typeof optionsOrMessage === 'string'
    ? { message: optionsOrMessage }
    : (optionsOrMessage || {});

  const labels = getDialogLabels();
  const message = String(opts.message ?? '');
  const isDanger = opts.variant ? opts.variant === 'danger' : detectDangerTone(message);
  const iconName = opts.icon || (isDanger ? 'alert-triangle' : 'help-circle');
  const iconColor = isDanger ? 'var(--danger, #ef4444)' : 'var(--primary, #3b82f6)';

  return new Promise((resolve) => {
    const modal = ensureConfirmModal();
    const iconWrap = modal.querySelector('#ht-confirm-icon-wrap');
    const titleSpan = modal.querySelector('#ht-confirm-title-text');
    const videoTitleEl = modal.querySelector('#ht-confirm-video-title');
    const msgEl = modal.querySelector('#ht-confirm-msg');
    const cancelBtn = modal.querySelector('#ht-confirm-cancel-btn');
    const okBtn = modal.querySelector('#ht-confirm-ok-btn');
    const closeBtn = modal.querySelector('#ht-confirm-close-btn');

    renderLucideIcon(iconWrap, iconName, iconColor);
    if (titleSpan) titleSpan.textContent = opts.title || labels.confirmTitle;
    if (msgEl) msgEl.textContent = message;
    if (cancelBtn) cancelBtn.textContent = opts.cancelLabel || labels.cancel;
    if (okBtn) {
      okBtn.textContent = opts.confirmLabel || labels.ok;
      okBtn.classList.toggle('btn-danger', isDanger);
      okBtn.classList.toggle('btn-primary', !isDanger);
    }
    if (closeBtn) closeBtn.setAttribute('aria-label', labels.close);

    if (videoTitleEl) {
      if (opts.videoTitle) {
        videoTitleEl.textContent = opts.videoTitle;
        videoTitleEl.style.display = 'block';
      } else {
        videoTitleEl.style.display = 'none';
      }
    }

    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      modal.classList.add('hidden');
      document.removeEventListener('keydown', onKeyDown, true);
      modal.removeEventListener('click', onBackdropClick);
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      closeBtn.removeEventListener('click', onCancel);
      resolve(val);
    };

    const onOk = () => finish(true);
    const onCancel = () => finish(false);
    const onBackdropClick = (ev) => {
      if (ev.target === modal) finish(false);
    };
    const onKeyDown = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        finish(false);
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();
        finish(true);
      }
    };

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    closeBtn.addEventListener('click', onCancel);
    modal.addEventListener('click', onBackdropClick);
    document.addEventListener('keydown', onKeyDown, true);

    modal.classList.remove('hidden');
    setTimeout(() => { try { okBtn.focus(); } catch {} }, 30);
  });
}

/**
 * Temalı metin giriş penceresi açar (window.prompt yerine).
 * Onaylanırsa string, iptal edilirse null döner.
 */
export function showThemedPromptDialog(optionsOrMessage, defaultValue = '') {
  const opts = typeof optionsOrMessage === 'string'
    ? { message: optionsOrMessage, defaultValue }
    : (optionsOrMessage || {});

  const labels = getDialogLabels();
  const message = String(opts.message ?? '');
  const iconName = opts.icon || 'edit-3';

  return new Promise((resolve) => {
    const modal = ensurePromptModal();
    const iconWrap = modal.querySelector('#ht-prompt-icon-wrap');
    const titleSpan = modal.querySelector('#ht-prompt-title-text');
    const msgEl = modal.querySelector('#ht-prompt-msg');
    const inputEl = modal.querySelector('#ht-prompt-input');
    const cancelBtn = modal.querySelector('#ht-prompt-cancel-btn');
    const okBtn = modal.querySelector('#ht-prompt-ok-btn');
    const closeBtn = modal.querySelector('#ht-prompt-close-btn');

    renderLucideIcon(iconWrap, iconName, 'var(--primary, #3b82f6)');
    if (titleSpan) titleSpan.textContent = opts.title || labels.promptTitle;
    if (msgEl) msgEl.textContent = message;
    if (cancelBtn) cancelBtn.textContent = opts.cancelLabel || labels.cancel;
    if (okBtn) okBtn.textContent = opts.confirmLabel || labels.ok;
    if (closeBtn) closeBtn.setAttribute('aria-label', labels.close);

    if (inputEl) {
      inputEl.value = String(opts.defaultValue ?? '');
      inputEl.placeholder = opts.placeholder || labels.placeholder || '';
    }

    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      modal.classList.add('hidden');
      document.removeEventListener('keydown', onKeyDown, true);
      modal.removeEventListener('click', onBackdropClick);
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      closeBtn.removeEventListener('click', onCancel);
      resolve(val);
    };

    const onOk = () => finish(inputEl ? inputEl.value : '');
    const onCancel = () => finish(null);
    const onBackdropClick = (ev) => {
      if (ev.target === modal) finish(null);
    };
    const onKeyDown = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        finish(null);
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();
        finish(inputEl ? inputEl.value : '');
      }
    };

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    closeBtn.addEventListener('click', onCancel);
    modal.addEventListener('click', onBackdropClick);
    document.addEventListener('keydown', onKeyDown, true);

    modal.classList.remove('hidden');
    setTimeout(() => {
      try {
        if (inputEl) {
          inputEl.focus();
          inputEl.select();
        }
      } catch {}
    }, 30);
  });
}

window.showThemedConfirmDialog = showThemedConfirmDialog;
window.showThemedPromptDialog = showThemedPromptDialog;
