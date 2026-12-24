// Multimedia HaYTooL Chromium Extension Background Service Worker

// --- PASİF AKTİF SEKME AKIŞ YAKALAYICI (Kullanıcının tarayıcısında oynattığı .m3u8/.mp4 akışları) ---
const requestRefererMap = new Map();
const tabCapturedStreams = new Map();
const MAX_REF_MAP = 400;
const SKIP_CAPTURE_HOSTS_RE = /(youtube\.com|youtu\.be|googlevideo\.com|tiktok\.com|instagram\.com|facebook\.com|fbcdn\.net|twitter\.com|x\.com|twimg\.com|twitch\.tv|google\.com|doubleclick\.net|googlesyndication\.com|cloudflare\.com)/i;
const IGNORE_STREAM_URL_RE = /(\.(ts|m4s|key|vtt|srt|jpg|jpeg|png|webp|gif|svg|woff2?|ttf|css|js|ico)(\?|$)|preview|thumb|sprite|banner|adservice|doubleclick|googlesyndication)/i;

function isKnownNativeSite(urlStr) {
  try {
    const h = new URL(urlStr).hostname.toLowerCase();
    return SKIP_CAPTURE_HOSTS_RE.test(h);
  } catch {
    return false;
  }
}

function saveTabStreamToSession(tabId, entry) {
  tabCapturedStreams.set(tabId, entry);
  try {
    if (chrome.storage && chrome.storage.session) {
      chrome.storage.session.set({ [`stream_tab_${tabId}`]: entry }).catch(() => {});
    }
  } catch {}
}

function clearTabStream(tabId) {
  tabCapturedStreams.delete(tabId);
  try {
    if (chrome.storage && chrome.storage.session) {
      chrome.storage.session.remove(`stream_tab_${tabId}`).catch(() => {});
    }
  } catch {}
}

async function getCapturedStreamForTab(tabId) {
  if (!tabId || tabId < 0) return null;
  const mem = tabCapturedStreams.get(tabId);
  if (mem && (Date.now() - mem.timestamp) < 30 * 60 * 1000) return mem;
  try {
    if (chrome.storage && chrome.storage.session) {
      const key = `stream_tab_${tabId}`;
      const data = await chrome.storage.session.get([key]);
      const stored = data && data[key];
      if (stored && (Date.now() - stored.timestamp) < 30 * 60 * 1000) {
        tabCapturedStreams.set(tabId, stored);
        return stored;
      }
    }
  } catch {}
  return null;
}

if (chrome.webRequest && chrome.webRequest.onBeforeSendHeaders) {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      if (!details || details.tabId < 0 || !details.requestId) return;
      const headers = details.requestHeaders || [];
      const refHeader = headers.find((h) => h && h.name && h.name.toLowerCase() === 'referer');
      if (refHeader && refHeader.value) {
        if (requestRefererMap.size >= MAX_REF_MAP) {
          const firstKey = requestRefererMap.keys().next().value;
          if (firstKey !== undefined) requestRefererMap.delete(firstKey);
        }
        requestRefererMap.set(details.requestId, refHeader.value);
      }
    },
    { urls: ['http://*/*', 'https://*/*'] },
    ['requestHeaders', 'extraHeaders']
  );
}

if (chrome.webRequest && chrome.webRequest.onHeadersReceived) {
  chrome.webRequest.onHeadersReceived.addListener(
    (details) => {
      try {
        if (!details || details.tabId < 0 || details.statusCode < 200 || details.statusCode >= 400) return;
        const reqUrl = details.url || '';
        if (!reqUrl.startsWith('http') || IGNORE_STREAM_URL_RE.test(reqUrl)) return;
        if (reqUrl.startsWith('http://127.0.0.1') || reqUrl.startsWith('http://localhost')) return;
        if (SKIP_CAPTURE_HOSTS_RE.test(reqUrl)) return;

        const headers = details.responseHeaders || [];
        let contentType = '';
        let contentLength = 0;
        for (const h of headers) {
          if (!h || !h.name) continue;
          const n = h.name.toLowerCase();
          if (n === 'content-type') contentType = String(h.value || '').toLowerCase();
          else if (n === 'content-length') contentLength = parseInt(h.value || '0', 10) || 0;
        }

        const lowerUrl = reqUrl.toLowerCase();
        const isM3u8 =
          /\.m3u8(\?|$)/i.test(lowerUrl) ||
          contentType.includes('mpegurl') ||
          contentType.includes('vnd.apple.mpegurl');
        const isMp4 =
          (/\.mp4(\?|$)/i.test(lowerUrl) || contentType.includes('video/mp4')) &&
          (contentLength === 0 || contentLength > 400000);

        if (!isM3u8 && !isMp4) return;

        const isMaster = /(master|index|playlist|manifest)/i.test(lowerUrl) && !/(chunk|seg|frag|720|480|360|1080)/i.test(lowerUrl);
        const score = isM3u8 ? (isMaster ? 1200 : 1000) : 850;
        const existing = tabCapturedStreams.get(details.tabId);
        // Eğer aynı sekmede zaten taze bir master m3u8 varsa alt medya playlisti onu ezmesin (5 sn içinde)
        if (existing && (Date.now() - existing.timestamp) < 5000 && existing.score > score) {
          return;
        }

        const referer = requestRefererMap.get(details.requestId) || details.initiator || details.documentUrl || '';
        saveTabStreamToSession(details.tabId, {
          url: reqUrl,
          referer,
          type: isM3u8 ? 'm3u8' : 'mp4',
          score,
          timestamp: Date.now()
        });
      } catch {}
    },
    { urls: ['http://*/*', 'https://*/*'] },
    ['responseHeaders']
  );
}

if (chrome.tabs) {
  chrome.tabs.onRemoved.addListener((tabId) => clearTabStream(tabId));
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo && changeInfo.url) clearTabStream(tabId);
  });
}

if (chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === 'GET_CAPTURED_STREAM' && msg.tabId) {
      getCapturedStreamForTab(msg.tabId).then((stream) => sendResponse({ stream })).catch(() => sendResponse({ stream: null }));
      return true;
    }
    return false;
  });
}
async function getBackendUrl() {
  let port = 4141;
  try {
    if (chrome.storage && chrome.storage.sync) {
      const data = await chrome.storage.sync.get(['haytoolPort']);
      if (data && data.haytoolPort) {
        port = parseInt(data.haytoolPort, 10) || 4141;
      }
    }
  } catch {}
  return `http://127.0.0.1:${port}`;
}

async function flashActionBadge(text, color) {
  try {
    if (!chrome.action || !chrome.action.setBadgeText) return;
    await chrome.action.setBadgeBackgroundColor({ color });
    await chrome.action.setBadgeText({ text });
    setTimeout(() => {
      chrome.action.setBadgeText({ text: '' }).catch(() => {});
    }, 2000);
  } catch {}
}

function isSpecificFacebookVideoUrl(rawUrl) {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase();
    if (h.includes('fb.watch')) return u.pathname.replace(/\//g, '').length > 0;
    if (!h.includes('facebook.com') && h !== 'fb.com' && !h.endsWith('.fb.com')) return false;
    const p = u.pathname.toLowerCase();
    return (
      ((p === '/watch' || p === '/watch/' || p.startsWith('/watch/live')) && u.searchParams.has('v')) ||
      (/^\/watch\/[^/?#]+/.test(p) && !p.startsWith('/watch/live')) ||
      p.includes('/reel/') ||
      p.includes('/reels/') ||
      p.includes('/videos/') ||
      p.includes('/video/') ||
      p.includes('/share/v/') ||
      p.includes('/share/r/') ||
      p.includes('/posts/') ||
      u.searchParams.has('v') ||
      u.searchParams.has('story_fbid')
    );
  } catch {
    return false;
  }
}

async function resolveFacebookPermalinkFromTab(tabId) {
  try {
    if (!chrome.scripting || !tabId) return '';
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const isFbVideoHref = (href) =>
          Boolean(href) && /(\/reel\/|\/reels\/|\/videos\/|\/watch\/?\?v=|\/share\/[vr]\/|video\.php\?v=|story_fbid=|\/posts\/)/i.test(href);
        const toAbs = (href) => {
          try {
            const u = new URL(href, location.origin);
            if (u.hostname.endsWith('facebook.com') || u.hostname.endsWith('fb.watch')) {
              u.searchParams.delete('__cft__[0]');
              u.searchParams.delete('__tn__');
              return u.href;
            }
          } catch {}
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
          if (!isPlaying && visArea < 100 * 100) continue;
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
                if (abs) return abs;
              }
            }
            node = node.parentElement;
          }
        }
        return '';
      }
    });
    return (results && results[0] && results[0].result) || '';
  } catch {
    return '';
  }
}

async function resolveTargetUrlFromContext(info, tab) {
  let targetUrl = '';
  if (info) {
    if (info.linkUrl && /^https?:\/\//i.test(info.linkUrl)) {
      targetUrl = info.linkUrl;
    } else if (info.srcUrl && /^https?:\/\//i.test(info.srcUrl)) {
      // blob:https://www.facebook.com/... adresleri sunucu tarafından indirilemez; yalnızca gerçek http(s) kaynakları al
      targetUrl = info.srcUrl;
    } else if (info.selectionText && /^https?:\/\//i.test(info.selectionText.trim())) {
      targetUrl = info.selectionText.trim();
    } else if (info.pageUrl && /^https?:\/\//i.test(info.pageUrl)) {
      targetUrl = info.pageUrl;
    }
  }
  if (!targetUrl && tab && tab.url && /^https?:\/\//i.test(tab.url)) {
    targetUrl = tab.url;
  }

  // Facebook ana akışında (blob video üzerinde sağ tıklandığında) aktif videonun gerçek kalıcı linkini yakala
  if (targetUrl && /facebook\.com/i.test(targetUrl) && !isSpecificFacebookVideoUrl(targetUrl) && tab && tab.id) {
    const resolvedFb = await resolveFacebookPermalinkFromTab(tab.id);
    if (resolvedFb) {
      targetUrl = resolvedFb;
    }
  }
  return targetUrl;
}

async function sendUrlToDownloader(url, tab = null) {
  if (!url) return;
  const backendUrl = await getBackendUrl();
  try {
    let body = { url, format: 'video-best' };
    if (tab && tab.id && !isKnownNativeSite(url)) {
      const captured = await getCapturedStreamForTab(tab.id);
      if (captured && captured.url) {
        body = {
          url: captured.url,
          webUrl: url,
          referer: captured.referer || url,
          title: (tab.title || '').trim() || undefined,
          platform: 'webstream',
          format: 'video-best'
        };
      }
    }
    const res = await fetch(`${backendUrl}/api/downloader/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (res.ok) {
      await flashActionBadge('✓', '#16a34a');
    } else {
      await flashActionBadge('!', '#dc2626');
    }
  } catch (err) {
    console.error('[HaYTooL Extension] İndirme gönderim hatası:', err);
    await flashActionBadge('!', '#dc2626');
  }
}

async function inspectTabPlayerSource(tabId, fallbackUrl) {
  try {
    if (!chrome.scripting || !tabId) return null;
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        const ignoreRe = /(google|doubleclick|googlesyndication|disqus|recaptcha|hcaptcha|turnstile|challenges\.cloudflare|analytics|googletagmanager|ads\.|adservice|banner|chat|facebook\.net|clarity\.ms)/i;
        const playerHostRe = /(player|embed|video|stream|rplayer|closeload|rapid|vidmoly|moly|videopark|playerx|ok\.ru|vk\.com|sibnet|uqload|filemoon|dood|mixdrop|streamtape|vidoza|hdfilm|film|cdnimg|cdnimage)/i;
        const isTop = window === window.top;
        const frameUrl = window.location.href || '';
        const pageTitle = isTop ? (document.querySelector('meta[property="og:title"]')?.content || document.title || '').trim() : '';
        const poster = isTop ? (document.querySelector('meta[property="og:image"]')?.content || '').trim() : '';

        const toAbs = (raw) => {
          try {
            if (!raw) return '';
            const trimmed = String(raw).trim();
            if (!trimmed || trimmed.startsWith('blob:') || trimmed.startsWith('data:') || trimmed.startsWith('javascript:')) return '';
            const u = new URL(trimmed, frameUrl);
            return /^https?:$/i.test(u.protocol) ? u.href : '';
          } catch {
            return '';
          }
        };

        const mediaCandidates = [];
        const addMedia = (rawUrl, baseScore) => {
          const abs = toAbs(rawUrl);
          if (!abs || ignoreRe.test(abs)) return;
          if (/\.(ts|m4s|vtt|srt|jpg|jpeg|png|webp|gif|svg|woff2?|ttf|css|js|ico)(\?|$)/i.test(abs)) return;
          mediaCandidates.push({ url: abs, referer: frameUrl, score: baseScore });
        };

        try {
          const perfEntries = performance.getEntriesByType('resource') || [];
          perfEntries.forEach((entry, idx) => {
            const name = entry && entry.name ? String(entry.name) : '';
            if (!name || !/^https?:\/\//i.test(name) || ignoreRe.test(name)) return;
            const lower = name.toLowerCase();
            if (/\.m3u8(\?|$)/i.test(lower)) {
              const isMaster = /(master|index|playlist|manifest)/i.test(lower) && !/(chunk|seg|frag)/i.test(lower);
              addMedia(name, (isMaster ? 1200 : 1000) + Math.min(idx, 150) * 0.1);
            } else if (/\.mp4(\?|$)/i.test(lower) && !/(preview|thumb|sprite|banner|ad)/i.test(lower)) {
              addMedia(name, 850 + Math.min(idx, 150) * 0.1);
            } else if (
              (entry.initiatorType === 'xmlhttprequest' || entry.initiatorType === 'fetch') &&
              (/(\/m[0-9a-z]\/|\/hls\/|\/manifest|cdnimg|cdnimage|workers\.dev\/.*\?)/i.test(lower)) &&
              !/\.(ts|m4s|key|png|jpg|webp|gif|css|js|json|woff|vtt|srt)(\?|$)/i.test(lower)
            ) {
              addMedia(name, 900 + Math.min(idx, 150) * 0.1);
            }
          });
        } catch {}

        document.querySelectorAll('video, video source').forEach((el) => {
          const src = (el.currentSrc || el.src || el.getAttribute('src') || '').trim();
          if (src) addMedia(src, /\.m3u8(\?|$)/i.test(src) ? 1150 : 950);
        });

        const iframeCandidates = [];
        document.querySelectorAll('iframe').forEach((ifr) => {
          const rawSrc = (ifr.src || ifr.getAttribute('data-src') || ifr.getAttribute('data-lazy-src') || '').trim();
          const abs = toAbs(rawSrc);
          if (!abs || ignoreRe.test(abs)) return;
          const rect = ifr.getBoundingClientRect();
          const area = Math.max(0, rect.width) * Math.max(0, rect.height);
          const isPlayerHint = playerHostRe.test(abs);
          const sameOrigin = (() => {
            try { return new URL(abs).origin === window.location.origin; } catch { return false; }
          })();
          if (area >= 200 * 120 || isPlayerHint) {
            iframeCandidates.push({
              url: abs,
              referer: frameUrl,
              score: area + (isPlayerHint ? 500000 : 0) + (sameOrigin ? 0 : 250000)
            });
          }
        });

        if (!isTop && frameUrl && /^https?:\/\//i.test(frameUrl) && !ignoreRe.test(frameUrl)) {
          const hasVideoEl = document.querySelector('video') !== null;
          if (hasVideoEl || playerHostRe.test(frameUrl)) {
            iframeCandidates.push({
              url: frameUrl,
              referer: document.referrer || frameUrl,
              score: (hasVideoEl ? 900000 : 400000)
            });
          }
        }

        return { isTop, frameUrl, title: pageTitle, poster, mediaCandidates, iframeCandidates };
      }
    });

    if (!Array.isArray(results) || results.length === 0) return null;

    let title = '';
    let poster = '';
    const allMedia = [];
    const allIframes = [];

    for (const r of results) {
      const val = r && r.result;
      if (!val) continue;
      if (val.isTop) {
        if (val.title) title = val.title;
        if (val.poster) poster = val.poster;
      }
      if (Array.isArray(val.mediaCandidates)) allMedia.push(...val.mediaCandidates);
      if (Array.isArray(val.iframeCandidates)) allIframes.push(...val.iframeCandidates);
    }

    allMedia.sort((a, b) => b.score - a.score);
    allIframes.sort((a, b) => b.score - a.score);

    const bestMedia = allMedia[0] || null;
    const bestIframe = allIframes[0] || null;

    return {
      title,
      poster,
      directMediaUrl: bestMedia ? bestMedia.url : '',
      playerUrl: bestIframe ? bestIframe.url : '',
      referer: (bestMedia && bestMedia.referer) || (bestIframe && bestIframe.referer) || fallbackUrl || ''
    };
  } catch {
    return null;
  }
}

async function sendUrlToWebStream(url, tabId = null) {
  const backendUrl = await getBackendUrl();
  try {
    const captured = (url && tabId) ? await getCapturedStreamForTab(tabId) : null;
    const activeTabMeta = (url && tabId) ? await inspectTabPlayerSource(tabId, url) : null;
    const directMediaUrl = (captured && captured.url) || (activeTabMeta && activeTabMeta.directMediaUrl) || '';
    const referer = (captured && captured.referer) || (activeTabMeta && activeTabMeta.referer) || url || '';
    const payload = {
      url: url || '',
      ...(activeTabMeta?.playerUrl ? { playerUrl: activeTabMeta.playerUrl } : {}),
      ...(directMediaUrl ? { directMediaUrl } : {}),
      ...(activeTabMeta?.title ? { title: activeTabMeta.title } : {}),
      ...(activeTabMeta?.poster ? { poster: activeTabMeta.poster } : {}),
      ...(referer ? { referer } : {})
    };
    const res = await fetch(`${backendUrl}/api/tools/open-web-stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (res.ok) {
      await flashActionBadge('✓', '#16a34a');
    } else {
      await flashActionBadge('!', '#dc2626');
    }
  } catch (err) {
    console.error('[HaYTooL Extension] Gönderim hatası:', err);
    await flashActionBadge('!', '#dc2626');
  }
}

function setupContextMenus() {
  chrome.contextMenus.removeAll(() => {
    // 1. Sayfa, Video veya Linki Doğrudan HaYTooL İndirme Kuyruğuna Ekle (YouTube, Facebook, Instagram, TikTok, X vb.)
    chrome.contextMenus.create({
      id: 'haytool-download-video',
      title: '⬇️ HaYTooL ile Videoyu İndir',
      contexts: ['page', 'link', 'video', 'selection']
    });

    // 2. Sayfa veya Linki Doğrudan HaYTooL Web İzle'ye Gönder
    chrome.contextMenus.create({
      id: 'haytool-send-webstream',
      title: '📺 HaYTooL Web İzle\'ye Gönder',
      contexts: ['page', 'link', 'video', 'selection']
    });

    // 3. Aktif Sekmedeki Videoyu İndir (Eklenti simgesi sağ tık / Action)
    chrome.contextMenus.create({
      id: 'haytool-action-download-tab',
      title: '⬇️ Aktif Sekmedeki Videoyu İndir',
      contexts: ['action']
    });

    // 4. YouTube Ana Sayfası (Eklenti simgesi sağ tık)
    chrome.contextMenus.create({
      id: 'haytool-open-youtube',
      title: '▶️ YouTube Ana Sayfasını Aç',
      contexts: ['action']
    });

    // 5. HaYTooL Web İzle Sekmesini Aç (Eklenti simgesi sağ tık)
    chrome.contextMenus.create({
      id: 'haytool-open-webstream-tab',
      title: '📺 Web İzle Sekmesini Aç',
      contexts: ['action']
    });

    // 6. HaYTooL Resmi Web Sitesi
    chrome.contextMenus.create({
      id: 'haytool-open-website',
      title: '🌐 HaYTooL Resmi Web Sitesini Aç',
      contexts: ['action']
    });

    // 7. Eklenti Ayarları
    chrome.contextMenus.create({
      id: 'haytool-open-settings',
      title: '⚙️ Eklenti Ayarları (Port & Dil)',
      contexts: ['action']
    });
  });
}

chrome.runtime.onInstalled.addListener(() => {
  setupContextMenus();
});

chrome.runtime.onStartup.addListener(() => {
  setupContextMenus();
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'haytool-download-video') {
    const targetUrl = await resolveTargetUrlFromContext(info, tab);
    if (targetUrl) {
      await sendUrlToDownloader(targetUrl, tab);
    }
  } else if (info.menuItemId === 'haytool-action-download-tab') {
    const targetUrl = await resolveTargetUrlFromContext(null, tab);
    if (targetUrl) {
      await sendUrlToDownloader(targetUrl, tab);
    }
  } else if (info.menuItemId === 'haytool-send-webstream') {
    const targetUrl = await resolveTargetUrlFromContext(info, tab);
    if (targetUrl) {
      await sendUrlToWebStream(targetUrl, tab && tab.id ? tab.id : null);
    }
  } else if (info.menuItemId === 'haytool-open-webstream-tab') {
    await sendUrlToWebStream('');
  } else if (info.menuItemId === 'haytool-open-youtube') {
    chrome.tabs.create({ url: 'https://www.youtube.com' });
  } else if (info.menuItemId === 'haytool-open-website') {
    chrome.tabs.create({ url: 'https://haytokoraz.github.io/haytool-youtube-download/' });
  } else if (info.menuItemId === 'haytool-open-settings') {
    chrome.runtime.openOptionsPage();
  }
});
