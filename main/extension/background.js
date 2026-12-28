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
        const streamEntry = {
          url: reqUrl,
          referer,
          type: isM3u8 ? 'm3u8' : 'mp4',
          score,
          timestamp: Date.now()
        };
        saveTabStreamToSession(details.tabId, streamEntry);
        maybeNotifyCapturedStream(details.tabId, streamEntry);
      } catch {}
    },
    { urls: ['http://*/*', 'https://*/*'] },
    ['responseHeaders']
  );
}

if (chrome.tabs) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    clearTabStream(tabId);
    tabNotifiedStreamMap.delete(tabId);
  });
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo && changeInfo.url) {
      clearTabStream(tabId);
      tabNotifiedStreamMap.delete(tabId);
    }
  });
}

// --- YAKALANAN AKIŞ BİLDİRİMLERİ (48 saat susturma + site dışlama) ---
const STREAM_SNOOZE_MS = 48 * 60 * 60 * 1000;
const tabNotifiedStreamMap = new Map();
const pendingNotificationMap = new Map();

function normalizeNotifyDomain(urlStr) {
  try {
    return new URL(urlStr).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function isDomainExcluded(domain, list) {
  if (!domain || !Array.isArray(list) || list.length === 0) return false;
  return list.some((entry) => {
    const clean = String(entry || '').trim().toLowerCase().replace(/^www\./, '');
    return clean && (domain === clean || domain.endsWith(`.${clean}`));
  });
}

const TOAST_I18N = {
  tr: { heading: 'Video yakalandı', watch: 'İzle', dl: 'İndir', muteSite: 'Bu sitede gizle', snooze: '48 saat sustur', close: 'Kapat', testSub: 'Sayfa içi toast hazır.' },
  en: { heading: 'Stream found', watch: 'Watch', dl: 'Download', muteSite: 'Hide on site', snooze: 'Mute 48h', close: 'Close', testSub: 'In-page toast ready.' },
  de: { heading: 'Stream erkannt', watch: 'Ansehen', dl: 'Herunterladen', muteSite: 'Auf Seite ausblenden', snooze: '48 Std. stumm', close: 'Schließen', testSub: 'Toast bereit.' },
  es: { heading: 'Video detectado', watch: 'Ver', dl: 'Descargar', muteSite: 'Ocultar en sitio', snooze: 'Silenciar 48h', close: 'Cerrar', testSub: 'Toast listo.' },
  pt: { heading: 'Vídeo encontrado', watch: 'Assistir', dl: 'Baixar', muteSite: 'Ocultar no site', snooze: 'Silenciar 48h', close: 'Fechar', testSub: 'Toast pronto.' },
  ru: { heading: 'Видео найдено', watch: 'Смотреть', dl: 'Скачать', muteSite: 'Скрыть на сайте', snooze: 'Тишина 48 ч', close: 'Закрыть', testSub: 'Toast готов.' },
  ar: { heading: 'تم العثور على فيديو', watch: 'مشاهدة', dl: 'تنزيل', muteSite: 'إخفاء في الموقع', snooze: 'كتم 48 ساعة', close: 'إغلاق', testSub: 'التنبيه جاهز.' }
};

async function injectStreamToast(tabId, payload) {
  if (!chrome.scripting || !chrome.scripting.executeScript) return;
  const loc = TOAST_I18N[payload.lang] || TOAST_I18N.tr;
  await chrome.scripting.executeScript({
    target: { tabId },
    func: (data, t) => {
      const existing = document.getElementById('haytool-stream-toast-host');
      if (existing) existing.remove();

      const host = document.createElement('div');
      host.id = 'haytool-stream-toast-host';
      host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,sans-serif;-webkit-font-smoothing:antialiased;';
      const shadow = host.attachShadow({ mode: 'open' });

      const prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
      const isLight = data.theme === 'light' || (data.theme === 'auto' && prefersLight);
      const isRtl = data.lang === 'ar';

      shadow.innerHTML = `
        <style>
          .card{
            --bg:${isLight ? 'rgba(255,255,255,.94)' : 'rgba(11,15,25,.92)'};
            --fg:${isLight ? '#0f172a' : '#f8fafc'};
            --muted:${isLight ? '#475569' : '#94a3b8'};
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
          .pill{font-size:9px;font-weight:600;color:var(--pill-fg);background:var(--pill-bg);padding:1px 5px;border-radius:999px;max-width:96px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex-shrink:0;}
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
            <span class="title"></span>
            <span class="pill"></span>
          </div>
          <div class="row">
            <button class="ic open btn-open" title="${t.watch}" aria-label="${t.watch}">
              <svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14Z"/></svg>
            </button>
            <button class="ic dl btn-dl" title="${t.dl}" aria-label="${t.dl}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>
            </button>
            <button class="ic mute btn-mute-site" title="${t.muteSite}" aria-label="${t.muteSite}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M5.7 5.7 18.3 18.3"/></svg>
            </button>
            <button class="ic mute btn-snooze" title="${t.snooze}" aria-label="${t.snooze}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13.73 21a2 2 0 0 1-3.46 0"/><path d="M18.63 13A17.89 17.89 0 0 1 18 8"/><path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14"/><path d="M18 8a6 6 0 0 0-9.33-5"/><path d="m2 2 20 20"/></svg>
            </button>
            <button class="ic close btn-close" title="${t.close}" aria-label="${t.close}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
            </button>
          </div>
        </div>
      `;

      shadow.querySelector('.title').textContent = data.isTest ? t.testSub : (data.title || t.heading);
      shadow.querySelector('.pill').textContent = data.isTest ? 'Test' : data.domain;

      const card = shadow.querySelector('.card');
      const close = () => {
        card.classList.add('out');
        setTimeout(() => host.remove(), 160);
      };
      shadow.querySelector('.btn-close').onclick = close;
      shadow.querySelector('.btn-open').onclick = () => {
        chrome.runtime.sendMessage({ type: 'STREAM_TOAST_ACTION', action: 'open', data });
        close();
      };
      shadow.querySelector('.btn-dl').onclick = () => {
        chrome.runtime.sendMessage({ type: 'STREAM_TOAST_ACTION', action: 'download', data });
        close();
      };
      shadow.querySelector('.btn-mute-site').onclick = () => {
        chrome.runtime.sendMessage({ type: 'STREAM_TOAST_ACTION', action: 'mute_site', domain: data.domain });
        close();
      };
      shadow.querySelector('.btn-snooze').onclick = () => {
        chrome.runtime.sendMessage({ type: 'STREAM_TOAST_ACTION', action: 'snooze_48h' });
        close();
      };

      document.documentElement.appendChild(host);
      let timer = setTimeout(close, 15000);
      host.addEventListener('mouseenter', () => clearTimeout(timer));
      host.addEventListener('mouseleave', () => { timer = setTimeout(close, 8000); });
    },
    args: [payload, loc]
  });
}

async function maybeNotifyCapturedStream(tabId, streamEntry) {
  try {
    if (!chrome.tabs || !streamEntry || !streamEntry.url) return;

    const syncCfg = await chrome.storage.sync.get(['streamNotifyEnabled', 'excludedNotifyDomains', 'haytoolLang', 'haytoolTheme']);
    if (syncCfg.streamNotifyEnabled === false) return;

    const localCfg = await chrome.storage.local.get(['streamNotifyMutedUntil']);
    const mutedUntil = Number(localCfg.streamNotifyMutedUntil || 0);
    if (mutedUntil > Date.now()) return;

    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || !tab.url || !tab.url.startsWith('http')) return;
    if (isKnownNativeSite(tab.url)) return;

    const domain = normalizeNotifyDomain(tab.url);
    if (!domain || isDomainExcluded(domain, syncCfg.excludedNotifyDomains)) return;

    const prev = tabNotifiedStreamMap.get(tabId);
    if (prev && prev.pageUrl === tab.url) return;
    tabNotifiedStreamMap.set(tabId, { pageUrl: tab.url, streamUrl: streamEntry.url, ts: Date.now() });

    await injectStreamToast(tabId, {
      tabId,
      domain,
      pageUrl: tab.url,
      title: tab.title || domain,
      streamUrl: streamEntry.url,
      referer: streamEntry.referer || tab.url,
      lang: syncCfg.haytoolLang || 'tr',
      theme: syncCfg.haytoolTheme || 'auto',
      isTest: false
    });
  } catch (err) {
    console.error('[HaYTooL Toast] Gösterim hatası:', err);
  }
}

async function launchDesktopViaProtocol(action, payload) {
  try {
    const syncCfg = await chrome.storage.sync.get(['haytoolPort']);
    const port = parseInt(syncCfg?.haytoolPort, 10) || 4141;
    const params = new URLSearchParams();
    if (payload.pageUrl) params.set('url', payload.pageUrl);
    if (payload.streamUrl) params.set('stream', payload.streamUrl);
    if (payload.title) params.set('title', payload.title.slice(0, 140));
    if (payload.referer) params.set('referer', payload.referer);
    params.set('port', String(port));
    const protoUrl = `haytool://${action}?${params.toString()}`;
    const helperTab = await chrome.tabs.create({ url: protoUrl, active: true });
    if (helperTab && helperTab.id) {
      setTimeout(() => {
        chrome.tabs.remove(helperTab.id).catch(() => {});
      }, 3000);
    }
    await flashActionBadge('↗', '#38bdf8');
  } catch {
    await flashActionBadge('!', '#ef4444');
  }
}

if (chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== 'STREAM_TOAST_ACTION') return false;
    (async () => {
      if (msg.action === 'open' && msg.data && !msg.data.isTest) {
        const latestStream = await getCapturedStreamForTab(msg.data.tabId);
        const streamUrl = (latestStream && latestStream.url) || msg.data.streamUrl || '';
        const referer = (latestStream && latestStream.referer) || msg.data.referer || msg.data.pageUrl || '';
        try {
          const backendUrl = await getBackendUrl();
          const res = await fetch(`${backendUrl}/api/tools/open-web-stream`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              url: msg.data.pageUrl,
              directMediaUrl: streamUrl,
              title: msg.data.title,
              referer
            })
          });
          await flashActionBadge(res.ok ? '✓' : '!', res.ok ? '#10b981' : '#ef4444');
        } catch {
          await launchDesktopViaProtocol('open-stream', {
            pageUrl: msg.data.pageUrl,
            streamUrl,
            title: msg.data.title,
            referer
          });
        }
      } else if (msg.action === 'download' && msg.data && !msg.data.isTest) {
        const ok = await sendUrlToDownloader(msg.data.pageUrl, {
          id: msg.data.tabId,
          title: msg.data.title,
          url: msg.data.pageUrl
        });
        if (!ok) {
          const latestStream = await getCapturedStreamForTab(msg.data.tabId);
          await launchDesktopViaProtocol('download', {
            pageUrl: msg.data.pageUrl,
            streamUrl: (latestStream && latestStream.url) || msg.data.streamUrl || '',
            title: msg.data.title,
            referer: (latestStream && latestStream.referer) || msg.data.referer || msg.data.pageUrl || ''
          });
        }
      } else if (msg.action === 'mute_site' && msg.domain) {
        const syncCfg = await chrome.storage.sync.get(['excludedNotifyDomains']);
        const list = Array.isArray(syncCfg.excludedNotifyDomains) ? [...syncCfg.excludedNotifyDomains] : [];
        if (!list.includes(msg.domain)) {
          list.push(msg.domain);
          await chrome.storage.sync.set({ excludedNotifyDomains: list });
        }
        await flashActionBadge('×', '#64748b');
      } else if (msg.action === 'snooze_48h') {
        await chrome.storage.local.set({ streamNotifyMutedUntil: Date.now() + STREAM_SNOOZE_MS });
        await flashActionBadge('48h', '#f59e0b');
      }
      sendResponse({ ok: true });
    })();
    return true;
  });
}

if (chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === 'GET_CAPTURED_STREAM' && msg.tabId) {
      getCapturedStreamForTab(msg.tabId).then((stream) => sendResponse({ stream })).catch(() => sendResponse({ stream: null }));
      return true;
    }
    if (msg && msg.type === 'TEST_STREAM_NOTIFICATION') {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const activeTab = tabs && tabs[0];
        if (!activeTab || !activeTab.id || !/^https?:\/\//i.test(activeTab.url || '')) {
          sendResponse({ ok: false, error: 'Test için normal bir web sitesi sekmesi açın (chrome:// sayfalarında toast çalışmaz).' });
          return;
        }
        injectStreamToast(activeTab.id, {
          domain: normalizeNotifyDomain(activeTab.url) || 'test',
          title: activeTab.title || 'Test Videosu',
          pageUrl: activeTab.url,
          streamUrl: '',
          referer: activeTab.url,
          isEn: false,
          isTest: true
        }).then(() => sendResponse({ ok: true })).catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
      });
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
      return true;
    } else {
      await flashActionBadge('!', '#dc2626');
      return false;
    }
  } catch (err) {
    console.error('[HaYTooL Extension] İndirme gönderim hatası:', err);
    await flashActionBadge('!', '#dc2626');
    return false;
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

    // 2b. Sayfa içi bildirim kontrolleri ve hızlı açma (boş yere sağ tık menüsü)
    chrome.contextMenus.create({
      id: 'haytool-sep-notify',
      type: 'separator',
      contexts: ['page', 'link', 'video', 'selection']
    });
    chrome.contextMenus.create({
      id: 'haytool-launch-app',
      title: '🚀 HaYTooL Uygulamasını Aç',
      contexts: ['page', 'action']
    });
    chrome.contextMenus.create({
      id: 'haytool-mute-site',
      title: '⊘ Bu sitede bildirimleri gizle',
      contexts: ['page']
    });
    chrome.contextMenus.create({
      id: 'haytool-snooze-48h',
      title: '🔕 Bildirimleri 48 saat sustur',
      contexts: ['page']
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
  } else if (info.menuItemId === 'haytool-launch-app') {
    await launchDesktopViaProtocol('open', {});
  } else if (info.menuItemId === 'haytool-mute-site') {
    const dom = normalizeNotifyDomain(tab?.url || info.pageUrl || '');
    if (dom) {
      const syncCfg = await chrome.storage.sync.get(['excludedNotifyDomains']);
      const list = Array.isArray(syncCfg.excludedNotifyDomains) ? [...syncCfg.excludedNotifyDomains] : [];
      if (!list.includes(dom)) {
        list.push(dom);
        await chrome.storage.sync.set({ excludedNotifyDomains: list });
      }
      await flashActionBadge('×', '#64748b');
    }
  } else if (info.menuItemId === 'haytool-snooze-48h') {
    await chrome.storage.local.set({ streamNotifyMutedUntil: Date.now() + STREAM_SNOOZE_MS });
    await flashActionBadge('48h', '#f59e0b');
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
