// Türkçe Açıklama: Kütüphane, video geçmişi, dosya karşılaştırma, konum açma, video silme ve gizleme API rotaları modülü.
import express from 'express';
import { dataRootDir } from '../config.js';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import open from 'open';
import { exec, spawn, execFile } from 'child_process';
import { 
  readDb, 
  writeDb, 
  writeDbFast,
  acquireDbLock, 
  updateHistoryItem,
  recordDeletedVideo 
} from '../database.js';
import { localhostOnly } from '../middleware/security.js';
import { downloadQueue, getCookieArgs, resolveItemDownloadUrl } from '../services/downloader.js';
import { deleteFakapVideo } from '../services/fakapService.js';import { ytdlpPath, getFfmpegPath, spawnYtdlp } from '../services/paths.js';
import { resolveMissingDurations, fetchVideoDuration, checkSingleChannelRss, triggerChannelCheck, fetchDurationViaYtdlp } from '../services/rss.js';
import { broadcast, addTerminalLog } from '../services/sse.js';
import { updateChannelFullInfo } from './channels.js';
import { buildCookieHeader, publishCookieHealth } from '../services/cookieHealth.js';
import { closeActiveVideoStreams } from './streams.js';
import { physicallyDeleteVideoFiles, getVideoRemainingMs, getVideoAutoDeleteReason, isRemoteStatusProtected } from '../services/autoDeleteService.js';
import { isInsideFakap } from '../services/fakapPaths.js';
import {
  getDownloadedYouTubeItems,
  getRemoteStatusSummary,
  getRemoteStatusScanState,
  startRemoteStatusScan,
  cancelRemoteStatusScan,
  getPendingStartupRemoteAlerts,
  acknowledgeStartupRemoteAlerts
} from '../services/remoteStatusScanner.js';

export const router = express.Router();

/**
 * Belirtilen videonun izleme süresini YouTube hesabına senkronize eder.
 * 
 * @param {string} id - YouTube Video ID
 * @param {number} currentTime - O anki izleme süresi (saniye cinsinden)
 * @param {string} [title] - Video Başlığı
 * @returns {Promise<object>} İşlem sonucu
 */
// Türkçe Açıklama: Video başına 30 dakikalık imzalı playbackTracking + cpn oturum önbelleği.
// Aynı video izlenirken her 60 saniyede bir yeniden HTML sayfası çekilmez; YouTube'un kendi
// tarayıcısı gibi aynı cpn oturumu ve artan st -> et aralığıyla tek hafif (~200 byte) ping gönderilir.
const _watchtimeSessionCache = new Map(); // videoId -> { tracking, cpn, cver, createdAt, lastTime, playbackSent }
const WATCHTIME_SESSION_TTL_MS = 30 * 60 * 1000;

function extractSignedTrackingFromWatchHtml(html) {
  if (!html || typeof html !== 'string') return { loggedIn: false, explicitLoggedOut: false, tracking: null, cver: '' };
  const isLoggedIn = /"LOGGED_IN"\s*:\s*true/.test(html);
  const isExplicitLoggedOut = /"LOGGED_IN"\s*:\s*false/.test(html);
  const cver = (html.match(/"INNERTUBE_CLIENT_VERSION"\s*:\s*"([^"]+)"/) || [])[1] || '';

  const pickUrl = (field) => {
    const m = html.match(new RegExp(`"${field}"\\s*:\\s*\\{\\s*"baseUrl"\\s*:\\s*"([^"]+)"`));
    return m ? m[1].replace(/\\u0026/g, '&') : '';
  };

  const watchtimeUrl = pickUrl('videostatsWatchtimeUrl');
  const playbackUrl = pickUrl('videostatsPlaybackUrl');
  const atrUrl = pickUrl('atrUrl');
  const ptrackingUrl = pickUrl('ptrackingUrl');

  const tracking = watchtimeUrl ? {
    videostatsWatchtimeUrl: { baseUrl: watchtimeUrl },
    ...(playbackUrl ? { videostatsPlaybackUrl: { baseUrl: playbackUrl } } : {}),
    ...(atrUrl ? { atrUrl: { baseUrl: atrUrl } } : {}),
    ...(ptrackingUrl ? { ptrackingUrl: { baseUrl: ptrackingUrl } } : {})
  } : null;

  return {
    loggedIn: isLoggedIn && !isExplicitLoggedOut,
    explicitLoggedOut: isExplicitLoggedOut,
    tracking,
    cver
  };
}

export async function syncVideoWatchtimeToYouTube(id, currentTime, title = '', options = {}) {
  try {
    if (!id || typeof currentTime !== 'number' || isNaN(currentTime) || currentTime < 0) {
      return { success: false, error: 'Geçersiz parametreler.' };
    }

    // YouTube harici (TikTok, X, Instagram vb.) videolar YouTube izleme geçmişiyle senkronize edilmez
    const cleanId = String(id).replace(/^fakap_/, '').trim();
    if (cleanId.startsWith('ext_') || !/^[a-zA-Z0-9_-]{11}$/.test(cleanId)) {
      return { success: false, ignored: true, error: 'YouTube dışı video; senkron atlandı.' };
    }

    const rootCookiesTxt = path.join(dataRootDir, 'cookies.txt');
    const binCookiesTxt = path.join(dataRootDir, 'bin', 'cookies.txt');
    const cookiesObj = {};
    for (const cookieFile of [rootCookiesTxt, binCookiesTxt]) {
      if (!fs.existsSync(cookieFile)) continue;
      const cookieContent = fs.readFileSync(cookieFile, 'utf8');
      for (const rawLine of cookieContent.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        const cleanLine = trimmed.startsWith('#HttpOnly_') ? trimmed.slice(10) : trimmed;
        if (!cleanLine || cleanLine.startsWith('#')) continue;
        const parts = cleanLine.split('\t');
        if (parts.length >= 7) {
          cookiesObj[parts[5]] = parts[6];
        }
      }
    }

    const sapisid = cookiesObj['SAPISID'] || cookiesObj['__Secure-1PAPISID'] || cookiesObj['__Secure-3PAPISID'] || '';
    if (Object.keys(cookiesObj).length === 0 || !sapisid) {
      const warnMsg = `[İzleme Senkronu UYARI] Aktif YouTube oturum çerezi bulunamadığı için "${title || cleanId}" süresi eşitlenemedi.`;
      addTerminalLog(warnMsg, 'warning');
      publishCookieHealth(false, { autoOpen: true, reason: 'izleme senkronu' });
      return { success: false, loggedOut: true, error: 'YouTube oturum çerezi bulunamadı.' };
    }

    if (fs.existsSync(binCookiesTxt) && (!fs.existsSync(rootCookiesTxt) || !fs.readFileSync(rootCookiesTxt, 'utf8').includes('SAPISID'))) {
      try { fs.copyFileSync(binCookiesTxt, rootCookiesTxt); } catch (e) {}
    }

    const cookieHeader = Object.entries(cookiesObj).map(([k, v]) => `${k}=${v}`).join('; ');
    const now = Date.now();
    const nowSec = Math.floor(now / 1000);
    const origin = 'https://www.youtube.com';
    const sha1 = crypto.createHash('sha1').update(`${nowSec} ${sapisid} ${origin}`).digest('hex');
    const authHeader = `SAPISIDHASH ${nowSec}_${sha1}`;
    const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';

    // 1. Önbellekte geçerli imzalı oturum var mı kontrol et; yoksa watch?v= sayfasından 1 kez al
    let session = _watchtimeSessionCache.get(cleanId);
    if (session && (now - session.createdAt > WATCHTIME_SESSION_TTL_MS || !session.tracking?.videostatsWatchtimeUrl?.baseUrl)) {
      _watchtimeSessionCache.delete(cleanId);
      session = null;
    }

    if (!session) {
      const watchRes = await fetch(`https://www.youtube.com/watch?v=${cleanId}`, {
        headers: {
          'User-Agent': userAgent,
          'Cookie': cookieHeader,
          'Accept-Language': 'tr-TR,tr;q=0.9,en;q=0.8'
        },
        redirect: 'follow'
      });

      if (!watchRes.ok) {
        addTerminalLog(`[İzleme Senkronu UYARI] "${title || cleanId}" için YouTube sayfası açılamadı (HTTP ${watchRes.status}).`, 'warning');
        return { success: false, error: `YouTube sayfası yanıt vermedi (HTTP ${watchRes.status}).` };
      }

      const html = await watchRes.text();
      const parsed = extractSignedTrackingFromWatchHtml(html);

      if (parsed.explicitLoggedOut || !parsed.loggedIn) {
        publishCookieHealth(false, { autoOpen: true, reason: 'izleme geçmişi eşitleme' });
        addTerminalLog(`[İzleme Senkronu UYARI] YouTube oturumu düşmüş (LOGGED_IN=false); "${title || cleanId}" geçmişe işlenemedi. Görünmez oturum yenileme kontrol ediliyor...`, 'warning');
        return {
          success: false,
          loggedOut: true,
          error: 'YouTube oturumu düşmüş. Oturum yenilendiğinde tekrar deneyin.'
        };
      }

      if (!parsed.tracking || !parsed.tracking.videostatsWatchtimeUrl?.baseUrl) {
        addTerminalLog(`[İzleme Senkronu UYARI] "${title || cleanId}" için imzalı YouTube takip adresi alınamadı (sahte başarı engellendi).`, 'warning');
        return {
          success: false,
          error: 'YouTube imzalı izleme takip adresi alınamadı.'
        };
      }

      const CPN_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_';
      let cpn = '';
      for (let i = 0; i < 16; i++) {
        cpn += CPN_ALPHABET[Math.floor(Math.random() * CPN_ALPHABET.length)];
      }

      session = {
        tracking: parsed.tracking,
        cpn,
        cver: parsed.cver || '2.20261222.00.00',
        createdAt: now,
        lastTime: 0,
        playbackSent: false
      };

      if (_watchtimeSessionCache.size >= 30) {
        const oldestKey = _watchtimeSessionCache.keys().next().value;
        if (oldestKey) _watchtimeSessionCache.delete(oldestKey);
      }
      _watchtimeSessionCache.set(cleanId, session);
    }

    const { tracking, cpn } = session;
    const pingHeaders = {
      'User-Agent': userAgent,
      'Cookie': cookieHeader,
      'Origin': origin,
      'Referer': `https://www.youtube.com/watch?v=${cleanId}`,
      'X-Goog-AuthUser': '0',
      'Authorization': authHeader,
      'Accept': '*/*'
    };

    const safeCurrent = Math.max(0, Number(currentTime) || 0);
    const prevSt = (session.playbackSent && safeCurrent > session.lastTime && (safeCurrent - session.lastTime) <= 300)
      ? session.lastTime
      : Math.max(0, safeCurrent - 5);
    const cmt = safeCurrent.toFixed(3);
    const stStr = prevSt.toFixed(3);
    const rt = Math.max(1, Math.floor((now - session.createdAt) / 1000) + 1).toString();

    // 2. Oturumun ilk gönderiminde playback + ptracking + atr sinyallerini 1 kez gönder (gerçek tarayıcı sırası)
    if (!session.playbackSent) {
      if (tracking.videostatsPlaybackUrl?.baseUrl) {
        try {
          const u = new URL(tracking.videostatsPlaybackUrl.baseUrl);
          u.searchParams.set('ver', '2');
          u.searchParams.set('cpn', cpn);
          u.searchParams.set('c', 'WEB');
          u.searchParams.set('cver', session.cver);
          u.searchParams.set('cmt', '0.000');
          u.searchParams.set('rt', '1');
          await fetch(u.toString(), { headers: pingHeaders });
        } catch (e) {}
      }
      if (tracking.ptrackingUrl?.baseUrl) {
        try {
          const u = new URL(tracking.ptrackingUrl.baseUrl);
          u.searchParams.set('cpn', cpn);
          await fetch(u.toString(), { headers: pingHeaders });
        } catch (e) {}
      }
      if (tracking.atrUrl?.baseUrl) {
        try {
          const u = new URL(tracking.atrUrl.baseUrl);
          u.searchParams.set('cpn', cpn);
          u.searchParams.set('cmt', cmt);
          u.searchParams.set('st', '0.000');
          u.searchParams.set('et', cmt);
          await fetch(u.toString(), { headers: pingHeaders });
        } catch (e) {}
      }
      session.playbackSent = true;
    }

    // 3. İmzalı videostatsWatchtimeUrl'ye tek hafif ping gönder (hedef currentTime)
    const finalWatchUrl = new URL(tracking.videostatsWatchtimeUrl.baseUrl);
    finalWatchUrl.searchParams.set('ver', '2');
    finalWatchUrl.searchParams.set('cpn', cpn);
    finalWatchUrl.searchParams.set('c', 'WEB');
    finalWatchUrl.searchParams.set('cver', session.cver);
    finalWatchUrl.searchParams.set('cmt', cmt);
    finalWatchUrl.searchParams.set('fmt', '251');
    finalWatchUrl.searchParams.set('fs', '0');
    finalWatchUrl.searchParams.set('rt', rt);
    const watchState = options.markFullyWatched === true ? 'playing' : 'paused';
    finalWatchUrl.searchParams.set('state', watchState);
    finalWatchUrl.searchParams.set('st', options.markFullyWatched === true ? '0.000' : stStr);
    finalWatchUrl.searchParams.set('et', cmt);
    finalWatchUrl.searchParams.set('lact', '1000');

    const res = await fetch(finalWatchUrl.toString(), { method: 'GET', headers: pingHeaders });

    const minutes = Math.floor(safeCurrent / 60);
    const seconds = Math.floor(safeCurrent % 60);
    const timeStr = `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;

    if (res.status < 200 || res.status >= 300) {
      _watchtimeSessionCache.delete(cleanId);
      addTerminalLog(`[İzleme Senkronu UYARI] "${title || cleanId}" senkronize edilirken YouTube yanıtı: HTTP ${res.status}.`, 'warning');
      return {
        success: false,
        error: `YouTube izleme geçmişi yanıt hatası: HTTP ${res.status}`
      };
    }

    session.lastTime = safeCurrent;
    addTerminalLog(`[İzleme Senkronu] "${title || cleanId}" için süre YouTube hesabınıza eşitlendi: ${timeStr}`, 'success');
    return {
      success: true,
      timeStr,
      currentTime: safeCurrent,
      message: `Kaldığınız yer (${timeStr}) YouTube hesabınıza başarıyla eşitlendi!`
    };
  } catch (err) {
    addTerminalLog(`[İzleme Senkronu HATA]: ${err.message}`, 'error');
    return { success: false, error: err.message };
  }
}

/**
 * Belirtilen videoyu YouTube izleme geçmişinde "İzlendi" olarak işaretler.
 * Gerçek video süresi kullanılarak playing state ile gönderilir; böylece
 * YouTube geçmişe eklerken "tamamen izlendi" işaretini de koyar.
 * 
 * @param {string} id - YouTube Video ID
 * @param {string} [title] - Video Başlığı
 * @param {string} [knownDuration] - Bilinen süre (örn: "15:27" veya "1:02:30"); boşsa otomatik çekilir
 */
export async function markVideoWatchedOnYouTube(id, title = '', knownDuration = '') {
  const cleanId = String(id).replace(/^fakap_/, '');
  if (cleanId.startsWith('ext_') || !/^[a-zA-Z0-9_-]{11}$/.test(cleanId)) {
    return { success: false, ignored: true };
  }
  // Türkçe Açıklama: "15:27" / "1:02:30" gibi süre metnini saniyeye çevirir; geçersizse 0 döner
  const durationTextToSeconds = (text) => {
    if (!text || typeof text !== 'string') return 0;
    const t = text.trim().toLowerCase();
    if (!t || t === 'live' || t === 'canlı') return 0;
    const parts = t.split(':').map(p => parseInt(p, 10));
    if (parts.length === 0 || parts.some(n => isNaN(n))) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return parts[0];
  };

  let durationSeconds = durationTextToSeconds(knownDuration);

  // Bilinen süre yoksa YouTube sayfasından süreyi çek
  if (durationSeconds <= 0) {
    try {
      const fetched = await fetchVideoDuration(id);
      durationSeconds = durationTextToSeconds(fetched && fetched.duration);
    } catch (e) {}
  }

  // Süre bilinemezse güvenli bir değer kullan (YouTube "izlendi" olarak sayar)
  const finalTime = durationSeconds > 0 ? durationSeconds : 600;
  return syncVideoWatchtimeToYouTube(id, finalTime, title, { markFullyWatched: true });
}

/**
 * Türkçe Açıklama: Takip edilmeyen ve kütüphanede kaydı olmayan bir kanalın son videolarını
 * yt-dlp ile çekip her birini YouTube izleme geçmişinde "İzlendi" olarak işaretler.
 * 
 * @param {string} channelUrl - Kanal URL'si veya @handle
 * @param {boolean} syncYouTube - YouTube senkronu açık mı
 * @param {number} [limit] - İşaretlenecek maksimum video sayısı (varsayılan: 50, üst sınır: 200)
 * @returns {Promise<number>} İşaretlenen video sayısı
 */
async function markChannelVideosWatchedOnYouTube(channelUrl, syncYouTube, limit = 50) {
  // Performans koruması: her video ~5-6 ağ isteği gerektirdiğinden aşırı istek yükünü önle
  const LIMIT = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
  try {
    // @handle ise tam URL'ye çevir
    let url = channelUrl.trim();
    if (url.startsWith('@')) {
      url = `https://www.youtube.com/${url}`;
    }

    const args = [
      '--flat-playlist',
      '--playlist-end', LIMIT.toString(),
      '--print', '%(id)s|||%(title)s',
      '--no-warnings',
      url
    ];

    const entries = await new Promise((resolve) => {
      const proc = spawnYtdlp(args);
      let stdout = '';
      proc.stdout.on('data', (d) => { stdout += d.toString(); });
      proc.on('close', () => {
        const parsed = stdout.split('\n').map(l => l.trim()).filter(Boolean).map((l) => {
          const idx = l.indexOf('|||');
          if (idx === -1) return null;
          return [l.substring(0, idx), l.substring(idx + 3)];
        }).filter(Boolean);
        resolve(parsed);
      });
      proc.on('error', () => resolve([]));
    });

    let marked = 0;
    if (syncYouTube) {
      for (const [id, title] of entries) {
        try {
          await markVideoWatchedOnYouTube(id, title || `Video (${id})`);
          marked++;
        } catch (e) {}
      }
    }
    return marked;
  } catch (e) {
    return 0;
  }
}

// Aktif izleme süresi eşitlemelerini tutan harita (eski/gecikmiş kuyruk birikmesini engeller)
const activeWatchtimeSyncMap = new Map();

/**
 * Oynatılan videonun izleme pozisyonunu tüm DB ve INI dosyalarını yeniden yazmadan
 * yalnızca ilgili history satırı üzerinde (updateHistoryItem) günceller.
 */
function persistWatchedPositionSingleRow(id, rawPosSeconds, rawDurSeconds) {
  const db = readDb();
  const item = db.history.find(h => h.id === id);
  if (!item || item.status !== 'completed' || item.hidden === true) return false;

  let nextPos = 0;
  if (rawDurSeconds > 0 && (rawPosSeconds >= rawDurSeconds * 0.95 || rawDurSeconds - rawPosSeconds <= 5)) {
    nextPos = 0;
  } else if (rawPosSeconds > 3) {
    nextPos = Math.floor(rawPosSeconds);
  }

  const updates = {
    lastPositionSeconds: nextPos,
    lastWatchedAt: new Date().toISOString(),
    ...(rawDurSeconds > 0 ? { durationSeconds: Math.floor(rawDurSeconds) } : {})
  };
  updateHistoryItem(id, updates);
  return true;
}

/**
 * Oynatılan videonun o anki izleme süresini YouTube hesabına senkronize eder
 * ve yerel veritabanına kaldığı yeri kaydeder.
 * 
 * @name POST /api/video/:id/sync-watchtime
 * @function
 * @inner
 */
router.post('/video/:id/sync-watchtime', localhostOnly, async (req, res) => {
  const { id } = req.params;
  const { currentTime, duration, title, silent } = req.body || {};

  const curTimeNum = parseFloat(currentTime) || 0;
  const durNum = parseFloat(duration) || 0;
  const reqTimestamp = Date.now();
  activeWatchtimeSyncMap.set(id, { reqTimestamp, currentTime: curTimeNum });

  // Yerel veritabanına izleme pozisyonunu tek satır olarak anında kaydet (tüm DB/INI yazılmaz)
  try {
    persistWatchedPositionSingleRow(id, curTimeNum, durNum);
  } catch (e) {}

  // Sessiz (otomatik periyodik) isteklerde HTTP yanıtını bekletmeden hemen dön, YouTube senkronunu arka planda yürüt
  if (silent === true) {
    setImmediate(async () => {
      const latestSync = activeWatchtimeSyncMap.get(id);
      if (latestSync && latestSync.reqTimestamp > reqTimestamp) return;
      try {
        await syncVideoWatchtimeToYouTube(id, curTimeNum, title || '');
      } catch (_) {}
    });
    return res.json({ success: true, queued: true });
  }

  // Daha yeni bir süre isteği gelmişse eski süreyi YouTube'a gönderme
  const latestSync = activeWatchtimeSyncMap.get(id);
  if (latestSync && latestSync.reqTimestamp > reqTimestamp) {
    return res.json({ success: true, skipped: true, message: 'Daha güncel süre işleme alındığı için eski istek atlandı.' });
  }

  const result = await syncVideoWatchtimeToYouTube(id, curTimeNum, title || '');
  if (result.success) {
    broadcast('status_log', {
      message: result.message,
      type: 'success'
    });
  }
  res.json(result);
});

/**
 * Oynatılan videonun yerel kaldığı yeri (position) ve toplam süresini tek satır olarak SQLite'a kaydeder.
 * Bir sonraki açılışta videonun kaldığı yerden otomatik başlamasını sağlar.
 * 
 * @name POST /api/video/:id/save-position
 * @function
 * @inner
 */
router.post('/video/:id/save-position', localhostOnly, async (req, res) => {
  const { id } = req.params;
  const { position, duration } = req.body || {};

  if (!id) {
    return res.status(400).json({ success: false, error: 'Video ID zorunludur.' });
  }

  const posNum = parseFloat(position) || 0;
  const durNum = parseFloat(duration) || 0;

  try {
    persistWatchedPositionSingleRow(id, posNum, durNum);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * APE Aracı: Verilen video veya kanal bağlantısındaki videoları izlendi/gizlendi olarak işaretler ve YouTube geçmişine eşitler.
 * @route POST /api/tools/ape-mark-watched
 */
router.post('/tools/ape-mark-watched', localhostOnly, async (req, res) => {
  try {
    const { target, syncYouTube, limit } = req.body;
    if (!target || typeof target !== 'string' || !target.trim()) {
      return res.status(400).json({ success: false, error: 'Lütfen geçerli bir video veya kanal linki/ID girin.' });
    }

    const raw = target.trim();
    const db = readDb();
    if (!db.history) db.history = [];
    if (!db.channels) db.channels = [];

    // 1. Kapsamlı Video URL / ID Tespiti (watch, youtu.be, shorts, live, embed, v)
    let videoId = null;
    if (/^[a-zA-Z0-9_-]{11}$/.test(raw)) {
      videoId = raw;
    } else if (raw.includes('watch?v=')) {
      const match = raw.match(/v=([a-zA-Z0-9_-]{11})/);
      if (match) videoId = match[1];
    } else if (raw.includes('youtu.be/')) {
      const match = raw.match(/youtu\.be\/([a-zA-Z0-9_-]{11})/);
      if (match) videoId = match[1];
    } else if (raw.includes('/shorts/')) {
      const match = raw.match(/\/shorts\/([a-zA-Z0-9_-]{11})/);
      if (match) videoId = match[1];
    } else if (raw.includes('/live/')) {
      const match = raw.match(/\/live\/([a-zA-Z0-9_-]{11})/);
      if (match) videoId = match[1];
    } else if (raw.includes('/embed/')) {
      const match = raw.match(/\/embed\/([a-zA-Z0-9_-]{11})/);
      if (match) videoId = match[1];
    } else if (raw.includes('/v/')) {
      const match = raw.match(/\/v\/([a-zA-Z0-9_-]{11})/);
      if (match) videoId = match[1];
    }

    if (videoId) {
      // Tek video işaretleme
      let matchedVideo = db.history.find(h => h.id === videoId);
      let videoTitle = matchedVideo ? matchedVideo.title : `Video (${videoId})`;

      if (matchedVideo) {
        matchedVideo.hidden = true;
        matchedVideo.watched = true;
        writeDb(db);
        broadcast('db_update', db);
      }

      let ytSyncResult = null;
      if (syncYouTube !== false) {
        ytSyncResult = await markVideoWatchedOnYouTube(videoId, videoTitle, matchedVideo ? (matchedVideo.duration || '') : '');
      }

      const syncNote = ytSyncResult && ytSyncResult.success 
        ? ' (YouTube geçmişine de kaydedildi)' 
        : (ytSyncResult && ytSyncResult.error ? ` (${ytSyncResult.error})` : '');

      return res.json({
        success: true,
        type: 'video',
        videoId: videoId,
        title: videoTitle,
        inDatabase: !!matchedVideo,
        ytSynced: ytSyncResult ? ytSyncResult.success : false,
        message: `"${videoTitle}" başarıyla izlendi olarak işaretlendi.${syncNote}`
      });
    }

    // 2. Kanal URL / Handle Tespiti
    let matchedChannels = [];
    let handleQuery = null;
    // Kanal formatında bir girdi mi? (yanlış video-ID yakalamayı önler)
    let isChannelFormat = raw.startsWith('@') || raw.includes('/@') || raw.includes('/channel/') || raw.includes('/c/') || raw.includes('/user/');

    if (raw.startsWith('@') || raw.includes('/@')) {
      handleQuery = (raw.startsWith('@') ? raw : raw.substring(raw.indexOf('@'))).split(/[/?#]/)[0].toLowerCase();
      matchedChannels = db.channels.filter(c => c.handle && c.handle.toLowerCase().includes(handleQuery));
    } else if (raw.includes('/channel/')) {
      const chanId = raw.split('/channel/')[1].split(/[/?#]/)[0];
      matchedChannels = db.channels.filter(c => c.id === chanId);
    } else if (raw.includes('/c/') || raw.includes('/user/')) {
      const seg = raw.split(/\/(?:c|user)\//)[1].split(/[/?#]/)[0].toLowerCase();
      matchedChannels = db.channels.filter(c => (c.name && c.name.toLowerCase().includes(seg)) || (c.handle && c.handle.toLowerCase().includes(seg)));
    } else {
      // İsim araması
      const query = raw.toLowerCase();
      matchedChannels = db.channels.filter(c => (c.name && c.name.toLowerCase().includes(query)) || (c.handle && c.handle.toLowerCase().includes(query)));
    }

    if (matchedChannels.length > 0) {
      const channelIds = new Set(matchedChannels.map(c => c.id));
      const channelNames = matchedChannels.map(c => c.name).join(', ');
      let markedCount = 0;
      const watchedVideos = [];

      for (const item of db.history) {
        if (channelIds.has(item.channelId)) {
          if (item.hidden !== true || item.watched !== true) {
            item.hidden = true;
            item.watched = true;
            markedCount++;
            watchedVideos.push(item);
          }
        }
      }

      if (markedCount > 0) {
        writeDb(db);
        broadcast('db_update', db);
      }

      // YouTube izleme geçmişine izlendi olarak ekle (arka planda; yanıt bekletilmez)
      if (syncYouTube !== false) {
        for (const item of watchedVideos) {
          markVideoWatchedOnYouTube(item.id, item.title, item.duration || '').catch(() => {});
        }
      }

      const ytNote = syncYouTube !== false && watchedVideos.length > 0 ? ' YouTube geçmişine ekleniyor.' : '';
      return res.json({
        success: true,
        type: 'channel',
        channels: channelNames,
        markedCount: markedCount,
        message: `"${channelNames}" kanalındaki ${markedCount} video izlendi/gizlendi olarak işaretlendi.${ytNote}`
      });
    }

    // 2b. Kanal takip listesinde yoksa kütüphanedeki (db.history) videoları kanal ID / kanal adı üzerinden tara
    if (matchedChannels.length === 0) {
      let historyFilter = null;
      let displayName = raw;
      if (raw.includes('/channel/')) {
        const chanId = raw.split('/channel/')[1].split(/[/?#]/)[0];
        historyFilter = (h) => h.channelId === chanId;
        displayName = chanId;
      } else if (!raw.startsWith('@') && !raw.includes('/@') && !raw.includes('/c/') && !raw.includes('/user/')) {
        const query = raw.toLowerCase();
        historyFilter = (h) => h.channelName && h.channelName.toLowerCase().includes(query);
      }

      if (historyFilter) {
        const historyMatches = db.history.filter(historyFilter);
        let historyMarked = 0;
        for (const item of historyMatches) {
          if (item.hidden !== true || item.watched !== true) {
            item.hidden = true;
            item.watched = true;
            historyMarked++;
          }
        }
        if (historyMarked > 0) {
          writeDb(db);
          broadcast('db_update', db);
        }

        // Kütüphanede bulunan bu videoları YouTube izleme geçmişine de ekle (arka planda)
        if (syncYouTube !== false && historyMatches.length > 0) {
          for (const item of historyMatches) {
            markVideoWatchedOnYouTube(item.id, item.title, item.duration || '').catch(() => {});
          }
        }

        if (historyMarked > 0) {
          return res.json({
            success: true,
            type: 'channel',
            channels: displayName,
            markedCount: historyMarked,
            message: `Kütüphanenizde "${displayName}" kanalına ait ${historyMarked} video izlendi/gizlendi olarak işaretlendi (bu kanal takip listenizde değil).${syncYouTube !== false ? ' YouTube geçmişine ekleniyor.' : ''}`
          });
        }
      }
    }

    // 2c. Kanal hiçbir yerde yoksa: kanal formatındaki girdilerde son videoları YouTube'dan çekip
    // arka planda izlendi olarak işaretle (indirilmemiş / takip edilmeyen kanallar için)
    if (matchedChannels.length === 0 && isChannelFormat) {
      let channelUrl = raw.trim();
      if (channelUrl.startsWith('@')) {
        channelUrl = `https://www.youtube.com/${channelUrl}`;
      }
      const channelLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
      markChannelVideosWatchedOnYouTube(channelUrl, syncYouTube !== false, channelLimit);
      return res.json({
        success: true,
        type: 'channel',
        markedCount: 0,
        message: `"${raw}" kanalının son ${channelLimit} videosu arka planda YouTube geçmişinize izlendi olarak işaretleniyor.`
      });
    }

    // 3. Kanal formatındaki girdilerde yanlış video-ID yakalamasını önle; diğer girdilerde
    // olası bir 11 karakterlik video ID'yi dene
    if (!isChannelFormat) {
      const anyIdMatch = raw.match(/([a-zA-Z0-9_-]{11})/);
      if (anyIdMatch) {
        const genericId = anyIdMatch[1];
        let ytSyncResult = null;
        if (syncYouTube !== false) {
          ytSyncResult = await markVideoWatchedOnYouTube(genericId, `Video (${genericId})`);
        }

        return res.json({
          success: true,
          type: 'video',
          videoId: genericId,
          title: `Video (${genericId})`,
          inDatabase: false,
          ytSynced: ytSyncResult ? ytSyncResult.success : false,
          message: `"${genericId}" kimlikli video YouTube geçmişinizde izlendi olarak işaretlendi.${ytSyncResult && ytSyncResult.success ? ' (Watchtime Sync Başarılı)' : ''}`
        });
      }
    }

    return res.status(400).json({
      success: false,
      error: isChannelFormat
        ? 'Bu kanal takip listenizde veya kütüphanenizde bulunamadı. Kanal linki ile denediyseniz arka plan işlemi başlatılmış olabilir; kanal adı ile denediyseniz lütfen kanalın tam linkini girin.'
        : 'Girilen bağlantıdan geçerli bir video veya kanal tespit edilemedi. Lütfen tam YouTube video URL\'si (https://youtube.com/watch?v=...) veya @KanalAdi girin.'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message || 'APE işlemi sırasında sunucu hatası oluştu.' });
  }
});

// YouTube abonelik listesi önbelleği (11MB'lık sayfa tekrar indirilmesin)
let subscriptionsCacheRaw = null;
let subscriptionsCacheTime = 0;
const SUBSCRIPTIONS_CACHE_TTL_MS = 5 * 60 * 1000;

router.get('/tools/subscriptions', localhostOnly, async (req, res) => {
  try {
    const cookieHeader = buildCookieHeader();
    if (!cookieHeader) {
      return res.status(400).json({ success: false, error: 'YouTube oturum çerezi bulunamadı. Lütfen Ayarlar sekmesinden "YouTube\'da Oturum Aç" ile oturum açın.' });
    }

    // Önbellek: aynı oturumda 5 dakika içinde 11MB'lık sayfayı tekrar indirme (performans)
    let channels;
    const now = Date.now();
    if (subscriptionsCacheRaw && (now - subscriptionsCacheTime) < SUBSCRIPTIONS_CACHE_TTL_MS) {
      channels = subscriptionsCacheRaw;
    } else {
      const fetchRes = await fetch('https://www.youtube.com/feed/channels', {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Cookie': cookieHeader,
          'Accept-Language': 'tr-TR,tr;q=0.9,en;q=0.8'
        },
        redirect: 'follow'
      });
      if (fetchRes.status !== 200) {
        return res.status(502).json({ success: false, error: `YouTube yanıtı: HTTP ${fetchRes.status}` });
      }
      const html = await fetchRes.text();

      // channelRenderer bloklarını parse et (channelId + kanal adı)
      const parsed = [];
      const seen = new Set();
      const rendererRe = /"channelRenderer":\{"channelId":"(UC[\w-]+)","title":\{"simpleText":"([^"]+)"\}/g;
      let match;
      while ((match = rendererRe.exec(html)) !== null) {
        const id = match[1];
        const name = match[2].trim();
        if (name && !seen.has(id)) {
          seen.add(id);
          parsed.push({ id, name });
        }
      }
      channels = parsed;
      subscriptionsCacheRaw = parsed;
      subscriptionsCacheTime = now;
    }

    if (channels.length === 0) {
      return res.json({ success: true, channels: [], sessionValid: false, message: 'Abone kanalı bulunamadı. Oturum geçersiz olabilir — Ayarlar → "YouTube\'da Oturum Aç" ile yenileyin.' });
    }

    const db = readDb();
    const result = channels.map(ch => ({
      ...ch,
      followed: db.channels.some(c => c.id === ch.id)
    }));
    res.json({ success: true, channels: result, sessionValid: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message || 'Abonelikler çekilemedi.' });
  }
});

/**
 * Seçilen YouTube abone kanallarını toplu olarak takip listesine ekler.
 * 
 * @name POST /api/tools/subscriptions/import
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi (gövde: { channels: [{id, name}] })
 * @param {object} res - Express yanıt nesnesi
 * @returns {Promise<void>}
 */
router.post('/tools/subscriptions/import', localhostOnly, async (req, res) => {
  try {
    const { channels } = req.body || {};
    if (!Array.isArray(channels) || channels.length === 0) {
      return res.status(400).json({ success: false, error: 'Eklenecek kanal seçilmedi.' });
    }

    const db = readDb();
    let added = 0;
    let skipped = 0;
    const addedNames = [];
    const addedIds = [];

    for (const ch of channels) {
      const id = ch && ch.id;
      const name = ch && ch.name;
      if (!id || !/^UC[\w-]{22}$/.test(id) || !name || typeof name !== 'string') {
        skipped++;
        continue;
      }
      if (db.channels.some(c => c.id === id)) {
        skipped++;
        continue;
      }
      const cleanName = name.trim();
      db.channels.push({
        id,
        name: cleanName,
        handle: `@${cleanName.replace(/\s+/g, '')}`,
        addedAt: new Date().toISOString(),
        quality: 'default',
        downloadShorts: false,
        avatar: '',
        shortsDurationLimit: 180,
        autoDownload: true,
        subscriberCount: ''
      });
      added++;
      addedNames.push(cleanName);
      addedIds.push(id);
    }

    if (added > 0) {
      writeDb(db);
      broadcast('db_update', db);
      broadcast('status_log', { message: `${added} YouTube aboneliği takip listesine eklendi.`, type: 'success' });

      // Arka planda yalnızca YENİ EKLENEN kanalların abone/avatar bilgilerini güncelle (600ms arayla)
      setTimeout(async () => {
        let changed = false;
        for (const chId of addedIds) {
          try {
            const dbForUpdate = readDb();
            const ch = dbForUpdate.channels.find(c => c.id === chId);
            if (ch) {
              await updateChannelFullInfo(ch);
              changed = true;
            }
          } catch (e) {}
          await new Promise(r => setTimeout(r, 600));
        }
        if (changed) {
          try { writeDb(readDb()); } catch (e) {}
        }
      }, 300);
    }

    res.json({ success: true, addedCount: added, skippedCount: skipped, addedNames });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message || 'Kanallar eklenemedi.' });
  }
});

/**
 * YouTube abonelikler (feed/channels) sayfasını WebView2 oynatıcıda açar.
 * 
 * @name POST /api/tools/open-subscriptions
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {object} res - Express yanıt nesnesi
 * @returns {Promise<void>}
 */
router.post('/tools/open-subscriptions', localhostOnly, (req, res) => {
  try {
    const subsUrl = 'https://www.youtube.com/feed/channels';
    const rootPlayerExe = path.resolve(process.cwd(), 'Multimedia HaYTooL.exe');
    const targetExe = fs.existsSync(rootPlayerExe) ? rootPlayerExe : null;
    if (targetExe) {
      exec(`"${targetExe}" "${subsUrl}"`, { windowsHide: false }, () => {});
      console.log('[YouTube Abonelikler] feed/channels sayfası yerleşik oynatıcıda açıldı.');
      return res.json({ success: true, message: 'YouTube abonelik sayfası açıldı.' });
    }
    open(subsUrl);
    res.json({ success: true, message: 'YouTube abonelik sayfası tarayıcıda açıldı.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Belirtilen dizin içerisindeki tüm dosyaları alt klasörleriyle birlikte özyinelemeli (recursive) olarak tarar.
 * 
 * @param {string} dir - Taranacak klasörün mutlak yolu
 * @returns {Array<string>} Bulunan tüm dosyaların yollarını içeren dizi
 */
function getFilesRecursively(dir) {
  let results = [];
  if (!dir || !fs.existsSync(dir) || isInsideFakap(dir)) return results;
  try {
    const list = fs.readdirSync(dir);
    for (const file of list) {
      if (file === '.pending_merge' || file.startsWith('.')) continue;
      const filePath = path.join(dir, file);
      if (isInsideFakap(filePath)) continue; // Fakap yedek klasörü ve dosyaları karşılaştırmadan tamamen dışlanır
      const stat = fs.statSync(filePath);
      if (stat && stat.isDirectory()) {
        results = results.concat(getFilesRecursively(filePath));
      } else {
        results.push(filePath);
      }
    }
  } catch (err) {
    console.error(`Error scanning directory ${dir}:`, err.message);
  }
  return results;
}

/**
 * db.json veritabanı dosyasının tüm içeriğini JSON olarak istemciye döner.
 * 
 * @name GET /api/db
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {object} res - Express yanıt nesnesi
 * @returns {void}
 */
router.get('/db', (req, res) => {
  res.json(readDb());
});

/**
 * Belirtilen YouTube videosunu doğrudan kuyruğa ekleyerek manuel indirmeyi başlatır.
 * 
 * @name POST /api/download-video
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {string} [req.body.videoId] - YouTube video ID'si (11 karakter)
 * @param {string} [req.body.url] - YouTube video bağlantı adresi (ID ayıklamak için)
 * @param {string} [req.body.title] - Özel video başlığı
 * @param {string} [req.body.channelName] - Kanal adı
 * @param {string} [req.body.channelId] - Kanal ID'si
 * @param {object} res - Express yanıt nesnesi
 * @returns {Promise<void>}
 */
router.post('/download-video', localhostOnly, async (req, res) => {
  const { videoId, url } = req.body;
  let { title, channelName, channelId } = req.body;

  let targetVideoId = videoId;

  // Fakap kayıtlarında kimlik "fakap_<videoId>" biçiminde olabilir; baştaki ön eki at.
  if (targetVideoId) targetVideoId = String(targetVideoId).replace(/^fakap_/, '');

  if (!targetVideoId && url) {
    const youtubeRegex = /(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?v=|watch\?.+&v=|shorts\/))([^?&"'>\s]{11})/;
    const match = url.match(youtubeRegex);
    if (match) {
      targetVideoId = match[1];
    }
  }

  if (!targetVideoId) return res.status(400).json({ error: 'Video ID veya URL gereklidir.' });
  if (!/^[a-zA-Z0-9_-]{11,64}$/.test(targetVideoId)) {
    return res.status(400).json({ error: 'Geçersiz Video ID formatı.' });
  }

  const db = readDb();
  const existingItem = (db.history || []).find(h => h.id === targetVideoId || h.id === videoId);
  if (existingItem && (existingItem.status === 'upcoming' || existingItem.duration === 'upcoming')) {
    const schedMs = existingItem.upcomingStartTimestamp ? new Date(existingItem.upcomingStartTimestamp).getTime() : 0;
    if (!schedMs || schedMs > Date.now()) {
      return res.status(409).json({
        success: false,
        code: 'upcoming',
        error: 'Bu video henüz yayınlanmadı (Prömiyer). Yayın zamanı geldiğinde indirilebilir.'
      });
    }
  }
  const targetUrl = existingItem ? resolveItemDownloadUrl(existingItem) : (url || `https://www.youtube.com/watch?v=${targetVideoId}`);

  if (!targetUrl) {
    return res.status(400).json({ error: 'İndirme bağlantısı bulunamadı.' });
  }

  if (!channelName || !title) {
    if (existingItem) {
      if (!title) title = existingItem.title;
      if (!channelName) channelName = existingItem.channelName;
      if (!channelId) channelId = existingItem.channelId;
    } else if (/^[a-zA-Z0-9_-]{11}$/.test(targetVideoId)) {
      try {
        console.log(`[Manual Download] Fetching video details from YouTube: ${targetVideoId}`);
        const details = await fetchVideoDuration(targetVideoId);
        if (details) {
          if (details.title) title = details.title;
          if (details.channelName) channelName = details.channelName;
          if (details.channelId) channelId = details.channelId;
        }
      } catch (err) {
        console.error(`[Manual Download] Error occurred:`, err.message);
      }
    }
  }

  if (downloadQueue.isPaused) {
    downloadQueue.isPaused = false;
    try {
      if (db && db.settings) {
        db.settings.isPaused = false;
        writeDb(db);
      }
    } catch (e) {}
  }

  downloadQueue.add({
    id: targetVideoId,
    originalId: existingItem?.originalId || targetVideoId,
    title: title || existingItem?.title || 'Bilinmeyen Video',
    channelId: channelId || existingItem?.channelId || 'manual',
    channelName: channelName || existingItem?.channelName || 'Manuel İndirme',
    url: targetUrl,
    webUrl: existingItem?.webUrl || (targetUrl.startsWith('http') ? targetUrl : ''),
    platform: existingItem?.platform || (targetUrl.includes('instagram.com') ? 'instagram' : ((targetUrl.includes('facebook.com') || targetUrl.includes('fb.watch') || targetUrl.includes('fb.com')) ? 'facebook' : (targetUrl.includes('tiktok.com') ? 'tiktok' : (targetUrl.includes('twitter.com') || targetUrl.includes('x.com') ? 'x' : 'youtube')))),
    publishedAt: existingItem?.publishedAt || '',
    isStandalone: existingItem?.isStandalone || String(targetVideoId).startsWith('ext_') || String(targetVideoId).startsWith('ws_'),
    skipChannelFolder: existingItem?.skipChannelFolder === true || String(targetVideoId).startsWith('ws_'),
    customFormat: existingItem?.customFormat,
    audioBitrate: existingItem?.audioBitrate,
    duration: existingItem?.duration || '',
    thumbnail: existingItem?.thumbnail || ''
  });

  if (!String(targetVideoId).startsWith('ext_') && !String(targetVideoId).startsWith('ws_')) {
    resolveMissingDurations();
  }

  res.json({ success: true, message: 'İndirme kuyruğuna eklendi.', videoId: targetVideoId });
});

/**
 * Kütüphane geçmişindeki videoların eksik kalan metadata detaylarını (süre, tarih vb.) onarır / günceller.
 * 
 * @name POST /api/library/update-metadata
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {string} req.body.type - Güncelleme türü ('downloaded' vb.)
 * @param {object} res - Express yanıt nesnesi
 * @returns {void}
 */
router.post('/library/update-metadata', localhostOnly, (req, res) => {
  try {
    const db = readDb();
    const type = req.body.type;
    let updated = false;
    let count = 0;

    if (type === 'downloaded') {
      db.history.forEach(item => {
        if (item.status === 'completed') {
          if (item.duration === '-') item.duration = '';
          if (item.publishedAt === '-') item.publishedAt = '';
          item.resolveAttempts = 0;
          updated = true;
          count++;
        }
      });
    } else {
      db.history.forEach(item => {
        if (item.duration === '-') item.duration = '';
        if (item.publishedAt === '-') item.publishedAt = '';
        item.resolveAttempts = 0;
        updated = true;
        count++;
      });
    }

    if (updated) {
      writeDb(db);
      broadcast('db_update', readDb());
    }

    resolveMissingDurations();
    res.json({ success: true, count });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Tüm İndirmeleri İptal Et / Sıfırla
/**
 * Tüm kayıtlı kanalların RSS akışlarını sırayla arka planda denetler (Manuel senkronizasyon tetiklemesi).
 * 
 * @name POST /api/sync
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {object} res - Express yanıt nesnesi
 * @returns {void}
 */
router.post(['/sync', '/history/sync'], localhostOnly, async (req, res) => {
  try {
    const db = readDb();
    if (!db.channels || db.channels.length === 0) {
      return res.json({ success: true, message: 'İzlenen kanal bulunmuyor.' });
    }
    
    const source = req.body?.source || 'ui';
    const result = await triggerChannelCheck(source);

    if (result.inProgress) {
      return res.json({ success: true, message: 'Tarama zaten devam ediyor.' });
    }

    const successMsg = `Tüm kanalların denetimi ${result.duration || 0} saniyede tamamlandı. ${result.newVideos || 0} yeni video bulundu.`;
    broadcast('status_log', { message: successMsg, type: 'success' });
    
    res.json({ 
      success: true, 
      message: successMsg, 
      duration: result.duration, 
      newVideos: result.newVideos 
    });
  } catch (err) {
    console.error('[History Sync Error]:', err.message);
    res.status(500).json({ error: err.message });
  }
});

/**
 * İndirme dizinindeki fiziksel dosyaları veritabanı kayıtları ile karşılaştırarak tutarsızlıkları (kayıtlı olup fiziksel bulunamayanlar, fiziksel bulunup veritabanında olmayanlar vb.) listeler.
 * 
 * @name GET /api/tools/compare-files
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {object} res - Express yanıt nesnesi
 * @returns {void}
 */
router.get('/tools/compare-files', localhostOnly, (req, res) => {
  const db = readDb();
  const folder = db.settings.downloadPath;
  
  if (!fs.existsSync(folder)) {
    return res.json({ success: true, untrackedFiles: [], unrelatedFiles: [], missingFiles: [] });
  }

  const allFiles = getFilesRecursively(folder);
  const videoExtensions = ['.mp4', '.mkv', '.webm', '.avi', '.ts', '.3gp', '.flv'];
  
  const formatBytes = (bytes) => {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  };

  const completedHistory = (db.history || []).filter(h =>
    h.status === 'completed' &&
    !h.isFakap &&
    !String(h.id || '').startsWith('fakap_') &&
    (!h.filePath || !isInsideFakap(h.filePath))
  );
  const completedHistoryIds = new Set(completedHistory.map(h => h.id));
  const completedPaths = new Set(completedHistory.map(h => h.filePath ? path.resolve(h.filePath).toLowerCase() : '').filter(Boolean));
  
  const untrackedFiles = [];
  const unrelatedFiles = [];
  const diskVideos = [];

  for (const filePath of allFiles) {
    const filename = path.basename(filePath);
    const filenameLower = filename.toLowerCase();
    
    if (filenameLower === 'avatar.ico' || filenameLower === 'avatar.jpg' || filenameLower === 'desktop.ini') {
      continue;
    }

    const ext = path.extname(filePath).toLowerCase();
    // YouTube (11 karakter) veya Harici platformlar (ext_...) video ID eşleştirmesi
    const idMatch = filename.match(/\[([a-zA-Z0-9_-]{11,64})\]/);
    let videoId = null;
    if (idMatch) {
      videoId = idMatch[1];
    }
    
    if (videoId && videoExtensions.includes(ext)) {
      diskVideos.push(videoId);
    }

    // Dosyanın veya ilişkili video dosyasının zaten veritabanında kayıtlı olup olmadığını doğrula
    const isAlreadyTracked = (videoId && completedHistoryIds.has(videoId)) || completedPaths.has(path.resolve(filePath).toLowerCase());
    if (isAlreadyTracked) {
      continue;
    }

    // İlgili video için indirilmiş kapak resmi (.jpg, .webp) veya açıklama (.description, .vtt) yardımcı dosyalarını alakasız sayma
    // Ancak ana video dosyası diskte fiziksel olarak yoksa bu yardımcı dosyalar ARTIK (yetim) sayılmalıdır
    const basePath = filePath.slice(0, -ext.length);
    const masterVideoExists = videoExtensions.some(vext => {
      const candidateVideoPath = basePath + vext;
      return completedPaths.has(path.resolve(candidateVideoPath).toLowerCase()) && fs.existsSync(candidateVideoPath);
    });
    if (masterVideoExists) {
      continue;
    }
    
    try {
      const stat = fs.statSync(filePath);
      const fileData = {
        id: videoId,
        title: filename,
        filename: filename,
        filePath: filePath,
        fileSize: formatBytes(stat.size)
      };
      
      if (videoId) {
        if (videoExtensions.includes(ext)) {
          const nameWithoutExt = filename.slice(0, filename.length - ext.length);
          const bracketIndex = nameWithoutExt.lastIndexOf(' [');
          let channelName = '';
          let title = nameWithoutExt;
          if (bracketIndex !== -1) {
            const titleAndChannel = nameWithoutExt.slice(0, bracketIndex);
            const dashIndex = titleAndChannel.indexOf(' - ');
            if (dashIndex !== -1) {
              channelName = titleAndChannel.slice(0, dashIndex).trim();
              title = titleAndChannel.slice(dashIndex + 3).trim();
            } else {
              title = titleAndChannel.trim();
            }
          }
          fileData.channelName = channelName;
          fileData.title = title;
          untrackedFiles.push(fileData);
        } else {
          unrelatedFiles.push(fileData);
        }
      } else {
        unrelatedFiles.push(fileData);
      }
    } catch (e) {
      // Kasıtlı sessiz: Bozuk veya erişilemeyen bir dosya karşılaştırmayı durdurmasın, atla ve devam et.
    }
  }

  const missingFiles = [];
  for (const item of completedHistory) {
    const existsOnDisk = diskVideos.includes(item.id) || (item.filePath && fs.existsSync(item.filePath));
    if (!existsOnDisk) {
      missingFiles.push({
        id: item.id,
        title: item.title,
        channelName: item.channelName,
        channelId: item.channelId,
        filePath: item.filePath,
        publishedAt: item.publishedAt,
        downloadedAt: item.downloadedAt
      });
    }
  }

  const emptyFolders = [];
  try {
    const rootEntries = fs.readdirSync(folder, { withFileTypes: true });
    const followedChannelNames = new Set();
    const followedChannelCustomFolders = new Set();
    (db.channels || []).forEach(c => {
      const name = (c.name || '').trim();
      if (name) {
        followedChannelNames.add(name.toLowerCase());
        followedChannelNames.add(name.replace(/[. ]+$/, '#').toLowerCase());
        followedChannelNames.add(name.replace(/[<>:"/\\|?*]/g, '_').toLowerCase());
      }
      if (c.customFolder) {
        followedChannelCustomFolders.add(c.customFolder.trim().toLowerCase());
      }
      if (c.id) {
        followedChannelNames.add(c.id.trim().toLowerCase());
      }
    });
    
    const activeHistoryDirs = new Set(
      completedHistory
        .map(h => h.filePath ? path.dirname(path.resolve(h.filePath)).toLowerCase() : '')
        .filter(Boolean)
    );

    for (const entry of rootEntries) {
      if (!entry.isDirectory()) continue;
      const dirName = entry.name;
      const dirPath = path.join(folder, dirName);
      const dirPathResolved = path.resolve(dirPath);
      const dirLower = dirPathResolved.toLowerCase();
      
      // Fakap veya sistem/özel klasörleri atla
      if (isInsideFakap(dirPathResolved) || dirName.toLowerCase() === 'fakap' || dirName.startsWith('.')) continue;

      try {
        const dirNameLower = dirName.toLowerCase();
        const isFollowed = followedChannelNames.has(dirNameLower) || followedChannelCustomFolders.has(dirNameLower);
        const hasActiveVideosInHistory = activeHistoryDirs.has(dirLower);

        // KRİTİK GÜVENLİK: Kanal takip listesindeyse (isFollowed) veya veritabanında aktif videosu varsa (hasActiveVideosInHistory)
        // diskteki klasörü ve simge/avatar dosyaları ASLA temizlenemez, korunur.
        if (isFollowed || hasActiveVideosInHistory) {
          continue;
        }

        const subEntries = fs.readdirSync(dirPathResolved);
        const hasAnyVideo = subEntries.some(name => videoExtensions.includes(path.extname(name).toLowerCase()));
        if (hasAnyVideo) {
          continue;
        }

        const nonJunkEntries = subEntries.filter(name => {
          const n = name.toLowerCase();
          return n !== 'avatar.ico' && n !== 'avatar.jpg' && n !== 'desktop.ini' && n !== 'thumbs.db' && n !== 'folder.jpg';
        });

        const isCompletelyEmpty = subEntries.length === 0;
        const hasOnlyJunk = subEntries.length > 0 && nonJunkEntries.length === 0;

        // Yalnızca takipten çıkılmış (sahipsiz) ve içinde video kalmamış klasörler:
        if (isCompletelyEmpty || hasOnlyJunk || nonJunkEntries.length <= 3) {
          emptyFolders.push({
            folderName: dirName,
            folderPath: dirPathResolved,
            fileCount: subEntries.length,
            isFollowed: false,
            hasOnlyJunk: hasOnlyJunk || isCompletelyEmpty
          });
        }
      } catch (subErr) {
        // İzin veya erişim hatası olan alt klasörleri atla
      }
    }
  } catch (err) {
    console.error('Kanal klasörleri taranırken hata:', err.message);
  }

  res.json({
    success: true,
    untrackedFiles,
    unrelatedFiles,
    missingFiles,
    emptyFolders
  });
});

/**
 * Belirtilen dosyanın disk üzerindeki klasör konumunu Windows Gezgini'nde (Explorer) açar ve dosyayı seçili gösterir.
 * 
 * @name POST /api/tools/open-file-location
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {string} req.body.filePath - Konumu açılacak dosyanın mutlak yolu
 * @param {object} res - Express yanıt nesnesi
 * @returns {void}
 */
router.post('/tools/open-file-location', localhostOnly, (req, res) => {
  let { filePath, videoId } = req.body || {};
  const db = readDb();
  const downloadPathResolved = path.resolve(db.settings.downloadPath);
  const fakapPathResolved = db.settings.fakapFolder ? path.resolve(db.settings.fakapFolder) : null;
  const cleanVideoId = videoId ? String(videoId).replace(/^fakap_/, '') : '';
  const matchedItem = videoId ? db.history.find(h => h.id === videoId || h.id === cleanVideoId) : null;

  // Fallback: filePath verilmemisse veya diskte yoksa once db.history kaydina ve videoId ile indirme klasorune bak
  if (!filePath || !fs.existsSync(path.resolve(filePath))) {
    if (matchedItem && matchedItem.filePath && fs.existsSync(path.resolve(matchedItem.filePath))) {
      filePath = matchedItem.filePath;
    } else if (cleanVideoId) {
      const found = findVideoFileInDownloadDir(cleanVideoId, db.settings.downloadPath);
      if (found && fs.existsSync(found)) {
        filePath = found;
      }
    }
  }

  if (!filePath) return res.status(400).json({ error: 'filePath parametresi gereklidir.' });
  
  const resolvedFile = path.resolve(filePath);
  const resolvedLower = resolvedFile.toLowerCase();
  const isInsideDownloadDir = resolvedLower.startsWith(downloadPathResolved.toLowerCase());
  const isInsideFakapDir = fakapPathResolved ? resolvedLower.startsWith(fakapPathResolved.toLowerCase()) : false;
  const isKnownHistoryPath = matchedItem && matchedItem.filePath && path.resolve(matchedItem.filePath).toLowerCase() === resolvedLower;

  if (!isInsideDownloadDir && !isInsideFakapDir && !isKnownHistoryPath) {
    return res.status(403).json({ error: 'Güvenlik hatası: İndirme klasörü dışındaki bir dosya açılamaz.' });
  }
  
  if (!fs.existsSync(resolvedFile)) {
    return res.status(404).json({ error: 'Dosya bulunamadı.' });
  }
  
  try {
    console.log(`[Konum Aç] Explorer üzerinde gösteriliyor: ${resolvedFile}`);
    if (process.platform === 'win32') {
      const normalizedPath = path.normalize(resolvedFile);
      try {
        const child = spawn('explorer.exe', [`/select,"${normalizedPath}"`], {
          windowsVerbatimArguments: true
        });
        child.on('error', () => {});
        child.unref();
      } catch (e) {
        exec(`explorer.exe /select,"${normalizedPath}"`);
      }
      const folderName = path.basename(path.dirname(resolvedFile));
      const escapedFolder = folderName.replace(/'/g, "''");
      setTimeout(() => {
        try {
          const actScript = `(New-Object -ComObject wscript.shell).AppActivate('${escapedFolder}') | Out-Null`;
          const encAct = Buffer.from(actScript, 'utf16le').toString('base64');
          execFile('powershell.exe', [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-EncodedCommand',
            encAct
          ], { windowsHide: true }, () => {});
        } catch (e) {}
      }, 450);
    } else if (process.platform === 'darwin') {
      exec(`open -R "${resolvedFile}"`);
    } else {
      exec(`dolphin --select "${resolvedFile}"`, (err) => {
        if (err) {
          exec(`xdg-open "${path.dirname(resolvedFile)}"`);
        }
      });
    }
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Veritabanında ve disk üzerinde bulunan dosyaları eşitlemek için toplu düzeltme / onarma işlemleri yapar.
 * 
 * @name POST /api/tools/fix-files
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {string} req.body.action - Yapılacak eylem ('delete-untracked', 'import-untracked', 'clean-missing', 'delete-history-item', 'mark-missing-as-not-downloaded')
 * @param {Array<string>} [req.body.videoIds] - Eylem kapsamındaki video ID listesi
 * @param {Array<string>} [req.body.filePaths] - Eylem kapsamındaki dosya yolu listesi
 * @param {Array<object>} [req.body.filesToImport] - İçe aktarılacak dosyaların bilgileri
 * @param {object} res - Express yanıt nesnesi
 * @returns {Promise<void>}
 */
router.post('/tools/fix-files', localhostOnly, async (req, res) => {
  const { action, videoIds, filePaths, filesToImport, folderPaths, unrelatedFilePaths, missingVideoIds, emptyFolderPaths } = req.body;
  const release = await acquireDbLock();
  
  try {
    const db = readDb();
    const downloadPathResolved = path.resolve(db.settings.downloadPath);
    let deletedCount = 0;
    let importedCount = 0;

    if (action === 'delete-untracked' || action === 'delete-unrelated' || action === 'delete-untracked-file' || action === 'delete-unrelated-file') {
      if (filePaths && filePaths.length > 0) {
        for (const f of filePaths) {
          const resolvedFile = path.resolve(f);
          if (!resolvedFile.toLowerCase().startsWith(downloadPathResolved.toLowerCase())) continue;
          
          try {
            if (!fs.existsSync(resolvedFile)) continue;
            
            if (action === 'delete-untracked' || action === 'delete-untracked-file') {
              const baseName = path.basename(resolvedFile);
              const ext = path.extname(resolvedFile);
              const baseNameWithoutExt = baseName.slice(0, baseName.length - ext.length);
              
              const idMatch = baseName.match(/\[([a-zA-Z0-9_-]{11})\]/);
              const targetToken = idMatch ? `[${idMatch[1]}]` : null;

              const parentDir = path.dirname(resolvedFile);
              const siblings = fs.readdirSync(parentDir);

              for (const sibling of siblings) {
                const fullSibling = path.join(parentDir, sibling);
                let shouldDelete = false;
                
                if (targetToken && sibling.includes(targetToken)) {
                  shouldDelete = true;
                } else if (!targetToken && sibling.startsWith(baseNameWithoutExt)) {
                  shouldDelete = true;
                }

                if (shouldDelete) {
                  try {
                    if (fullSibling.toLowerCase().startsWith(downloadPathResolved.toLowerCase())) {
                      fs.unlinkSync(fullSibling);
                    }
                  } catch (e) {
                    // Kasıtlı sessiz: Companion dosyası silinemezse ana silme işlemi devam etsin.
                  }
                }
              }
            }

            if (fs.existsSync(resolvedFile)) {
              fs.unlinkSync(resolvedFile);
              deletedCount++;
            }
          } catch (err) {
            console.error(`Dosya silinemedi: ${resolvedFile}`, err.message);
          }
        }
      }
    } else if (action === 'import-untracked') {
      if (filesToImport && filesToImport.length > 0) {
        for (const fileData of filesToImport) {
          if (!fileData.id || !fileData.filePath) continue;
          const resolvedFile = path.resolve(fileData.filePath);
          if (!resolvedFile.toLowerCase().startsWith(downloadPathResolved.toLowerCase())) continue;
          if (!fs.existsSync(resolvedFile)) continue;

          const existsInDb = db.history.some(h => h.id === fileData.id);
          if (!existsInDb) {
            let title = fileData.title || fileData.filename;
            let channelName = fileData.channelName || 'İçe Aktarılan Kanal';
            let channelId = 'imported';

            const matchingChannel = db.channels.find(c => c.name.toLowerCase() === channelName.toLowerCase());
            if (matchingChannel) {
              channelId = matchingChannel.id;
              channelName = matchingChannel.name;
            }

            let publishedAt = new Date().toISOString();
            let duration = '';
            
            try {
              const details = await fetchVideoDuration(fileData.id);
              if (details) {
                if (details.publishedAt) publishedAt = details.publishedAt;
                if (details.duration) duration = details.duration;
              }
            } catch (err) {
              // Kasıtlı sessiz: Süre çözümlenemese de işleme devam edilir
            }

            try {
              const stats = fs.statSync(resolvedFile);
              const sizeInBytes = stats.size;
              let fileSizeStr = '';
              if (sizeInBytes >= 1024 * 1024 * 1024) {
                fileSizeStr = Math.round(sizeInBytes / (1024 * 1024 * 1024)) + ' GB';
              } else {
                fileSizeStr = Math.round(sizeInBytes / (1024 * 1024)) + ' MB';
              }

              db.history.push({
                id: fileData.id,
                title: title,
                channelId: channelId,
                channelName: channelName,
                downloadedAt: new Date().toISOString(),
                publishedAt: publishedAt,
                status: 'completed',
                progress: 100,
                fileSize: fileSizeStr,
                filePath: resolvedFile,
                duration: duration
              });
              importedCount++;
            } catch (err) {
              // Kasıtlı sessiz: Dosya istatistiği alınamazsa işlem devam eder
            }
          }
        }
        if (importedCount > 0) {
          writeDb(db);
        }
      }
    } else if (action === 'clean-missing') {
      if (videoIds && videoIds.length > 0) {
        const idSet = new Set(videoIds);
        db.history = db.history.filter(item => {
          if (item.status === 'completed' && idSet.has(item.id)) {
            const diskPath = item.filePath;
            if (!diskPath || !fs.existsSync(diskPath)) {
              deletedCount++;
              return false;
            }
          }
          return true;
        });
        if (deletedCount > 0) {
          writeDb(db);
        }
      }
    } else if (action === 'delete-history-item') {
      if (videoIds && videoIds.length > 0) {
        const idSet = new Set(videoIds);
        db.history = db.history.filter(item => {
          if (idSet.has(item.id)) {
            deletedCount++;
            return false;
          }
          return true;
        });
        if (deletedCount > 0) {
          writeDb(db);
        }
      }
    } else if (action === 'mark-missing-as-not-downloaded') {
      if (videoIds && videoIds.length > 0) {
        const idSet = new Set(videoIds);
        db.history.forEach(item => {
          if (idSet.has(item.id)) {
            item.status = 'ignored';
            item.filePath = '';
            item.fileSize = '';
            item.progress = 0;
            deletedCount++;
          }
        });
        if (deletedCount > 0) {
          writeDb(db);
        }
      }
    } else if (action === 'delete-empty-folders' || action === 'delete-empty-folder') {
      const targets = folderPaths || (req.body.folderPath ? [req.body.folderPath] : []);
      if (targets && targets.length > 0) {
        const followedChannelNames = new Set();
        const followedChannelCustomFolders = new Set();
        (db.channels || []).forEach(c => {
          const name = (c.name || '').trim();
          if (name) {
            followedChannelNames.add(name.toLowerCase());
            followedChannelNames.add(name.replace(/[. ]+$/, '#').toLowerCase());
            followedChannelNames.add(name.replace(/[<>:"/\\|?*]/g, '_').toLowerCase());
          }
          if (c.customFolder) followedChannelCustomFolders.add(c.customFolder.trim().toLowerCase());
          if (c.id) followedChannelNames.add(c.id.trim().toLowerCase());
        });

        for (const fp of targets) {
          const resolvedDir = path.resolve(fp);
          if (!resolvedDir.toLowerCase().startsWith(downloadPathResolved.toLowerCase())) continue;
          if (resolvedDir.toLowerCase() === downloadPathResolved.toLowerCase()) continue;
          if (isInsideFakap(resolvedDir) || path.basename(resolvedDir).toLowerCase() === 'fakap') continue;

          const baseNameLower = path.basename(resolvedDir).toLowerCase();
          if (followedChannelNames.has(baseNameLower) || followedChannelCustomFolders.has(baseNameLower)) {
            console.warn(`[Güvenlik] Takip edilen kanal klasörü korundu, silinemez: ${resolvedDir}`);
            continue;
          }

          try {
            if (fs.existsSync(resolvedDir)) {
              fs.rmSync(resolvedDir, { recursive: true, force: true });
              deletedCount++;
            }
          } catch (e) {
            console.error(`Klasör silinemedi: ${resolvedDir}`, e.message);
          }
        }
      }
    } else if (action === 'sync-all') {
      // 1. Diskteki tüm alakasız/artık dosyaları sil
      const filesToDelete = unrelatedFilePaths || filePaths || [];
      for (const f of filesToDelete) {
        const resolvedFile = path.resolve(f);
        if (!resolvedFile.toLowerCase().startsWith(downloadPathResolved.toLowerCase())) continue;
        if (isInsideFakap(resolvedFile)) continue;
        try {
          if (fs.existsSync(resolvedFile)) {
            fs.unlinkSync(resolvedFile);
            deletedCount++;
          }
        } catch (e) {}
      }

      // 2. Diskte olmayan tüm eksik video kayıtlarını veritabanından kaldır
      let cleanedHistoryCount = 0;
      const missingIds = missingVideoIds || videoIds || [];
      if (missingIds.length > 0) {
        const idSet = new Set(missingIds);
        db.history = db.history.filter(item => {
          if (idSet.has(item.id)) {
            cleanedHistoryCount++;
            return false;
          }
          return true;
        });
        if (cleanedHistoryCount > 0) {
          writeDb(db);
        }
      }

      // 3. Sahipsiz / boş kanal klasörlerini diskten sil
      let deletedFoldersCount = 0;
      const foldersToDelete = emptyFolderPaths || folderPaths || [];
      const followedChannelNames = new Set();
      const followedChannelCustomFolders = new Set();
      (db.channels || []).forEach(c => {
        const name = (c.name || '').trim();
        if (name) {
          followedChannelNames.add(name.toLowerCase());
          followedChannelNames.add(name.replace(/[. ]+$/, '#').toLowerCase());
          followedChannelNames.add(name.replace(/[<>:"/\\|?*]/g, '_').toLowerCase());
        }
        if (c.customFolder) followedChannelCustomFolders.add(c.customFolder.trim().toLowerCase());
        if (c.id) followedChannelNames.add(c.id.trim().toLowerCase());
      });

      for (const fp of foldersToDelete) {
        const resolvedDir = path.resolve(fp);
        if (!resolvedDir.toLowerCase().startsWith(downloadPathResolved.toLowerCase())) continue;
        if (resolvedDir.toLowerCase() === downloadPathResolved.toLowerCase()) continue;
        if (isInsideFakap(resolvedDir) || path.basename(resolvedDir).toLowerCase() === 'fakap') continue;

        const baseNameLower = path.basename(resolvedDir).toLowerCase();
        if (followedChannelNames.has(baseNameLower) || followedChannelCustomFolders.has(baseNameLower)) {
          console.warn(`[Güvenlik] Takip edilen kanal klasörü korundu, silinemez: ${resolvedDir}`);
          continue;
        }

        try {
          if (fs.existsSync(resolvedDir)) {
            fs.rmSync(resolvedDir, { recursive: true, force: true });
            deletedFoldersCount++;
          }
        } catch (e) {}
      }

      broadcast('db_update', readDb());
      return res.json({
        success: true,
        deletedCount,
        cleanedHistoryCount,
        deletedFoldersCount,
        message: `${deletedCount} artık dosya, ${cleanedHistoryCount} eksik kayıt ve ${deletedFoldersCount} sahipsiz klasör temizlendi.`
      });
    }

    broadcast('db_update', readDb());
    res.json({ success: true, deletedCount, importedCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    release();
  }
});

/**
 * Windows işletim sistemine özel yerel klasör seçim diyaloğunu (FolderBrowserDialog) başlatarak seçilen yolu döner.
 * İsteğe bağlı req.body.startPath verilirse diyalog o klasörde açılır, aksi halde indirme klasörü kullanılır.
 * 
 * @name POST /api/select-folder
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {string} [req.body.startPath] - Diyaloğun açılacağı başlangıç klasörü
 * @param {object} res - Express yanıt nesnesi
 * @returns {void}
 */
router.post('/select-folder', localhostOnly, (req, res) => {
  const db = readDb();
  const bodyStart = (typeof req.body?.startPath === 'string') ? req.body.startPath.trim() : '';
  const currentPath = (bodyStart && fs.existsSync(bodyStart)) ? bodyStart : (db.settings.downloadPath || '');
  const escapedPath = currentPath.replace(/'/g, "''");
  
  const psScript = `Add-Type -AssemblyName System.Windows.Forms; $dialog = New-Object System.Windows.Forms.FolderBrowserDialog; $dialog.Description = 'Please select a download folder'; $dialog.SelectedPath = '${escapedPath}'; $dialog.ShowNewFolderButton = $true; $form = New-Object System.Windows.Forms.Form; $form.TopMost = $true; $form.Opacity = 0; $form.Show(); $form.Activate(); $result = $dialog.ShowDialog($form); $form.Close(); if ($result -eq 'OK') { Write-Output $dialog.SelectedPath } else { Write-Output 'CANCEL' }`;
  const encodedPs = Buffer.from(psScript, 'utf16le').toString('base64');
  
  execFile('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand', encodedPs], (err, stdout, stderr) => {
    if (err) {
      console.error('Folder selection error:', err.message || stderr);
      return res.status(500).json({ error: 'Klasör seçim penceresi açılamadı.' });
    }
    const selectedPath = stdout.trim();
    if (selectedPath && selectedPath !== 'CANCEL') {
      res.json({ success: true, path: selectedPath });
    } else {
      res.json({ success: false, message: 'Klasör seçimi iptal edildi.' });
    }
  });
});

/**
 * Belirtilen kanalın veya genel indirme klasörünü yerel işletim sisteminin dosya yöneticisinde (Explorer/Finder) açar.
 * 
 * @name POST /api/open-folder
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {string} [req.body.channelName] - Açılacak kanala özel alt klasörün adı
 * @param {object} res - Express yanıt nesnesi
 * @returns {void}
 */
router.post('/open-folder', localhostOnly, (req, res) => {
  const db = readDb();
  let folder = db.settings.downloadPath;
  
  const { channelName } = req.body || {};
  if (channelName && typeof channelName === 'string') {
    const baseDownloadPath = path.resolve(db.settings.downloadPath);
    const targetFolder = path.resolve(baseDownloadPath, channelName);
    const relative = path.relative(baseDownloadPath, targetFolder);
    const isSafe = relative && !relative.startsWith('..') && !path.isAbsolute(relative);
    
    if (isSafe && fs.existsSync(targetFolder)) {
      folder = targetFolder;
    }
  }

  if (!fs.existsSync(folder)) {
    try {
      fs.mkdirSync(folder, { recursive: true });
    } catch (err) {
      return res.status(500).json({ error: 'Klasör oluşturulamadı.' });
    }
  }

  if (process.platform === 'win32') {
    const resolvedFolder = path.resolve(folder);
    execFile('explorer.exe', [resolvedFolder], () => {});
    const folderName = path.basename(resolvedFolder);
    const escapedFolder = folderName.replace(/'/g, "''");
    setTimeout(() => {
      try {
        const actScript = `(New-Object -ComObject wscript.shell).AppActivate('${escapedFolder}') | Out-Null`;
        const encAct = Buffer.from(actScript, 'utf16le').toString('base64');
        execFile('powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-EncodedCommand',
          encAct
        ], { windowsHide: true }, () => {});
      } catch (e) {}
    }, 450);
  } else if (process.platform === 'darwin') {
    open(folder);
  } else {
    execFile('xdg-open', [path.resolve(folder)], () => {});
  }
  res.json({ success: true });
});

/**
 * Kütüphane / geçmiş listesinden bir videoyu siler ve isteğe bağlı olarak diski de temizler.
 * 
 * @name DELETE /api/history/:id
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {string} req.params.id - Silinecek videonon YouTube ID'si (11 karakter)
 * @param {boolean} [req.query.deleteFile] - Disk üzerindeki video dosyasının da silinip silinmeyeceği
 * @param {object} res - Express yanıt nesnesi
 * @returns {Promise<void>}
 */
router.delete('/history/:id', localhostOnly, async (req, res) => {
  const { id } = req.params;

  // Fakap yedeği silme: kimlik "fakap_<videoId>" ise kaydı ve dosyasını Fakap servisi siler.
  if (String(id).startsWith('fakap_')) {
    try {
      const ok = await deleteFakapVideo(String(id));
      if (ok) {
        broadcast('db_update', readDb());
        return res.json({ success: true, deletedFile: true });
      }
      return res.status(404).json({ error: 'Fakap kaydı bulunamadı.' });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  if (!/^[a-zA-Z0-9_-]{11,64}$/.test(id)) {
    return res.status(400).json({ error: 'Geçersiz Video ID formatı.' });
  }
  const deleteFile = req.query.deleteFile === 'true';
  const markWatched = req.query.markWatched === 'true';
  
  console.log(`\n--- SİLME İŞLEMİ BAŞLATILDI ---`);
  console.log(`Tarih/Saat: ${new Date().toLocaleString('tr-TR')}`);
  console.log(`Target Video ID: ${id}`);
  console.log(`Bilgisayardan dosya silinsin mi: ${deleteFile}`);
  console.log(`YouTube'da izlendi olarak işaretlensin mi: ${markWatched}`);

  // 1. Oynatılmakta olan video akışını (stream) derhal kapat ve dosya kilitlerini serbest bırak
  try {
    closeActiveVideoStreams(id);
  } catch (streamErr) {
    console.warn(`[Stream Kapatma Uyarısı]:`, streamErr.message);
  }

  // Windows dosya tanıtıcılarının serbest bırakılması için kısa bir bekleme
  await new Promise(r => setTimeout(r, 120));

  const db = readDb();
  const hideOnDelete = typeof req.query.hideOnDelete !== 'undefined'
    ? req.query.hideOnDelete === 'true'
    : (db.settings && db.settings.hideOnDelete !== false);
  console.log(`Kütüphanede gizlensin mi: ${hideOnDelete}`);

  const existingItem = (db.history || []).find(h => h.id === id);
  const videoTitle = existingItem?.title || id;
  const channelName = existingItem?.channelName || '';
  const channelId = existingItem?.channelId || '';
  const duration = existingItem?.duration || '';
  const publishedAt = existingItem?.publishedAt || '';

  addTerminalLog(`[Silme] "${videoTitle}" (${id}) silme süreci başlatıldı (Dosya: ${deleteFile ? 'Evet' : 'Hayır'}, YouTube İzlendi: ${markWatched ? 'Evet' : 'Hayır'}).`, 'info');

  let deletedAny = false;
  let failedToDelete = [];

  if (deleteFile) {
    try {
      const filesToDelete = new Set();
      const targetPattern = `[${id}]`;

      // 1. Yol tabanlı tam eşleşme ve komşu yan dosyalar (.jpg, .webp, .vtt vb.)
      if (existingItem?.filePath) {
        try {
          if (fs.existsSync(existingItem.filePath)) {
            filesToDelete.add(existingItem.filePath);
          }
          const ext = path.extname(existingItem.filePath);
          const baseName = path.basename(existingItem.filePath, ext);
          const dirName = path.dirname(existingItem.filePath);
          
          if (fs.existsSync(dirName)) {
            const dirFiles = await fs.promises.readdir(dirName);
            for (const file of dirFiles) {
              if (isCompanionFile(file, path.basename(existingItem.filePath), baseName, targetPattern)) {
                filesToDelete.add(path.join(dirName, file));
              }
            }
          }
        } catch (pathErr) {
          console.error('[Akıllı Silme Hata]:', pathErr.message);
        }
      }

      // 2. İndirme kök dizininde özyinelemeli (recursive) arama (tüm kanallar/kategoriler dahil)
      const downloadRoot = db.settings.downloadPath;
      if (downloadRoot && fs.existsSync(downloadRoot)) {
        const ignoredDirs = ['$recycle.bin', 'system volume information', '.git', 'node_modules', 'temp', '0nogithub', 'scratch', 'backup'];
        function scanFolderRecursively(dir, depth = 0) {
          if (depth > 3) return;
          try {
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            for (const entry of entries) {
              const fullPath = path.join(dir, entry.name);
              if (entry.isDirectory()) {
                const lower = entry.name.toLowerCase();
                if (!ignoredDirs.includes(lower) && !lower.startsWith('.') && !isInsideFakap(fullPath)) {
                  scanFolderRecursively(fullPath, depth + 1);
                }
              } else {
                if (entry.name.includes(targetPattern)) {
                  filesToDelete.add(fullPath);
                }
              }
            }
          } catch (e) {}
        }
        scanFolderRecursively(downloadRoot, 0);
      }

      if (filesToDelete.size > 0) {
        console.log(`Eşleşen toplam ${filesToDelete.size} dosya bulundu, siliniyor...`);
        for (const fullPath of filesToDelete) {
          let deleted = false;
          let lastErr = null;

          // Dosya kilitlerine karşı 5 kademeli deneme
          for (let attempt = 1; attempt <= 5; attempt++) {
            try {
              if (!fs.existsSync(fullPath)) {
                deleted = true;
                break;
              }
              await fs.promises.unlink(fullPath);
              console.log(`BAŞARI: Dosya silindi: ${path.basename(fullPath)} (Deneme: ${attempt})`);
              deletedAny = true;
              deleted = true;
              break;
            } catch (e) {
              lastErr = e;
              if (e.code === 'ENOENT') {
                deleted = true;
                break;
              }
              if (attempt < 5 && (e.code === 'EBUSY' || e.code === 'EPERM')) {
                await new Promise(r => setTimeout(r, attempt * 80));
              }
            }
          }

          // Türkçe Açıklama: fs.unlink kilitliyse salt-okunur özniteliğini kaldırıp tekrar dene.
          // Eski cmd.exe /c del çağrısı kaldırıldı: dosya adındaki tırnak işaretleriyle kabuk enjeksiyonuna açıktı.
          if (!deleted && process.platform === 'win32') {
            try {
              await fs.promises.chmod(fullPath, 0o666).catch(() => {});
              await fs.promises.unlink(fullPath);
              console.log(`BAŞARI (Zorla silme): ${path.basename(fullPath)}`);
              deletedAny = true;
              deleted = true;
            } catch (forceErr) {}
          }

          // Dosya harici bir uygulama (antivirüs vb.) tarafından kilitli kalmışsa arka plan temizliğine al
          if (!deleted && fs.existsSync(fullPath)) {
            console.warn(`HATA: Dosya kilitli, arka planda silinmek üzere zamanlandı: ${path.basename(fullPath)}`);
            failedToDelete.push(path.basename(fullPath));

            let bgAttempts = 0;
            const bgInterval = setInterval(async () => {
              bgAttempts++;
              try {
                if (!fs.existsSync(fullPath)) {
                  clearInterval(bgInterval);
                  return;
                }
                await fs.promises.unlink(fullPath);
                console.log(`[Arka Plan Silme Başarılı]: ${path.basename(fullPath)}`);
                clearInterval(bgInterval);
              } catch (bgErr) {
                if (bgAttempts >= 10) {
                  clearInterval(bgInterval);
                }
              }
            }, 2000);
          }
        }
      }

      if (deletedAny) {
        broadcast('status_log', { message: `İlgili video dosyaları bilgisayarınızdan silindi: ${videoTitle}`, type: 'info' });
      } else if (filesToDelete.size === 0) {
        console.log(`BİLGİ: Klasörlerde '${targetPattern}' içeren herhangi bir dosya bulunamadı.`);
      }
    } catch (err) {
      console.error(`[DELETE ERROR] Dosya arama/silme hatası: ${err.message}`);
    }
  }

  // 2. VERİTABANI GÜNCELLEMESİ (MUTEX KİLİT KORUMASIYLA ATOMİK YAZIM)
  // Videoya ait tüm eski kopyaları temizle, başka eş zamanlı işlemlerin (save-position, rss vb.)
  // silinen videoyu geri getirmesini (resurrection) mutex kilidi ile kesin olarak engelle.
  const release = await acquireDbLock();
  try {
    const latestDb = readDb();
    latestDb.history = (latestDb.history || []).filter(h => h.id !== id);

    // Web stream veya bağımsız tekil indirmeler RSS kanalına bağlı olmadığı için 'ignored' olarak saklanmaz, tamamen temizlenir.
    const isWebStreamOrStandalone = String(id).startsWith('ws_') || existingItem?.platform === 'webstream';
    if (!isWebStreamOrStandalone) {
      // RSS'in videoyu tekrar indirmemesi için kütüphanede 'ignored' olarak sakla
      latestDb.history.push({
        id: id,
        title: videoTitle,
        channelId: channelId,
        channelName: channelName,
        downloadedAt: new Date().toISOString(),
        publishedAt: publishedAt,
        status: 'ignored',
        progress: 0,
        fileSize: '',
        filePath: '',
        speed: '',
        eta: '',
        duration: duration,
        hidden: hideOnDelete
      });
    }
    // Silinen videolar listesine kaydet
    recordDeletedVideo(existingItem || {
      id: id,
      title: videoTitle,
      channelId: channelId,
      channelName: channelName,
      downloadedAt: existingItem?.downloadedAt || new Date().toISOString(),
      publishedAt: publishedAt,
      fileSize: existingItem?.fileSize || '',
      filePath: existingItem?.filePath || '',
      duration: duration
    }, 'manual', latestDb);

    await writeDbFast(latestDb);
    broadcast('db_update', latestDb);
    addTerminalLog(`[Silme] "${videoTitle}" veritabanında 'ignored' (gizli) olarak güncellendi.`, 'success');
  } finally {
    release();
  }

  const isEn = db.settings && db.settings.lang === 'en';
  let statusMsg = '';
  if (hideOnDelete) {
    statusMsg = isEn ? `Video deleted and hidden from library: ${videoTitle}` : `Video silindi ve kütüphaneden gizlendi: ${videoTitle}`;
  } else {
    statusMsg = isEn ? `Video removed from history: ${videoTitle}` : `Video geçmişten temizlendi: ${videoTitle}`;
  }
  broadcast('status_log', { message: statusMsg, type: 'success' });
  
  const isYouTube = !id.startsWith('ext_') && (/^[a-zA-Z0-9_-]{11}$/.test(id) || id.startsWith('fakap_'));
  if (markWatched && isYouTube) {
    setTimeout(async () => {
      try {
        const ytRes = await markVideoWatchedOnYouTube(id, videoTitle, duration);
        if (ytRes && ytRes.success) {
          addTerminalLog(`[Silme] "${videoTitle}" YouTube izleme geçmişinde "İzlendi" olarak işaretlendi.`, 'success');
        } else {
          addTerminalLog(`[Silme Uyarı] "${videoTitle}" YouTube geçmişine eşitlenemedi: ${ytRes?.error || 'Bilinmeyen hata'}`, 'warning');
          if (ytRes && ytRes.loggedOut) {
            broadcast('status_log', {
              message: isEn
                ? 'YouTube session expired: video could not be marked as watched on YouTube. Click the red session dot in the top bar to sign in.'
                : 'YouTube oturumu düşmüş: video YouTube geçmişinde izlendi işaretlenemedi. Üst bardaki kırmızı oturum noktasına tıklayıp giriş yapın.',
              type: 'warning'
            });
          }
        }
      } catch (err) {
        console.error(`[YouTube Watch Sync Error during Delete]`, err.message);
      }
    }, 0);
  }

  console.log(`BAŞARI: Video geçmiş kaydı veri tabanından silindi ve güncellendi.`);
  console.log(`--- SİLME İŞLEMİ TAMAMLANDI ---\n`);

  res.json({ 
    success: true, 
    filesDeleted: deletedAny,
    warning: failedToDelete.length > 0 ? `Bazı dosyalar kilitli olduğu için arka planda siliniyor: ${failedToDelete.join(', ')}` : undefined
  });
});

/**
 * Belirtilen videonun disk üzerindeki dosyalarını siler ve indirme kuyruğuna tekrar ekler (Yeniden İndirme).
 * 
 * @name POST /api/history/:id/redownload
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {string} req.params.id - Yeniden indirilecek videonun YouTube ID'si (11 karakter)
 * @param {object} res - Express yanıt nesnesi
 * @returns {Promise<void>}
 */
router.post('/history/:id/redownload', localhostOnly, async (req, res) => {
  const { id } = req.params;
  if (!/^[a-zA-Z0-9_-]{11,64}$/.test(id)) {
    return res.status(400).json({ error: 'Geçersiz Video ID formatı.' });
  }

  const db = readDb();
  const item = db.history.find(h => h.id === id);
  if (!item) {
    return res.status(404).json({ error: 'Video geçmişte bulunamadı.' });
  }

  const targetUrl = resolveItemDownloadUrl(item);
  if (!targetUrl) {
    return res.status(400).json({ error: 'Bu video için geçerli bir indirme bağlantısı çözümlenemedi.' });
  }

  try {
    const targetPattern = `[${id}]`;
    if (item.filePath) {
      const ext = path.extname(item.filePath);
      const baseName = path.basename(item.filePath, ext);
      const dirName = path.dirname(item.filePath);
      if (fs.existsSync(dirName)) {
        const files = fs.readdirSync(dirName);
        for (const file of files) {
          if (file === path.basename(item.filePath) || file.startsWith(baseName + '.')) {
            const fullPath = path.join(dirName, file);
            if (fs.existsSync(fullPath)) {
              try {
                fs.unlinkSync(fullPath);
              } catch (e) {
                console.error(`Tekrar İndir silme hatası: ${file}`, e.message);
              }
            }
          }
        }
      }
    }

    const folder = db.settings.downloadPath;
    const foldersToSearch = [folder];
    if (item.channelName) {
      foldersToSearch.push(path.join(folder, item.channelName));
    }
    for (const fld of foldersToSearch) {
      if (fs.existsSync(fld)) {
        const files = fs.readdirSync(fld);
        for (const file of files) {
          if (file.includes(targetPattern)) {
            const fullPath = path.join(fld, file);
            if (fs.existsSync(fullPath)) {
              try {
                fs.unlinkSync(fullPath);
              } catch (e) {
                if (e.code !== 'ENOENT') {
                  console.error(`Tekrar İndir yedek silme hatası: ${file}`, e.message);
                }
              }
            }
          }
        }
      }
    }
  } catch (err) {
    console.error(`Tekrar İndirme öncesi temizleme hatası:`, err.message);
  }

  await downloadQueue.add({
    id: item.id,
    originalId: item.originalId || item.id,
    title: item.title,
    channelId: item.channelId,
    channelName: item.channelName,
    url: targetUrl,
    webUrl: item.webUrl || targetUrl,
    platform: item.platform || (targetUrl.includes('instagram.com') ? 'instagram' : ((targetUrl.includes('facebook.com') || targetUrl.includes('fb.watch') || targetUrl.includes('fb.com')) ? 'facebook' : (targetUrl.includes('tiktok.com') ? 'tiktok' : (targetUrl.includes('twitter.com') || targetUrl.includes('x.com') ? 'x' : 'youtube')))),
    publishedAt: item.publishedAt || '',
    isStandalone: item.isStandalone || String(item.id).startsWith('ext_') || String(item.id).startsWith('ws_'),
    skipChannelFolder: item.skipChannelFolder === true || String(item.id).startsWith('ws_'),
    customFormat: item.customFormat,
    audioBitrate: item.audioBitrate,
    duration: item.duration || '',
    thumbnail: item.thumbnail || ''
  });

  if (!String(item.id).startsWith('ext_') && !String(item.id).startsWith('ws_')) {
    resolveMissingDurations();
  }

  res.json({ success: true, message: 'Video silindi ve tekrar indirilmek üzere kuyruğa eklendi.' });
});

/**
 * Belirtilen videoyu geçmiş/kütüphane arayüz görünümünde gizler.
 * 
 * @name POST /api/history/:id/hide
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {string} req.params.id - Gizlenecek videonun YouTube ID'si (11 karakter)
 * @param {object} res - Express yanıt nesnesi
 * @returns {Promise<void>}
 */
router.post('/history/:id/hide', localhostOnly, async (req, res) => {
  const { id } = req.params;
  if (!/^[a-zA-Z0-9_-]{11,64}$/.test(id)) {
    return res.status(400).json({ error: 'Geçersiz Video ID formatı.' });
  }

  const release = await acquireDbLock();
  try {
    const db = readDb();
    const items = db.history.filter(h => h.id === id);
    if (items.length === 0) {
      return res.status(404).json({ error: 'Video geçmişte bulunamadı.' });
    }

    items.forEach(item => { item.hidden = true; });
    writeDb(db);
    
    broadcast('db_update', readDb());
    res.json({ success: true, message: 'Video kütüphaneden gizlendi.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    release();
  }
});

/**
 * Birden fazla videoyu geçmiş/kütüphane arayüz görünümünde toplu olarak gizler.
 * 
 * @name POST /api/history/bulk-hide
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {string[]} req.body.ids - Gizlenecek videoların YouTube ID listesi
 * @param {object} res - Express yanıt nesnesi
 * @returns {Promise<void>}
 */
router.post('/history/bulk-hide', localhostOnly, async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'Geçersiz veya boş video ID listesi.' });
  }

  // Validate all IDs
  for (const id of ids) {
    if (!/^[a-zA-Z0-9_-]{11,64}$/.test(id)) {
      return res.status(400).json({ error: `Geçersiz Video ID formatı: ${id}` });
    }
  }

  const release = await acquireDbLock();
  try {
    const db = readDb();
    let hiddenCount = 0;

    for (const id of ids) {
      const items = db.history.filter(h => h.id === id);
      if (items.length > 0) {
        items.forEach(item => { item.hidden = true; });
        hiddenCount++;
      }
    }

    if (hiddenCount > 0) {
      writeDb(db);
      broadcast('db_update', readDb());
    }

    res.json({ success: true, message: `${hiddenCount} video kütüphaneden gizlendi.`, count: hiddenCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    release();
  }
});

/**
 * Gizlenmiş olan bir videoyu geçmiş/kütüphane arayüzünde tekrar görünür kılar.
 * 
 * @name POST /api/history/:id/unhide
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {string} req.params.id - Görünür yapılacak videonun YouTube ID'si (11 karakter)
 * @param {object} res - Express yanıt nesnesi
 * @returns {Promise<void>}
 */
router.post('/history/:id/unhide', localhostOnly, async (req, res) => {
  const { id } = req.params;
  if (!/^[a-zA-Z0-9_-]{11,64}$/.test(id)) {
    return res.status(400).json({ error: 'Geçersiz Video ID formatı.' });
  }

  const release = await acquireDbLock();
  try {
    const db = readDb();
    const items = db.history.filter(h => h.id === id);
    if (items.length === 0) {
      return res.status(404).json({ error: 'Video geçmişte bulunamadı.' });
    }

    items.forEach(item => { item.hidden = false; });
    writeDb(db);
    
    broadcast('db_update', readDb());
    res.json({ success: true, message: 'Video kütüphanede görünür yapıldı.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    release();
  }
});

/**
 * Türkçe Açıklama: Seçilen birden fazla videoyu diskteki dosyalarıyla birlikte veritabanından toplu olarak siler ve durumlarını 'ignored' yapar.
 * 
 * @name POST /api/history/bulk-delete
 * @path {POST} /api/history/bulk-delete
 * @auth localhostOnly
 * @body {Array<string>} ids Silinecek video ID'lerinin listesi
 * @body {boolean} deleteFiles Bilgisayardaki fiziksel dosyaların da silinip silinmeyeceği
 * @returns {Promise<void>}
 */
router.post('/history/bulk-delete', localhostOnly, async (req, res) => {
  const { ids, deleteFiles } = req.body;
  if (!ids || !Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'Silinecek video ID listesi geçersiz.' });
  }

  const release = await acquireDbLock();
  try {
    const db = readDb();
    let deletedCount = 0;
    const hideOnDelete = typeof req.body.hideOnDelete !== 'undefined'
      ? (req.body.hideOnDelete === true || req.body.hideOnDelete === 'true')
      : (db.settings && db.settings.hideOnDelete !== false);

    for (const id of ids) {
      const itemIndex = db.history.findIndex(h => h.id === id);
      if (itemIndex === -1) continue;

      const item = db.history[itemIndex];

      if (deleteFiles) {
        const filesToDelete = new Set();
        const targetPattern = `[${id}]`;

        // Yol tabanlı akıllı silme
        if (item.filePath) {
          try {
            const ext = path.extname(item.filePath);
            const baseName = path.basename(item.filePath, ext);
            const dirName = path.dirname(item.filePath);
            const dirExists = await fs.promises.access(dirName).then(() => true).catch(() => false);
            if (dirExists) {
              const files = await fs.promises.readdir(dirName);
              for (const file of files) {
                if (isCompanionFile(file, path.basename(item.filePath), baseName, targetPattern)) {
                  filesToDelete.add(path.join(dirName, file));
                }
              }
            }
          } catch (e) {
            console.error(`[Bulk Delete File Error]: ${e.message}`);
          }
        }

        // Pattern tabanlı yedek silme
        try {
          const folder = db.settings.downloadPath;
          const foldersToSearch = [folder];
          if (item.channelName) {
            foldersToSearch.push(path.join(folder, item.channelName));
          }
          for (const fld of foldersToSearch) {
            const dirExists = await fs.promises.access(fld).then(() => true).catch(() => false);
            if (dirExists) {
              const files = await fs.promises.readdir(fld);
              for (const file of files) {
                if (file.includes(targetPattern)) {
                  filesToDelete.add(path.join(fld, file));
                }
              }
            }
          }
        } catch (patternErr) {
          console.error(`[Bulk Delete Pattern Error]: ${patternErr.message}`);
        }

        // Toplanan dosyaları sil
        if (filesToDelete.size > 0) {
          const deletePromises = Array.from(filesToDelete).map(async (fullPath) => {
            try {
              await fs.promises.unlink(fullPath);
            } catch (e) {}
          });
          await Promise.all(deletePromises);
        }
      }

      // Geçmiş kaydını kaldır ve 'ignored' olarak geri ekle (RSS tekrar indirmesin diye)
      db.history.splice(itemIndex, 1);
      db.history.push({
        id: item.id,
        title: item.title,
        channelId: item.channelId,
        channelName: item.channelName,
        downloadedAt: new Date().toISOString(),
        publishedAt: item.publishedAt || '',
        status: 'ignored',
        progress: 0,
        fileSize: '',
        filePath: '',
        speed: '',
        eta: '',
        duration: item.duration || '',
        hidden: hideOnDelete
      });
      deletedCount++;
    }

    if (deletedCount > 0) {
      await writeDbFast(db);
      broadcast('db_update', db);
      const isEn = db.settings && db.settings.lang === 'en';
      const statusMsg = isEn 
        ? `Successfully deleted ${deletedCount} videos.` 
        : `${deletedCount} adet video başarıyla silindi.`;
      broadcast('status_log', { message: statusMsg, type: 'success' });
    }

    res.json({ success: true, deletedCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    release();
  }
});

let isMetadataRefreshing = false;

/**
 * Veritabanındaki tüm videoların eksik olan süre ve dosya boyutu bilgilerini yeniler.
 */
router.post('/tools/refresh-metadata', localhostOnly, async (req, res) => {
  if (isMetadataRefreshing) {
    return res.status(400).json({ error: 'Metadata yenileme işlemi zaten arka planda çalışıyor.' });
  }

  isMetadataRefreshing = true;

  // Arka planda çalışacak asenkron fonksiyon
  (async () => {
    try {
      addTerminalLog('[Metadata] İndirilen videolar için metadata güncelleme taraması başlatılıyor...', 'info');
      broadcast('status_log', { message: 'İndirilen videolar için metadata güncelleme başlatıldı...', type: 'info' });

      // 1. Veritabanını oku (Sadece tamamlanmış/indirilmiş videolar)
      const db = readDb();
      const downloadedItems = (db.history || []).filter(item => item.status === 'completed');
      let updatedCount = 0;
      let totalToProcess = downloadedItems.length;

      addTerminalLog(`[Metadata] İndirilenler sekmesinde taranacak toplam video sayısı: ${totalToProcess}`, 'info');

      let processedCount = 0;

      // 2. Sadece indirilmiş videoları sırayla tara ve güncelle
      for (const item of downloadedItems) {
        processedCount++;
        let itemUpdated = false;
        const needsDuration = !item.duration || item.duration === '-' || item.duration === 'unknown';

        // Dosya Boyutu Kontrolü (Diskteki fiziki dosyadan boyutu oku ve karşılaştır)
        if (item.filePath) {
          try {
            if (fs.existsSync(item.filePath)) {
              const stats = fs.statSync(item.filePath);
              const sizeInBytes = stats.size;
              let calculatedSize = '';
              if (sizeInBytes >= 1024 * 1024 * 1024) {
                calculatedSize = (sizeInBytes / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
              } else {
                calculatedSize = Math.round(sizeInBytes / (1024 * 1024)) + ' MB';
              }
              if (item.fileSize !== calculatedSize) {
                item.fileSize = calculatedSize;
                itemUpdated = true;
              }
              if (item.fileMissing === true) {
                item.fileMissing = false;
                itemUpdated = true;
              }
            } else if (item.fileMissing !== true) {
              item.fileMissing = true;
              itemUpdated = true;
            }
          } catch (err) {
            console.error(`[Metadata] Boyut okunurken hata (${item.title}):`, err.message);
          }
        }

        // Süre Kontrolü (Eksik veya '-' / 'unknown' olan süresiz videoları tamamla)
        if (needsDuration) {
          try {
            if (item.resolveAttempts) {
              item.resolveAttempts = 0;
            }
            const result = await fetchVideoDuration(item.id);
            let duration = result ? result.duration : '';
            
            if (!duration) {
              duration = await fetchDurationViaYtdlp(item.id);
            }

            if (duration) {
              if (duration === 'live' && (item.duration !== 'live' || item.status !== 'live')) {
                item.duration = 'live';
                item.status = 'live';
                itemUpdated = true;
              } else if (duration !== 'upcoming' && duration !== 'live') {
                item.duration = duration;
                if (item.status === 'upcoming' || item.status === 'live') {
                  item.status = 'waiting';
                }
                itemUpdated = true;
              }
            }
          } catch (err) {
            console.error(`[Metadata] Süre yenilenirken hata (${item.title}):`, err.message);
          }
        }

        if (itemUpdated) {
          updatedCount++;
          
          // Değişikliği veritabanına kaydet ve bildir
          const releaseWrite = await acquireDbLock();
          try {
            const finalDb = readDb();
            const originalItem = finalDb.history.find(h => h.id === item.id);
            if (originalItem) {
              originalItem.duration = item.duration;
              originalItem.fileSize = item.fileSize;
              originalItem.fileMissing = item.fileMissing;
            }
            writeDb(finalDb);
            broadcast('db_update', finalDb);
          } finally {
            releaseWrite();
          }

          addTerminalLog(`[Metadata] Güncellendi: "${item.title}" -> Süre: ${item.duration || '-'}, Boyut: ${item.fileSize || '-'}`, 'success');
        }

        if (processedCount % 5 === 0 || processedCount === totalToProcess) {
          addTerminalLog(`[Metadata] İndirilen videolar taranıyor (${processedCount}/${totalToProcess}): "${(item.title || '-').substring(0, 50)}"`, 'info');
          broadcast('status_log', { message: `Metadata güncelleme: ${processedCount}/${totalToProcess} indirilen video tarandı.`, type: 'info' });
        }
      }

      const successMsg = `Metadata taraması tamamlandı. Toplam ${totalToProcess} indirilen video tarandı, ${updatedCount} adet güncelleme yapıldı.`;
      addTerminalLog(`[Metadata] ${successMsg}`, 'success');
      broadcast('status_log', { message: successMsg, type: 'success' });
    } catch (bgErr) {
      addTerminalLog(`[Metadata] [HATA] Arka plan yenileme başarısız: ${bgErr.message}`, 'error');
    } finally {
      isMetadataRefreshing = false;
    }
  })();

  res.json({ success: true, message: 'İndirilen videoların metadata taraması arka planda başlatıldı.' });
});

/**
 * Süresi dolmuş ve onay bekleyen videoların listesini döner.
 */
router.get('/auto-delete/pending', localhostOnly, (req, res) => {
  const db = readDb();
  const expiredItems = [];
  for (const item of (db.history || [])) {
    const remainingMs = getVideoRemainingMs(item, db);
    if (remainingMs !== null && remainingMs <= 0) {
      expiredItems.push({
        id: item.id,
        title: item.title,
        channelName: item.channelName,
        filePath: item.filePath,
        fileSize: item.fileSize || '',
        reason: getVideoAutoDeleteReason(item, db),
        thumbnail: `/api/video/${item.id}/thumbnail`
      });
    }
  }
  res.json({ success: true, videos: expiredItems });
});

/**
 * Onaylanan süresi dolmuş videoları diskten ve geçmişten temizler.
 */
router.post('/auto-delete/confirm', localhostOnly, async (req, res) => {
  const { videoIds } = req.body;
  const release = await acquireDbLock();
  try {
    const db = readDb();
    const idsToDelete = Array.isArray(videoIds) && videoIds.length > 0 
      ? new Set(videoIds) 
      : null;

    let deletedCount = 0;
    for (const item of (db.history || [])) {
      if (item.status === 'completed' && item.filePath && !isRemoteStatusProtected(item)) {
        if (!idsToDelete || idsToDelete.has(item.id)) {
          const remainingMs = getVideoRemainingMs(item, db);
          if (remainingMs !== null && remainingMs <= 0) {
            recordDeletedVideo(item, 'auto', db);
            physicallyDeleteVideoFiles(item);
            item.status = 'ignored';
            item.filePath = '';
            item.fileSize = '';
            item.hidden = true; // Kütüphanede gizlenenlere ekle
            deletedCount++;
            addTerminalLog(`[Oto-Silme Onaylandı] "${item.title}" videosu diskten kalıcı olarak silindi ve kütüphanede gizlenenlere eklendi.`, 'info');
          }
        }
      }
    }

    if (deletedCount > 0) {
      writeDb(db);
      broadcast('db_update', db);
    }
    res.json({ success: true, count: deletedCount });
  } finally {
    release();
  }
});

/**
 * Süresi dolmuş videoların silinmesini belirtilen dakika, saat veya gün kadar erteler.
 */
router.post('/auto-delete/postpone', localhostOnly, async (req, res) => {
  const { videoIds, days, minutes, hours } = req.body;
  let durationMs = 0;
  let totalMinutes = 0;

  if (minutes && parseInt(minutes, 10) > 0) {
    totalMinutes = Math.max(1, Math.min(parseInt(minutes, 10), 43200));
    durationMs = totalMinutes * 60 * 1000;
  } else if (hours && parseInt(hours, 10) > 0) {
    const h = Math.max(1, Math.min(parseInt(hours, 10), 720));
    totalMinutes = h * 60;
    durationMs = h * 60 * 60 * 1000;
  } else {
    const postponeDays = Math.max(1, Math.min(parseInt(days, 10) || 2, 30));
    totalMinutes = postponeDays * 1440;
    durationMs = postponeDays * 24 * 60 * 60 * 1000;
  }

  const postponeUntil = Date.now() + durationMs;

  const release = await acquireDbLock();
  try {
    const db = readDb();
    const targetIds = Array.isArray(videoIds) && videoIds.length > 0 ? new Set(videoIds) : null;
    let postponedCount = 0;

    for (const item of (db.history || [])) {
      if (item.status === 'completed') {
        const isTarget = targetIds ? targetIds.has(item.id) : (getVideoRemainingMs(item, db) <= 0);
        if (isTarget) {
          item.autoDeletePostponedUntil = postponeUntil;
          postponedCount++;
        }
      }
    }

    let logDurationStr = '';
    if (totalMinutes >= 1440 && totalMinutes % 1440 === 0) {
      logDurationStr = `${totalMinutes / 1440} gün`;
    } else if (totalMinutes >= 60 && totalMinutes % 60 === 0) {
      logDurationStr = `${totalMinutes / 60} saat`;
    } else {
      logDurationStr = `${totalMinutes} dakika`;
    }

    if (postponedCount > 0) {
      writeDb(db);
      broadcast('db_update', db);
      addTerminalLog(`[Oto-Silme Ertelendi] ${postponedCount} adet videonun silinmesi ${logDurationStr} ertelendi.`, 'info');
    }
    res.json({ success: true, count: postponedCount, minutes: totalMinutes, days: totalMinutes >= 1440 ? Math.round(totalMinutes / 1440) : 0 });
  } finally {
    release();
  }
});

/**
 * Tüm videoların otomatik silme erteleme sürelerini (autoDeletePostponedUntil) sıfırlar ve süresi dolanları döner.
 */
router.post('/auto-delete/reset-postponed', localhostOnly, async (req, res) => {
  const release = await acquireDbLock();
  try {
    const db = readDb();
    let resetCount = 0;
    for (const item of (db.history || [])) {
      if (item.autoDeletePostponedUntil) {
        delete item.autoDeletePostponedUntil;
        resetCount++;
      }
    }
    if (resetCount > 0) {
      writeDb(db);
      broadcast('db_update', db);
      addTerminalLog(`[Oto-Silme] ${resetCount} adet videonun erteleme süresi sıfırlandı.`, 'info');
    }

    const expiredItems = [];
    for (const item of (db.history || [])) {
      const remainingMs = getVideoRemainingMs(item, db);
      if (remainingMs !== null && remainingMs <= 0) {
        expiredItems.push({
          id: item.id,
          title: item.title,
          channelName: item.channelName,
          filePath: item.filePath,
          fileSize: item.fileSize || '',
          reason: getVideoAutoDeleteReason(item, db),
          thumbnail: `/api/video/${item.id}/thumbnail`
        });
      }
    }

    if (expiredItems.length > 0 && db.settings.autoDeleteRequireConfirmation !== false) {
      broadcast('auto_delete_pending', {
        videos: expiredItems,
        count: expiredItems.length
      });
    }

    res.json({ success: true, resetCount, videos: expiredItems });
  } finally {
    release();
  }
});

/**
 * Son 100 silinen videonun listesini döner.
 */
router.get('/deleted-videos', (req, res) => {
  const db = readDb();
  const deletedVideos = Array.isArray(db.deletedVideos) ? db.deletedVideos : [];
  res.json({ success: true, videos: deletedVideos });
});

/**
 * Silinen videoyu tekrar indirme kuyruğuna ekler.
 */
router.post('/deleted-videos/redownload', localhostOnly, async (req, res) => {
  const { videoId } = req.body;
  if (!videoId) {
    return res.status(400).json({ success: false, error: 'Video ID zorunludur.' });
  }

  const release = await acquireDbLock();
  try {
    const db = readDb();
    const deletedList = Array.isArray(db.deletedVideos) ? db.deletedVideos : [];
    const item = deletedList.find(v => v.id === videoId);

    // Kütüphane / History'deki kaydı da bul
    const historyIndex = (db.history || []).findIndex(h => h.id === videoId);
    const videoTitle = item?.title || (historyIndex !== -1 ? db.history[historyIndex].title : videoId);
    const channelId = item?.channelId || (historyIndex !== -1 ? db.history[historyIndex].channelId : '');
    const channelName = item?.channelName || (historyIndex !== -1 ? db.history[historyIndex].channelName : '');
    const duration = item?.duration || (historyIndex !== -1 ? db.history[historyIndex].duration : '');

    const historyItem = historyIndex !== -1 ? db.history[historyIndex] : null;
    const targetUrl = resolveItemDownloadUrl(item || historyItem) || `https://www.youtube.com/watch?v=${videoId}`;

    const videoObj = {
      id: videoId,
      originalId: item?.originalId || historyItem?.originalId || videoId,
      url: targetUrl,
      webUrl: item?.webUrl || historyItem?.webUrl || (targetUrl.startsWith('http') ? targetUrl : ''),
      platform: item?.platform || historyItem?.platform || (targetUrl.includes('instagram.com') ? 'instagram' : ((targetUrl.includes('facebook.com') || targetUrl.includes('fb.watch') || targetUrl.includes('fb.com')) ? 'facebook' : (targetUrl.includes('tiktok.com') ? 'tiktok' : (targetUrl.includes('twitter.com') || targetUrl.includes('x.com') ? 'x' : 'youtube')))),
      title: videoTitle,
      channelId: channelId,
      channelName: channelName,
      duration: duration,
      publishedAt: item?.publishedAt || historyItem?.publishedAt || new Date().toISOString(),
      downloadedAt: new Date().toISOString(),
      status: 'waiting',
      progress: 0,
      fileSize: '',
      filePath: '',
      speed: '',
      eta: '',
      isStandalone: true
    };

    if (historyIndex !== -1) {
      db.history[historyIndex] = {
        ...db.history[historyIndex],
        ...videoObj,
        status: 'waiting',
        progress: 0,
        hidden: false
      };
    } else {
      db.history = db.history || [];
      db.history.unshift(videoObj);
    }

    // Silinenler listesinden isteğe göre tutulabilir veya güncellenebilir
    await writeDbFast(db);
    broadcast('db_update', db);

    // İndirme kuyruğuna ekle
    downloadQueue.add(videoObj);
    downloadQueue.process();

    const logMsg = `[Tekrar İndir] Silinen video kuyruğa eklendi: "${videoTitle}"`;
    console.log(logMsg);
    addTerminalLog(logMsg, 'info');

    res.json({ success: true, message: 'Video tekrar indirme kuyruğuna eklendi.', video: videoObj });
  } catch (err) {
    console.error('[deleted-videos/redownload Hata]:', err.message);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    release();
  }
});

/**
 * Silinen videolar listesini temizler.
 */
router.delete('/deleted-videos/clear', localhostOnly, async (req, res) => {
  const release = await acquireDbLock();
  try {
    const db = readDb();
    const count = (db.deletedVideos || []).length;
    db.deletedVideos = [];
    await writeDbFast(db);
    broadcast('db_update', db);
    addTerminalLog(`[Silinen Videolar] Silinen videolar listesi temizlendi (${count} kayıt).`, 'info');
    res.json({ success: true, count });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  } finally {
    release();
  }
});

/**
 * Türkçe Açıklama: Bir dosyanın silinen videonun yan dosyası (altyazı, kapak, açıklama vb.) olup olmadığını belirler.
 * Video adındaki [videoId] ekini atarak (ör. "Başlık.tr.srt", "Başlık.srt") kullanıcı yapımı altyazıları da yakalar.
 * Güvenlik: Gevşek eşleşme yalnızca yan dosya uzantılarında ve "Ad." ile başlayan dosyalarda geçerlidir.
 */
function isCompanionFile(file, primaryName, baseName, targetPattern) {
  if (file === primaryName || file.startsWith(baseName + '.')) return true;
  if (targetPattern && file.includes(targetPattern)) return true;
  const stripped = baseName.replace(/\s*\[[A-Za-z0-9_-]{11}\]\s*/g, ' ').trim();
  if (stripped.length >= 6 && stripped !== baseName && file.startsWith(stripped + '.')) {
    return /\.(srt|vtt|ass|ssa|sub|lrc|txt|description|json|jpg|jpeg|png|webp)$/i.test(file);
  }
  return false;
}

/**
 * Dosyayı Windows panosuna (Clipboard FileDropList) kopyalar.
 * Böylece WhatsApp, Telegram, Discord veya klasör içine Ctrl+V ile doğrudan yapıştırılabilir.
 * @route POST /api/tools/copy-file-to-clipboard
 */
router.post('/tools/copy-file-to-clipboard', localhostOnly, (req, res) => {
  const { filePath } = req.body || {};
  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(404).json({ success: false, error: 'Dosya bulunamadı' });
  }
  try {
    // Türkçe Açıklama: Dosya yolu kabuk dizgesine gömülmez — ortam değişkeniyle PowerShell'e
    // taşınır (eski tırnak kaçışı yetersizdi ve kabuk enjeksiyonuna açıktı).
    const psScript = "Add-Type -AssemblyName System.Windows.Forms; $sc = New-Object System.Collections.Specialized.StringCollection; $sc.Add($env:HT_CLIP_PATH); [System.Windows.Forms.Clipboard]::SetFileDropList($sc);";
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', psScript], {
      windowsHide: true,
      env: { ...process.env, HT_CLIP_PATH: String(filePath) }
    });
    child.on('error', (err) => {
      if (!res.headersSent) res.status(500).json({ success: false, error: err.message });
    });
    child.on('exit', (code) => {
      if (res.headersSent) return;
      if (code === 0) return res.json({ success: true });
      res.status(500).json({ success: false, error: `PowerShell çıkış kodu: ${code}` });
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

/**
 * İndirilmiş YouTube videolarının kayıtlı uzak durum özetini ve listesini döndürür.
 * @route GET /api/tools/remote-status
 */
router.get('/tools/remote-status', localhostOnly, (req, res) => {
  try {
    const db = readDb();
    const ytItems = getDownloadedYouTubeItems(db).map(item => ({
      id: item.id,
      originalId: item.originalId || item.id,
      title: item.title || item.id,
      channelId: item.channelId || '',
      channelName: item.channelName || '',
      thumbnail: item.thumbnail || '',
      duration: item.duration || '',
      downloadedAt: item.downloadedAt || '',
      publishedAt: item.publishedAt || '',
      fileMissing: Boolean(item.fileMissing),
      remoteStatus: item.remoteStatus || '',
      remoteReason: item.remoteReason || '',
      remoteTitle: item.remoteTitle || '',
      remoteCheckedAt: item.remoteCheckedAt || ''
    }));
    res.json({
      success: true,
      scanState: getRemoteStatusScanState(),
      summary: getRemoteStatusSummary(db),
      items: ytItems
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * İndirilmiş YouTube videoları için uzak sunucu durum taraması başlatır.
 * @route POST /api/tools/remote-status/scan
 */
router.post('/tools/remote-status/scan', localhostOnly, (req, res) => {
  try {
    const { onlyUnchecked, videoId } = req.body || {};
    const result = startRemoteStatusScan({
      onlyUnchecked: Boolean(onlyUnchecked),
      videoId: videoId ? String(videoId).trim() : null
    });
    if (!result.started) {
      return res.status(409).json({ success: false, error: result.error, scanState: result.scanState });
    }
    res.json({ success: true, scanState: result.scanState });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Devam eden uzak sunucu durum taramasını iptal eder.
 * @route POST /api/tools/remote-status/cancel
 */
router.post('/tools/remote-status/cancel', localhostOnly, (req, res) => {
  try {
    const scanState = cancelRemoteStatusScan();
    res.json({ success: true, scanState });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Açılış uzak durum taramasında tespit edilen ve henüz kapatılmamış uyarı listesini döndürür.
 * @route GET /api/tools/remote-status/startup-alert
 */
router.get('/tools/remote-status/startup-alert', localhostOnly, (req, res) => {
  try {
    const videos = getPendingStartupRemoteAlerts();
    res.json({
      success: true,
      videos,
      count: videos.length
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Açılış uzak durum uyarı penceresini onaylar veya bu oturum için kapatır.
 * @route POST /api/tools/remote-status/ack-alert
 */
router.post('/tools/remote-status/ack-alert', localhostOnly, (req, res) => {
  try {
    const { videoIds, permanent } = req.body || {};
    const result = acknowledgeStartupRemoteAlerts({
      videoIds: Array.isArray(videoIds) ? videoIds : null,
      permanent: Boolean(permanent)
    });
    if (permanent) {
      broadcast('db_update', readDb());
    }
    res.json({
      success: true,
      ...result
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
