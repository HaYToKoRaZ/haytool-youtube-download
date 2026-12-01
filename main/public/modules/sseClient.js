// Türkçe Açıklama: SSE (/api/events) gerçek zamanlı sunucu olay dinleyicisi ve aktif indirme ilerleme telemetrisi modülü.

let _ctx = {
  getLocalDb: () => window.localDb || { settings: {}, history: [] },
  setLocalDb: (db) => { window.localDb = db; },
  getCurrentLang: () => window.currentLang || 'tr',
  getTranslations: () => window.translations || {},
  updateUI: (db) => window.updateUI && window.updateUI(db),
  showToast: (msg, type, thumb) => window.showToast && window.showToast(msg, type, thumb),
  updateDiskSpace: () => window.updateDiskSpace && window.updateDiskSpace(),
  updateScanProgressToast: (data) => window.updateScanProgressToast && window.updateScanProgressToast(data),
  handleMergeProgressEvent: (data) => window.handleMergeProgressEvent && window.handleMergeProgressEvent(data),
  updateMergeQueueState: (data) => window.updateMergeQueueState && window.updateMergeQueueState(data),
  showDiskWarning: (data) => window.showDiskWarning && window.showDiskWarning(data),
  updateFfmpegInstallUI: (data) => window.updateFfmpegInstallUI && window.updateFfmpegInstallUI(data),
  showUpdateNotification: (data) => window.showUpdateNotification && window.showUpdateNotification(data),
  appendLogToConsoleModal: (data) => window.appendLogToConsoleModal && window.appendLogToConsoleModal(data)
};

let _eventSource = null;

// O(1) history lookup önbelleği: 5.000+ kayıtlık dizide her SSE paketinde doğrusal .find() taramasını önler
let _cachedHistoryRef = null;
let _cachedHistoryLen = -1;
let _historyIndexById = new Map();

function getHistoryItemFast(localDb, id) {
  const arr = localDb && Array.isArray(localDb.history) ? localDb.history : null;
  if (!arr || !id) return null;
  if (arr !== _cachedHistoryRef || arr.length !== _cachedHistoryLen) {
    _cachedHistoryRef = arr;
    _cachedHistoryLen = arr.length;
    _historyIndexById = new Map();
    for (let i = 0; i < arr.length; i++) {
      const it = arr[i];
      if (it && it.id) _historyIndexById.set(it.id, it);
    }
  }
  const hit = _historyIndexById.get(id);
  if (hit && hit.id === id) return hit;
  const fallback = arr.find(h => h && h.id === id) || null;
  if (fallback) _historyIndexById.set(id, fallback);
  return fallback;
}

// İlerleme (progress) güncellemelerini ekran yenileme hızıyla (en fazla ~5 FPS / 200ms) birleştirir;
// pencere arka plandayken veya binlerce parçalı DASH yayını inerken ana JS/DOM iş parçacığının kilitlenmesini önler.
const _pendingProgressById = new Map();
let _progressFlushTimer = null;
let _progressRafId = null;
let _domCache = null;

function getProgressDomCache() {
  if (!_domCache || !_domCache.activeProgressBar || !_domCache.activeProgressBar.isConnected) {
    _domCache = {
      noActiveDownload: document.getElementById('no-active-download'),
      activeDownloadDetails: document.getElementById('active-download-details'),
      activeProgressBar: document.getElementById('active-progress-bar'),
      activePercent: document.getElementById('active-percent'),
      activeSize: document.getElementById('active-size'),
      activeEta: document.getElementById('active-eta'),
      activeSpeed: document.getElementById('active-speed'),
      dlFill: document.getElementById('downloader-progress-fill'),
      dlPercent: document.getElementById('downloader-progress-percent'),
      dlSpeed: document.getElementById('downloader-progress-speed'),
      dlEta: document.getElementById('downloader-progress-eta'),
      thumbImg: document.getElementById('active-thumbnail-img'),
      thumbPlc: document.getElementById('active-thumbnail-placeholder'),
      tabQueue: document.getElementById('tab-queue'),
      queueList: document.getElementById('queue-list')
    };
  }
  return _domCache;
}

function flushPendingProgressUI() {
  _progressFlushTimer = null;
  _progressRafId = null;
  if (_pendingProgressById.size === 0) return;

  const entries = Array.from(_pendingProgressById.values());
  _pendingProgressById.clear();

  for (let i = 0; i < entries.length; i++) {
    const payload = entries[i];
    applyActiveDownloadProgressDOM(payload);
    if (typeof window.updateFakapProgress === 'function' && payload.id && String(payload.id).startsWith('fakap_')) {
      window.updateFakapProgress(payload);
    }
  }
}

function scheduleProgressUiUpdate(data) {
  if (!data) return;
  const key = data.id || '__active__';
  const prev = _pendingProgressById.get(key);
  _pendingProgressById.set(key, prev ? { ...prev, ...data } : data);

  // Pencere gizliyken (tray/minimize) DOM boyaması yapma; Map içinde O(1) son değer tutulur
  if (typeof document !== 'undefined' && document.hidden) {
    return;
  }

  if (_progressFlushTimer !== null || _progressRafId !== null) return;
  _progressFlushTimer = setTimeout(() => {
    _progressFlushTimer = null;
    if (typeof requestAnimationFrame === 'function') {
      _progressRafId = requestAnimationFrame(flushPendingProgressUI);
    } else {
      flushPendingProgressUI();
    }
  }, 180);
}

/**
 * app.js ile paylaşılan durum ve UI geri çağrılarını kaydeder.
 * @param {object} ctx
 */
export function registerSseClientContext(ctx) {
  _ctx = { ..._ctx, ...ctx };
}

/**
 * Aktif EventSource bağlantısını döndürür.
 * @returns {EventSource|null}
 */
export function getEventSource() {
  return _eventSource;
}

/**
 * Sunucu SSE (/api/events) akışına bağlanır ve tüm gerçek zamanlı sistem olaylarını yönetir.
 */
export function connectSSE() {
  if (_eventSource) {
    _eventSource.close();
  }

  _eventSource = new EventSource('/api/events');

  _eventSource.onopen = () => {
    const lang = _ctx.getCurrentLang();
    const translations = _ctx.getTranslations();
    const statusIndicator = document.getElementById('status-indicator');
    const connectionStatus = document.getElementById('connection-status');
    if (statusIndicator) statusIndicator.className = 'status-dot online';
    if (connectionStatus) {
      connectionStatus.textContent = lang === 'en' ? 'Connected' : 'Bağlandı';
      connectionStatus.className = 'value text-muted';
    }
    const statusText = document.getElementById('topbar-status-text');
    const badgeConn = document.getElementById('badge-connection');
    const t = translations[lang] || translations.tr || {};
    if (statusText && t.connection_active) statusText.textContent = t.connection_active;
    if (badgeConn && t.connection_active) badgeConn.title = t.connection_active;
    _ctx.updateDiskSpace();

    if (typeof window.checkPendingAutoDeleteOnLoad === 'function') {
      window.checkPendingAutoDeleteOnLoad();
    }
    if (typeof window.checkStartupRemoteStatusAlertOnLoad === 'function') {
      window.checkStartupRemoteStatusAlertOnLoad();
    }
  };

  _eventSource.onerror = () => {
    const lang = _ctx.getCurrentLang();
    const translations = _ctx.getTranslations();
    const statusIndicator = document.getElementById('status-indicator');
    const connectionStatus = document.getElementById('connection-status');
    if (statusIndicator) statusIndicator.className = 'status-dot offline';
    if (connectionStatus) {
      connectionStatus.textContent = lang === 'en' ? 'Connection Lost' : 'Bağlantı Kesildi';
      connectionStatus.className = 'value text-muted';
    }
    const statusText = document.getElementById('topbar-status-text');
    const badgeConn = document.getElementById('badge-connection');
    const t = translations[lang] || translations.tr || {};
    if (statusText && t.connection_lost) statusText.textContent = t.connection_lost;
    if (badgeConn && t.connection_lost) badgeConn.title = t.connection_lost;
  };

  _eventSource.addEventListener('cookie_status', () => {
    if (typeof window.checkYouTubeAuthStatus === 'function') window.checkYouTubeAuthStatus();
  });

  let dbUpdateUiTimer = null;
  _eventSource.addEventListener('db_update', (e) => {
    const db = JSON.parse(e.data);
    _ctx.setLocalDb(db);
    window.localDb = db;
    if (db && Array.isArray(db.history) && typeof window.checkAndTriggerPlayAfterDownload === 'function') {
      window.checkAndTriggerPlayAfterDownload(db.history);
    }
    if (dbUpdateUiTimer) clearTimeout(dbUpdateUiTimer);
    dbUpdateUiTimer = setTimeout(() => {
      dbUpdateUiTimer = null;
      _ctx.updateUI(_ctx.getLocalDb());
    }, 250);
  });

  let historyUiUpdateTimer = null;
  _eventSource.addEventListener('history_updated', (e) => {
    const data = JSON.parse(e.data);
    const { id, updates } = data || {};
    if (!id || !updates) return;
    const localDb = _ctx.getLocalDb();
    const item = getHistoryItemFast(localDb, id);
    if (item) {
      Object.assign(item, updates);
      if ((updates.status === 'completed' || updates.status === 'failed') && typeof window.checkAndTriggerPlayAfterDownload === 'function') {
        window.checkAndTriggerPlayAfterDownload(localDb.history);
      }
    }

    const updateKeys = Object.keys(updates);
    // İzleme pozisyonu güncellemelerinde (her 5 sn) yalnızca localDb belleği güncellenir;
    // tüm 4.950 kartlık DOM'u ve C# pencere köprüsünü yeniden çalıştıran updateUI() tetiklenmez.
    const isOnlyWatchPosition = updateKeys.length > 0 && updateKeys.every(k => ['lastPositionSeconds', 'lastWatchedAt', 'durationSeconds'].includes(k));
    if (isOnlyWatchPosition) {
      return;
    }

    const isOnlyProgressMetrics = updateKeys.length > 0 && updateKeys.every(k => ['progress', 'speed', 'eta', 'fileSize'].includes(k));
    if (isOnlyProgressMetrics) {
      const effectiveStatus = updates.status || item?.status || 'downloading';
      scheduleProgressUiUpdate({ id, status: effectiveStatus, ...updates });
      return;
    }

    if (historyUiUpdateTimer) clearTimeout(historyUiUpdateTimer);
    historyUiUpdateTimer = setTimeout(() => {
      historyUiUpdateTimer = null;
      _ctx.updateUI(_ctx.getLocalDb());
    }, 400);
  });

  _eventSource.addEventListener('progress', (e) => {
    const data = JSON.parse(e.data);
    scheduleProgressUiUpdate(data);
  });

  _eventSource.addEventListener('channel_scan_progress', (e) => {
    const data = JSON.parse(e.data);
    _ctx.updateScanProgressToast(data);
  });

  _eventSource.addEventListener('remote_status_scan_progress', (e) => {
    try {
      const data = JSON.parse(e.data);
      if (typeof window.handleRemoteStatusScanProgress === 'function') {
        window.handleRemoteStatusScanProgress(data);
      }
    } catch (_) {}
  });

  _eventSource.addEventListener('remote_status_startup_alert', (e) => {
    try {
      const data = JSON.parse(e.data);
      if (data && Array.isArray(data.videos) && data.videos.length > 0 && typeof window.showRemoteStatusStartupAlertModal === 'function') {
        window.showRemoteStatusStartupAlertModal(data.videos, data.summary);
      }
    } catch (_) {}
  });

  _eventSource.addEventListener('merge_progress', (e) => {
    try { _ctx.handleMergeProgressEvent(JSON.parse(e.data)); } catch (_) {}
  });
  _eventSource.addEventListener('merge_queue_state', (e) => {
    try { _ctx.updateMergeQueueState(JSON.parse(e.data)); } catch (_) {}
  });

  _eventSource.addEventListener('disk_warning', (e) => {
    _ctx.showDiskWarning(JSON.parse(e.data));
  });

  _eventSource.addEventListener('player_recovery_triggered', (e) => {
    try {
      const data = JSON.parse(e.data);
      const t = (typeof window.getCurrentTranslations === 'function' ? window.getCurrentTranslations() : null) || {};
      const tpl = t.toast_player_recovery_triggered || 'YouTube player hatası algılandı — "{title}" çerezli TV Player moduyla otomatik kurtarılıyor.';
      const msg = tpl.replace('{title}', data?.title || 'Video');
      _ctx.showToast(msg, 'warning', data?.thumbnail);
    } catch (_) {}
  });

  _eventSource.addEventListener('status_log', (e) => {
    const log = JSON.parse(e.data);
    _ctx.showToast(log.message, log.type, log.thumbnail);

    const localDb = _ctx.getLocalDb();
    if (localDb?.settings?.showNotifications !== false &&
        log.type === 'success' &&
        'Notification' in window &&
        Notification.permission === 'granted' &&
        !log.message.includes('silindi') &&
        !log.message.includes('temizlendi') &&
        !log.message.includes('deleted') &&
        !log.message.includes('cleared')) {
      const isEn = localDb.settings.lang === 'en';
      new Notification(isEn ? 'HaYTool Download Completed' : 'HaYTool İndirme Tamamlandı', {
        body: log.message,
        icon: '/logo.png'
      });
    }
  });

  _eventSource.addEventListener('switch_tab', (e) => {
    try {
      const tabName = JSON.parse(e.data);
      if (window.switchTab) window.switchTab(tabName);
    } catch (err) {
      console.error('Sekme geçiş hatası:', err);
    }
  });

  _eventSource.addEventListener('play_video', (e) => {
    try {
      const data = JSON.parse(e.data || '{}');
      if (data && data.id && typeof window.playVideoEmbedded === 'function') {
        window.playVideoEmbedded(data.id);
      }
    } catch (err) {
      console.error('Video oynatma hatası:', err);
    }
  });

  _eventSource.addEventListener('open_webstream', (e) => {
    try {
      const data = JSON.parse(e.data || '{}');
      if (data && data.url) {
        try {
          if (window.chrome && window.chrome.webview && window.chrome.webview.hostObjects && window.chrome.webview.hostObjects.playerBridge) {
            window.chrome.webview.hostObjects.playerBridge.bringToFront();
          }
        } catch (err) {}

        if (typeof window.switchTab === 'function') window.switchTab('webstream');
        const hint = (data.playerUrl || data.directMediaUrl || data.title || data.poster)
          ? {
              playerUrl: data.playerUrl || '',
              directMediaUrl: data.directMediaUrl || '',
              title: data.title || '',
              poster: data.poster || '',
              referer: data.referer || data.url
            }
          : null;
        setTimeout(() => {
          if (typeof window.playWebStreamUrl === 'function') {
            window.playWebStreamUrl(encodeURIComponent(data.url), hint);
          }
        }, 100);
      }
    } catch (err) {
      console.error('Web stream açma hatası:', err);
    }
  });

  _eventSource.addEventListener('ffmpeg_download', (e) => {
    try {
      _ctx.updateFfmpegInstallUI(JSON.parse(e.data));
    } catch (err) {
      console.error('FFmpeg progress parse error:', err);
    }
  });

  _eventSource.addEventListener('update_status', (e) => {
    try {
      const update = JSON.parse(e.data);
      if (update && update.updateAvailable) {
        _ctx.showUpdateNotification(update);
      }
    } catch (err) {
      console.error('Update status event parse error:', err);
    }
  });

  _eventSource.addEventListener('auto_delete_pending', (e) => {
    try {
      const data = JSON.parse(e.data);
      if (data && Array.isArray(data.videos) && data.videos.length > 0 && typeof window.showAutoDeleteConfirmModal === 'function') {
        window.showAutoDeleteConfirmModal(data.videos);
      }
    } catch (err) {
      console.error('auto_delete_pending parse error:', err);
    }
  });

  _eventSource.addEventListener('terminal_log', (e) => {
    try {
      _ctx.appendLogToConsoleModal(JSON.parse(e.data));
    } catch (err) {}
  });

  _eventSource.addEventListener('terminal_raw', (e) => {
    try {
      const data = JSON.parse(e.data);
      if (typeof window.appendRawLogToConsole === 'function') window.appendRawLogToConsole(data);
    } catch (err) {}
  });
}

/**
 * Aktif indirme ilerlemesini (yüzde, hız, boyut vb.) canlı olarak arayüzde günceller.
 *
 * @param {object} data İlerleme veri nesnesi
 */
export function updateActiveDownloadProgress(data) {
  scheduleProgressUiUpdate(data);
}

function applyActiveDownloadProgressDOM(data) {
  if (!data) return;
  const dom = getProgressDomCache();
  const {
    noActiveDownload,
    activeDownloadDetails,
    activeProgressBar,
    activePercent,
    activeSize,
    activeEta,
    activeSpeed,
    dlFill,
    dlPercent,
    dlSpeed,
    dlEta,
    thumbImg,
    thumbPlc,
    tabQueue,
    queueList
  } = dom;

  if (noActiveDownload && !noActiveDownload.classList.contains('hidden')) {
    noActiveDownload.classList.add('hidden');
  }
  if (activeDownloadDetails && activeDownloadDetails.classList.contains('hidden')) {
    activeDownloadDetails.classList.remove('hidden');
  }

  const isMerging = data.status === 'merging';
  const lang = _ctx.getCurrentLang();
  const t = (_ctx.getTranslations() || {})[lang] || {};

  // Kuyruk sekmesi görünürse üst kartı ve ilgili satırı güncelle; başka sekmedeyken tüm DOM'u tarama!
  const isQueueVisible = !!(tabQueue && tabQueue.classList.contains('active'));
  if (isQueueVisible) {
    if (activeProgressBar && data.progress !== undefined) {
      const nextWidth = `${data.progress}%`;
      if (activeProgressBar.style.width !== nextWidth) activeProgressBar.style.width = nextWidth;
    }
    if (activePercent && data.progress !== undefined) {
      const nextPctText = isMerging
        ? `${(t.status_merging || (lang === 'en' ? 'Merging (FFmpeg)...' : 'Birleştiriliyor (FFmpeg)...')).replace(/\.+$/, '')}: %${data.progress}`
        : `${data.progress}%`;
      if (activePercent.textContent !== nextPctText) activePercent.textContent = nextPctText;
    }
    if (activeSize) {
      const nextSize = data.fileSize || activeSize.textContent || '-- MB';
      if (activeSize.textContent !== nextSize) activeSize.textContent = nextSize;
    }
    if (activeEta) {
      const nextEta = data.eta || '--:--';
      if (activeEta.textContent !== nextEta) activeEta.textContent = nextEta;
    }
    if (activeSpeed) {
      const nextSpeed = data.speed || (isMerging ? 'FFmpeg...' : '0 KB/s');
      if (activeSpeed.textContent !== nextSpeed) activeSpeed.textContent = nextSpeed;
    }

    if (queueList && data.id && data.progress !== undefined) {
      const safeId = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') ? CSS.escape(data.id) : data.id;
      const rowEl = queueList.querySelector(`[data-id="${safeId}"]`);
      if (rowEl) {
        const nextProp = `${data.progress}%`;
        if (rowEl.style.getPropertyValue('--dl-progress') !== nextProp) {
          rowEl.style.setProperty('--dl-progress', nextProp);
        }
        const queueBadge = rowEl.querySelector('.queue-item-status-badge span');
        if (queueBadge) {
          const badgeText = (isMerging || rowEl.classList.contains('queue-item-merging'))
            ? `${t.status_merging_short || (lang === 'en' ? 'Merging' : 'Birleştiriliyor')} %${data.progress}`
            : `%${data.progress}`;
          if (queueBadge.textContent !== badgeText) queueBadge.textContent = badgeText;
        }
      }
    }

    if (thumbImg && thumbPlc && data.id) {
      const thumbUrl = 'https://i.ytimg.com/vi/' + data.id + '/mqdefault.jpg';
      if (thumbImg.style.display === 'none' || !thumbImg.src || thumbImg.src.endsWith('/logo.png')) {
        thumbImg.src = thumbUrl;
        thumbImg.style.display = 'block';
        thumbPlc.style.display = 'none';
      }
    }
  }

  if (dlFill && data.progress !== undefined) {
    const nextDlW = `${data.progress}%`;
    if (dlFill.style.width !== nextDlW) dlFill.style.width = nextDlW;
  }
  if (dlPercent && data.progress !== undefined) {
    const nextDlP = `${data.progress}%`;
    if (dlPercent.textContent !== nextDlP) dlPercent.textContent = nextDlP;
  }
  if (dlSpeed && data.speed && dlSpeed.textContent !== data.speed) dlSpeed.textContent = data.speed;
  if (dlEta && data.eta && dlEta.textContent !== data.eta) dlEta.textContent = data.eta;
}
