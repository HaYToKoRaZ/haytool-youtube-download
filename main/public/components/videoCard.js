import { escapeHtml, formatDate, formatDateTime, getDaysAgoText, getDaysAgoInfo, isShortVideo, isMembersOnlyVideo, parseTimeToSeconds, getVideoRemainingInfo, detectVideoPlatform, getPlatformBadgeHtml, getPlatformSvgIcon, getChannelOrSiteAvatarHtml, hasFollowedChannelAvatar } from '../utils/helpers.js?v=12.3.5.1';
import { translations } from '../utils/i18n.js';
import { classifyDownloadError } from '../modules/error-classifier.js';

// YouTube SVG İkon Şablonu
export const youtubeSvgIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" style="display:inline-block !important;vertical-align:middle !important;fill:#ff0000 !important;stroke:none !important;width:16px !important;height:16px !important;"><path d="M23.498 6.163a3.003 3.003 0 0 0-2.11-2.11C19.517 3.545 12 3.545 12 3.545s-7.516 0-9.388.508a3.003 3.003 0 0 0-2.11 2.11C0 8.033 0 12 0 12s0 3.967.502 5.837a3.003 3.003 0 0 0 2.11 2.11c1.872.508 9.388.508 9.388.508s7.517 0 9.388-.508a3.003 3.003 0 0 0 2.11-2.11C24 15.967 24 12 24 12s0-3.967-.502-5.837zM9.545 15.568V8.432L15.818 12l-6.273 3.568z" style="fill:#ff0000 !important;stroke:none !important;"/></svg>`;

/**
 * Belirtilen video listesini hedef DOM elemanı içerisine kart veya liste düzeninde render eder.
 * 
 * @param {HTMLElement} gridElement Hedef çizim DOM elemanı (örn: history-grid)
 * @param {Array<object>} videosList Çizilecek videoların veri dizisi
 * @param {'grid'|'list'} viewMode Arayüz görünüm modu
 * @returns {void}
 */
// Infinite Scroll / Chunked Loading Observer
let _gridScrollObserver = null;

function getGridScrollObserver() {
  if (!_gridScrollObserver && typeof IntersectionObserver !== 'undefined') {
    _gridScrollObserver = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          const sentinel = entry.target;
          const grid = sentinel._targetGrid;
          if (grid && typeof grid._renderNextChunk === 'function') {
            grid._renderNextChunk();
          }
        }
      });
    }, { rootMargin: '400px 0px' });
  }
  return _gridScrollObserver;
}

/**
 * Belirtilen video listesini hedef DOM elemanı içerisine kart veya liste düzeninde render eder.
 * İlk etapta ilk 50 kartı DocumentFragment ile anında (<10ms) çizer, kaydırdıkça kademeli yükler.
 * 
 * @param {HTMLElement} gridElement Hedef çizim DOM elemanı (örn: history-grid)
 * @param {Array<object>} videosList Çizilecek videoların veri dizisi
 * @param {'grid'|'list'} viewMode Arayüz görünüm modu
 * @returns {void}
 */
export function renderVideoGrid(gridElement, videosList, viewMode) {
  if (!gridElement) return;
  gridElement.innerHTML = '';
  
  if (viewMode === 'list') {
    gridElement.classList.add('compact-list');
  } else {
    gridElement.classList.remove('compact-list');
  }

  const lang = window.localDb?.settings?.lang || 'tr';
  const t = translations[lang] || translations.tr;
  const isEn = lang === 'en';

  if (!videosList || videosList.length === 0) {
    gridElement.innerHTML = `
      <div class="card text-center" style="grid-column: 1 / -1; padding: 40px; background-color: var(--bg-card); border: 1px solid var(--border-color); border-radius: 16px;">
        <p class="text-muted">${t.card_no_video_filter || 'Filtreye uygun video kaydı bulunmuyor.'}</p>
      </div>
    `;
    return;
  }

  // 1. localStorage'ı 6000 kez değil, sadece 1 kez oku
  let resumeMap = {};
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      resumeMap = JSON.parse(localStorage.getItem('haytool_playback_resume') || '{}');
    }
  } catch (e) {}

  gridElement._allVideos = videosList;
  gridElement._renderedCount = 0;
  gridElement._resumeMap = resumeMap;
  gridElement._viewMode = viewMode;

  function renderNextChunk(chunkSize = 50) {
    const total = gridElement._allVideos.length;
    const current = gridElement._renderedCount;
    if (current >= total) {
      const oldSentinel = gridElement.querySelector('.grid-scroll-sentinel');
      if (oldSentinel) {
        if (_gridScrollObserver) _gridScrollObserver.unobserve(oldSentinel);
        oldSentinel.remove();
      }
      return;
    }

    const chunk = gridElement._allVideos.slice(current, current + chunkSize);
    const fragment = document.createDocumentFragment();

    const isBulkMode = window.isDownloadedBulkDeleteMode === true && gridElement.id === 'downloaded-grid';
    const isBulkHideMode = window.isHistoryBulkHideMode === true && gridElement.id === 'history-grid';
    const sortVal = typeof window.downloadedSortVal !== 'undefined' ? window.downloadedSortVal : 'date-desc';

    chunk.forEach(item => {
      const isShort = isShortVideo(item.duration, item.title, item.channelId, item);
      const isMissingCheck = item.fileMissing === true;
      const isCompletedCheck = item.status === 'completed';
      const isHideEligible = isBulkHideMode && (!isCompletedCheck || item.duration === 'live') && item.hidden !== true;
      const isHistorySelected = isBulkHideMode && window.selectedHistoryBulkHideIds && window.selectedHistoryBulkHideIds.has(item.id);
      const isDownloadedSelected = isBulkMode && window.selectedDownloadedBulkDeleteIds && window.selectedDownloadedBulkDeleteIds.has(item.id);

      const card = document.createElement('div');
      card.setAttribute('data-testid', 'video-card');
      if (item.id) card.setAttribute('data-video-id', item.id);
      card.className = 'video-card'
        + (isShort ? ' is-short' : '')
        + (isBulkMode ? ' bulk-delete-active' : '')
        + (isDownloadedSelected ? ' bulk-delete-selected' : '')
        + (isBulkHideMode ? ' bulk-hide-active' : '')
        + (isHistorySelected ? ' bulk-hide-selected' : '')
        + (isBulkHideMode && !isHideEligible ? ' bulk-hide-ineligible' : '');
      card.setAttribute('data-id', item.id);
      card.onmouseenter = function() {
        if (typeof handleThumbMouseEnter === 'function') handleThumbMouseEnter(card);
      };
      card.onmouseleave = function() {
        if (typeof handleThumbMouseLeave === 'function') handleThumbMouseLeave(card);
      };
      const isDownloadedGridCard = !!(gridElement && gridElement.id === 'downloaded-grid');
      if (sortVal === 'user' && isDownloadedGridCard) {
        card.setAttribute('draggable', 'true');
        card.classList.add('user-sortable-card');
      }

      let durSeconds = item.durationSeconds || 0;
      if (!durSeconds && item.duration && typeof parseTimeToSeconds === 'function') {
        durSeconds = parseTimeToSeconds(item.duration);
      }
      const lastPos = item.lastPositionSeconds || (resumeMap && resumeMap[item.id]) || 0;
      // Fakap kayıtlarında id "fakap_<videoId>" biçimindedir; YouTube bağlantısı ve manuel indirme
      // her zaman gerçek 11 karakterlik video kimliğini kullanmalıdır.
      const ytId = item.originalId || String(item.id || '').replace(/^fakap_/, '');
      const platform = (typeof detectVideoPlatform === 'function') ? detectVideoPlatform(item) : 'youtube';
      const targetWebUrl = item.webUrl || item.url || (platform === 'youtube' ? `https://www.youtube.com/watch?v=${ytId}` : '');

      let webActionBtnSvg = youtubeSvgIcon;
      let webActionBtnTitle = t.btn_open_youtube || "YouTube'da Aç";

      if (platform === 'tiktok') {
        webActionBtnTitle = t.btn_open_tiktok || "TikTok'ta Aç";
        webActionBtnSvg = (typeof getPlatformSvgIcon === 'function') ? getPlatformSvgIcon('tiktok', 16) : youtubeSvgIcon;
      } else if (platform === 'x') {
        webActionBtnTitle = t.btn_open_x || "X (Twitter)'da Aç";
        webActionBtnSvg = (typeof getPlatformSvgIcon === 'function') ? getPlatformSvgIcon('x', 16) : youtubeSvgIcon;
      } else if (platform === 'instagram') {
        webActionBtnTitle = t.btn_open_instagram || "Instagram'da Aç";
        webActionBtnSvg = (typeof getPlatformSvgIcon === 'function') ? getPlatformSvgIcon('instagram', 16) : youtubeSvgIcon;
      } else if (platform === 'facebook') {
        webActionBtnTitle = t.btn_open_facebook || "Facebook'ta Aç";
        webActionBtnSvg = (typeof getPlatformSvgIcon === 'function') ? getPlatformSvgIcon('facebook', 16) : youtubeSvgIcon;
      } else if (platform !== 'youtube') {
        webActionBtnTitle = t.btn_open_in_browser || "Kaynağı Aç";
        webActionBtnSvg = (typeof getPlatformSvgIcon === 'function') ? getPlatformSvgIcon(platform, 16) : youtubeSvgIcon;
      }

      let openWebAction = '';
      if (platform !== 'youtube') {
        let extWeb = targetWebUrl;
        if (!extWeb) {
          const rawHandle = String(item.channelName || '').replace(/^@+/, '').trim();
          if (platform === 'instagram') extWeb = rawHandle ? `https://www.instagram.com/${rawHandle}/` : 'https://www.instagram.com/';
          else if (platform === 'facebook') extWeb = 'https://www.facebook.com/';
          else if (platform === 'x') extWeb = rawHandle ? `https://x.com/${rawHandle}` : 'https://x.com/';
          else if (platform === 'tiktok') extWeb = rawHandle ? `https://www.tiktok.com/@${rawHandle}` : 'https://www.tiktok.com/';
          else extWeb = 'https://google.com';
        }
        openWebAction = `(window.openExternalWebUrl || openExternalWebUrl)('${encodeURIComponent(extWeb)}', '${item.id}')`;
      } else {
        openWebAction = `(window.openYouTube || openYouTube)('${ytId}', ${lastPos || 0})`;
      }

      let statusHtml = '';
      let actionsHtml = '';

      const isMissing = item.fileMissing === true;
      const isCompleted = item.status === 'completed';

      const clickAction = isBulkMode
        ? `toggleDownloadedCardSelection('${item.id}')`
        : (isBulkHideMode && isHideEligible)
          ? `toggleHistoryBulkHideCardSelection('${item.id}')`
          : `playVideoEmbedded('${item.id}')`;
      const clickTitle = isBulkMode
        ? (t.card_select_video || 'Videoyu Seç')
        : (isBulkHideMode && isHideEligible)
          ? (t.history_bulk_hide_toggle || 'Toplu Gizle')
          : '';

      if (item.duration === 'live') {
        const liveTooltip = t.card_live_stream_desc || t.card_watch_live || 'Canlı Yayın';
        statusHtml = `<span class="status-dot-live animate-pulse" title="${escapeHtml(liveTooltip)}"></span>`;
        actionsHtml = `
          <button class="btn-icon btn-action-yt" onclick="event.stopPropagation(); ${openWebAction}" title="${webActionBtnTitle}">
            ${webActionBtnSvg}
          </button>
          <button class="btn-icon btn-action-play" onclick="playVideoEmbedded('${item.id}')" title="${t.card_watch_live || 'Canlı Yayını İzle'}">
            <i data-lucide="monitor-play"></i>
          </button>
        `;
      } else if (item.status === 'completed') {
        if (isMissing) {
          const isCorrupted = item.fileCorrupted === true;
          const missingDotClass = isCorrupted ? 'status-dot-danger' : 'status-dot-warning';
          const missingTitle = isCorrupted
            ? (t.card_file_corrupted || 'Dosya disk üzerinde bozuk/hasarlı (0 KB veya geçersiz veri)!')
            : (t.card_file_missing || 'Dosya disk üzerinde bulunamadı!');
          statusHtml = `<span class="${missingDotClass}" title="${escapeHtml(missingTitle)}"></span>`;
          actionsHtml = `
            <button class="btn-icon btn-action-retry" onclick="downloadVideoManual('${ytId}')" title="${t.card_redownload_corrupted || 'Bozuk Dosyayı Tekrar İndir'}" style="color: #ef4444;">
              <i data-lucide="rotate-ccw"></i>
            </button>
            <button class="btn-icon btn-action-yt" onclick="event.stopPropagation(); ${openWebAction}" title="${webActionBtnTitle}">
            ${webActionBtnSvg}
          </button>
            <button class="btn-icon" disabled title="${isCorrupted ? (t.card_file_corrupted || 'Dosya bozuk') : (t.card_file_missing_desc || 'Dosya diskte mevcut değil')}" style="opacity:0.35; cursor:not-allowed;">
              <i data-lucide="monitor-play"></i>
            </button>
            <button class="btn-icon" disabled title="${isCorrupted ? (t.card_file_corrupted || 'Dosya bozuk') : (t.card_file_missing_desc || 'Dosya diskte mevcut değil')}" style="opacity:0.35; cursor:not-allowed;">
              <i data-lucide="folder-open"></i>
            </button>
          `;
        } else {
          const isRemoteChanged = ['deleted', 'unlisted', 'private', 'members_only'].includes(item.remoteStatus);
          if (isRemoteChanged) {
            const remoteStatusMeta = {
              deleted: { label: t.remote_status_badge_deleted || 'Silinmiş / Kaldırılmış', color: '#ef4444' },
              unlisted: { label: t.remote_status_badge_unlisted || 'Liste Dışı', color: '#f59e0b' },
              private: { label: t.remote_status_badge_private || 'Gizli', color: '#f97316' },
              members_only: { label: t.remote_status_badge_members || 'Üyelere Özel', color: '#a855f7' }
            };
            const meta = remoteStatusMeta[item.remoteStatus] || { label: item.remoteStatus, color: '#f59e0b' };
            const remoteTooltip = `${t.remote_status_col_remote || 'Uzak Sunucu Durumu'}: ${meta.label}${item.remoteReason ? ' — ' + item.remoteReason : ''}`;
            statusHtml = `<span class="status-star-remote-changed" data-remote-status="${escapeHtml(item.remoteStatus)}" title="${escapeHtml(remoteTooltip)}" style="color: ${meta.color}; font-size: 0.95rem; line-height: 1; display: inline-flex; align-items: center; justify-content: center; cursor: help; flex-shrink: 0; filter: drop-shadow(0 0 4px ${meta.color}66);">★</span>`;
          } else {
            statusHtml = `<span class="status-dot-completed" title="${t.card_download_completed || 'İndirildi'}"></span>`;
          }
          actionsHtml = `
            <button class="btn-icon btn-action-yt" onclick="event.stopPropagation(); ${openWebAction}" title="${webActionBtnTitle}">
            ${webActionBtnSvg}
          </button>
            <button class="btn-icon btn-action-play" onclick="event.stopPropagation(); (window.playVideoSystem || playVideoSystem)('${item.id}')" title="${t.card_open_system_player || 'Sistem Oynatıcısında Aç'}">
              <i data-lucide="monitor-play"></i>
            </button>
            <button class="btn-icon btn-action-folder" onclick="event.stopPropagation(); (window.openVideoLocation || openVideoLocation)('${item.id}')" title="${t.card_open_video_location || 'Video Konumunu Aç'}">
              <i data-lucide="folder-open"></i>
            </button>
          `;
        }
      } else if (item.status === 'downloading') {
        statusHtml = `<span class="status-pill downloading" title="${escapeHtml(t.active_download_progress || 'İndiriliyor')}" style="white-space:nowrap; flex-shrink:0; font-variant-numeric:tabular-nums; font-weight:700; cursor:help; padding:2px 6px;">(${item.progress || 0}%)</span>`;
        actionsHtml = `
          <button class="btn-icon btn-action-cancel" onclick="cancelDownload('${item.id}')" title="${t.card_cancel_download || 'İndirmeyi İptal Et'}">
            <i data-lucide="square"></i>
          </button>
          <button class="btn-icon btn-action-yt" onclick="event.stopPropagation(); ${openWebAction}" title="${webActionBtnTitle}">
            ${webActionBtnSvg}
          </button>
        `;
      } else if (item.status === 'waiting') {
        statusHtml = `<span class="status-dot-waiting" title="${escapeHtml(t.card_in_queue || 'Kuyrukta')}"></span>`;
        actionsHtml = `
          <button class="btn-icon btn-action-cancel" onclick="cancelQueuedVideo('${item.id}')" title="${t.active_download_cancel || 'İptal Et'}">
            <i data-lucide="square"></i>
          </button>
          <button class="btn-icon btn-action-yt" onclick="event.stopPropagation(); ${openWebAction}" title="${webActionBtnTitle}">
            ${webActionBtnSvg}
          </button>
        `;
      } else if (item.status === 'waiting_duration') {
        statusHtml = `<span class="status-dot-waiting" title="${escapeHtml(t.card_waiting_duration || 'Süre Analizi')}"></span>`;
        actionsHtml = `
          <button class="btn-icon btn-action-cancel" onclick="cancelQueuedVideo('${item.id}')" title="${t.active_download_cancel || 'İptal Et'}">
            <i data-lucide="square"></i>
          </button>
          <button class="btn-icon btn-action-yt" onclick="event.stopPropagation(); ${openWebAction}" title="${webActionBtnTitle}">
            ${webActionBtnSvg}
          </button>
        `;
      } else if (item.status === 'pending_merge' || item.status === 'merging_deferred') {
        const isMergingNow = item.status === 'merging_deferred';
        const badgeTitle = isMergingNow ? (t.badge_merging_now || 'Birleştiriliyor') : (t.badge_pending_merge || 'Birleştirme Bekliyor');
        statusHtml = `<span class="status-pill" title="${escapeHtml(badgeTitle)}" style="background: rgba(56, 189, 248, 0.16); border: 1px solid rgba(56, 189, 248, 0.35); color: var(--primary); padding: 4px 6px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; cursor: help;"><i data-lucide="layers" class="${isMergingNow ? 'pulse-animation' : ''}" style="width: 14px; height: 14px;"></i></span>`;
        actionsHtml = `
          ${!isMergingNow ? `<button class="btn-icon btn-action-download" onclick="event.stopPropagation(); mergeSingleDeferredVideo('${escapeHtml(item.id)}')" title="${escapeHtml(t.btn_merge_now || 'Şimdi Birleştir')}"><i data-lucide="layers"></i></button>` : ''}
          <button class="btn-icon btn-action-yt" onclick="event.stopPropagation(); ${openWebAction}" title="${webActionBtnTitle}">
            ${webActionBtnSvg}
          </button>
        `;
      } else if (item.status === 'waiting_live_processing' || item.status === 'live_processing') {
        const tooltipMsg = t.tooltip_waiting_live_processing || 'Canlı Yayın İşleniyor (Otomatik Yeniden Deneniyor)';
        statusHtml = `<span class="status-pill live-processing-badge" title="${escapeHtml(tooltipMsg)}" style="background: rgba(234, 179, 8, 0.15); border: 1px solid rgba(234, 179, 8, 0.3); color: #eab308; padding: 4px 6px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; cursor: help;"><i data-lucide="radio" class="pulse-animation" style="width: 14px; height: 14px;"></i></span>`;
        actionsHtml = `
          <button class="btn-icon btn-action-yt" onclick="event.stopPropagation(); ${openWebAction}" title="${webActionBtnTitle}">
            ${webActionBtnSvg}
          </button>
        `;
      } else if (item.status === 'upcoming' || item.duration === 'upcoming') {
        const errHint = (item.error && /sonra yay[ıi]nda|premieres\s+(in|on)|will\s+begin\s+in/i.test(item.error))
          ? String(item.error).replace(/^ERROR:\s*/i, '').replace(/^\[[^\]]+\]\s*[a-zA-Z0-9_-]{6,64}:\s*/, '').trim()
          : '';
        let schedLabel = errHint;
        if (!schedLabel && item.upcomingStartTimestamp) {
          const schedMs = new Date(item.upcomingStartTimestamp).getTime();
          if (!isNaN(schedMs) && schedMs > Date.now()) {
            const diffMin = Math.round((schedMs - Date.now()) / 60000);
            if (diffMin >= 1440) {
              const d = Math.floor(diffMin / 1440);
              schedLabel = (t.shorts_limit_hours === 'h') ? `In ${d}d` : `${d} gün sonra`;
            } else if (diffMin >= 60) {
              const h = Math.floor(diffMin / 60);
              schedLabel = (t.shorts_limit_hours === 'h') ? `In ${h}h` : `${h} saat sonra`;
            } else {
              schedLabel = (t.shorts_limit_hours === 'h') ? `In ${Math.max(1, diffMin)}m` : `${Math.max(1, diffMin)} dk sonra`;
            }
          }
        }
        const badgeText = schedLabel || t.badge_upcoming_short || 'Yakında';
        const upcomingTitle = schedLabel
          ? `${t.badge_upcoming_title || 'Bu video henüz yayınlanmadı (Prömiyer). Yayınlandığında indirilebilir olacaktır.'} (${schedLabel})`
          : (t.badge_upcoming_title || 'Bu video henüz yayınlanmadı (Prömiyer). Yayınlandığında indirilebilir olacaktır.');
        statusHtml = `<span class="status-pill upcoming-badge" title="${escapeHtml(upcomingTitle)}" style="background: rgba(245, 158, 11, 0.14); border: 1px solid rgba(245, 158, 11, 0.35); color: #f59e0b; padding: 2px 7px; border-radius: 6px; font-size: 0.7rem; font-weight: 600; display: inline-flex; align-items: center; gap: 4px; white-space: nowrap;"><i data-lucide="clock" style="width: 11px; height: 11px;"></i><span>${escapeHtml(badgeText)}</span></span>`;
        actionsHtml = `
          <button class="btn-icon btn-action-upcoming" disabled title="${escapeHtml(upcomingTitle)}" aria-label="${escapeHtml(upcomingTitle)}" style="opacity: 0.55; cursor: not-allowed; color: #f59e0b;">
            <i data-lucide="clock"></i>
          </button>
          <button class="btn-icon btn-action-yt" onclick="event.stopPropagation(); ${openWebAction}" title="${webActionBtnTitle}">
            ${webActionBtnSvg}
          </button>
        `;
      } else if (item.status === 'failed') {
        const classified = classifyDownloadError(item.error || '', t);
        const tooltipText = `${classified.shortLabel}: ${classified.fullTooltip}`;
        const isMembersOnly = isMembersOnlyVideo(item) || classified.code === 'members_only';

        if (isMembersOnly) {
          statusHtml = `<span class="status-dot-members" title="${escapeHtml(tooltipText)}"></span>`;
        } else {
          statusHtml = `<span class="status-dot-failed" title="${escapeHtml(tooltipText)}"></span>`;
        }

        actionsHtml = `
          <button class="btn-icon btn-action-retry" onclick="downloadVideoManual('${ytId}')" title="${t.card_retry_download || 'Yeniden İndirmeyi Dene'}">
            <i data-lucide="rotate-ccw"></i>
          </button>
          <button class="btn-icon btn-action-yt" onclick="event.stopPropagation(); ${openWebAction}" title="${webActionBtnTitle}">
            ${webActionBtnSvg}
          </button>
        `;
      } else if ((item.status === 'live' || item.duration === 'live') && item.status !== 'completed') {
        statusHtml = `<span class="status-dot-live" title="${escapeHtml(t.card_live || 'Canlı Yayın')}" style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#ef4444;box-shadow:0 0 6px rgba(239, 68, 68, 0.6);"></span>`;
        actionsHtml = `
          <button class="btn-icon btn-action-yt" onclick="event.stopPropagation(); ${openWebAction}" title="${webActionBtnTitle}">
            ${webActionBtnSvg}
          </button>
        `;
      } else if (item.status === 'ignored') {
        statusHtml = `<span class="status-dot-ignored" title="${t.card_download_now || 'Göz Ardı Edildi'}"></span>`;
        actionsHtml = `
          <button class="btn-icon btn-action-download" onclick="downloadVideoManual('${ytId}')" title="${t.card_download_now || 'Videoyu Şimdi İndir'}">
            <i data-lucide="download"></i>
          </button>
          <button class="btn-icon btn-action-yt" onclick="event.stopPropagation(); ${openWebAction}" title="${webActionBtnTitle}">
            ${webActionBtnSvg}
          </button>
        `;
      }

      if (['completed', 'failed', 'ignored', 'pending_merge'].includes(item.status) && item.duration !== 'live') {
        actionsHtml += `
          <button class="btn-icon video-action-delete" onclick="event.stopPropagation(); (window.showDeleteModal || showDeleteModal)('${item.id}')" title="${t.btn_delete_history || 'Geçmişten/Diskten Sil'}" aria-label="${t.btn_delete_history || 'Geçmişten/Diskten Sil'}">
            <i data-lucide="trash-2"></i>
          </button>
        `;
      }

      if (gridElement.id === 'history-grid') {
        if (item.hidden === true) {
          actionsHtml += `
            <button class="btn-icon video-action-unhide" onclick="event.stopPropagation(); unhideVideo('${item.id}')" title="${t.card_unhide_video || 'Videoyu Göster'}" aria-label="${t.card_unhide_video || 'Videoyu Göster'}" style="color: var(--success);">
              <i data-lucide="eye"></i>
            </button>
          `;
        } else {
          const isDownloaded = item.status === 'completed' && !isMissing;
          if (!isDownloaded || item.duration === 'live') {
            actionsHtml += `
              <button class="btn-icon video-action-hide" onclick="event.stopPropagation(); hideVideo('${item.id}')" title="${t.label_history_hide || 'Hide'}" aria-label="${t.label_history_hide || 'Hide'}">
                <i data-lucide="eye-off"></i>
              </button>
            `;
          }
        }
      }

      let durationText = item.duration || '';
      if (durationText === 'upcoming') {
        durationText = t.badge_upcoming_short || (t.shorts_limit_hours === 'h' ? 'Upcoming' : 'Yakında');
      } else if (durationText === 'live') {
        durationText = t.card_live || 'Canlı';
      }

      const durationBadgeHtml = (durationText && durationText !== '-') 
        ? `<div class="video-duration-badge">${durationText}</div>` 
        : '';

      const shortsBadgeHtml = isShort 
        ? `<div class="video-shorts-badge"><i data-lucide="zap" style="width:10px;height:10px;margin-right:2px;"></i> Shorts</div>` 
        : '';

      const qualityBadgeHtml = (item.status === 'completed' && !isMissing && item.actualQuality)
        ? `<div class="video-quality-badge quality-${item.actualQuality.toLowerCase()}">${item.actualQuality}</div>`
        : '';

      const isUnlisted = item.isUnlisted === true || item.unlisted === true;
      const unlistedBadgeHtml = isUnlisted
        ? `<div class="video-unlisted-badge" title="${t.badge_unlisted_title || 'Bu video liste dışıdır (Sadece bağlantıya sahip olanlar görebilir)'}"><i data-lucide="eye-off" style="width:13px;height:13px;"></i></div>`
        : '';

      const shortsTagHtml = isShort 
        ? `<span class="video-card-shorts-tag"><i data-lucide="zap" style="width:10px;height:10px;margin-right:2px;"></i> Shorts</span>` 
        : '';

      const unlistedTagHtml = isUnlisted
        ? `<span class="video-card-unlisted-tag" title="${t.badge_unlisted_title || 'Liste Dışı Video'}"><i data-lucide="eye-off" style="width:11px;height:11px;margin-right:2px;"></i> ${t.badge_unlisted || 'Liste Dışı'}</span>`
        : '';

      let progressBarHtml = '';
      if (lastPos > 3 && durSeconds > 10 && lastPos < durSeconds * 0.95) {
        const pct = Math.min(100, Math.max(1, Math.round((lastPos / durSeconds) * 100)));
        const mins = Math.floor(lastPos / 60);
        const secs = Math.floor(lastPos % 60);
        const posStr = `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
        const resumeLabel = t.resumed_from || 'Kaldığı Yer';
        progressBarHtml = `<div class="video-playback-progress-container" title="${resumeLabel}: ${posStr} (${pct}%)"><div class="video-playback-progress-bar" style="width: ${pct}%;"></div></div>`;
      }

      const daysInfo = getDaysAgoInfo(item.publishedAt || item.downloadedAt, t);

      // Sekmeye duyarlı tarih & saat gösterimi ve tooltip mantığı
      const isDownloadedTab = gridElement.id === 'downloaded-grid';
      const downloadExact = item.downloadedAt ? formatDateTime(item.downloadedAt) : '';
      const publishExact = item.publishedAt ? formatDateTime(item.publishedAt) : '';

      let cardDateLabel = '';
      let cardDateValue = '';
      let cardDateTooltip = '';

      if (isDownloadedTab) {
        // İndirilenler Sekmesi: Kart üzerinde indirilme tarihi & saati; üzerine gelince yayınlanma tarihi & saati
        cardDateLabel = t.card_download_label || t.card_download_time || 'İndirilme';
        cardDateValue = downloadExact || publishExact;
        cardDateTooltip = publishExact ? `${t.card_publish_label || t.card_publish_time || 'Yayınlanma'}: ${publishExact}` : '';
      } else {
        // Kütüphane Sekmesi: Kart üzerinde yayınlanma tarihi & saati; yalnızca gerçekten indirilmişse üzerine gelince indirilme tarihi gösterilir
        cardDateLabel = t.card_publish_label || t.card_publish_time || 'Yayınlanma';
        cardDateValue = publishExact || downloadExact;
        cardDateTooltip = (item.status === 'completed' && downloadExact)
          ? `${t.card_download_label || t.card_download_time || 'İndirilme'}: ${downloadExact}`
          : '';
      }

      const currentDb = window.localDb || {};
      const isDownloadedGrid = !!(gridElement && gridElement.id === 'downloaded-grid');
      const currentSort = isDownloadedGrid ? (sortVal || (typeof window !== 'undefined' ? window.downloadedSortVal : '') || '') : '';
      const isAutoDeleteFilter = isDownloadedGrid && currentSort === 'auto-delete';
      const expireInfo = (isAutoDeleteFilter && item.status === 'completed' && !isMissing) ? getVideoRemainingInfo(item, currentDb) : null;
      const expireBadgeBg = expireInfo?.isProtected ? 'rgba(16, 185, 129, 0.16)' : (expireInfo?.isExpired ? 'rgba(239, 68, 68, 0.2)' : 'rgba(245, 158, 11, 0.15)');
      const expireBadgeColor = expireInfo?.isProtected ? '#10b981' : (expireInfo?.isExpired ? '#ef4444' : '#f59e0b');
      const expireBadgeBorder = expireInfo?.isProtected ? 'rgba(16, 185, 129, 0.35)' : (expireInfo?.isExpired ? 'rgba(239, 68, 68, 0.4)' : 'rgba(245, 158, 11, 0.3)');
      const expireBadgeHtml = expireInfo ? `
        <span class="video-card-expire-badge ${expireInfo.isExpired ? 'is-expired' : ''} ${expireInfo.isProtected ? 'is-protected' : ''}" title="${escapeHtml(expireInfo.tooltip)}" style="font-size: 0.72rem; padding: 1px 5px; border-radius: 4px; background: ${expireBadgeBg}; color: ${expireBadgeColor}; font-weight: 600; cursor: help; border: 1px solid ${expireBadgeBorder};">
          ${escapeHtml(expireInfo.badgeText)}
        </span>
      ` : '';

            const isFollowedChannel = item.channelId && currentDb.channels && currentDb.channels.some(c => c.id === item.channelId);

      // Sağ alt köşe butonu:
      // 1) Takip edilen YouTube kanalı -> Ayar dişlisi
      // 2) Takip edilmeyen YouTube kanalı -> Takip et (+) butonu
      // 3) Harici platformlar (TikTok, X, Instagram) -> O platformun kendi ikonu (tıklanınca webUrl açar)
      let cornerActionBtnHtml = '';
      if (platform === 'youtube') {
        if (isFollowedChannel) {
          cornerActionBtnHtml = `
            <button class="thumb-hover-action-btn thumb-action-channel-settings" onclick="event.stopPropagation(); openChannelQuickSettingsModal('${item.channelId}')" title="${t.channel_quick_settings_title || 'Kanal Ayarları'}: ${escapeHtml(item.channelName || '')}" aria-label="Kanal Ayarları">
              <i data-lucide="settings-2"></i>
            </button>
          `;
        } else if (item.channelName || (item.channelId && item.channelId !== 'manual')) {
          const rawFollowInput = (item.channelId && item.channelId !== 'manual') ? item.channelId : (item.channelName || '');
          const encFollowInput = encodeURIComponent(rawFollowInput);
          const encChName = encodeURIComponent(item.channelName || rawFollowInput);
          cornerActionBtnHtml = `
            <button class="thumb-hover-action-btn thumb-action-follow-channel" onclick="event.stopPropagation(); (window.openFollowChannelModal || openFollowChannelModal)(decodeURIComponent('${encFollowInput}'), decodeURIComponent('${encChName}'))" title="${t.btn_follow_channel || 'Kanalı Takibe Al'}: ${escapeHtml(item.channelName || rawFollowInput)}" aria-label="Takibe Al" style="background: rgba(16, 185, 129, 0.85); color: #fff;">
              <i data-lucide="user-plus"></i>
            </button>
          `;
        }
      } else {
        const extSvg = (typeof getPlatformSvgIcon === 'function') ? getPlatformSvgIcon(platform, 15) : '';
        let badgeBg = 'rgba(0, 0, 0, 0.85)';
        if (platform === 'x') badgeBg = 'rgba(15, 23, 42, 0.9)';
        else if (platform === 'instagram') badgeBg = 'linear-gradient(45deg, #f09433 0%, #e6683c 25%, #dc2743 50%, #cc2366 75%, #bc1888 100%)';
        else if (platform === 'facebook') badgeBg = '#1877F2';

        cornerActionBtnHtml = `
          <span class="video-card-platform-corner-badge" title="${platform.toUpperCase()}" style="position: absolute; top: 8px; left: 8px; z-index: 5; display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; border-radius: 6px; background: ${badgeBg}; color: #ffffff; box-shadow: 0 2px 8px rgba(0,0,0,0.5); border: 1px solid rgba(255,255,255,0.22); pointer-events: none;">
            ${extSvg}
          </span>
        `;
      }

      let displayChannelName = item.channelName || '';
      if (platform === 'instagram') {
        const igMatch = (item.title || '').match(/^(?:Video|Post) by ([a-zA-Z0-9._]+)/i);
        if (igMatch && (!displayChannelName || displayChannelName === 'Instagram' || !displayChannelName.startsWith('@'))) {
          displayChannelName = '@' + igMatch[1];
        } else if (displayChannelName && displayChannelName !== 'Instagram' && !displayChannelName.startsWith('@')) {
          displayChannelName = '@' + displayChannelName.replace(/^@+/, '');
        }
      } else if (platform === 'x' || platform === 'tiktok') {
        if (displayChannelName && displayChannelName !== 'Twitter / X' && displayChannelName !== 'TikTok' && !displayChannelName.startsWith('@')) {
          displayChannelName = '@' + displayChannelName.replace(/^@+/, '');
        }
      }

      let channelClickAction = '';
      let channelClickTitle = '';
      let channelAvatarHtml = '';

      if (platform !== 'youtube') {
        const rawHandle = displayChannelName.replace(/^@+/, '').trim();
        let profUrl = '';
        if (platform === 'instagram') {
          profUrl = rawHandle ? `https://www.instagram.com/${rawHandle}/` : 'https://www.instagram.com/';
        } else if (platform === 'x') {
          profUrl = rawHandle ? `https://x.com/${rawHandle}` : 'https://x.com/';
        } else if (platform === 'tiktok') {
          profUrl = rawHandle ? `https://www.tiktok.com/@${rawHandle}` : 'https://www.tiktok.com/';
        } else if (platform === 'facebook') {
          profUrl = targetWebUrl || 'https://www.facebook.com/';
        } else if (targetWebUrl) {
          profUrl = targetWebUrl;
        }

        if (profUrl) {
          channelClickAction = `event.stopPropagation(); (window.openExternalWebUrl || openExternalWebUrl)('${encodeURIComponent(profUrl)}')`;
          channelClickTitle = `${t.btn_open_profile || 'Profili Aç'}: ${displayChannelName || rawHandle}`;
        }

        channelAvatarHtml = getChannelOrSiteAvatarHtml(item, 'video-card-channel-avatar');
      } else {
        if (item.channelId && item.channelId !== 'manual' && hasFollowedChannelAvatar(item.channelId)) {
          channelClickAction = `event.stopPropagation(); filterByChannel('${item.channelId}', '${gridElement.id}')`;
          channelClickTitle = `${t.filter_by_channel || 'Kanala göre filtrele'}: ${item.channelName || ''}`;
        }
        channelAvatarHtml = getChannelOrSiteAvatarHtml(item, 'video-card-channel-avatar');
      }

      let cardDisplayTitle = item.title || '';
      if (cardDisplayTitle === 'NA' || !cardDisplayTitle) {
        cardDisplayTitle = displayChannelName ? `${displayChannelName} Videosu` : 'Instagram Videosu';
      } else if (platform === 'instagram' && /^(?:Video|Post) by/i.test(cardDisplayTitle)) {
        const stripped = cardDisplayTitle.replace(/^(?:Video|Post) by [a-zA-Z0-9._]+[:\s-]*/i, '').trim();
        cardDisplayTitle = stripped || (displayChannelName ? `${displayChannelName} Videosu` : 'Instagram Videosu');
      }

      const userSortControlsHtml = (sortVal === 'user' && isDownloadedGridCard) ? `
        <div class="user-sort-card-controls" onclick="event.stopPropagation()" title="${escapeHtml(t.user_sort_drag_hint || 'Sürükleyerek veya oklarla sıralayın')}">
          <span class="user-sort-grip" aria-hidden="true">⋮⋮</span>
          <button type="button" class="user-sort-step-btn" onclick="event.stopPropagation(); window.moveDownloadedItemInUserOrder && window.moveDownloadedItemInUserOrder('${escapeHtml(item.id)}', 'up')" title="${escapeHtml(t.user_sort_move_up || 'Yukarı Taşı')}" aria-label="${escapeHtml(t.user_sort_move_up || 'Yukarı Taşı')}">▲</button>
          <button type="button" class="user-sort-step-btn" onclick="event.stopPropagation(); window.moveDownloadedItemInUserOrder && window.moveDownloadedItemInUserOrder('${escapeHtml(item.id)}', 'down')" title="${escapeHtml(t.user_sort_move_down || 'Aşağı Taşı')}" aria-label="${escapeHtml(t.user_sort_move_down || 'Aşağı Taşı')}">▼</button>
        </div>
      ` : '';

      const isWebStreamPoster = platform === 'webstream';
      const thumbBgStyle = isWebStreamPoster ? `; --poster-bg: url('/api/video/${item.id}/thumbnail')` : '';
      const thumbOnLoadAttr = isWebStreamPoster
        ? ` onload="if(this.naturalWidth && this.naturalHeight && (this.naturalWidth / this.naturalHeight) >= 1.35 && this.parentElement){this.parentElement.classList.add('is-landscape-poster');}"`
        : '';

      card.innerHTML = `
        <div class="video-thumbnail-wrapper${isWebStreamPoster ? ' is-webstream-poster' : ''}" data-video-id="${item.id}" data-platform="${platform}" onclick="if(window._justDraggedSortable) { event.stopPropagation(); return; } ${clickAction}" style="cursor: pointer; position: relative${thumbBgStyle}" title="${clickTitle}">
          <img class="video-thumbnail" draggable="false" width="320" height="180" src="/api/video/${item.id}/thumbnail" alt="Video Resmi" loading="lazy" decoding="async"${thumbOnLoadAttr} onerror="this.src='data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%22320%22 height=%22180%22><rect width=%22320%22 height=%22180%22 fill=%22%2316142a%22/><text x=%2250%25%22 y=%2250%25%22 dominant-baseline=%22middle%22 text-anchor=%22middle%22 fill=%22%2394a3b8%22 font-family=%22sans-serif%22 font-size=%2214%22>Kapak Resmi Yok</text></svg>'">
          ${userSortControlsHtml}
          ${qualityBadgeHtml}
          ${unlistedBadgeHtml}
          ${durationBadgeHtml}
          ${shortsBadgeHtml}
          ${progressBarHtml}
          ${isBulkMode ? `
          <label class="downloaded-bulk-delete-checkbox-wrap" onclick="event.stopPropagation()">
            <input type="checkbox" class="downloaded-bulk-delete-cb" data-id="${item.id}" ${isDownloadedSelected ? 'checked' : ''} onchange="updateDownloadedBulkDeleteCount(event)" onclick="event.stopPropagation()">
          </label>
          ` : ''}
          ${isHideEligible ? `
          <label class="history-bulk-hide-checkbox-wrap" onclick="event.stopPropagation()">
            <input type="checkbox" class="history-bulk-hide-cb" data-id="${item.id}" ${isHistorySelected ? 'checked' : ''} onchange="updateHistoryBulkHideCount(event)" onclick="event.stopPropagation()">
          </label>
          ` : ''}
          ${(['completed', 'failed', 'ignored', 'pending_merge'].includes(item.status) && item.duration !== 'live') ? `
            <button class="thumb-hover-action-btn thumb-action-delete" onclick="event.stopPropagation(); (window.showDeleteModal || showDeleteModal)('${item.id}')" title="${t.btn_delete_history || 'Geçmişten/Diskten Sil'}" aria-label="Sil">
              <i data-lucide="trash-2"></i>
            </button>
          ` : ''}
          ${cornerActionBtnHtml}
        </div>
        <div class="video-card-content">
          <div class="video-card-title-wrap">
            <h3 class="video-card-title" data-testid="video-title" onclick="${clickAction}" style="cursor: pointer;" title="${escapeHtml(cardDisplayTitle)}">${escapeHtml(cardDisplayTitle)}</h3>
          </div>
          <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px; flex-wrap: wrap;">
            <span class="video-card-duration-text">${durationText || (t.card_duration_not_specified || 'Süre Belirtilmedi')}</span>
            ${shortsTagHtml}
            ${unlistedTagHtml}
          </div>
          <div class="video-card-metadata">
            <span class="video-card-channel clickable-channel" ${channelClickAction ? `onclick="${channelClickAction}"` : ''} title="${escapeHtml(channelClickTitle)}" style="cursor: pointer; text-decoration: underline; display: inline-flex; align-items: center; gap: 4px;">
              ${channelAvatarHtml}
              ${escapeHtml(displayChannelName || item.channelName || '')}
            </span>
            <span${cardDateTooltip ? ` title="${escapeHtml(cardDateTooltip)}" style="cursor: help;"` : ''}>${escapeHtml(cardDateLabel)}: ${cardDateValue}</span>
            ${item.status === 'completed' ? `<span>${t.card_size || 'Boyut'}: ${item.fileSize || '-- MB'}</span>` : ''}
          </div>
          <div class="video-card-bottom">
            <div style="display: flex; align-items: center; gap: 8px;">
              ${statusHtml}
              <span class="video-card-age-text" title="${escapeHtml(daysInfo.tooltip)}" style="font-size: 0.75rem; color: var(--text-muted); font-weight: 600; display: inline-block; cursor: help;">
                 ${escapeHtml(daysInfo.count)}
              </span>
              ${expireBadgeHtml}
            </div>
            <div class="video-card-actions" data-testid="video-actions">
              ${actionsHtml}
            </div>
          </div>
        </div>
      `;

      fragment.appendChild(card);
    });

    const oldSentinel = gridElement.querySelector('.grid-scroll-sentinel');
    if (oldSentinel) {
      if (_gridScrollObserver) _gridScrollObserver.unobserve(oldSentinel);
      oldSentinel.remove();
    }

    gridElement.appendChild(fragment);
    gridElement._renderedCount += chunk.length;

    // Hedefe yönelik Lucide ikon dönüştürme (Tüm sayfayı taramak yerine sadece grid'i tarar)
    try {
      if (typeof lucide !== 'undefined' && typeof lucide.createIcons === 'function') {
        lucide.createIcons({ root: gridElement });
      }
    } catch (e) {}

    // Eğer daha render edilecek video varsa observer sentinel elemanı ekle
    if (gridElement._renderedCount < total) {
      const sentinel = document.createElement('div');
      sentinel.className = 'grid-scroll-sentinel';
      sentinel.style.cssText = 'grid-column: 1 / -1; height: 30px; margin: 10px 0; opacity: 0; pointer-events: none;';
      sentinel._targetGrid = gridElement;
      gridElement.appendChild(sentinel);

      const obs = getGridScrollObserver();
      if (obs) obs.observe(sentinel);
    }
  }

  gridElement._renderNextChunk = renderNextChunk;
  // İlk 50 kartı hemen (<10ms) çiz
  renderNextChunk(50);

  if (gridElement.id === 'history-grid' && typeof window.updateHistoryBulkHideCount === 'function') {
    window.updateHistoryBulkHideCount();
  } else if (gridElement.id === 'downloaded-grid' && typeof window.updateDownloadedBulkDeleteCount === 'function') {
    window.updateDownloadedBulkDeleteCount();
  }
}

