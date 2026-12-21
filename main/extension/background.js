// Multimedia HaYTooL Chromium Extension Background Service Worker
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

async function sendUrlToDownloader(url) {
  if (!url) return;
  const backendUrl = await getBackendUrl();
  try {
    const res = await fetch(`${backendUrl}/api/downloader/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, format: 'video-best' })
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

async function sendUrlToWebStream(url) {
  const backendUrl = await getBackendUrl();
  try {
    const res = await fetch(`${backendUrl}/api/tools/open-web-stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: url || '' })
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
      await sendUrlToDownloader(targetUrl);
    }
  } else if (info.menuItemId === 'haytool-action-download-tab') {
    const targetUrl = await resolveTargetUrlFromContext(null, tab);
    if (targetUrl) {
      await sendUrlToDownloader(targetUrl);
    }
  } else if (info.menuItemId === 'haytool-send-webstream') {
    const targetUrl = await resolveTargetUrlFromContext(info, tab);
    if (targetUrl) {
      await sendUrlToWebStream(targetUrl);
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
