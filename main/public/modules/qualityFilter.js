// Türkçe Açıklama: İndirilenler sekmesi için indirilmiş video çözünürlüklerine (4K, 2K, 1080p, 360p, MP3 vb.) göre dinamik filtreleme modülü.

const QUALITY_ORDER = [
  '8K',
  '4K',
  '2K',
  '1080pPre',
  '1080p',
  '720p',
  '480p',
  '360p',
  '240p',
  '144p',
  'MP3',
  'unknown'
];

const AUDIO_EXT_RE = /\.(mp3|m4a|aac|opus|wav|flac|ogg)$/i;

let _ctx = {
  getSelectedQuality: () => window.downloadedFilterQuality || 'all',
  setSelectedQuality: (val) => { window.downloadedFilterQuality = val || 'all'; },
  saveState: () => { if (typeof window.saveDownloadedFilterState === 'function') window.saveDownloadedFilterState(); },
  refreshUI: () => { if (typeof window.updateUI === 'function' && window.localDb) window.updateUI(window.localDb); },
  getTranslations: () => {
    const lang = window.localDb?.settings?.lang || localStorage.getItem('haytool_user_lang') || 'tr';
    const all = window.translations || {};
    return all[lang] || all.tr || {};
  }
};

export function registerQualityFilterContext(ctx = {}) {
  _ctx = { ..._ctx, ...ctx };
}

/**
 * İndirilmiş video kaydının çözünürlük/kalite anahtarını standart biçime (4K, 2K, 1080p, 360p, MP3, unknown) çevirir.
 * @param {object} item
 * @returns {string}
 */
export function normalizeDownloadedQuality(item) {
  if (!item) return 'unknown';
  const raw = String(item.actualQuality || '').trim();
  if (raw) {
    const lower = raw.toLowerCase();
    if (lower === '8k' || lower === '4320p') return '8K';
    if (lower === '4k' || lower === '2160p') return '4K';
    if (lower === '2k' || lower === '1440p') return '2K';
    if (lower === '1080ppre') return '1080pPre';
    if (lower === '1080p') return '1080p';
    if (lower === '720p') return '720p';
    if (lower === '480p') return '480p';
    if (lower === '360p') return '360p';
    if (lower === '240p') return '240p';
    if (lower === '144p') return '144p';
    if (lower === 'mp3' || lower === 'audio') return 'MP3';
    return raw;
  }

  if (item.customFormat === 'audio-mp3' || (item.filePath && AUDIO_EXT_RE.test(String(item.filePath)))) {
    return 'MP3';
  }
  return 'unknown';
}

/**
 * Seçili kalite filtresine göre indirilen video listesini süzer.
 * @param {Array<object>} items
 * @param {string} [selectedQuality]
 * @returns {Array<object>}
 */
export function applyDownloadedQualityFilter(items, selectedQuality = null) {
  if (!Array.isArray(items)) return [];
  const active = selectedQuality || _ctx.getSelectedQuality() || 'all';
  if (!active || active === 'all') return items;
  return items.filter(item => normalizeDownloadedQuality(item) === active);
}

function getQualityBadgeClass(qualityKey) {
  if (!qualityKey || qualityKey === 'unknown' || qualityKey === 'all') return 'quality-unknown';
  return `quality-${String(qualityKey).toLowerCase()}`;
}

function getQualityDisplayLabel(qualityKey, t) {
  if (!qualityKey || qualityKey === 'all') return t.dl_quality_all || 'Tüm Kaliteler';
  if (qualityKey === 'unknown') return t.dl_quality_unknown || 'Belirsiz';
  return qualityKey;
}

/**
 * Mevcut indirilmiş videolarda gerçekten bulunan çözünürlükleri sayılarıyla birlikte açılır menüye çizer.
 * @param {Array<object>} candidateItems Kalite filtresi uygulanmadan önceki (kanal/arama uygulanmış) videolar
 */
export function renderDownloadedQualityDropdown(candidateItems = []) {
  const triggerBtn = document.getElementById('downloaded-quality-trigger');
  const triggerContent = document.getElementById('downloaded-quality-trigger-content');
  const optionsPanel = document.getElementById('downloaded-quality-options-panel');
  if (!triggerBtn || !triggerContent || !optionsPanel) return;

  const t = _ctx.getTranslations();
  const activeQuality = _ctx.getSelectedQuality() || 'all';
  const counts = new Map();

  for (let i = 0; i < candidateItems.length; i++) {
    const q = normalizeDownloadedQuality(candidateItems[i]);
    counts.set(q, (counts.get(q) || 0) + 1);
  }

  // Sıralı benzersiz kalite anahtarları: yalnızca kütüphanede bulunanlar (+ aktif seçili varsa 0 olsa bile göster)
  const orderedKeys = [];
  for (const key of QUALITY_ORDER) {
    if (counts.has(key) || (activeQuality !== 'all' && activeQuality === key)) {
      orderedKeys.push(key);
    }
  }
  for (const key of counts.keys()) {
    if (!orderedKeys.includes(key)) {
      orderedKeys.push(key);
    }
  }

  const allLabel = t.dl_quality_all || 'Tüm Kaliteler';
  const titleLabel = t.dl_quality_filter_title || 'Çözünürlüğe Göre Filtrele';
  triggerBtn.title = titleLabel;
  triggerBtn.classList.toggle('quality-filter-active', activeQuality !== 'all');

  if (activeQuality === 'all') {
    triggerContent.innerHTML = `
      <i data-lucide="sliders-horizontal" style="width:14px;height:14px;color:var(--accent-color);flex-shrink:0;"></i>
      <span>${allLabel}</span>
    `;
  } else {
    const label = getQualityDisplayLabel(activeQuality, t);
    const activeCount = counts.get(activeQuality) || 0;
    const badgeCls = getQualityBadgeClass(activeQuality);
    triggerContent.innerHTML = `
      <span class="quality-dropdown-pill ${badgeCls}">${label}</span>
      <span class="quality-dropdown-count">(${activeCount})</span>
      <span class="quality-filter-clear-btn" role="button" tabindex="0" title="${allLabel}" onclick="selectDownloadedQualityOption('all', event)">✕</span>
    `;
  }

  const totalCount = candidateItems.length;
  let menuHtml = `
    <div class="custom-dropdown-item ${activeQuality === 'all' ? 'active' : ''}" onclick="selectDownloadedQualityOption('all', event)">
      <span style="display:inline-flex;align-items:center;gap:8px;">
        <i data-lucide="layers" style="width:14px;height:14px;color:var(--accent-color);flex-shrink:0;"></i>
        <span>${allLabel}</span>
      </span>
      <span class="quality-option-count">${totalCount}</span>
    </div>
  `;

  for (const qKey of orderedKeys) {
    const cnt = counts.get(qKey) || 0;
    const isAct = activeQuality === qKey;
    const lbl = getQualityDisplayLabel(qKey, t);
    const badgeCls = getQualityBadgeClass(qKey);
    const safeAttr = String(qKey).replace(/'/g, "\\'");
    menuHtml += `
      <div class="custom-dropdown-item ${isAct ? 'active' : ''}" onclick="selectDownloadedQualityOption('${safeAttr}', event)">
        <span style="display:inline-flex;align-items:center;gap:8px;">
          <span class="quality-dropdown-pill ${badgeCls}">${lbl}</span>
        </span>
        <span class="quality-option-count">${cnt}</span>
      </div>
    `;
  }

  optionsPanel.innerHTML = menuHtml;
  if (typeof window.lucide !== 'undefined' && typeof window.lucide.createIcons === 'function') {
    window.lucide.createIcons({ nodes: [triggerBtn, optionsPanel] });
  }
}

/**
 * Açılır menüden çözünürlük seçildiğinde filtreyi uygular ve durumu kaydeder.
 * @param {string} qualityValue
 * @param {Event} [event]
 */
export function selectDownloadedQualityOption(qualityValue, event) {
  if (event) {
    event.stopPropagation();
    if (typeof event.preventDefault === 'function') event.preventDefault();
  }
  const nextVal = (!qualityValue || qualityValue === 'all') ? 'all' : String(qualityValue);
  _ctx.setSelectedQuality(nextVal);
  window.downloadedFilterQuality = nextVal;

  const dropdown = document.getElementById('downloaded-quality-custom-dropdown');
  if (dropdown) dropdown.classList.remove('open');

  _ctx.saveState();
  _ctx.refreshUI();
}

if (typeof window !== 'undefined') {
  window.normalizeDownloadedQuality = normalizeDownloadedQuality;
  window.applyDownloadedQualityFilter = applyDownloadedQualityFilter;
  window.renderDownloadedQualityDropdown = renderDownloadedQualityDropdown;
  window.selectDownloadedQualityOption = selectDownloadedQualityOption;
}
