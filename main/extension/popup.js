// Multimedia HaYTooL Chromium Extension Popup Script
let BACKEND_PORT = 4141;
let BACKEND_URL = 'http://127.0.0.1:4141';
const CURRENT_EXT_VERSION = (chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest().version) || '12.5.7';

async function loadSettings() {
  try {
    if (chrome.storage && chrome.storage.sync) {
      const data = await chrome.storage.sync.get(['haytoolPort', 'haytoolLang']);
      if (data && data.haytoolPort) {
        BACKEND_PORT = parseInt(data.haytoolPort, 10) || 4141;
        BACKEND_URL = `http://127.0.0.1:${BACKEND_PORT}`;
      }
    }
    if (chrome.storage && chrome.storage.local) {
      const localData = await chrome.storage.local.get(['lastDownloadFormat', 'lastAudioBitrate']);
      if (localData && localData.lastDownloadFormat) {
        const fmtSelect = document.getElementById('sel-format');
        const vRow = document.getElementById('row-video-quality');
        const aRow = document.getElementById('row-audio-quality');
        if (fmtSelect) {
          fmtSelect.value = localData.lastDownloadFormat;
          if (localData.lastDownloadFormat === 'audio') {
            if (vRow) vRow.classList.add('hidden');
            if (aRow) aRow.classList.remove('hidden');
          }
        }
      }
      if (localData && localData.lastAudioBitrate) {
        const aSelect = document.getElementById('sel-audio-quality');
        if (aSelect) aSelect.value = localData.lastAudioBitrate;
      }
    }
  } catch (e) {}
  return {};
}

function getMessage(key, fallback) {
  return (chrome.i18n && chrome.i18n.getMessage(key)) || fallback;
}

const statusDot = document.getElementById('status-dot');
const statusText = document.getElementById('status-text');
const detectTypeLabel = document.getElementById('detect-type-label');
const targetTitleEl = document.getElementById('target-title');
const targetUrlEl = document.getElementById('target-url');
const btnAction = document.getElementById('btn-action');
const btnActionText = document.getElementById('btn-action-text');
const btnWebstream = document.getElementById('btn-webstream');
const feedbackBox = document.getElementById('feedback-box');
const versionWarningBox = document.getElementById('version-warning-box');
const btnOpenInstallGuide = document.getElementById('btn-open-install-guide');
const extVersionBadge = document.getElementById('ext-version-badge');
if (extVersionBadge) {
  extVersionBadge.textContent = `v${CURRENT_EXT_VERSION}`;
}

// Kaplumbağa Hız Modu (Turtle Speed)
const cbTurtleMode = document.getElementById('cb-turtle-mode');
const turtleStatusText = document.getElementById('turtle-status-text');
const turtleToolbar = document.getElementById('turtle-toolbar');
const inpAltSpeed = document.getElementById('inp-alt-speed');

let isTogglingTurtle = false;

async function updateTurtleModeState(preloadedSettings) {
  if (!cbTurtleMode || !turtleStatusText) return;
  try {
    let settings = preloadedSettings;
    if (!settings) {
      try {
        const res = await fetch(`${BACKEND_URL}/api/settings`, { method: 'GET' });
        if (res.ok) {
          const json = await res.json();
          settings = json.settings || json;
        }
      } catch {}

      if (!settings) {
        try {
          const resDb = await fetch(`${BACKEND_URL}/api/db`, { method: 'GET' });
          if (resDb.ok) {
            const jsonDb = await resDb.json();
            settings = jsonDb.settings;
          }
        } catch {}
      }
    }

    if (settings) {
      const isActive = !!settings.useAlternativeSpeed;
      const limit = settings.alternativeSpeedLimit || 500;
      cbTurtleMode.checked = isActive;
      cbTurtleMode.disabled = false;
      if (inpAltSpeed && document.activeElement !== inpAltSpeed) {
        inpAltSpeed.value = limit;
      }
      turtleStatusText.textContent = isActive ? '(Açık)' : '(Kapalı)';
      turtleStatusText.style.color = isActive ? 'var(--warning)' : 'var(--muted)';
      return;
    }
  } catch (e) {}
  turtleStatusText.textContent = '(Belirlenemedi)';
}

async function handleTurtleToggle() {
  if (isTogglingTurtle) return;
  isTogglingTurtle = true;
  try {
    if (turtleStatusText) turtleStatusText.textContent = '(Güncelleniyor...)';
    const res = await fetch(`${BACKEND_URL}/api/settings/toggle-alt-speed`, { method: 'POST' });
    if (res.ok) {
      const data = await res.json();
      await updateTurtleModeState(data.settings);
    } else {
      await updateTurtleModeState();
    }
  } catch (e) {
    if (turtleStatusText) turtleStatusText.textContent = '(Hata)';
  } finally {
    isTogglingTurtle = false;
  }
}

if (cbTurtleMode) {
  cbTurtleMode.addEventListener('change', handleTurtleToggle);
}

if (inpAltSpeed) {
  inpAltSpeed.addEventListener('click', (e) => e.stopPropagation());
  inpAltSpeed.addEventListener('change', async (e) => {
    e.stopPropagation();
    const val = parseInt(inpAltSpeed.value, 10);
    if (!val || val < 10) return;
    try {
      const res = await fetch(`${BACKEND_URL}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alternativeSpeedLimit: val })
      });
      if (res.ok) {
        const data = await res.json();
        await updateTurtleModeState(data.settings);
      }
    } catch (err) {
      console.error('Speed update error:', err);
    }
  });
  inpAltSpeed.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      inpAltSpeed.blur();
    }
  });
}

if (turtleToolbar) {
  turtleToolbar.addEventListener('click', (e) => {
    if (e.target.closest('#inp-alt-speed') || e.target.closest('.switch')) {
      return;
    }
    cbTurtleMode.checked = !cbTurtleMode.checked;
    handleTurtleToggle();
  });
}

// Seçenek Panelleri
const videoOptionsPanel = document.getElementById('video-options-panel');
const selFormat = document.getElementById('sel-format');
const rowVideoQuality = document.getElementById('row-video-quality');
const selQuality = document.getElementById('sel-quality');
const rowAudioQuality = document.getElementById('row-audio-quality');
const selAudioQuality = document.getElementById('sel-audio-quality');

const channelOptionsPanel = document.getElementById('channel-options-panel');
const cbChannelAutoDl = document.getElementById('cb-channel-autodl');
const cbChannelShorts = document.getElementById('cb-channel-shorts');
const inpShortsLimit = document.getElementById('inp-shorts-limit');
const cbChannelFakap = document.getElementById('cb-channel-fakap');
const videoFollowChannelRow = document.getElementById('video-follow-channel-row');
const btnFollowVideoChannel = document.getElementById('btn-follow-video-channel');
const btnFollowVideoChannelText = document.getElementById('btn-follow-video-channel-text');
const btnToggleVideoChannelOpts = document.getElementById('btn-toggle-video-channel-opts');

let currentDetected = null; // { type: 'video' | 'channel' | 'none', url: string, platform: string, videoId?: string }

// Format Değişimi Dinleyicisi (MP4 vs MP3)
selFormat.addEventListener('change', () => {
  if (selFormat.value === 'audio') {
    rowVideoQuality.classList.add('hidden');
    rowAudioQuality.classList.remove('hidden');
  } else {
    rowVideoQuality.classList.remove('hidden');
    rowAudioQuality.classList.add('hidden');
  }
  try {
    if (chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ lastDownloadFormat: selFormat.value });
    }
  } catch (e) {}
});

selAudioQuality.addEventListener('change', () => {
  try {
    if (chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ lastAudioBitrate: selAudioQuality.value });
    }
  } catch (e) {}
});

// Sürüm kontrolü (yalnızca popup açıldığında tek seferlik kontrol)
async function checkBackendAndVersion() {
  try {
    const res = await fetch(`${BACKEND_URL}/api/version`, { method: 'GET' });
    if (res.ok) {
      const data = await res.json();
      statusDot.className = 'status-dot online';
      statusText.textContent = getMessage('statusConnected', `Uygulamaya Bağlı (${BACKEND_PORT})`);

      const serverVer = data.version || CURRENT_EXT_VERSION;
      if (serverVer !== CURRENT_EXT_VERSION) {
        versionWarningBox.classList.remove('hidden');
        versionWarningBox.querySelector('span').textContent = `Yeni sürüm mevcut: v${serverVer} (Sizdeki: v${CURRENT_EXT_VERSION})`;
      }
      return true;
    }
  } catch (e) {}
  statusDot.className = 'status-dot offline';
  statusText.textContent = getMessage('statusDisconnected', 'Uygulama Kapalı');
  return false;
}

// Aktif Sekmeyi Analiz Et (YouTube, TikTok, X, Instagram, Facebook)
function analyzeUrl(url) {
  if (!url) return { type: 'none', platform: 'other' };

  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();

    // 1. YouTube
    if (host.includes('youtube.com') || host.includes('youtu.be')) {
      if (host.includes('youtu.be')) {
        const vid = u.pathname.slice(1).split(/[?#&]/)[0];
        if (vid && vid.length >= 11) return { type: 'video', url, platform: 'YouTube', videoId: vid.slice(0, 11) };
      }
      if (u.pathname === '/watch' && u.searchParams.has('v')) {
        return { type: 'video', url, platform: 'YouTube', videoId: u.searchParams.get('v') };
      }
      if (u.pathname.startsWith('/shorts/')) {
        const vid = u.pathname.split('/shorts/')[1]?.split(/[?#&]/)[0];
        if (vid) return { type: 'video', url, platform: 'YouTube', videoId: vid };
      }
      if (
        u.pathname.startsWith('/@') || 
        u.pathname.startsWith('/channel/') || 
        u.pathname.startsWith('/c/') || 
        u.pathname.startsWith('/user/')
      ) {
        return { type: 'channel', url, platform: 'YouTube' };
      }
    }

    // 2. TikTok
    if (host.includes('tiktok.com')) {
      if (u.pathname.includes('/video/') || u.pathname.includes('/v/')) {
        return { type: 'video', url, platform: 'TikTok' };
      }
    }

    // 3. Twitter / X
    if (host.includes('twitter.com') || host.includes('x.com')) {
      if (u.pathname.includes('/status/')) {
        return { type: 'video', url, platform: 'X' };
      }
    }

    // 4. Instagram
    if (host.includes('instagram.com')) {
      if (
        u.pathname.includes('/reel/') || 
        u.pathname.includes('/reels/') || 
        u.pathname.includes('/p/') || 
        u.pathname.includes('/tv/')
      ) {
        return { type: 'video', url, platform: 'Instagram' };
      }
    }

    // 5. Facebook (Watch, Reels, Videos, Share v/r, fb.watch, story/permalink)
    if (host.includes('fb.watch')) {
      if (u.pathname && u.pathname.replace(/\//g, '').length > 0) {
        return { type: 'video', url, platform: 'Facebook' };
      }
    }
    if (host.includes('facebook.com') || host === 'fb.com' || host.endsWith('.fb.com')) {
      const p = u.pathname.toLowerCase();
      const hasVideoQuery = u.searchParams.has('v') || u.searchParams.has('story_fbid');
      const isWatchWithId = (p === '/watch' || p === '/watch/' || p.startsWith('/watch/live')) && u.searchParams.has('v');
      const isWatchSubPath = /^\/watch\/[^/?#]+/.test(p) && !p.startsWith('/watch/live');
      if (
        isWatchWithId ||
        isWatchSubPath ||
        p.includes('/reel/') ||
        p.includes('/reels/') ||
        p.includes('/videos/') ||
        p.includes('/video/') ||
        p.includes('/share/v/') ||
        p.includes('/share/r/') ||
        p.includes('/posts/') ||
        ((p === '/story.php' || p === '/permalink.php' || p === '/video.php' || p === '/photo.php') && hasVideoQuery)
      ) {
        return { type: 'video', url, platform: 'Facebook' };
      }
    }

    return { type: 'none', platform: 'other', url };
  } catch (e) {
    return { type: 'none', platform: 'other', url };
  }
}

// Facebook ana akışında (feed / watch / grup) adres çubuğu değişmeden oynatılan aktif videonun kalıcı bağlantısını bulur
async function resolveActiveFacebookVideoFromTab(tabId) {
  try {
    if (!chrome.scripting || !tabId) return null;
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const isFbVideoHref = (href) => {
          if (!href) return false;
          return /(\/reel\/|\/reels\/|\/videos\/|\/watch\/?\?v=|\/share\/[vr]\/|video\.php\?v=|story_fbid=|\/posts\/)/i.test(href);
        };
        const toAbs = (href) => {
          try {
            const u = new URL(href, location.origin);
            if (u.hostname.endsWith('facebook.com') || u.hostname.endsWith('fb.watch')) {
              u.searchParams.delete('__cft__[0]');
              u.searchParams.delete('__tn__');
              return u.href;
            }
          } catch (_) {}
          return '';
        };

        const videos = Array.from(document.querySelectorAll('video'));
        const scored = [];
        for (const v of videos) {
          const r = v.getBoundingClientRect();
          const visW = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(r.left, 0));
          const visH = Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0));
          const visArea = visW * visH;
          const isPlaying = !v.paused && !v.ended && v.readyState > 1;
          if (!isPlaying && visArea < 120 * 120) continue;
          scored.push({ el: v, score: (isPlaying ? 10000000 : 0) + visArea });
        }
        scored.sort((a, b) => b.score - a.score);

        for (const cand of scored) {
          let node = cand.el;
          for (let depth = 0; depth < 15 && node && node !== document.body; depth++) {
            const links = node.querySelectorAll ? node.querySelectorAll('a[href]') : [];
            for (const a of links) {
              const raw = a.getAttribute('href') || a.href || '';
              if (isFbVideoHref(raw)) {
                const abs = toAbs(raw);
                if (abs) return { url: abs };
              }
            }
            node = node.parentElement;
          }
        }
        return null;
      }
    });
    return results && results[0] && results[0].result ? results[0].result : null;
  } catch (_) {
    return null;
  }
}

// Arayüzü Başlat
async function init() {
  await loadSettings();
  const isServerOnline = await checkBackendAndVersion();
  if (isServerOnline) {
    await updateTurtleModeState();
  } else {
    if (cbTurtleMode) cbTurtleMode.disabled = true;
    if (turtleStatusText) turtleStatusText.textContent = '(Bağlantı Yok)';
  }

  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tabs || !tabs[0]) return;
    const tab = tabs[0];
    let detected = analyzeUrl(tab.url);
    detected.url = tab.url;

    // Facebook ana akışında veya grup sayfasında aktif oynatılan video varsa kalıcı linkini DOM'dan yakala
    if (detected.type === 'none' && tab.id && tab.url && /facebook\.com/i.test(tab.url)) {
      const fbFound = await resolveActiveFacebookVideoFromTab(tab.id);
      if (fbFound && fbFound.url) {
        detected = { type: 'video', url: fbFound.url, platform: 'Facebook' };
      }
    }
    currentDetected = detected;

    targetTitleEl.textContent = tab.title || detected.platform;
    targetUrlEl.textContent = detected.url || tab.url;

    videoOptionsPanel.classList.add('hidden');
    channelOptionsPanel.classList.add('hidden');
    if (videoFollowChannelRow) videoFollowChannelRow.classList.add('hidden');

    if (btnWebstream) btnWebstream.classList.add('hidden');

    if (detected.type === 'video') {
      detectTypeLabel.textContent = `${detected.platform} Videosu Algılandı`;
      btnActionText.textContent = getMessage('btnDownloadVideo', 'Videoyu İndir');
      btnAction.disabled = !isServerOnline;
      btnAction.className = 'btn btn-primary';
      btnAction.style.background = '';
      btnAction.style.color = '';
      videoOptionsPanel.classList.remove('hidden');
      if (btnWebstream) btnWebstream.classList.remove('hidden');
      if (detected.platform === 'YouTube' && videoFollowChannelRow) {
        videoFollowChannelRow.classList.remove('hidden');
        if (btnFollowVideoChannel) btnFollowVideoChannel.disabled = !isServerOnline;
        if (btnFollowVideoChannelText) {
          btnFollowVideoChannelText.textContent = getMessage('btnFollowVideoChannel', 'Bu Kanalı Takibe Al');
        }
      }
    } else if (detected.type === 'channel') {
      detectTypeLabel.textContent = `${detected.platform} Kanalı Algılandı`;
      btnActionText.textContent = getMessage('btnAddChannel', 'Ayarlarla Takibe Al');
      btnAction.disabled = !isServerOnline;
      btnAction.className = 'btn btn-primary';
      btnAction.style.background = '';
      btnAction.style.color = '';
      channelOptionsPanel.classList.remove('hidden');
    } else {
      // Dizi / Web video izleme siteleri (Dizipal, genel web siteleri)
      detectTypeLabel.textContent = 'Web Sayfası / Video Akışı';
      btnActionText.textContent = '📺 Web İzle\'de Aç (HaYTooL)';
      btnAction.disabled = !isServerOnline;
      btnAction.className = 'btn btn-primary';
      btnAction.style.background = 'linear-gradient(135deg, #ef4444, #dc2626)';
      btnAction.style.color = '#ffffff';
    }
  } catch (e) {
    console.error('Tab query error:', e);
  }
}

// Eylem Butonu
btnAction.addEventListener('click', async () => {
  if (!currentDetected) return;

  feedbackBox.className = 'feedback';
  feedbackBox.style.display = 'none';

  if (currentDetected.type === 'video') {
    btnAction.disabled = true;
    btnActionText.textContent = 'İşleniyor...';

    const isAudio = selFormat.value === 'audio';
    let reqFormat = 'video-best';
    let reqBitrate = undefined;

    if (isAudio) {
      reqFormat = 'audio-mp3';
      reqBitrate = selAudioQuality.value || '320';
    } else {
      const q = selQuality.value;
      if (q === 'default') {
        reqFormat = undefined;
      } else if (q === 'best' || q === '2160') {
        reqFormat = 'video-best';
      } else if (q === '1440') {
        reqFormat = 'video-1440p';
      } else if (q === '1080') {
        reqFormat = 'video-1080p';
      } else if (q === '720') {
        reqFormat = 'video-720p';
      } else if (q === '480') {
        reqFormat = 'video-480p';
      }
    }

    try {
      const res = await fetch(`${BACKEND_URL}/api/downloader/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: currentDetected.url,
          format: reqFormat,
          bitrate: reqBitrate
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showFeedback(getMessage('msgSuccessDownload', 'İndirme kuyruğuna eklendi!'), 'success');
      } else {
        showFeedback(data.error || getMessage('msgError', 'Hata oluştu.'), 'error');
      }
    } catch (err) {
      showFeedback(getMessage('msgError', 'Bağlantı kurulamadı.'), 'error');
    } finally {
      btnAction.disabled = false;
      btnActionText.textContent = getMessage('btnDownloadVideo', 'Videoyu İndir');
    }

  } else if (currentDetected.type === 'channel') {
    btnAction.disabled = true;
    btnActionText.textContent = 'Ekleniyor...';

    const autoDownload = cbChannelAutoDl.checked;
    const downloadShorts = cbChannelShorts.checked;
    const shortsDurationLimit = parseInt(inpShortsLimit.value, 10) || 180;
    const isFakap = cbChannelFakap.checked;

    try {
      const res = await fetch(`${BACKEND_URL}/api/channels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          input: currentDetected.url,
          autoDownload,
          downloadShorts,
          shortsDurationLimit,
          isFakap
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showFeedback(getMessage('msgSuccessChannel', 'Kanal özel ayarlarıyla takibe alındı!'), 'success');
      } else {
        showFeedback(data.error || getMessage('msgError', 'Kanal eklenemedi.'), 'error');
      }
    } catch (err) {
      showFeedback(getMessage('msgError', 'Bağlantı kurulamadı.'), 'error');
    } finally {
      btnAction.disabled = false;
      btnActionText.textContent = getMessage('btnAddChannel', 'Ayarlarla Takibe Al');
    }

  } else {
    // Web sitesi / Dizi izleme sayfası: Doğrudan HaYTooL Web İzle'ye gönder
    const targetUrl = (currentDetected && currentDetected.url) || (targetUrlEl && targetUrlEl.textContent);
    if (targetUrl && targetUrl.startsWith('http')) {
      await sendToWebStream(targetUrl);
    } else {
      showFeedback('Geçerli bir sayfa bağlantısı bulunamadı.', 'error');
    }
  }
});

async function inspectActiveTabPlayerSource() {
  try {
    if (!chrome.scripting || !chrome.tabs) return null;
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id || !tab.url || !tab.url.startsWith('http')) return null;

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const ignoreRe = /(google|doubleclick|googlesyndication|disqus|recaptcha|hcaptcha|turnstile|challenges\.cloudflare|analytics|googletagmanager|ads\.|adservice|banner|chat)/i;
        const pageTitle = (document.querySelector('meta[property="og:title"]')?.content || document.title || '').trim();
        const poster = (document.querySelector('meta[property="og:image"]')?.content || '').trim();

        const directMedia = [];
        document.querySelectorAll('video, video source').forEach((el) => {
          const src = (el.currentSrc || el.src || el.getAttribute('src') || '').trim();
          if (src && /^https?:\/\//i.test(src) && !src.startsWith('blob:') && !ignoreRe.test(src)) {
            directMedia.push(src);
          }
        });

        const iframeCandidates = [];
        document.querySelectorAll('iframe').forEach((ifr) => {
          const rawSrc = (ifr.src || ifr.getAttribute('data-src') || ifr.getAttribute('data-lazy-src') || '').trim();
          if (!rawSrc || !/^https?:\/\//i.test(rawSrc) || ignoreRe.test(rawSrc)) return;
          const rect = ifr.getBoundingClientRect();
          const area = Math.max(0, rect.width) * Math.max(0, rect.height);
          const isPlayerHint = /(player|embed|video|stream|rplayer|closeload|rapid|vidmoly|moly|ok\.ru|vk\.com|sibnet|uqload|filemoon|dood|mixdrop|streamtape|vidoza|hdfilm|film)/i.test(rawSrc);
          if (area >= 200 * 120 || isPlayerHint) {
            iframeCandidates.push({ url: rawSrc, score: area + (isPlayerHint ? 500000 : 0) });
          }
        });
        iframeCandidates.sort((a, b) => b.score - a.score);

        return {
          title: pageTitle,
          poster,
          directMediaUrl: directMedia[0] || '',
          playerUrl: iframeCandidates[0]?.url || ''
        };
      }
    });

    return results && results[0] && results[0].result ? results[0].result : null;
  } catch (_) {
    return null;
  }
}

async function sendToWebStream(url) {
  if (!url) return;
  showFeedback('Masaüstü uygulamasına aktarılıyor...', 'warning');
  try {
    // Kullanıcının kendi tarayıcısında açıp doğruladığı aktif sekmeden hazır oynatıcı kaynağını oku
    const activeTabMeta = await inspectActiveTabPlayerSource();
    const payload = {
      url,
      ...(activeTabMeta?.playerUrl ? { playerUrl: activeTabMeta.playerUrl } : {}),
      ...(activeTabMeta?.directMediaUrl ? { directMediaUrl: activeTabMeta.directMediaUrl } : {}),
      ...(activeTabMeta?.title ? { title: activeTabMeta.title } : {}),
      ...(activeTabMeta?.poster ? { poster: activeTabMeta.poster } : {}),
      referer: url
    };

    const res = await fetch(`${BACKEND_URL}/api/tools/open-web-stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      showFeedback('HaYTooL uygulamasında açıldı!', 'success');
      setTimeout(() => {
        window.close();
      }, 500);
    } else {
      showFeedback(data.error || 'Uygulamaya iletilemedi.', 'error');
    }
  } catch (err) {
    showFeedback('HaYTooL uygulaması kapalı! Lütfen uygulamayı başlatın.', 'error');
  }
}

if (btnWebstream) {
  btnWebstream.addEventListener('click', async () => {
    const targetUrl = (currentDetected && currentDetected.url) || (targetUrlEl && targetUrlEl.textContent);
    if (targetUrl && targetUrl.startsWith('http')) {
      await sendToWebStream(targetUrl);
    }
  });
}

if (btnToggleVideoChannelOpts) {
  btnToggleVideoChannelOpts.addEventListener('click', () => {
    if (!channelOptionsPanel) return;
    channelOptionsPanel.classList.toggle('hidden');
  });
}

if (btnFollowVideoChannel) {
  btnFollowVideoChannel.addEventListener('click', async () => {
    if (!currentDetected || !currentDetected.url) return;
    feedbackBox.className = 'feedback';
    feedbackBox.style.display = 'none';

    btnFollowVideoChannel.disabled = true;
    if (btnFollowVideoChannelText) {
      btnFollowVideoChannelText.textContent = 'Kanal Ekleniyor...';
    }

    const autoDownload = cbChannelAutoDl ? cbChannelAutoDl.checked : true;
    const downloadShorts = cbChannelShorts ? cbChannelShorts.checked : false;
    const shortsDurationLimit = (inpShortsLimit && parseInt(inpShortsLimit.value, 10)) || 180;
    const isFakap = cbChannelFakap ? cbChannelFakap.checked : false;

    try {
      const res = await fetch(`${BACKEND_URL}/api/channels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          input: currentDetected.url,
          autoDownload,
          downloadShorts,
          shortsDurationLimit,
          isFakap
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        const chName = data.channel?.name ? ` (${data.channel.name})` : '';
        showFeedback(`${getMessage('msgSuccessChannel', 'Kanal takibe alındı!')}${chName}`, 'success');
      } else {
        showFeedback(data.error || getMessage('msgError', 'Kanal eklenemedi.'), 'error');
      }
    } catch (err) {
      showFeedback(getMessage('msgError', 'Bağlantı kurulamadı.'), 'error');
    } finally {
      btnFollowVideoChannel.disabled = false;
      if (btnFollowVideoChannelText) {
        btnFollowVideoChannelText.textContent = getMessage('btnFollowVideoChannel', 'Bu Kanalı Takibe Al');
      }
    }
  });
}

// Kurulum modalını masaüstü arayüzünde açma köprüsü
if (btnOpenInstallGuide) {
  btnOpenInstallGuide.addEventListener('click', () => {
    chrome.tabs.create({ url: `${BACKEND_URL}#extension-guide` });
  });
}

function showFeedback(text, type) {
  feedbackBox.textContent = text;
  feedbackBox.className = `feedback ${type}`;
  feedbackBox.style.display = 'block';
}

document.addEventListener('DOMContentLoaded', init);
