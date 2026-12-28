// HaYTooL Extension Options Script
const inpPort = document.getElementById('inp-port');
const langCards = document.querySelectorAll('.lang-card');
const chkStreamNotify = document.getElementById('chk-stream-notify');
const selTheme = document.getElementById('sel-theme');
const notifySnoozeBanner = document.getElementById('notify-snooze-banner');
const txtSnoozeStatus = document.getElementById('txt-snooze-status');
const btnClearSnooze = document.getElementById('btn-clear-snooze');
const btnTestNotify = document.getElementById('btn-test-notify');
const inpExcludeDomain = document.getElementById('inp-exclude-domain');
const btnAddExclude = document.getElementById('btn-add-exclude');
const excludedDomainsList = document.getElementById('excluded-domains-list');
const btnSave = document.getElementById('btn-save');
const saveToast = document.getElementById('save-toast');

let selectedLang = 'tr';
let selectedTheme = 'auto';
let excludedDomains = [];

const TOAST_I18N = {
  tr: { watch: 'İzle', dl: 'İndir', muteSite: 'Bu sitede gizle', snooze: '48 saat sustur', close: 'Kapat', testSub: 'Sayfa içi toast hazır.' },
  en: { watch: 'Watch', dl: 'Download', muteSite: 'Hide on site', snooze: 'Mute 48h', close: 'Close', testSub: 'In-page toast ready.' },
  de: { watch: 'Ansehen', dl: 'Herunterladen', muteSite: 'Auf Seite ausblenden', snooze: '48 Std. stumm', close: 'Schließen', testSub: 'Toast bereit.' },
  es: { watch: 'Ver', dl: 'Descargar', muteSite: 'Ocultar en sitio', snooze: 'Silenciar 48h', close: 'Cerrar', testSub: 'Toast listo.' },
  pt: { watch: 'Assistir', dl: 'Baixar', muteSite: 'Ocultar no site', snooze: 'Silenciar 48h', close: 'Fechar', testSub: 'Toast pronto.' },
  ru: { watch: 'Смотреть', dl: 'Скачать', muteSite: 'Скрыть на сайте', snooze: 'Тишина 48 ч', close: 'Закрыть', testSub: 'Toast готов.' },
  ar: { watch: 'مشاهدة', dl: 'تنزيل', muteSite: 'إخفاء في الموقع', snooze: 'كتم 48 ساعة', close: 'إغلاق', testSub: 'التنبيه جاهز.' }
};

function applyOptionsTheme(theme) {
  const prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
  const isLight = theme === 'light' || (theme === 'auto' && prefersLight);
  const root = document.documentElement;
  if (isLight) {
    root.style.setProperty('--bg-page', '#f1f5f9');
    root.style.setProperty('--bg-card', '#ffffff');
    root.style.setProperty('--border-color', 'rgba(15, 23, 42, 0.14)');
    root.style.setProperty('--text-main', '#0f172a');
    root.style.setProperty('--text-muted', '#475569');
  } else {
    root.style.setProperty('--bg-page', '#0b0c16');
    root.style.setProperty('--bg-card', '#131424');
    root.style.setProperty('--border-color', 'rgba(255, 255, 255, 0.12)');
    root.style.setProperty('--text-main', '#f1f5f9');
    root.style.setProperty('--text-muted', '#94a3b8');
  }
}

function normalizeDomainInput(raw) {
  const txt = String(raw || '').trim().toLowerCase();
  if (!txt) return '';
  try {
    const u = txt.includes('://') ? new URL(txt) : new URL(`https://${txt}`);
    return u.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return txt.replace(/^www\./, '').replace(/\/.*$/, '');
  }
}

function renderExcludedDomains() {
  if (!excludedDomainsList) return;
  if (!excludedDomains.length) {
    excludedDomainsList.innerHTML = '<span style="font-size:0.75rem; color:var(--text-muted);">Henüz dışlanan site yok.</span>';
    return;
  }
  excludedDomainsList.innerHTML = excludedDomains.map((domain, idx) => `
    <span style="display:inline-flex; align-items:center; gap:5px; padding:3px 8px; border-radius:999px; background:rgba(148,163,184,0.14); border:1px solid var(--border-color); font-size:0.75rem; color:var(--text-main);">
      <span>${domain}</span>
      <button type="button" data-idx="${idx}" class="btn-remove-domain" title="Listeden çıkar" style="border:none; background:transparent; color:#f87171; cursor:pointer; font-size:0.85rem; line-height:1; padding:0;">×</button>
    </span>
  `).join('');
  excludedDomainsList.querySelectorAll('.btn-remove-domain').forEach(btn => {
    btn.addEventListener('click', () => {
      const idx = parseInt(btn.getAttribute('data-idx'), 10);
      if (!isNaN(idx)) {
        excludedDomains.splice(idx, 1);
        renderExcludedDomains();
        chrome.storage.sync.set({ excludedNotifyDomains: excludedDomains });
      }
    });
  });
}

function renderSnoozeState(mutedUntil) {
  if (!notifySnoozeBanner || !txtSnoozeStatus) return;
  const remainingMs = Number(mutedUntil || 0) - Date.now();
  if (remainingMs > 0) {
    const hours = Math.ceil(remainingMs / (60 * 60 * 1000));
    txtSnoozeStatus.textContent = `Bildirimler susturuldu (~${hours} saat kaldı).`;
    notifySnoozeBanner.style.display = 'flex';
  } else {
    notifySnoozeBanner.style.display = 'none';
  }
}

// Mevcut ayarları yükle
chrome.storage.sync.get(['haytoolPort', 'haytoolLang', 'haytoolTheme', 'streamNotifyEnabled', 'excludedNotifyDomains'], (data) => {
  if (data.haytoolPort) inpPort.value = data.haytoolPort;
  if (data.haytoolLang) selectedLang = data.haytoolLang;
  if (data.haytoolTheme) selectedTheme = data.haytoolTheme;
  if (selTheme) selTheme.value = selectedTheme;
  applyOptionsTheme(selectedTheme);
  if (chkStreamNotify) chkStreamNotify.checked = data.streamNotifyEnabled !== false;
  excludedDomains = Array.isArray(data.excludedNotifyDomains) ? [...data.excludedNotifyDomains] : [];
  updateSelectedLangCard();
  renderExcludedDomains();
});

if (selTheme) {
  selTheme.addEventListener('change', () => {
    selectedTheme = selTheme.value || 'auto';
    applyOptionsTheme(selectedTheme);
  });
}

chrome.storage.local.get(['streamNotifyMutedUntil'], (data) => {
  renderSnoozeState(data.streamNotifyMutedUntil);
});

if (btnClearSnooze) {
  btnClearSnooze.addEventListener('click', () => {
    chrome.storage.local.remove('streamNotifyMutedUntil', () => renderSnoozeState(0));
  });
}

if (btnTestNotify) {
  btnTestNotify.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const t = TOAST_I18N[selectedLang] || TOAST_I18N.tr;
    const prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
    const isLight = selectedTheme === 'light' || (selectedTheme === 'auto' && prefersLight);
    const isRtl = selectedLang === 'ar';
    const existing = document.getElementById('haytool-stream-toast-host');
    if (existing) existing.remove();
    const host = document.createElement('div');
    host.id = 'haytool-stream-toast-host';
    host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,sans-serif;-webkit-font-smoothing:antialiased;';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        .card{
          --bg:${isLight ? 'rgba(255,255,255,.94)' : 'rgba(11,15,25,.92)'};
          --fg:${isLight ? '#0f172a' : '#f8fafc'};
          --bd:${isLight ? 'rgba(15,23,42,.12)' : 'rgba(255,255,255,.12)'};
          --ring:${isLight ? 'rgba(2,132,199,.18)' : 'rgba(56,189,248,.14)'};
          --pill-bg:${isLight ? 'rgba(2,132,199,.1)' : 'rgba(56,189,248,.12)'};
          --pill-fg:${isLight ? '#0369a1' : '#7dd3fc'};
          --btn-bg:${isLight ? 'rgba(15,23,42,.05)' : 'rgba(255,255,255,.06)'};
          --btn-hv:${isLight ? 'rgba(15,23,42,.1)' : 'rgba(255,255,255,.13)'};
          --btn-fg:${isLight ? '#334155' : '#cbd5e1'};
          width:262px;direction:${isRtl ? 'rtl' : 'ltr'};background:var(--bg);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);
          color:var(--fg);border:1px solid var(--bd);border-radius:11px;padding:8px 10px;
          box-shadow:0 12px 30px ${isLight ? 'rgba(15,23,42,.18)' : 'rgba(0,0,0,.5)'},0 0 0 1px var(--ring);
          animation:htIn .2s cubic-bezier(.16,1,.3,1) both;transition:opacity .16s ease,transform .16s ease;
        }
        .card.out{opacity:0;transform:translateY(6px) scale(.96);}
        @keyframes htIn{from{opacity:0;transform:translateY(8px) scale(.96)}to{opacity:1;transform:translateY(0) scale(1)}}
        .hdr{display:flex;align-items:center;gap:6px;min-width:0;}
        .dot{width:6px;height:6px;border-radius:50%;background:#0ea5e9;box-shadow:0 0 7px rgba(14,165,233,.7);flex-shrink:0;}
        .title{font-size:11px;font-weight:650;color:var(--fg);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0;}
        .pill{font-size:9px;font-weight:600;color:var(--pill-fg);background:var(--pill-bg);padding:1px 5px;border-radius:999px;flex-shrink:0;}
        .row{display:flex;align-items:center;gap:5px;margin-top:7px;}
        .ic{flex:1;height:27px;display:inline-flex;align-items:center;justify-content:center;border-radius:7px;border:1px solid var(--bd);background:var(--btn-bg);color:var(--btn-fg);cursor:pointer;padding:0;transition:background .15s,color .15s,transform .1s;}
        .ic:hover{background:var(--btn-hv);color:var(--fg);}
        .ic:active{transform:scale(.94);}
        .ic svg{width:13.5px;height:13.5px;}
        .ic.open{background:${isLight ? 'rgba(2,132,199,.14)' : 'rgba(14,165,233,.22)'};border-color:${isLight ? 'rgba(2,132,199,.38)' : 'rgba(56,189,248,.4)'};color:${isLight ? '#0369a1' : '#e0f2fe'};}
        .ic.dl{background:${isLight ? 'rgba(5,150,105,.12)' : 'rgba(16,185,129,.2)'};border-color:${isLight ? 'rgba(5,150,105,.35)' : 'rgba(52,211,153,.38)'};color:${isLight ? '#047857' : '#d1fae5'};}
        .ic.mute:hover{color:#f59e0b;}
        .ic.close:hover{color:#ef4444;}
      </style>
      <div class="card">
        <div class="hdr">
          <span class="dot"></span>
          <span class="title">${t.testSub}</span>
          <span class="pill">Test</span>
        </div>
        <div class="row">
          <button class="ic open btn-open" title="${t.watch}" aria-label="${t.watch}">
            <svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14Z"/></svg>
          </button>
          <button class="ic dl btn-dl" title="${t.dl}" aria-label="${t.dl}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>
          </button>
          <button class="ic mute" title="${t.muteSite}" aria-label="${t.muteSite}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M5.7 5.7 18.3 18.3"/></svg>
          </button>
          <button class="ic mute btn-snooze-preview" title="${t.snooze}" aria-label="${t.snooze}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13.73 21a2 2 0 0 1-3.46 0"/><path d="M18.63 13A17.89 17.89 0 0 1 18 8"/><path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14"/><path d="M18 8a6 6 0 0 0-9.33-5"/><path d="m2 2 20 20"/></svg>
          </button>
          <button class="ic close btn-close" title="${t.close}" aria-label="${t.close}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
          </button>
        </div>
      </div>
    `;
    const card = shadow.querySelector('.card');
    const close = () => {
      card.classList.add('out');
      setTimeout(() => host.remove(), 160);
    };
    shadow.querySelector('.btn-close').onclick = close;
    shadow.querySelector('.btn-open').onclick = close;
    shadow.querySelector('.btn-dl').onclick = close;
    shadow.querySelector('.btn-snooze-preview').onclick = () => {
      chrome.storage.local.set({ streamNotifyMutedUntil: Date.now() + 48 * 60 * 60 * 1000 }, () => {
        renderSnoozeState(Date.now() + 48 * 60 * 60 * 1000);
      });
      close();
    };
    document.body.appendChild(host);
    setTimeout(close, 12000);
  });
}

if (btnAddExclude && inpExcludeDomain) {
  const addDomain = () => {
    const dom = normalizeDomainInput(inpExcludeDomain.value);
    if (!dom) return;
    if (!excludedDomains.includes(dom)) {
      excludedDomains.push(dom);
      renderExcludedDomains();
      chrome.storage.sync.set({ excludedNotifyDomains: excludedDomains });
    }
    inpExcludeDomain.value = '';
  };
  btnAddExclude.addEventListener('click', addDomain);
  inpExcludeDomain.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addDomain();
    }
  });
}

langCards.forEach(card => {
  card.addEventListener('click', () => {
    selectedLang = card.getAttribute('data-lang');
    updateSelectedLangCard();
  });
});

function updateSelectedLangCard() {
  langCards.forEach(card => {
    if (card.getAttribute('data-lang') === selectedLang) {
      card.classList.add('selected');
    } else {
      card.classList.remove('selected');
    }
  });
}

btnSave.addEventListener('click', () => {
  const port = parseInt(inpPort.value, 10) || 4141;
  chrome.storage.sync.set({
    haytoolPort: port,
    haytoolLang: selectedLang,
    haytoolTheme: selectedTheme,
    streamNotifyEnabled: chkStreamNotify ? chkStreamNotify.checked : true,
    excludedNotifyDomains: excludedDomains
  }, () => {
    saveToast.style.display = 'block';
    setTimeout(() => {
      saveToast.style.display = 'none';
    }, 2500);
  });
});
