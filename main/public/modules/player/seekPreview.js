/**
 * HaYTooL YT Downloader - Seekbar Kare Önizleme (Seek Preview) Modülü
 * public/modules/player/seekPreview.js
 *
 * Yerel indirilen videolar oynatılırken ilerleme çubuğu (.plyr__progress) üzerinde
 * fare gezdirildiğinde, o saniyenin gerçek video karesini, süresini ve varsa
 * SponsorBlock bölüm etiketini YouTube tarzı küçük önizleme kutusunda gösterir.
 *
 * Performans & Güvenlik İlkeleri:
 * - Sıfır disk alanı (ek .jpg/.vtt dosyası üretmez).
 * - Lazy-init: Fare ilk kez seekbar üzerine gelene kadar arka plan videosu yüklenmez.
 * - Tek-uçuş (in-flight) seek kilidi: Hızlı fare kaydırmada seek kuyruğu şişmez.
 * - Tam temizlik: Oynatıcı kapandığında (cleanupSeekPreview) video akışı tamamen serbest bırakılır.
 */

import { getSponsorSegments } from './sponsorBlock.js';

let _activeState = null;

const CATEGORY_COLORS = {
  sponsor: '#4ade80',
  selfpromo: '#facc15',
  interaction: '#38bdf8',
  intro: '#2dd4bf',
  outro: '#c084fc',
  preview: '#fb7185',
  music_offtopic: '#fb7185'
};

function formatPreviewTime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function getCategoryLabel(category) {
  const t = (typeof window.getCurrentTranslations === 'function' ? window.getCurrentTranslations() : null) || {};
  const map = {
    sponsor: t.sb_cat_sponsor || 'Sponsor',
    selfpromo: t.sb_cat_selfpromo || 'Tanıtım',
    interaction: t.sb_cat_interaction || 'Etkileşim',
    intro: t.sb_cat_intro || 'İntro',
    outro: t.sb_cat_outro || 'Outro',
    preview: t.sb_cat_preview || 'Önizleme',
    music_offtopic: t.sb_cat_music_offtopic || 'Müzik Dışı'
  };
  return map[category] || category;
}

function isSeekPreviewEnabled() {
  const settings = window.localDb?.settings;
  if (!settings) return true;
  return settings.seekBarPreviewEnabled !== false;
}

/**
 * Aktif seekbar önizleme kaynaklarını ve gizli video akışını tamamen temizler.
 */
export function cleanupSeekPreview() {
  if (!_activeState) return;
  const st = _activeState;
  _activeState = null;

  try {
    if (st.progressEl) {
      st.progressEl.removeEventListener('mousemove', st.onMouseMove);
      st.progressEl.removeEventListener('mouseleave', st.onMouseLeave);
    }
    if (st.plyrContainer) {
      st.plyrContainer.classList.remove('haytool-seek-preview-active');
    }
    if (st.boxEl && st.boxEl.parentNode) {
      st.boxEl.remove();
    }
    if (st.previewVideo) {
      try { st.previewVideo.pause(); } catch (_) {}
      st.previewVideo.removeAttribute('src');
      st.previewVideo.src = '';
      try { st.previewVideo.load(); } catch (_) {}
      if (st.previewVideo.parentNode) st.previewVideo.remove();
    }
  } catch (_) {}
}

/**
 * Verilen Plyr oynatıcı konteynerine seekbar kare önizleme sistemini bağlar.
 * @param {{ plyrContainer: HTMLElement, streamUrl: string, mainVideo?: HTMLVideoElement }} opts
 */
export function attachSeekPreview(opts) {
  cleanupSeekPreview();
  if (!opts || !opts.plyrContainer || !opts.streamUrl) return;

  const { plyrContainer, streamUrl, mainVideo } = opts;
  const progressEl = plyrContainer.querySelector('.plyr__progress');
  if (!progressEl) return;

  const boxEl = document.createElement('div');
  boxEl.className = 'haytool-seek-preview-box hidden';
  boxEl.setAttribute('data-testid', 'seek-preview-box');

  const canvasEl = document.createElement('canvas');
  canvasEl.className = 'haytool-seek-preview-canvas';
  canvasEl.width = 168;
  canvasEl.height = 94;

  const footerEl = document.createElement('div');
  footerEl.className = 'haytool-seek-preview-footer';

  const timeEl = document.createElement('span');
  timeEl.className = 'haytool-seek-preview-time';
  timeEl.textContent = '0:00';

  const badgeEl = document.createElement('span');
  badgeEl.className = 'haytool-seek-preview-badge hidden';

  footerEl.appendChild(timeEl);
  footerEl.appendChild(badgeEl);
  boxEl.appendChild(canvasEl);
  boxEl.appendChild(footerEl);
  progressEl.appendChild(boxEl);

  const ctx2d = canvasEl.getContext('2d', { alpha: false });

  const state = {
    plyrContainer,
    progressEl,
    streamUrl,
    mainVideo,
    boxEl,
    canvasEl,
    ctx2d,
    timeEl,
    badgeEl,
    previewVideo: null,
    videoReady: false,
    isSeeking: false,
    pendingTime: null,
    lastDrawnTime: -999,
    isHovering: false,
    aspectConfigured: false,
    onMouseMove: null,
    onMouseLeave: null
  };

  function syncCanvasAspect(vid) {
    if (state.aspectConfigured || !vid || !vid.videoWidth || !vid.videoHeight) return;
    state.aspectConfigured = true;
    const isPortrait = vid.videoHeight > vid.videoWidth;
    if (isPortrait) {
      canvasEl.width = 96;
      canvasEl.height = Math.round(96 * (vid.videoHeight / vid.videoWidth));
      if (canvasEl.height > 176) canvasEl.height = 176;
      boxEl.classList.add('is-portrait');
    } else {
      canvasEl.width = 168;
      canvasEl.height = Math.max(72, Math.round(168 * (vid.videoHeight / vid.videoWidth)));
      if (canvasEl.height > 110) canvasEl.height = 110;
      boxEl.classList.remove('is-portrait');
    }
  }

  function drawCurrentFrame() {
    if (_activeState !== state || !state.previewVideo || !state.ctx2d) return;
    try {
      syncCanvasAspect(state.previewVideo);
      if (state.previewVideo.readyState >= 2) {
        state.ctx2d.drawImage(state.previewVideo, 0, 0, canvasEl.width, canvasEl.height);
        boxEl.classList.add('has-frame');
      }
    } catch (_) {}
  }

  function requestSeekTo(targetSec) {
    if (!state.previewVideo || !state.videoReady) {
      state.pendingTime = targetSec;
      return;
    }
    if (Math.abs(targetSec - state.lastDrawnTime) < 0.2) return;

    if (state.isSeeking) {
      state.pendingTime = targetSec;
      return;
    }

    state.isSeeking = true;
    state.pendingTime = null;
    state.lastDrawnTime = targetSec;
    try {
      state.previewVideo.currentTime = targetSec;
    } catch (_) {
      state.isSeeking = false;
    }
  }

  function ensurePreviewVideoInitialized() {
    if (state.previewVideo) return;
    const pv = document.createElement('video');
    pv.muted = true;
    pv.defaultMuted = true;
    pv.playsInline = true;
    pv.preload = 'metadata';
    pv.setAttribute('aria-hidden', 'true');
    pv.style.cssText = 'position:fixed; width:2px; height:2px; left:-9999px; top:-9999px; opacity:0; pointer-events:none;';

    pv.addEventListener('loadedmetadata', () => {
      if (_activeState !== state) return;
      syncCanvasAspect(pv);
      state.videoReady = true;
      if (state.pendingTime !== null && state.isHovering) {
        const nextT = state.pendingTime;
        state.pendingTime = null;
        requestSeekTo(nextT);
      }
    });

    pv.addEventListener('seeked', () => {
      if (_activeState !== state) return;
      drawCurrentFrame();
      state.isSeeking = false;
      if (state.pendingTime !== null && state.isHovering) {
        const nextT = state.pendingTime;
        state.pendingTime = null;
        requestSeekTo(nextT);
      }
    });

    pv.addEventListener('error', () => {
      state.isSeeking = false;
    });

    pv.src = streamUrl;
    document.body.appendChild(pv);
    state.previewVideo = pv;
  }

  function updateSponsorBadge(hoverSec) {
    const segments = typeof getSponsorSegments === 'function' ? getSponsorSegments() : [];
    if (!Array.isArray(segments) || segments.length === 0) {
      badgeEl.classList.add('hidden');
      return;
    }
    const hit = segments.find(seg => hoverSec >= seg.start && hoverSec <= seg.end);
    if (!hit) {
      badgeEl.classList.add('hidden');
      return;
    }
    const color = CATEGORY_COLORS[hit.category] || '#4ade80';
    badgeEl.textContent = getCategoryLabel(hit.category);
    badgeEl.style.setProperty('--sb-cat-color', color);
    badgeEl.classList.remove('hidden');
  }

  state.onMouseMove = (e) => {
    if (!isSeekPreviewEnabled()) {
      state.onMouseLeave();
      return;
    }

    const duration = Number(mainVideo?.duration || window.videoPlayerInstance?.duration || state.previewVideo?.duration || 0);
    if (!duration || !isFinite(duration) || duration <= 0) return;

    const rect = progressEl.getBoundingClientRect();
    if (!rect.width) return;

    const relX = Math.min(Math.max(0, e.clientX - rect.left), rect.width);
    const ratio = relX / rect.width;
    const hoverSec = Math.min(Math.max(0, ratio * duration), Math.max(0, duration - 0.05));

    state.isHovering = true;
    ensurePreviewVideoInitialized();
    if (mainVideo && !state.aspectConfigured && mainVideo.videoWidth) {
      syncCanvasAspect(mainVideo);
    }

    timeEl.textContent = formatPreviewTime(hoverSec);
    updateSponsorBadge(hoverSec);

    boxEl.classList.remove('hidden');
    plyrContainer.classList.add('haytool-seek-preview-active');

    // Kutunun soldan ve sağdan oynatıcı dışına taşmasını engelle
    const boxWidth = boxEl.offsetWidth || (boxEl.classList.contains('is-portrait') ? 104 : 176);
    const halfW = boxWidth / 2;
    const clampedLeft = Math.min(Math.max(halfW, relX), Math.max(halfW, rect.width - halfW));
    boxEl.style.left = `${clampedLeft}px`;

    requestSeekTo(hoverSec);
  };

  state.onMouseLeave = () => {
    state.isHovering = false;
    state.pendingTime = null;
    boxEl.classList.add('hidden');
    plyrContainer.classList.remove('haytool-seek-preview-active');
  };

  progressEl.addEventListener('mousemove', state.onMouseMove);
  progressEl.addEventListener('mouseleave', state.onMouseLeave);

  _activeState = state;
}
