// Türkçe Açıklama: Ayarların kaydedilmesi, çerez testi, log geçmişi, disk alanı sorguları ve FFmpeg indirme yönetimi API rotaları modülü.
import express from 'express';
import fs from 'fs';
import path from 'path';
import os from 'os';
import https from 'https';
import http from 'http';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import { spawn, spawnSync, exec, execSync, execFileSync, execFile } from 'child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import { Readable } from 'stream';
import open from 'open';
import { dataRootDir } from '../config.js';
import { 
  readDb, 
  writeDb, 
  invalidateDbCache,
  syncWithIni,
  syncDbWithDisk, 
  updateHistoryItem,
  defaultDownloadDir,
  saveCategoriesToIni
} from '../database.js';
import { localhostOnly } from '../middleware/security.js';
import { rootDir, ytdlpPath, getFfmpegPath, getAppFfmpegPath, getSystemBinaryPath, detectHwaccel, testFfmpegSync, setFfmpegWorkingCached, getLocalTempDir, spawnYtdlp } from '../services/paths.js';
import { downloadQueue, getEffectiveSpeedLimit, getCookieArgs, resolveItemDownloadUrl, showWindowsNotification } from '../services/downloader.js';
import { playWavSound, AVAILABLE_SOUNDS } from '../services/soundService.js';
import { mergeQueue } from '../services/mergeQueue.js';
import { broadcast, addTerminalLog, terminalLogs, rawLogs } from '../services/sse.js';
import { restartCookieHealthCheck } from '../services/cookieHealth.js';
import { triggerChannelCheck, checkPendingLiveStreams } from '../services/rss.js';
import { categoriesIniPath } from '../config.js';
export function formatBackupDateStr(now = new Date()) {
  const day = String(now.getDate()).padStart(2, '0');
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const year = String(now.getFullYear()).slice(-2);
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const seconds = String(now.getSeconds()).padStart(2, '0');
  return `${day}-${month}-${year}_${hours}-${minutes}-${seconds}`;
}

export const router = express.Router();

let periodicDiskSyncTimer = null;

/**
 * Periyodik arka plan disk senkronizasyonu zamanlayıcısını ayara göre başlatır / günceller.
 * 
 * @param {string|number|null} [intervalMinutes=null] - Dakika cinsinden sıklık ('off', '15', '30', '60', '360', '1440')
 * @returns {void}
 */
export function setupPeriodicDiskSync(intervalMinutes = null) {
  if (periodicDiskSyncTimer) {
    clearInterval(periodicDiskSyncTimer);
    periodicDiskSyncTimer = null;
  }

  const db = readDb();
  let intervalVal = intervalMinutes !== null ? intervalMinutes : (db.settings?.periodicDiskSyncInterval || '360');

  if (intervalVal === 'off' || intervalVal === false || intervalVal === 0 || intervalVal === '0') {
    console.log('[Disk Sync] Periyodik arka plan disk senkronizasyonu devre dışı (Kapalı).');
    return;
  }

  const mins = parseInt(intervalVal, 10);
  if (!isNaN(mins) && mins > 0) {
    const ms = mins * 60 * 1000;
    console.log(`[Disk Sync] Periyodik arka plan disk senkronizasyonu kuruldu: Her ${mins} dakikada bir.`);
    periodicDiskSyncTimer = setInterval(() => {
      syncDbWithDisk(false);
    }, ms);
  }
}

let checkIntervalTimer = null;
let liveStreamTimer = null;

/**
 * Bekleyen canlı yayınların tekrar deneme zamanlayıcısını başlatır / günceller.
 *
 * @returns {void}
 */
export function startLiveStreamTimer() {
  const db = readDb();
  if (liveStreamTimer) {
    clearInterval(liveStreamTimer);
    liveStreamTimer = null;
  }
  if (db.settings.isPaused) return;

  const mins = parseInt(db.settings.liveStreamRetryInterval, 10) || 30;
  liveStreamTimer = setInterval(async () => {
    try {
      await checkPendingLiveStreams();
    } catch (err) {
      console.error('[Canlı Yayın Zamanlayıcı] Kontrol hatası:', err.message);
    }
  }, mins * 60 * 1000);
}

// Türkçe Açıklama: RSS video kontrol döngüsünü ayardaki dakikaya (5-1440 dk) göre başlatır / günceller.
/**
 * RSS video kontrol döngüsünü ayardaki dakikaya göre başlatır / günceller.
 * 
 * @returns {void}
 */
export function startIntervalTimer() {
  const db = readDb();
  if (checkIntervalTimer) {
    clearInterval(checkIntervalTimer);
    checkIntervalTimer = null;
  }

  // Türkçe Açıklama: İndirme listesi duraklatılmış olsa bile kanal taraması çalışabilir; indirme engeli DownloadQueue içinde yönetilir.

  const minutes = Math.max(5, Math.min(1440, parseInt(db.settings.channelCheckInterval, 10) || 30));
  console.log(`[Zamanlayıcı] RSS kontrol döngüsü her ${minutes} dakikada bir çalışacak şekilde başlatıldı.`);
  
  checkIntervalTimer = setInterval(async () => {
    try {
      await triggerChannelCheck('timer');
    } catch (err) {
      console.error('[Zamanlayıcı Error] RSS kontrolü çalıştırılamadı:', err.message);
    }
  }, minutes * 60 * 1000);

  startLiveStreamTimer();
}

/**
 * Türkçe Açıklama: Netscape biçimli bir cookies.txt dosyasında süresi dolmamış bir YouTube/Google
 * oturum çerezi (SID, PSID, LOGIN_INFO vb.) olup olmadığını denetler. Süre 0 ise oturum çerezidir (geçerli sayılır).
 *
 * @param {string} filePath cookies.txt yolu
 * @returns {{exists: boolean, valid: boolean, expired: boolean}}
 */
function inspectCookieFile(filePath) {
  const result = { exists: false, valid: false, expired: false };
  if (!fs.existsSync(filePath)) return result;
  result.exists = true;
  const authNames = new Set(['SID', 'HSID', 'SSID', 'APISID', 'SAPISID', 'LOGIN_INFO',
    '__Secure-1PSID', '__Secure-3PSID', '__Secure-1PAPISID', '__Secure-3PAPISID']);
  const nowSec = Math.floor(Date.now() / 1000);
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      // "#HttpOnly_" önekli satırlar da gerçek çerezdir; diğer # satırları yorumdur.
      const line = rawLine.startsWith('#HttpOnly_') ? rawLine.slice(10) : rawLine;
      if (!line.trim() || line.startsWith('#')) continue;
      const parts = line.split('\t');
      if (parts.length < 7 || !authNames.has(parts[5])) continue;
      const expiry = parseInt(parts[4], 10);
      if (!expiry || expiry > nowSec) {
        result.valid = true;
        return result;
      }
      result.expired = true;
    }
  } catch (e) {}
  return result;
}

/**
 * Sistemdeki aktif çerez durumunu ve YouTube oturumunu kontrol eder.
 * Çerez dosyasındaki oturum çerezlerinin son kullanma tarihini ve periyodik sağlık denetimi sonucunu dikkate alır.
 * 
 * @name GET /api/youtube-auth-status
 * @function
 * @inner
 * @returns {Promise<void>}
 */
router.get('/youtube-auth-status', localhostOnly, async (req, res) => {
  const rootCookiesTxt = path.join(dataRootDir, 'cookies.txt');
  const binCookiesTxt = path.join(dataRootDir, 'bin', 'cookies.txt');

  let hasValidCookies = false;
  let expired = false;
  let activeSource = 'none';
  let newestCookieMtimeMs = 0;

  for (const file of [rootCookiesTxt, binCookiesTxt]) {
    try {
      if (fs.existsSync(file)) {
        const st = fs.statSync(file);
        if (st.mtimeMs > newestCookieMtimeMs) newestCookieMtimeMs = st.mtimeMs;
      }
    } catch (_) {}
    const info = inspectCookieFile(file);
    if (info.valid && !hasValidCookies) {
      hasValidCookies = true;
      activeSource = 'cookies.txt';
    }
    if (info.expired) expired = true;
  }

  // Periyodik sağlık denetimi oturumu geçersiz bulduysa dikkate al; ancak çerez dosyası son kontrolden
  // DAHA YENİ ise (kullanıcı tepsi/ayarlar üzerinden yeni oturum açtıysa) veya ?verify=1 istendiyse
  // eski kırmızı bayrağı kullanmak yerine anında hafif HTTP doğrulaması yapıp SSE ile tüm arayüzü yeşile çevir!
  let verified = null;
  const forceVerify = req.query && req.query.verify === '1';
  const autoFailed = req.query && req.query.auto_failed === '1';
  try {
    const { getLastCookieHealth, checkYouTubeSessionHealth, publishCookieHealth } = await import('../services/cookieHealth.js');
    let last = getLastCookieHealth();

    if (autoFailed) {
      publishCookieHealth(false, { autoOpen: false, reason: 'görünmez yenileme başarısız' });
      addTerminalLog('[Çerez Sağlık] Görünmez oturum yenileme tamamlanamadı (Google hesabından çıkış yapılmış). Uygun olduğunuzda saat yanındaki simgeden "YouTube Oturum Aç" seçin; o zamana kadar indirmeler 360p koruması için bekletiliyor.', 'warning');
      broadcast('status_log', {
        message: 'YouTube oturumu yenilenemedi (elle giriş gerekli). İndirmeler 360p koruması için duraklatıldı.',
        type: 'warning'
      });
      last = getLastCookieHealth();
    } else if (hasValidCookies && (forceVerify || !last || newestCookieMtimeMs > last.checkedAt)) {
      const state = await checkYouTubeSessionHealth();
      if (state === 'healthy') {
        publishCookieHealth(true);
      } else if (state === 'logged_out' || state === 'no_cookies') {
        publishCookieHealth(false, { autoOpen: !forceVerify, reason: 'oturum doğrulaması' });
      }
      last = getLastCookieHealth();
    } else if (!hasValidCookies && expired) {
      publishCookieHealth(false, { autoOpen: !forceVerify, reason: 'çerez süresi doldu' });
      last = getLastCookieHealth();
    } else if (!hasValidCookies && forceVerify) {
      publishCookieHealth(false);
      last = getLastCookieHealth();
    }

    if (last) {
      verified = last.healthy;
      if (hasValidCookies && last.healthy === false && newestCookieMtimeMs <= last.checkedAt) {
        hasValidCookies = false;
        activeSource = 'none';
      }
    }
  } catch (e) {}

  res.json({
    success: true,
    activeSource,
    expired,
    verified,
    hasCookiesTxt: hasValidCookies,
    hasWebView2Cookies: hasValidCookies
  });
});

/**
 * YouTube'da oturum açmak için HaYTooL dahili tarayıcısını (veya sistem tarayıcısını) açar.
 * 
 * @name POST /api/open-youtube-login
 * @function
 * @inner
 * @returns {void}
 */
router.post('/open-youtube-login', localhostOnly, (req, res) => {
  try {
    const loginUrl = 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2Frobots.txt';

    if (process.platform === 'win32') {
      const rootPlayerExe = path.resolve(process.cwd(), 'Multimedia HaYTooL.exe');
      const targetExe = fs.existsSync(rootPlayerExe) ? rootPlayerExe : null;

      if (targetExe) {
        exec(`"${targetExe}" "${loginUrl}"`, { windowsHide: false }, () => {});
        console.log('[YouTube Login] YouTube oturum açma sayfası dahili tarayıcıda başlatıldı.');
        res.json({ success: true, message: 'YouTube oturum açma penceresi açıldı.' });
        return;
      }
    }

    // Platform bağımsız fallback
    open(loginUrl);
    res.json({ success: true, message: 'YouTube oturum açma sayfası açıldı.' });
  } catch (err) {
    console.error('[YouTube Login Hatası]:', err.message);
    res.status(500).json({ success: false, error: 'Oturum sayfası açılamadı: ' + err.message });
  }
});

/**
 * YouTube oturumunu kapatır ve yerel çerezleri temizler.
 * 
 * @name POST /api/logout-youtube
 * @function
 * @inner
 */
router.post('/logout-youtube', localhostOnly, (req, res) => {
  try {
    const rootCookiesTxt = path.join(dataRootDir, 'cookies.txt');
    const binCookiesTxt = path.join(dataRootDir, 'bin', 'cookies.txt');

    const cookieFiles = [rootCookiesTxt, binCookiesTxt];
    for (const cFile of cookieFiles) {
      if (fs.existsSync(cFile)) {
        try { fs.unlinkSync(cFile); } catch (e) {}
      }
    }

    // Windows WebView2 çerez temizliği
    if (process.platform === 'win32') {
      const localAppData = process.env.LOCALAPPDATA || '';
      const cookieFiles = [
        path.join(localAppData, 'HaYTooLPlayer_Auth', 'EBWebView', 'Default', 'Network', 'Cookies'),
        path.join(localAppData, 'HaYTooLPlayer_Main', 'EBWebView', 'Default', 'Network', 'Cookies'),
        path.join(localAppData, 'HaYTooLPlayer', 'EBWebView', 'Default', 'Network', 'Cookies'),
        path.join(localAppData, 'HaYTooLPlayer_Silent', 'EBWebView', 'Default', 'Network', 'Cookies')
      ];
      for (const cPath of cookieFiles) {
        if (fs.existsSync(cPath)) {
          try { fs.unlinkSync(cPath); } catch (e) {}
        }
      }

      // Açık olan Multimedia HaYTooL varsa bellek çerezlerini temizlemesi için LOGOUT sinyali gönder
      const launcherExe = path.resolve(process.cwd(), 'Multimedia HaYTooL.exe');
      const activeLauncher = fs.existsSync(launcherExe) ? launcherExe : null;
      if (activeLauncher) {
        exec(`"${activeLauncher}" LOGOUT`, () => {});
      }
    }

    import('../services/cookieHealth.js').then(({ publishCookieHealth }) => {
      publishCookieHealth(false);
    }).catch(() => {});

    console.log('[YouTube Logout] YouTube oturumu kapatıldı ve yerel çerezler temizlendi.');
    res.json({
      success: true,
      message: 'YouTube oturumu başarıyla kapatıldı.'
    });
  } catch (err) {
    console.error('[YouTube Logout Hatası]:', err.message);
    res.status(500).json({
      success: false,
      error: 'Çerezler temizlenirken hata oluştu: ' + err.message
    });
  }
});

/**
 * Arka planda sessizce Multimedia HaYTooL WebView2 motoru üzerinden taze YouTube çerezlerini yeniler.
 * 
 * @returns {Promise<boolean>}
 */
let lastSilentCookieRefreshTime = 0;
const SILENT_REFRESH_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes

export function triggerSilentCookieRefresh() {
  return new Promise((resolve) => {
    try {
      const now = Date.now();
      if (now - lastSilentCookieRefreshTime < SILENT_REFRESH_COOLDOWN_MS) {
        console.log(`[Cookie Refresh] Atlandı, cooldown aktif. (Tekrar deneme için ${Math.floor((SILENT_REFRESH_COOLDOWN_MS - (now - lastSilentCookieRefreshTime))/1000)}s bekleyin)`);
        return resolve(false);
      }
      lastSilentCookieRefreshTime = now;

      if (process.platform === 'win32') {
        const launcherExe = path.resolve(process.cwd(), 'Multimedia HaYTooL.exe');
        const targetExe = fs.existsSync(launcherExe) ? launcherExe : null;
        if (targetExe) {
          exec(`"${targetExe}" --silent-cookie-refresh`, { windowsHide: true }, (err) => {
            resolve(!err);
          });
          return;
        }
      }
      resolve(false);
    } catch (e) {
      resolve(false);
    }
  });
}

/**
 * YouTube oturum çerezlerini arka planda otomatik ve sessizce yeniler.
 * 
 * @name POST /api/refresh-youtube-cookies
 * @function
 * @inner
 * @returns {void}
 */
router.post('/refresh-youtube-cookies', localhostOnly, (req, res) => {
  try {
    triggerSilentCookieRefresh();
    res.json({ success: true, message: 'Arka plan çerez yenileme başlatıldı.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Netscape formatındaki cookies.txt içeriğini doğrudan ana dizine kaydeder.
 * 
 * @name POST /api/save-cookies-txt
 * @function
 * @inner
 * @returns {void}
 */
router.post('/save-cookies-txt', localhostOnly, async (req, res) => {
  const { content } = req.body;
  if (typeof content !== 'string') {
    return res.status(400).json({ success: false, error: 'Geçersiz çerez içeriği.' });
  }

  const rootCookiesTxt = path.join(dataRootDir, 'cookies.txt');
  try {
    const { isYouTubeSessionHealthy, publishCookieHealth } = await import('../services/cookieHealth.js');
    if (!content.trim()) {
      if (fs.existsSync(rootCookiesTxt)) {
        fs.unlinkSync(rootCookiesTxt);
      }
      publishCookieHealth(false);
      return res.json({ success: true, message: 'cookies.txt dosyası kaldırıldı.' });
    }

    fs.writeFileSync(rootCookiesTxt, content.trim(), 'utf8');
    const healthy = await isYouTubeSessionHealthy();
    publishCookieHealth(healthy);
    console.log(`[Çerez Yönetimi] cookies.txt dosyası kaydedildi (Oturum Sağlığı: ${healthy}).`);
    res.json({
      success: healthy,
      message: healthy ? 'cookies.txt kaydedildi ve YouTube oturumu doğrulandı.' : undefined,
      error: healthy ? undefined : 'cookies.txt kaydedildi ancak içinde aktif bir YouTube oturumu bulunamadı.'
    });
  } catch (err) {
    console.error('[Çerez Kaydetme Hatası]:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * YouTube oturum çerezlerinin (cookies.txt) gerçekten aktif bir YouTube oturumuna sahip olup olmadığını doğrular.
 * 
 * @name GET /api/test-cookies
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {object} res - Express yanıt nesnesi
 * @returns {Promise<void>}
 */
router.get('/test-cookies', localhostOnly, async (req, res) => {
  const result = await testCookiesValidity();
  res.json(result);
});

// Hava Durumu Bellek İçi Önbelleği (15 Dakika)
let weatherCache = {
  key: null,
  timestamp: 0,
  data: null
};

function getWmoWeatherInfo(code) {
  switch (code) {
    case 0:
      return { icon: 'sun', descKey: 'weather_clear', defaultDesc: 'Açık / Güneşli' };
    case 1:
      return { icon: 'cloud-sun', descKey: 'weather_mostly_clear', defaultDesc: 'Çoğunlukla Açık' };
    case 2:
      return { icon: 'cloud-sun', descKey: 'weather_partly_cloudy', defaultDesc: 'Parçalı Bulutlu' };
    case 3:
      return { icon: 'cloud', descKey: 'weather_overcast', defaultDesc: 'Kapalı / Bulutlu' };
    case 45:
    case 48:
      return { icon: 'cloud-fog', descKey: 'weather_fog', defaultDesc: 'Sisli' };
    case 51:
    case 53:
    case 55:
      return { icon: 'cloud-drizzle', descKey: 'weather_drizzle', defaultDesc: 'Çisenti' };
    case 61:
    case 63:
    case 65:
      return { icon: 'cloud-rain', descKey: 'weather_rain', defaultDesc: 'Yağmurlu' };
    case 71:
    case 73:
    case 75:
    case 77:
      return { icon: 'cloud-snow', descKey: 'weather_snow', defaultDesc: 'Kar Yağışlı' };
    case 80:
    case 81:
    case 82:
      return { icon: 'cloud-rain', descKey: 'weather_showers', defaultDesc: 'Sağanak Yağış' };
    case 85:
    case 86:
      return { icon: 'cloud-snow', descKey: 'weather_snow_showers', defaultDesc: 'Kar Sağanağı' };
    case 95:
    case 96:
    case 99:
      return { icon: 'cloud-lightning', descKey: 'weather_thunderstorm', defaultDesc: 'Gök Gürültülü Fırtına' };
    default:
      return { icon: 'cloud-sun', descKey: 'weather_partly_cloudy', defaultDesc: 'Parçalı Bulutlu' };
  }
}

/**
 * Open-Meteo üzerinden anlık hava durumunu döner. 15 dakikalık önbellek kullanır.
 * 
 * @name GET /api/weather
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {object} res - Express yanıt nesnesi
 * @returns {Promise<void>}
 */
router.get('/weather', localhostOnly, async (req, res) => {
  try {
    const db = readDb();
    const settings = db.settings || {};
    
    if (settings.weatherEnabled === false) {
      return res.json({ success: true, enabled: false });
    }

    const lat = settings.weatherLatitude !== undefined ? settings.weatherLatitude : 41.0082;
    const lon = settings.weatherLongitude !== undefined ? settings.weatherLongitude : 28.9784;
    const city = settings.weatherCity || 'İstanbul';
    const unit = settings.weatherUnit === 'fahrenheit' ? 'fahrenheit' : 'celsius';
    const unitSymbol = unit === 'fahrenheit' ? '°F' : '°C';
    const cacheKey = `${Number(lat).toFixed(3)}_${Number(lon).toFixed(3)}_${unit}`;
    const now = Date.now();

    // 15 dakikalık (900.000 ms) önbellek kontrolü
    if (weatherCache.data && weatherCache.key === cacheKey && (now - weatherCache.timestamp) < 900000 && req.query.force !== 'true') {
      return res.json({ success: true, enabled: true, cached: true, ...weatherCache.data, city });
    }

    const apiUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m&hourly=precipitation_probability&forecast_days=1&temperature_unit=${unit}&wind_speed_unit=kmh`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);

    const apiRes = await fetch(apiUrl, { signal: controller.signal });
    clearTimeout(timeoutId);

    if (!apiRes.ok) {
      throw new Error(`Open-Meteo HTTP ${apiRes.status}`);
    }

    const json = await apiRes.json();
    const current = json.current || {};
    const hourly = json.hourly || {};
    const temp = Math.round(current.temperature_2m !== undefined ? current.temperature_2m : 0);
    const feelsLike = Math.round(current.apparent_temperature !== undefined ? current.apparent_temperature : temp);
    const humidity = Math.round(current.relative_humidity_2m || 0);
    const windSpeed = Math.round(current.wind_speed_10m || 0);
    const weatherCode = current.weather_code !== undefined ? current.weather_code : 0;
    const weatherInfo = getWmoWeatherInfo(weatherCode);

    // O anki saate ait yağış ihtimali (%0-100)
    let precipitationProbability = 0;
    if (hourly.time && hourly.precipitation_probability && current.time) {
      const currentHour = current.time.slice(0, 13);
      const hourIdx = hourly.time.findIndex(t => t.startsWith(currentHour));
      if (hourIdx >= 0 && hourly.precipitation_probability[hourIdx] !== undefined) {
        precipitationProbability = Math.round(hourly.precipitation_probability[hourIdx]);
      }
    }

    const payload = {
      temp,
      unit: unitSymbol,
      feelsLike,
      humidity,
      windSpeed,
      precipitationProbability,
      weatherCode,
      icon: weatherInfo.icon,
      descKey: weatherInfo.descKey,
      defaultDesc: weatherInfo.defaultDesc,
      city
    };

    weatherCache = {
      key: cacheKey,
      timestamp: now,
      data: payload
    };

    return res.json({ success: true, enabled: true, cached: false, ...payload });
  } catch (err) {
    if (weatherCache.data) {
      return res.json({ success: true, enabled: true, cached: true, stale: true, ...weatherCache.data });
    }
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Şehir adı ile koordinat arama proxy uç noktası.
 * 
 * @name GET /api/weather/geocode
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {object} res - Express yanıt nesnesi
 * @returns {Promise<void>}
 */
router.get('/weather/geocode', localhostOnly, async (req, res) => {
  try {
    const query = (req.query.query || '').trim();
    if (!query || query.length < 2) {
      return res.json({ success: true, results: [] });
    }

    const apiUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query)}&count=6&language=tr&format=json`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000);

    const apiRes = await fetch(apiUrl, { signal: controller.signal });
    clearTimeout(timeoutId);

    if (!apiRes.ok) {
      throw new Error(`Geocoding HTTP ${apiRes.status}`);
    }

    const json = await apiRes.json();
    const results = (json.results || []).map(item => ({
      name: item.name,
      country: item.country || '',
      admin1: item.admin1 || '',
      latitude: item.latitude,
      longitude: item.longitude
    }));

    return res.json({ success: true, results });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Bellekteki terminal günlüklerini (SSE terminal log geçmişi) istemciye döner.
 * 
 * @name GET /api/logs
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {object} res - Express yanıt nesnesi
 * @returns {void}
 */
router.get('/logs', localhostOnly, (req, res) => {
  // ?raw=1 → Node sürecinin ham stdout/stderr akışı (tray konsoluyla aynı içerik)
  if (req.query.raw === '1' || req.query.raw === 'true') return res.json(rawLogs);
  res.json(terminalLogs);
});

/**
 * Uygulama ayarlarını günceller ve kaydeder. Hız sınırları, tema ve diğer tercihleri veritabanına yazar.
 * 
 * @name POST /api/settings
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {object} req.body - Güncellenecek ayarların anahtar-değer çiftleri
 * @param {object} res - Express yanıt nesnesi
 * @returns {void}
 */
router.get('/settings', localhostOnly, (req, res) => {
  const db = readDb();
  res.json({ success: true, settings: db.settings });
});

router.post('/settings', localhostOnly, async (req, res) => {
  const db = readDb();
  const oldSpeedLimit = getEffectiveSpeedLimit(db.settings);
  const oldDownloadPath = db.settings.downloadPath;

  // 1. Sayısal Ayarlar ve Aralık (Min/Max Clamp) Korumaları
  if (req.body.downloadSpeedLimit !== undefined) {
    const val = parseInt(req.body.downloadSpeedLimit, 10);
    req.body.downloadSpeedLimit = isNaN(val) ? 0 : Math.max(0, Math.min(val, 1000000));
  }
  if (req.body.alternativeSpeedLimit !== undefined) {
    const val = parseInt(req.body.alternativeSpeedLimit, 10);
    req.body.alternativeSpeedLimit = isNaN(val) ? 500 : Math.max(1, Math.min(val, 1000000));
  }
  if (req.body.port !== undefined) {
    const val = parseInt(req.body.port, 10);
    req.body.port = (isNaN(val) || val < 80 || val > 65535) ? (db.settings.port || 4141) : val;
  }
  if (req.body.channelCheckInterval !== undefined) {
    const val = parseInt(req.body.channelCheckInterval, 10);
    req.body.channelCheckInterval = isNaN(val) ? 30 : Math.max(5, Math.min(val, 1440));
  }
  if (req.body.rssLimit !== undefined) {
    const val = parseInt(req.body.rssLimit, 10);
    req.body.rssLimit = isNaN(val) ? 15 : Math.max(1, Math.min(val, 50));
  }
  if (req.body.autoDeleteDays !== undefined) {
    const val = parseInt(req.body.autoDeleteDays, 10);
    req.body.autoDeleteDays = isNaN(val) ? 0 : Math.max(0, Math.min(val, 3650));
  }
  if (req.body.autoDeleteMaxCount !== undefined) {
    const val = parseInt(req.body.autoDeleteMaxCount, 10);
    req.body.autoDeleteMaxCount = isNaN(val) ? 0 : Math.max(0, Math.min(val, 1000));
  }
  if (req.body.historyLimitPerChannel !== undefined) {
    const val = parseInt(req.body.historyLimitPerChannel, 10);
    req.body.historyLimitPerChannel = isNaN(val) ? 30 : Math.max(1, Math.min(val, 10000));
  }
  if (req.body.shortsDurationLimit !== undefined) {
    const val = parseInt(req.body.shortsDurationLimit, 10);
    req.body.shortsDurationLimit = isNaN(val) ? 180 : Math.max(1, Math.min(val, 7200));
  }
  if (req.body.cookieRefreshInterval !== undefined) {
    const val = parseInt(req.body.cookieRefreshInterval, 10);
    req.body.cookieRefreshInterval = isNaN(val) ? 30 : Math.max(5, Math.min(val, 1440));
  }
  if (req.body.liveStreamRetryInterval !== undefined) {
    const val = parseInt(req.body.liveStreamRetryInterval, 10);
    req.body.liveStreamRetryInterval = isNaN(val) ? 30 : Math.max(5, Math.min(val, 1440));
  }
  if (req.body.weatherCity !== undefined && typeof req.body.weatherCity === 'string') {
    const trimmedCity = req.body.weatherCity.trim();
    req.body.weatherCity = trimmedCity || db.settings.weatherCity || 'Derince';
  }
  if (req.body.weatherLatitude !== undefined) {
    const val = parseFloat(req.body.weatherLatitude);
    req.body.weatherLatitude = isNaN(val) ? (db.settings.weatherLatitude ?? 40.75694) : Math.max(-90, Math.min(val, 90));
  }
  if (req.body.weatherLongitude !== undefined) {
    const val = parseFloat(req.body.weatherLongitude);
    req.body.weatherLongitude = isNaN(val) ? (db.settings.weatherLongitude ?? 29.81472) : Math.max(-180, Math.min(val, 180));
  }
  // Kullanıcı şehir adını elle yazıp listeden seçmeden kaydettiyse koordinatları otomatik çözümle
  if (
    req.body.weatherCity &&
    req.body.weatherCity !== db.settings.weatherCity &&
    (req.body.weatherLatitude === undefined || Math.abs(req.body.weatherLatitude - (db.settings.weatherLatitude ?? 0)) < 0.0001) &&
    (req.body.weatherLongitude === undefined || Math.abs(req.body.weatherLongitude - (db.settings.weatherLongitude ?? 0)) < 0.0001)
  ) {
    try {
      const geoCtrl = new AbortController();
      const geoTimeout = setTimeout(() => geoCtrl.abort(), 2500);
      const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(req.body.weatherCity)}&count=1&language=tr&format=json`;
      const geoRes = await fetch(geoUrl, { signal: geoCtrl.signal });
      clearTimeout(geoTimeout);
      if (geoRes.ok) {
        const geoData = await geoRes.json();
        if (geoData.results && geoData.results.length > 0) {
          req.body.weatherLatitude = geoData.results[0].latitude;
          req.body.weatherLongitude = geoData.results[0].longitude;
        }
      }
    } catch (_) {
      // Çevrimdışı veya zaman aşımında mevcut koordinatları koru
    }
  }
  if (req.body.ttsSpeed !== undefined) {
    const val = parseFloat(req.body.ttsSpeed);
    req.body.ttsSpeed = isNaN(val) ? 1 : Math.max(0.5, Math.min(val, 2));
  }

  // 2. Boolean (Açık/Kapalı) Güvenlik Doğrulamaları
  const booleanFields = [
    'useAlternativeSpeed', 'deferMerge', 'sponsorBlockEnabled', 'seekBarPreviewEnabled', 'checkChannelsOnStartup',
    'scanRemoteStatusOnStartup',
    'checkYtdlpOnStartup',
    'autoDownload', 'writeThumbnail', 'showShorts', 'hideOnDelete',
    'playSounds', 'showNotifications', 'autoOpenBrowser', 'discordRpcEnabled',
    'enableAltThumbnailsHover', 'autoSyncWatchtime', 'autoSyncLocalWatchtime',
    'autoDiskSync', 'autoCookieRefresh', 'weatherEnabled', 'autoSyncGist',
    'autoDeleteRequireConfirmation', 'ggufGpuMode', 'unloadUiOnHide',
    'historyShowLive', 'historyShowUpcoming', 'historyOnlyNoAutoDownload',
    'historyOnlyNotDownloaded', 'historyOnlyLiveProcessing', 'historyShowMembers', 'historyShowHidden',
    'notifyDownloadStartToast', 'notifyDownloadStartSound', 'notifyDownloadCompleteToast', 'notifyDownloadCompleteSound'
  ];
  for (const field of booleanFields) {
    if (req.body[field] !== undefined) {
      req.body[field] = req.body[field] === true || req.body[field] === 'true';
    }
  }

  // 2.2 Ses Seçimleri Doğrulaması
  if (req.body.soundDownloadComplete !== undefined) {
    if (!AVAILABLE_SOUNDS.includes(req.body.soundDownloadComplete)) req.body.soundDownloadComplete = 'chime';
  }

  // 2.5 Donanım Hızlandırma ve Oynatıcı GPU Modu Doğrulaması
  if (req.body.hardwareAcceleration !== undefined) {
    const validHw = ['auto', 'nvenc', 'qsv', 'amf', 'cpu'];
    if (!validHw.includes(req.body.hardwareAcceleration)) {
      req.body.hardwareAcceleration = 'auto';
    }
  }
  if (req.body.playerGpuMode !== undefined) {
    const validPlayerGpu = ['gpu', 'cpu'];
    if (!validPlayerGpu.includes(req.body.playerGpuMode)) {
      req.body.playerGpuMode = 'gpu';
    }
  }
  if (req.body.liveStreamHandling !== undefined) {
    const validLiveModes = ['instant_retry', 'vod_only', 'ignore_live'];
    if (!validLiveModes.includes(req.body.liveStreamHandling)) {
      req.body.liveStreamHandling = 'instant_retry';
    }
  }

  // 3. İndirme Yolu ve Dize Doğrulamaları
  if (req.body.downloadedUserOrder !== undefined) {
    if (Array.isArray(req.body.downloadedUserOrder)) {
      req.body.downloadedUserOrder = req.body.downloadedUserOrder
        .filter(id => typeof id === 'string' && id.trim().length > 0)
        .slice(0, 5000);
    } else {
      delete req.body.downloadedUserOrder;
    }
  }
  if (req.body.downloadPath !== undefined && typeof req.body.downloadPath === 'string') {
    req.body.downloadPath = req.body.downloadPath.trim();
    if (!req.body.downloadPath && db.settings.downloadPath) {
      req.body.downloadPath = db.settings.downloadPath;
    }
  }
  if (req.body.customShortcuts !== undefined) {
    if (req.body.customShortcuts && typeof req.body.customShortcuts === 'object' && !Array.isArray(req.body.customShortcuts)) {
      const sanitizedShortcuts = {};
      for (const [k, v] of Object.entries(req.body.customShortcuts).slice(0, 60)) {
        if (typeof k === 'string' && v && typeof v === 'object') {
          sanitizedShortcuts[k.slice(0, 60)] = {
            code: String(v.code || '').slice(0, 40),
            key: String(v.key || '').slice(0, 40),
            shiftKey: Boolean(v.shiftKey),
            ctrlKey: Boolean(v.ctrlKey),
            altKey: Boolean(v.altKey),
            numpad: Boolean(v.numpad),
            label: String(v.label || '').slice(0, 40)
          };
        }
      }
      req.body.customShortcuts = sanitizedShortcuts;
    } else {
      delete req.body.customShortcuts;
    }
  }

  const prevInterval = db.settings.channelCheckInterval;
  const prevLiveRetryInterval = db.settings.liveStreamRetryInterval;
  const prevLiveHandling = db.settings.liveStreamHandling;
  const prevDiskSync = db.settings.periodicDiskSyncInterval;
  const prevCookieAuto = db.settings.autoCookieRefresh;
  const prevCookieInterval = db.settings.cookieRefreshInterval;
  const prevLang = db.settings.lang;
  const prevDeferMerge = Boolean(db.settings.deferMerge);

  db.settings = { ...db.settings, ...req.body };
  const newSpeedLimit = getEffectiveSpeedLimit(db.settings);
  const speedLimitChanged = newSpeedLimit !== oldSpeedLimit;
  const downloadPathChanged = Boolean(req.body.downloadPath && req.body.downloadPath !== oldDownloadPath);

  if (req.body.lang && req.body.lang !== prevLang) {
    console.log(`[TRAY_CMD] lang=${req.body.lang}`);
  }

  await writeDb(db);
  if (req.body.channelCheckInterval !== undefined && req.body.channelCheckInterval !== prevInterval) {
    startIntervalTimer(); // Sadece kanal denetleme süresi değiştiyse zamanlayıcıyı güncelle
  } else if (req.body.liveStreamRetryInterval !== undefined && req.body.liveStreamRetryInterval !== prevLiveRetryInterval) {
    startLiveStreamTimer(); // Canlı yayın tekrar deneme süresi değiştiyse ilgili zamanlayıcıyı hemen güncelle
  }
  if (
    req.body.liveStreamHandling !== undefined &&
    req.body.liveStreamHandling !== prevLiveHandling &&
    req.body.liveStreamHandling !== 'ignore_live'
  ) {
    setTimeout(() => {
      checkPendingLiveStreams().catch(err => console.error('[Settings] Canlı yayın kontrolü hatası:', err.message));
    }, 100);
  }
  if (req.body.periodicDiskSyncInterval !== undefined && req.body.periodicDiskSyncInterval !== prevDiskSync) {
    setupPeriodicDiskSync(); // Sadece disk senkronizasyon sıklığı değiştiyse güncelle
  }
  if (
    (req.body.autoCookieRefresh !== undefined && req.body.autoCookieRefresh !== prevCookieAuto) ||
    (req.body.cookieRefreshInterval !== undefined && req.body.cookieRefreshInterval !== prevCookieInterval)
  ) {
    restartCookieHealthCheck(db.settings); // Sadece çerez yenileme ayarı değiştiyse güncelle
  }

  import('../services/discord.js').then(({ discordRpc }) => {
    if (db.settings.discordRpcEnabled !== false) {
      discordRpc.connect();
    } else {
      discordRpc.disconnect();
    }
  }).catch(e => console.error('DiscordRPC dynamic import fail:', e.message));

  broadcast('db_update', db);

  if (prevDeferMerge && !db.settings.deferMerge) {
    setTimeout(() => mergeQueue.startAllAutoIfIdle(), 100);
    import('../services/cookieHealth.js').then(({ handleGameModeDisabled }) => handleGameModeDisabled()).catch(() => {});
  }

  // Yalnızca indirme klasörü yolu fiziksel olarak değiştiğinde disk senkronizasyonu çalıştır
  if (downloadPathChanged) {
    setTimeout(() => {
      syncDbWithDisk(false);
    }, 100);
  }

  if (speedLimitChanged) {
    downloadQueue.restartActiveDownloadsForSpeedChange(oldSpeedLimit, newSpeedLimit);
  }

  if (db.settings.mergeType === 'merge' && !fs.existsSync(getFfmpegPath())) {
    ensureFfmpeg().catch(e => console.error('FFmpeg auto download error:', e.message));
  }

  res.json({ success: true, settings: db.settings });
});

// Bildirim Sesi ve Masaüstü Bildirim Test Rotaları
router.post('/settings/test-sound', localhostOnly, (req, res) => {
  try {
    const sound = String(req.body?.sound || 'chime').trim();
    if (sound && sound !== 'silent') {
      playWavSound(sound);
    }
    res.json({ ok: true, sound });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/settings/test-notification', localhostOnly, (req, res) => {
  try {
    const db = readDb();
    const isEn = db.settings?.lang === 'en';
    const sampleItem = (db.history || []).find(h => h.status === 'completed' && h.filePath && fs.existsSync(h.filePath)) ||
                       (db.history || []).find(h => h.status === 'completed' && h.id);
    const sampleId = sampleItem ? sampleItem.id : 'dj2Xus-pUzs';
    const sampleTitle = sampleItem ? sampleItem.title : (isEn ? 'Sample Downloaded Video' : 'Örnek Tamamlanan Video');
    const sampleChannel = sampleItem?.channelName || (isEn ? 'Official Channel' : 'Örnek Kanal');

    showWindowsNotification(
      isEn ? 'Multimedia HaYTooL' : 'Multimedia HaYTooL',
      isEn ? `"${sampleTitle}" downloaded successfully.` : `"${sampleTitle}" videosu başarıyla indirildi.`,
      'download_complete',
      {
        videoId: sampleId,
        channelName: sampleChannel
      }
    );
    res.json({ ok: true, message: 'Test bildirimi gönderildi.' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * Windows haytool:// URI protokol durumunu sorgular (Kullanıcının HKCU kaydında var mı ve yolu güncel mi?).
 */
function getMultimediaExePath() {
  const cand1 = path.join(dataRootDir, 'Multimedia HaYTooL.exe');
  if (fs.existsSync(cand1)) return cand1;
  const cand2 = path.resolve(process.cwd(), 'Multimedia HaYTooL.exe');
  if (fs.existsSync(cand2)) return cand2;
  const cand3 = path.resolve(process.cwd(), 'main', 'Multimedia HaYTooL.exe');
  if (fs.existsSync(cand3)) return cand3;
  return cand1;
}

router.get('/settings/protocol-status', localhostOnly, (req, res) => {
  if (process.platform !== 'win32') {
    return res.json({ supported: false, registered: false, matchesCurrentPath: false });
  }

  const exePath = getMultimediaExePath();
  try {
    const r = spawnSync('reg.exe', ['query', 'HKCU\\Software\\Classes\\haytool\\shell\\open\\command', '/ve'], { encoding: 'utf8' });
    if (r.status !== 0 || !r.stdout) {
      return res.json({ supported: true, registered: false, matchesCurrentPath: false, exePath });
    }
    const match = r.stdout.match(/REG_SZ\s+(.*)$/m);
    if (!match) {
      return res.json({ supported: true, registered: false, matchesCurrentPath: false, exePath });
    }
    const rawVal = match[1].trim();
    const cleanOutput = rawVal.replace(/^"/, '').replace(/"\s*"%1"$/, '').replace(/"\s*%1$/, '').replace(/"/g, '').trim();
    const matchesCurrentPath = cleanOutput.toLowerCase() === exePath.toLowerCase();
    return res.json({ supported: true, registered: true, matchesCurrentPath, registeredPath: cleanOutput, exePath });
  } catch (err) {
    return res.json({ supported: true, registered: false, matchesCurrentPath: false, exePath });
  }
});

/**
 * Windows haytool:// URI protokolünü kullanıcı adına açıkça kaydeder veya günceller.
 */
router.post('/settings/register-protocol', localhostOnly, (req, res) => {
  if (process.platform !== 'win32') {
    return res.status(400).json({ ok: false, error: 'Sadece Windows işletim sisteminde desteklenir.' });
  }

  const exePath = getMultimediaExePath();
  try {
    spawnSync('reg.exe', ['add', 'HKCU\\Software\\Classes\\haytool', '/ve', '/t', 'REG_SZ', '/d', 'URL:HaYTooL Protocol', '/f']);
    spawnSync('reg.exe', ['add', 'HKCU\\Software\\Classes\\haytool', '/v', 'URL Protocol', '/t', 'REG_SZ', '/d', '', '/f']);
    const r = spawnSync('reg.exe', ['add', 'HKCU\\Software\\Classes\\haytool\\shell\\open\\command', '/ve', '/t', 'REG_SZ', '/d', `"${exePath}" "%1"`, '/f']);
    if (r.status !== 0) {
      return res.status(500).json({ ok: false, error: r.stderr?.toString() || 'Kayıt başarısız.' });
    }
    res.json({ ok: true, message: 'Protokol başarıyla kaydedildi/güncellendi.' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * Windows haytool:// URI protokol kaydını sistemden tamamen kaldırır.
 */
router.post('/settings/unregister-protocol', localhostOnly, (req, res) => {
  if (process.platform !== 'win32') {
    return res.status(400).json({ ok: false, error: 'Sadece Windows işletim sisteminde desteklenir.' });
  }

  try {
    spawnSync('reg.exe', ['delete', 'HKCU\\Software\\Classes\\haytool', '/f']);
    res.json({ ok: true, message: 'Protokol kaydı kaldırıldı.' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// FFmpeg İndirme Durumu ve API Rotaları
export let ffmpegDownloadState = { status: 'idle', progress: 0, error: null };

/**
 * FFmpeg ve FFprobe binary dosyalarını platforma göre (Windows/Linux/macOS)
 * ffbinaries CDN üzerinden indirir, ZIP'ten çıkarır ve `ffmpeg/` klasörüne yerleştirir.
 * İndirme sırasında `ffmpegDownloadState` durumu SSE üzerinden arayüze anlık iletilir.
 * Zaten indirme/çıkarma aşamasındaysa tekrar başlatılmaz (idempotent).
 *
 * @returns {Promise<void>}
 */
function findBinaryRecursive(dir, name) {
  if (!fs.existsSync(dir)) return null;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = findBinaryRecursive(fullPath, name);
        if (found) return found;
      } else if (entry.isFile() && entry.name.toLowerCase() === name.toLowerCase()) {
        return fullPath;
      }
    }
  } catch (e) {}
  return null;
}

export async function downloadFfmpegAsync() {
  if (ffmpegDownloadState.status === 'downloading' || ffmpegDownloadState.status === 'extracting') {
    return;
  }
  
  ffmpegDownloadState = { status: 'downloading', progress: 0, error: null };
  broadcast('ffmpeg_download', ffmpegDownloadState);
  
  const targetRootDir = process.env.APPIMAGE && process.platform === 'linux' ? dataRootDir : rootDir;
  const ffmpegDir = path.join(targetRootDir, 'ffmpeg');
  if (!fs.existsSync(ffmpegDir)) {
    fs.mkdirSync(ffmpegDir, { recursive: true });
  }
  
  const platform = os.platform();
  const isWin = platform === 'win32';
  
  const downloadHelper = async (urlCandidates, dest, startPercent, endPercent) => {
    const list = Array.isArray(urlCandidates) ? urlCandidates : [urlCandidates];
    let lastError = null;

    for (const targetUrl of list) {
      try {
        console.log(`[FFmpeg] Downloading from: ${targetUrl}`);
        await new Promise((resolve, reject) => {
          const request = (currentUrl, redirectCount = 0) => {
            if (redirectCount > 8) {
              return reject(new Error('Too many redirects'));
            }
            const isHttps = currentUrl.startsWith('https');
            const client = isHttps ? https : http;
            
            const req = client.get(currentUrl, {
              headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': '*/*'
              }
            }, (res) => {
              if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                const nextUrl = new URL(res.headers.location, currentUrl).href;
                return request(nextUrl, redirectCount + 1);
              }
              if (res.statusCode !== 200) {
                return reject(new Error(`HTTP status ${res.statusCode}`));
              }

              const totalBytes = parseInt(res.headers['content-length'] || '0', 10);
              let downloadedBytes = 0;
              const fileStream = fs.createWriteStream(dest);

              res.on('data', (chunk) => {
                downloadedBytes += chunk.length;
                if (totalBytes > 0) {
                  const fileProgress = downloadedBytes / totalBytes;
                  const totalProgress = startPercent + fileProgress * (endPercent - startPercent);
                  ffmpegDownloadState.progress = Math.round(totalProgress);
                  broadcast('ffmpeg_download', ffmpegDownloadState);
                }
              });

              res.pipe(fileStream);

              fileStream.on('finish', () => {
                fileStream.close();
                resolve();
              });

              fileStream.on('error', (err) => {
                try { fs.unlinkSync(dest); } catch(e) {}
                reject(err);
              });

              res.on('error', (err) => {
                try { fs.unlinkSync(dest); } catch(e) {}
                reject(err);
              });
            });

            req.on('error', (err) => {
              try { fs.unlinkSync(dest); } catch(e) {}
              reject(err);
            });

            req.setTimeout(60000, () => {
              req.destroy(new Error('Download request timeout'));
            });
          };

          request(targetUrl);
        });

        if (fs.existsSync(dest) && fs.statSync(dest).size > 1024 * 1024) {
          return;
        }
      } catch (err) {
        console.warn(`[FFmpeg] Mirror failed (${targetUrl}):`, err.message);
        lastError = err;
      }
    }

    throw lastError || new Error('FFmpeg download failed from all mirrors');
  };

  const archiveTemp = path.join(ffmpegDir, 'ffmpeg_download_temp.zip');
  const extractTempDir = path.join(ffmpegDir, 'temp_extract');

  try {
    if (isWin) {
      const gyanMirrors = [
        'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
        'https://github.com/GyanD/codexffmpeg/releases/download/9.0.2/ffmpeg-9.0.2-essentials_build.zip'
      ];
      console.log('[FFmpeg] Downloading modern FFmpeg Essentials (Gyan.dev)...');
      await downloadHelper(gyanMirrors, archiveTemp, 0, 80);
    } else {
      const unixMirrors = [
        'https://github.com/ffbinaries/ffbinaries-prebuilt/releases/download/v6.1/ffmpeg-6.1-' + (platform === 'linux' ? 'linux-64' : 'macos-64') + '.zip'
      ];
      console.log('[FFmpeg] Downloading FFmpeg binary...');
      await downloadHelper(unixMirrors, archiveTemp, 0, 80);
    }

    ffmpegDownloadState.status = 'extracting';
    ffmpegDownloadState.progress = 85;
    broadcast('ffmpeg_download', ffmpegDownloadState);

    if (fs.existsSync(extractTempDir)) {
      try { fs.rmSync(extractTempDir, { recursive: true, force: true }); } catch (e) {}
    }
    fs.mkdirSync(extractTempDir, { recursive: true });

    const extractHelper = (zipPath, destDir) => {
      return new Promise((resolve, reject) => {
        let completed = false;
        let fallbackTriggered = false;

        const triggerFallback = (reasonErr) => {
          if (fallbackTriggered || completed) return;
          fallbackTriggered = true;
          console.log(`[FFmpeg] Tar extraction failed, running fallback. Reason: ${reasonErr.message}`);

          if (isWin) {
            const ps = spawn('powershell', [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath "${zipPath}" -DestinationPath "${destDir}" -Force`
            ]);
            ps.on('close', (psCode) => {
              if (completed) return;
              completed = true;
              if (psCode === 0) resolve();
              else reject(new Error(`Powershell fallback extraction failed with code ${psCode}`));
            });
            ps.on('error', (psErr) => {
              if (completed) return;
              completed = true;
              reject(new Error(`Powershell execution failed: ${psErr.message}`));
            });
          } else {
            const uz = spawn('unzip', ['-o', zipPath, '-d', destDir]);
            uz.on('close', (uzCode) => {
              if (completed) return;
              completed = true;
              if (uzCode === 0) resolve();
              else reject(new Error(`Unzip fallback failed with code ${uzCode}`));
            });
            uz.on('error', (uzErr) => {
              if (completed) return;
              completed = true;
              reject(new Error(`Unzip execution failed: ${uzErr.message}`));
            });
          }
        };

        const tar = spawn('tar', ['-xf', zipPath, '-C', destDir]);
        tar.on('close', (code) => {
          if (completed || fallbackTriggered) return;
          if (code === 0) {
            completed = true;
            resolve();
          } else {
            triggerFallback(new Error(`tar exited with code ${code}`));
          }
        });
        tar.on('error', (err) => {
          triggerFallback(err);
        });
      });
    };

    await extractHelper(archiveTemp, extractTempDir);
    ffmpegDownloadState.progress = 92;
    broadcast('ffmpeg_download', ffmpegDownloadState);

    const binExt = isWin ? '.exe' : '';
    const ffmpegFound = findBinaryRecursive(extractTempDir, `ffmpeg${binExt}`);
    const ffprobeFound = findBinaryRecursive(extractTempDir, `ffprobe${binExt}`);

    if (!ffmpegFound) {
      throw new Error(`Arşiv içinde ffmpeg${binExt} bulunamadı.`);
    }

    fs.copyFileSync(ffmpegFound, path.join(ffmpegDir, `ffmpeg${binExt}`));
    if (ffprobeFound) {
      fs.copyFileSync(ffprobeFound, path.join(ffmpegDir, `ffprobe${binExt}`));
    }

    if (!isWin) {
      try {
        fs.chmodSync(path.join(ffmpegDir, 'ffmpeg'), 0o755);
        if (ffprobeFound) fs.chmodSync(path.join(ffmpegDir, 'ffprobe'), 0o755);
      } catch (chmodErr) {
        console.warn('[FFmpeg] Failed to set execute permissions on binaries:', chmodErr.message);
      }
    }

    try {
      if (fs.existsSync(archiveTemp)) fs.unlinkSync(archiveTemp);
      if (fs.existsSync(extractTempDir)) fs.rmSync(extractTempDir, { recursive: true, force: true });
    } catch (e) {}

    setFfmpegWorkingCached(null);
    const testResult = testFfmpegSync(true);

    if (testResult) {
      ffmpegDownloadState.status = 'completed';
      ffmpegDownloadState.progress = 100;
      ffmpegDownloadState.error = null;
      console.log('[FFmpeg] Installation completed successfully.');
      broadcast('ffmpeg_download', ffmpegDownloadState);
      broadcast('status_log', { message: 'FFmpeg en son sürüm başarıyla kuruldu ve etkinleştirildi.', type: 'success' });
    } else {
      throw new Error('FFmpeg doğrulama testi başarısız oldu.');
    }
  } catch (err) {
    console.error('[FFmpeg] Installation process failed:', err);
    try {
      if (fs.existsSync(archiveTemp)) fs.unlinkSync(archiveTemp);
      if (fs.existsSync(extractTempDir)) fs.rmSync(extractTempDir, { recursive: true, force: true });
    } catch (e) {}

    ffmpegDownloadState.status = 'failed';
    ffmpegDownloadState.error = err.message || 'Kurulum başarısız oldu';
    broadcast('ffmpeg_download', ffmpegDownloadState);
  }
}

export function ensureFfmpeg() {
  const ffmpegPath = getFfmpegPath();
  if (fs.existsSync(ffmpegPath)) return Promise.resolve(ffmpegPath);
  
  downloadFfmpegAsync(); // Arka planda indirmeyi başlat
  
  const err = new Error('FFmpeg bulunamadı! Otomatik indirme başlatıldı. Lütfen indirme durumunu arayüzden takip edin.');
  broadcast('status_log', { message: err.message, type: 'info' });
  return Promise.reject(err);
}

// YouTube oturum çerezlerinin (cookies.txt) gerçek oturum sağlığını doğrulayan fonksiyon
export async function testCookiesValidity() {
  const rootCookiesTxt = path.join(dataRootDir, 'cookies.txt');
  const binCookiesTxt = path.join(dataRootDir, 'bin', 'cookies.txt');

  let hasValidFile = false;
  let hasExpiredFile = false;
  for (const file of [rootCookiesTxt, binCookiesTxt]) {
    const info = inspectCookieFile(file);
    if (info.valid) hasValidFile = true;
    if (info.expired) hasExpiredFile = true;
  }

  const { checkYouTubeSessionHealth, publishCookieHealth } = await import('../services/cookieHealth.js');

  if (!hasValidFile) {
    publishCookieHealth(false);
    return {
      success: false,
      expired: hasExpiredFile,
      error: hasExpiredFile
        ? 'YouTube oturum çerezlerinin süresi dolmuş. Lütfen yeniden oturum açın.'
        : 'Aktif bir YouTube oturumu bulunamadı.'
    };
  }

  console.log('[Çerez Testi] Gerçek YouTube oturum sağlığı doğrulanıyor (/feed/history)...');
  const state = await checkYouTubeSessionHealth();

  if (state === 'network_error') {
    return {
      success: false,
      networkError: true,
      error: 'İnternet veya YouTube bağlantı hatası nedeniyle oturum şu an doğrulanamadı.'
    };
  }

  const healthy = state === 'healthy';
  publishCookieHealth(healthy);

  if (healthy) {
    return {
      success: true,
      message: 'YouTube oturumu aktif ve izleme geçmişi erişimi doğrulandı.'
    };
  }

  return {
    success: false,
    error: 'YouTube oturum çerezleriniz düşmüş veya geçersiz. Oturum açma penceresinden yenileyebilirsiniz.'
  };
}

const _ffmpegVersionCache = new Map();

function getCachedFfmpegBinaryVersion(binPath) {
  if (!binPath || !fs.existsSync(binPath)) {
    return { exists: false, path: binPath, version: null };
  }
  try {
    const stat = fs.statSync(binPath);
    const cacheKey = `${binPath}|${stat.mtimeMs}|${stat.size}`;
    if (_ffmpegVersionCache.has(cacheKey)) {
      return { exists: true, path: binPath, version: _ffmpegVersionCache.get(cacheKey) };
    }
    const out = execFileSync(binPath, ['-version'], { encoding: 'utf-8', timeout: 5000 });
    const m = out.match(/ffmpeg version ([^\s]+)/i);
    const ver = m ? m[1] : 'Bilinmiyor';
    _ffmpegVersionCache.set(cacheKey, ver);
    return { exists: true, path: binPath, version: ver };
  } catch (e) {
    return { exists: false, path: binPath, version: null };
  }
}

function getLocalFfmpegInfo() {
  const appFfmpegPath = getAppFfmpegPath();
  const sysFfmpegPath = getSystemBinaryPath('ffmpeg');

  const appInfo = getCachedFfmpegBinaryVersion(appFfmpegPath);
  const sysInfo = getCachedFfmpegBinaryVersion(sysFfmpegPath);

  const activePath = getFfmpegPath();
  let activeSource = 'none';
  let activeVersion = null;
  let installed = false;

  if (appInfo.exists) {
    activeSource = 'app';
    activeVersion = appInfo.version;
    installed = true;
  } else if (sysInfo.exists) {
    activeSource = 'system';
    activeVersion = sysInfo.version;
    installed = true;
  }

  return {
    installed,
    version: activeVersion,
    activeSource,
    activePath: activePath || null,
    appFfmpeg: appInfo,
    systemFfmpeg: sysInfo
  };
}

router.get('/ffmpeg/status', (req, res) => {
  const info = getLocalFfmpegInfo();
  res.json({
    installed: info.installed,
    localVersion: info.version,
    remoteVersion: 'v9.0.2',
    activeSource: info.activeSource,
    activePath: info.activePath,
    appFfmpeg: info.appFfmpeg,
    systemFfmpeg: info.systemFfmpeg,
    hwaccel: detectHwaccel(),
    status: ffmpegDownloadState.status,
    progress: ffmpegDownloadState.progress,
    error: ffmpegDownloadState.error
  });
});

router.post('/ffmpeg/download', localhostOnly, (req, res) => {
  downloadFfmpegAsync();
  res.json({ success: true });
});

router.post('/ffmpeg/sync-from-system', localhostOnly, (req, res) => {
  try {
    const sysFfmpeg = getSystemBinaryPath('ffmpeg');
    const sysFfprobe = getSystemBinaryPath('ffprobe');
    if (!sysFfmpeg || !fs.existsSync(sysFfmpeg)) {
      return res.status(404).json({ success: false, error: 'Sistem genelinde (PATH / WinGet) FFmpeg bulunamadı.' });
    }
    const targetRootDir = process.env.APPIMAGE && process.platform === 'linux' ? dataRootDir : rootDir;
    const ffmpegDir = path.join(targetRootDir, 'ffmpeg');
    if (!fs.existsSync(ffmpegDir)) {
      fs.mkdirSync(ffmpegDir, { recursive: true });
    }
    const ext = os.platform() === 'win32' ? '.exe' : '';
    const targetFfmpeg = path.join(ffmpegDir, `ffmpeg${ext}`);
    const targetFfprobe = path.join(ffmpegDir, `ffprobe${ext}`);

    fs.copyFileSync(sysFfmpeg, targetFfmpeg);
    if (sysFfprobe && fs.existsSync(sysFfprobe)) {
      fs.copyFileSync(sysFfprobe, targetFfprobe);
    }
    setFfmpegWorkingCached(null);
    const ok = testFfmpegSync(true);
    if (!ok) {
      return res.status(500).json({ success: false, error: 'Kopyalanan FFmpeg çalıştırılamadı.' });
    }
    const info = getLocalFfmpegInfo();
    broadcast('status_log', { message: `Sistem FFmpeg başarıyla uygulama klasörüne kopyalandı ve etkinleştirildi (${info.version}).`, type: 'success' });
    res.json({ success: true, info });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/settings/toggle-alt-speed', localhostOnly, async (req, res) => {
  const db = readDb();
  const oldSpeed = getEffectiveSpeedLimit(db.settings);
  db.settings.useAlternativeSpeed = !db.settings.useAlternativeSpeed;
  const newSpeed = getEffectiveSpeedLimit(db.settings);
  await writeDb(db);
  broadcast('db_update', db);
  
  if (oldSpeed !== newSpeed) {
    downloadQueue.restartActiveDownloadsForSpeedChange(oldSpeed, newSpeed);
  }
  res.json({ success: true, settings: db.settings });
});

router.post('/settings/toggle-discord-rpc', localhostOnly, async (req, res) => {
  const db = readDb();
  if (req.body && req.body.discordRpcEnabled !== undefined) {
    db.settings.discordRpcEnabled = req.body.discordRpcEnabled === true || req.body.discordRpcEnabled === 'true';
  } else {
    db.settings.discordRpcEnabled = !db.settings.discordRpcEnabled;
  }
  await writeDb(db);
  broadcast('db_update', db);
  
  import('../services/discord.js').then(({ discordRpc }) => {
    if (db.settings.discordRpcEnabled) {
      discordRpc.connect();
    } else {
      discordRpc.disconnect();
    }
  }).catch(e => console.error('DiscordRPC dynamic import fail:', e.message));
  
  res.json({ success: true, settings: db.settings });
});

router.post('/settings/toggle-defer-merge', localhostOnly, async (req, res) => {
  const db = readDb();
  const wasDefer = Boolean(db.settings.deferMerge);
  if (req.body && req.body.deferMerge !== undefined) {
    db.settings.deferMerge = req.body.deferMerge === true || req.body.deferMerge === 'true';
  } else {
    db.settings.deferMerge = !wasDefer;
  }
  await writeDb(db);
  broadcast('db_update', db);

  const stateLabel = db.settings.deferMerge ? 'AÇIK (Birleştirme Erteleniyor)' : 'KAPALI (Otomatik Birleştirme)';
  addTerminalLog(`[Oyun Modu] Birleştirme Erteleme Modu: ${stateLabel}`, 'info');

  let autoResult = { added: 0 };
  if (wasDefer && !db.settings.deferMerge) {
    autoResult = mergeQueue.startAllAutoIfIdle();
    import('../services/cookieHealth.js').then(({ handleGameModeDisabled }) => handleGameModeDisabled()).catch(() => {});
  }

  res.json({
    success: true,
    deferMerge: db.settings.deferMerge,
    autoStartedCount: autoResult.added || 0,
    settings: db.settings
  });
});

let _dirSizeCache = { folder: '', mediaCount: -1, sizeBytes: 0, updatedAt: 0 };
let _dirSizeInFlight = null;
const DIR_SIZE_CACHE_TTL_MS = 60000;

async function computeDirSizeAsync(dirPath) {
  let totalSize = 0;
  try {
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const filePath = path.join(dirPath, entry.name);
      try {
        if (entry.isDirectory()) {
          totalSize += await computeDirSizeAsync(filePath);
        } else if (entry.isFile()) {
          const stat = await fs.promises.stat(filePath);
          totalSize += stat.size;
        }
      } catch (_) {}
    }
  } catch (e) {
    // Erişim kısıtlaması olan veya silinmiş dosya/klasör hatalarını yutuyoruz
  }
  return totalSize;
}

async function getDirSizeCached(dirPath, mediaCount) {
  const now = Date.now();
  if (
    _dirSizeCache.folder === dirPath &&
    _dirSizeCache.mediaCount === mediaCount &&
    now - _dirSizeCache.updatedAt < DIR_SIZE_CACHE_TTL_MS
  ) {
    return _dirSizeCache.sizeBytes;
  }
  if (_dirSizeInFlight) {
    return _dirSizeInFlight;
  }
  _dirSizeInFlight = computeDirSizeAsync(dirPath)
    .then(sizeBytes => {
      _dirSizeCache = { folder: dirPath, mediaCount, sizeBytes, updatedAt: Date.now() };
      return sizeBytes;
    })
    .finally(() => {
      _dirSizeInFlight = null;
    });
  return _dirSizeInFlight;
}

/**
 * Uygulamanın kurulu olduğu veya indirme dizininin bulunduğu disk alanının (boş alan, toplam alan, klasör boyutu) bilgilerini sorgular.
 * 
 * @name GET /api/disk-space
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {object} res - Express yanıt nesnesi
 * @returns {Promise<void>}
 */
router.get('/disk-space', async (req, res) => {
  const db = readDb();
  const folder = db.settings.downloadPath || defaultDownloadDir;
  
  try {
    if (!fs.existsSync(folder)) {
      fs.mkdirSync(folder, { recursive: true });
    }
    const stats = fs.statfsSync(folder);
    const freeBytes = stats.bfree * stats.bsize;
    const totalBytes = stats.blocks * stats.bsize;
    
    const absPath = path.resolve(folder);
    const driveLetterMatch = absPath.match(/^([a-zA-Z]):/);
    const driveLetter = driveLetterMatch ? driveLetterMatch[1].toUpperCase() : '';
    const mediaCount = Array.isArray(db.history) ? db.history.length : 0;
    const folderSizeBytes = await getDirSizeCached(absPath, mediaCount);

    return res.json({
      success: true,
      freeBytes,
      totalBytes,
      folderSizeBytes,
      driveLetter,
      downloadPath: absPath,
      mediaCount
    });
  } catch (e) {
    console.error('[Disk Space Error]:', e.message);
    res.status(500).json({ error: e.message });
  }
});

/**
 * backup/ dizinindeki yedekleri denetler.
 * En son 7 takvim gününün her birinden 1 adet yedeği "Günlük Korunan" (Daily Protected - maks 7 gün) olarak saklar.
 * Bunun haricindeki normal/dönerli yedek sayısı 10'u aştığında en eskileri temizler.
 * Böylece klasörde en fazla 10 Normal + 7 Günlük Korunan = Toplam 17 Yedek barındırılır.
 */
function cleanupOldBackups(backupsDir, maxRegular = 10, maxDailyProtectedDays = 7) {
  if (!fs.existsSync(backupsDir)) return;
  const files = fs.readdirSync(backupsDir);
  const backupFiles = files.filter(f => f.startsWith('manual_backup_') || f.startsWith('auto_backup_') || f.startsWith('daily_backup_'));

  if (backupFiles.length === 0) return;

  const items = backupFiles.map(filename => {
    const fullPath = path.join(backupsDir, filename);
    const stats = fs.statSync(fullPath);
    const mtime = stats.mtime;
    const dateKey = mtime.toISOString().split('T')[0];
    return {
      filename,
      fullPath,
      size: stats.size,
      mtime: mtime.getTime(),
      dateKey,
      isDailyProtected: false
    };
  }).sort((a, b) => a.mtime - b.mtime); // Eskiden yeniye

  // Günlere göre grupla
  const dayGroups = {};
  items.forEach(item => {
    if (!dayGroups[item.dateKey]) dayGroups[item.dateKey] = [];
    dayGroups[item.dateKey].push(item);
  });

  // En son 7 güne ait günlerin ilk yedeğini korumaya al (En fazla 7 Günlük Korunan)
  const sortedDays = Object.keys(dayGroups).sort();
  const protectedDays = new Set(sortedDays.slice(-maxDailyProtectedDays));

  protectedDays.forEach(day => {
    if (dayGroups[day] && dayGroups[day].length > 0) {
      dayGroups[day][0].isDailyProtected = true;
    }
  });

  // Korumalı olmayan normal yedekleri ayır
  const nonProtectedItems = items.filter(item => !item.isDailyProtected);

  // Normal yedek sayısı 10'u aşarsa en eskilerini sil
  if (nonProtectedItems.length > maxRegular) {
    let excessCount = nonProtectedItems.length - maxRegular;
    for (const item of nonProtectedItems) {
      if (excessCount <= 0) break;
      try {
        if (fs.existsSync(item.fullPath)) {
          fs.unlinkSync(item.fullPath);
          console.log(`[Yedek Temizliği] Dönerli yedek sınırı (max ${maxRegular}) aşıldı, silindi: ${item.filename}`);
          excessCount--;
        }
      } catch (e) {
        console.error(`[Yedek Temizliği Hatası]: ${item.filename} silinemedi:`, e.message);
      }
    }
  }
}

/**
 * Sunucu başlatıldığında veya periyodik kontrolde bugüne ait otomatik sistem yedeği yoksa otomatik ZIP yedeği alır.
 */
export function ensureDailySystemBackup() {
  try {
    const backupsDir = path.join(dataRootDir, 'backup');
    if (!fs.existsSync(backupsDir)) {
      fs.mkdirSync(backupsDir, { recursive: true });
    }

    const todayStr = new Date().toISOString().split('T')[0];
    const files = fs.readdirSync(backupsDir);
    const backupFiles = files.filter(f => f.startsWith('manual_backup_') || f.startsWith('auto_backup_') || f.startsWith('daily_backup_'));

    // Bugün oluşturulmuş herhangi bir yedek var mı?
    const hasTodayBackup = backupFiles.some(filename => {
      const fullPath = path.join(backupsDir, filename);
      const mtime = fs.statSync(fullPath).mtime;
      return mtime.toISOString().split('T')[0] === todayStr;
    });

    if (!hasTodayBackup) {
      const rootDir = path.resolve(process.cwd());
      const dbFilePath = path.join(dataRootDir, 'db.json');
      const channelsIniFilePath = path.join(dataRootDir, 'channels.ini');
      const catIniFilePath = path.join(dataRootDir, 'categories.ini');
      const configWinPath = path.join(dataRootDir, 'configwin.ini');
      const configUnixPath = path.join(dataRootDir, 'configunix.ini');
      const configPath = fs.existsSync(configWinPath) ? configWinPath : configUnixPath;

      const currentDb = readDb();
      const dbSanitized = JSON.parse(JSON.stringify(currentDb));
      if (dbSanitized.settings) {
        delete dbSanitized.settings.githubToken;
      }
      const dbJsonContent = JSON.stringify(dbSanitized, null, 2).replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '');

      const channelsIniContent = fs.existsSync(channelsIniFilePath) ? fs.readFileSync(channelsIniFilePath, 'utf8') : '';
      const categoriesIniContent = fs.existsSync(catIniFilePath) ? fs.readFileSync(catIniFilePath, 'utf8') : '';
      const configIniContent = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
      const configFileName = path.basename(configPath);

      const zipFiles = [
        { name: 'db.json', content: dbJsonContent },
        { name: 'channels.ini', content: channelsIniContent },
        { name: 'categories.ini', content: categoriesIniContent },
        { name: configFileName, content: configIniContent }
      ];

      const compressedBuffer = createZipArchive(zipFiles);
      const backupFilename = `auto_backup_${formatBackupDateStr()}.zip`;
      const backupFilePath = path.join(backupsDir, backupFilename);
      fs.writeFileSync(backupFilePath, compressedBuffer);

      cleanupOldBackups(backupsDir, 10, 7);
      console.log(`[Otomatik Günlük Sistem Yedeği] Bugüne ait ilk otomatik yedek alındı: ${backupFilename}`);
    }
  } catch (err) {
    console.error('[Otomatik Günlük Yedek Hatası]:', err.message);
  }
}

function crc32(buf) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xEDB88320 : 0);
    }
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

/**
 * Saf Node.js zlib kullanarak ayrı ayrı dosyaları kapsayan standart bir ZIP arşivi üretir.
 */
function createZipArchive(files) {
  const localHeaders = [];
  const centralHeaders = [];
  let offset = 0;

  files.forEach(file => {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const contentBuf = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content, 'utf8');
    const compressedBuf = zlib.deflateRawSync(contentBuf);
    const crc = crc32(contentBuf);

    const lHeader = Buffer.alloc(30 + nameBuf.length);
    lHeader.writeUInt32LE(0x04034b50, 0);
    lHeader.writeUInt16LE(20, 4);
    lHeader.writeUInt16LE(0, 6);
    lHeader.writeUInt16LE(8, 8);
    lHeader.writeUInt16LE(0, 10);
    lHeader.writeUInt32LE(crc, 14);
    lHeader.writeUInt32LE(compressedBuf.length, 18);
    lHeader.writeUInt32LE(contentBuf.length, 22);
    lHeader.writeUInt16LE(nameBuf.length, 26);
    lHeader.writeUInt16LE(0, 28);
    nameBuf.copy(lHeader, 30);

    const cHeader = Buffer.alloc(46 + nameBuf.length);
    cHeader.writeUInt32LE(0x02014b50, 0);
    cHeader.writeUInt16LE(20, 4);
    cHeader.writeUInt16LE(20, 6);
    cHeader.writeUInt16LE(0, 8);
    cHeader.writeUInt16LE(8, 10);
    cHeader.writeUInt16LE(0, 12);
    cHeader.writeUInt32LE(crc, 16);
    cHeader.writeUInt32LE(compressedBuf.length, 20);
    cHeader.writeUInt32LE(contentBuf.length, 24);
    cHeader.writeUInt16LE(nameBuf.length, 28);
    cHeader.writeUInt16LE(0, 30);
    cHeader.writeUInt16LE(0, 32);
    cHeader.writeUInt16LE(0, 34);
    cHeader.writeUInt32LE(0, 36);
    cHeader.writeUInt32LE(offset, 42);
    nameBuf.copy(cHeader, 46);

    localHeaders.push(lHeader, compressedBuf);
    centralHeaders.push(cHeader);

    offset += lHeader.length + compressedBuf.length;
  });

  const centralStart = offset;
  const centralBuf = Buffer.concat(centralHeaders);

  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(files.length, 8);
  endRecord.writeUInt16LE(files.length, 10);
  endRecord.writeUInt32LE(centralBuf.length, 12);
  endRecord.writeUInt32LE(centralStart, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localHeaders, centralBuf, endRecord]);
}

/**
 * Saf Node.js zlib kullanarak ZIP arşivinden ayrı ayrı dosyaları çıkarır.
 */
function parseZipArchive(buf) {
  const files = {};
  let pos = 0;
  while (pos < buf.length - 30) {
    const sig = buf.readUInt32LE(pos);
    if (sig !== 0x04034b50) break;

    const compMethod = buf.readUInt16LE(pos + 8);
    const compSize = buf.readUInt32LE(pos + 18);
    const uncompSize = buf.readUInt32LE(pos + 22);
    const nameLen = buf.readUInt16LE(pos + 26);
    const extraLen = buf.readUInt16LE(pos + 28);

    const filename = buf.toString('utf8', pos + 30, pos + 30 + nameLen);
    const dataStart = pos + 30 + nameLen + extraLen;
    const compData = buf.subarray(dataStart, dataStart + compSize);

    let contentBuf;
    if (compMethod === 8) {
      contentBuf = zlib.inflateRawSync(compData);
    } else {
      contentBuf = compData;
    }

    files[filename] = contentBuf.toString('utf8');
    pos = dataStart + compSize;
  }
  return files;
}

/**
 * Sıkıştırılmış (.zip, .json.gz) veya düz JSON biçimindeki yedek arabelleğini okur ve ayrı ayrı dosyalarına ayrıştırır.
 */
function parseBackupBuffer(buffer, filename = '') {
  // ZIP formatı tespiti (PK\x03\x04 signature)
  if (filename.endsWith('.zip') || (buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04)) {
    const zipFiles = parseZipArchive(buffer);
    const res = {};
    if (zipFiles['db.json']) {
      try { res.db = JSON.parse(zipFiles['db.json']); } catch (e) {}
    }
    if (zipFiles['channels.ini']) res.channelsIni = zipFiles['channels.ini'];
    if (zipFiles['categories.ini']) res.categoriesIni = zipFiles['categories.ini'];
    
    const configKey = Object.keys(zipFiles).find(k => k.startsWith('config'));
    if (configKey) {
      res.configIni = zipFiles[configKey];
      res.configIniName = configKey;
    }
    return res;
  }
  
  // GZIP formatı tespiti (.json.gz)
  if (filename.endsWith('.gz') || (buffer[0] === 0x1f && buffer[1] === 0x8b)) {
    const decompressed = zlib.gunzipSync(buffer).toString('utf8');
    return JSON.parse(decompressed);
  }
  
  // Düz JSON formatı
  return JSON.parse(buffer.toString('utf8'));
}

/**
 * Oluşturulmuş olan tüm manuel ve otomatik sistem yedek paketlerini (backup/*.zip, .json.gz veya .json) listeler.
 * 
 * @name GET /api/settings/backups
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {object} res - Express yanıt nesnesi
 * @returns {void}
 */
// Türkçe Açıklama: Yedek dosya adını doğrular — yol ayracı, ":" ve ".." içeren adları reddeder
// (path traversal ile yedek dizini dışında keyfi dosya silme/okumaya karşı savunma).
function isSafeBackupFilename(filename) {
  if (typeof filename !== 'string') return false;
  if (filename.length === 0 || filename.length > 200) return false;
  if (filename.startsWith('.')) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(filename)) return false;
  if (filename.includes('..')) return false;
  const safeBackupsDir = path.resolve(dataRootDir, 'backup');
  return path.resolve(safeBackupsDir, filename).startsWith(safeBackupsDir + path.sep);
}

router.get('/backups', localhostOnly, (req, res) => {
  const backupsDir = path.join(dataRootDir, 'backup');
  try {
    if (!fs.existsSync(backupsDir)) {
      return res.json({ success: true, backups: [] });
    }
    
    // Temizlik ve rotasyonu çalıştır
    cleanupOldBackups(backupsDir, 10, 7);

    const files = fs.readdirSync(backupsDir);
    const backupFiles = files.filter(f => f.startsWith('manual_backup_') || f.startsWith('auto_backup_') || f.startsWith('daily_backup_'));

    const items = backupFiles.map(filename => {
      const fullPath = path.join(backupsDir, filename);
      const stats = fs.statSync(fullPath);
      const mtime = stats.mtime;
      const dateKey = mtime.toISOString().split('T')[0];
      return {
        filename,
        fullPath,
        sizeBytes: stats.size,
        size: stats.size < 1024 * 1024 
          ? (stats.size / 1024).toFixed(1) + ' KB' 
          : (stats.size / (1024 * 1024)).toFixed(2) + ' MB',
        mtime: mtime.getTime(),
        dateKey,
        createdAt: mtime.toISOString(),
        isAuto: filename.startsWith('auto_') || filename.startsWith('daily_')
      };
    }).sort((a, b) => a.mtime - b.mtime);

    // Günlük korumalı olanları tespit et
    const dailyProtectedMap = new Set();
    for (const item of items) {
      if (!dailyProtectedMap.has(item.dateKey)) {
        dailyProtectedMap.add(item.dateKey);
        item.isDailyProtected = true;
      } else {
        item.isDailyProtected = false;
      }
    }

    // Yeniden eskiye doğru sıralayıp yanıt dön
    const backups = items
      .sort((a, b) => b.mtime - a.mtime)
      .map(({ filename, size, createdAt, isDailyProtected, isAuto }) => ({
        filename,
        size,
        createdAt,
        isDailyProtected,
        isAuto
      }));
      
    res.json({ success: true, backups });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * db.json, channels.ini, categories.ini ve config ini dosyalarını ayrı ayrı dosyalar halinde ZIP arşiviyle sıkıştırarak backup/ klasörüne manuel kaydeder.
 * 
 * @name POST /api/settings/backup
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {object} res - Express yanıt nesnesi
 * @returns {void}
 */
router.post('/backup', localhostOnly, (req, res) => {
  try {
    const rootDir = path.resolve(process.cwd());
    const dbFilePath = path.join(dataRootDir, 'db.json');
    const channelsIniFilePath = path.join(dataRootDir, 'channels.ini');
    const catIniFilePath = path.join(dataRootDir, 'categories.ini');
    
    const configWinPath = path.join(dataRootDir, 'configwin.ini');
    const configUnixPath = path.join(dataRootDir, 'configunix.ini');
    const configPath = fs.existsSync(configWinPath) ? configWinPath : configUnixPath;
    
    const currentDb = readDb();
    const dbSanitized = JSON.parse(JSON.stringify(currentDb));
    if (dbSanitized.settings) {
      delete dbSanitized.settings.githubToken;
    }
    const dbJsonContent = JSON.stringify(dbSanitized, null, 2).replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '');

    const channelsIniContent = fs.existsSync(channelsIniFilePath) ? fs.readFileSync(channelsIniFilePath, 'utf8') : '';
    const categoriesIniContent = fs.existsSync(catIniFilePath) ? fs.readFileSync(catIniFilePath, 'utf8') : '';
    const configIniContent = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
    const configFileName = path.basename(configPath);
    
    // Ayrı ayrı bağımsız dosyaları kapsayan ZIP arşiv paketini oluştur
    const zipFiles = [
      { name: 'db.json', content: dbJsonContent },
      { name: 'channels.ini', content: channelsIniContent },
      { name: 'categories.ini', content: categoriesIniContent },
      { name: configFileName, content: configIniContent }
    ];

    const compressedBuffer = createZipArchive(zipFiles);
    
    const backupsDir = path.join(dataRootDir, 'backup');
    if (!fs.existsSync(backupsDir)) {
      fs.mkdirSync(backupsDir, { recursive: true });
    }
    
    const backupFilename = `manual_backup_${formatBackupDateStr()}.zip`;
    const backupFilePath = path.join(backupsDir, backupFilename);
    
    fs.writeFileSync(backupFilePath, compressedBuffer);
    
    // Rotasyonu çalıştır (Max 10 regular + 7 daily protected)
    cleanupOldBackups(backupsDir, 10, 7);

    const sizeFormatted = compressedBuffer.length < 1024 * 1024 
      ? (compressedBuffer.length / 1024).toFixed(1) + ' KB' 
      : (compressedBuffer.length / (1024 * 1024)).toFixed(2) + ' MB';
    
    addTerminalLog(`[Sistem] Ayrı dosyalı Manuel ZIP yedek oluşturuldu: ${backupFilename} (${sizeFormatted})`, 'success');
    res.json({ success: true, message: 'ZIP manuel yedek arşivi başarıyla oluşturuldu.', filename: backupFilename, size: sizeFormatted });
  } catch (err) {
    console.error('[Backup Error]:', err.message);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Belirtilen yedek paketini (JSON veya JSON.GZ) okuyarak sistem veritabanını, kanalları, kategorileri ve yapılandırmaları geri yükler.
 * 
 * @name POST /api/settings/restore
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {string} req.body.filename - Geri yüklenecek yedek dosyasının adı
 * @param {object} res - Express yanıt nesnesi
 * @returns {Promise<void>}
 */
router.post('/restore', localhostOnly, async (req, res) => {
  const { filename } = req.body;
  if (!filename) return res.status(400).json({ error: 'filename parametresi gereklidir.' });
  if (!isSafeBackupFilename(filename)) {
    return res.status(400).json({ error: 'Geçersiz yedek dosya adı.' });
  }
  
  const backupsDir = path.join(dataRootDir, 'backup');
  const backupFilePath = path.join(backupsDir, filename);
  
  if (!fs.existsSync(backupFilePath)) {
    return res.status(404).json({ error: 'Yedek dosyası bulunamadı.' });
  }
  
  try {
    const rawBuffer = fs.readFileSync(backupFilePath);
    const backupContent = parseBackupBuffer(rawBuffer, filename);
    const rootDir = path.resolve(process.cwd());
    
    if (backupContent.db) {
      await writeDb(backupContent.db);
      invalidateDbCache();
    }
    
    if (backupContent.channelsIni) {
      const channelsIniFilePath = path.join(dataRootDir, 'channels.ini');
      fs.writeFileSync(channelsIniFilePath, backupContent.channelsIni, 'utf8');
    }
    
    const catIniFilePath = path.join(dataRootDir, 'categories.ini');
    if (backupContent.categoriesIni) {
      fs.writeFileSync(catIniFilePath, backupContent.categoriesIni, 'utf8');
    } else if (backupContent.db && backupContent.db.categories) {
      saveCategoriesToIni(backupContent.db);
    }
    
    if (backupContent.configIni) {
      const configIniName = backupContent.configIniName || (os.platform() === 'win32' ? 'configwin.ini' : 'configunix.ini');
      const configPath = path.join(dataRootDir, configIniName);
      fs.writeFileSync(configPath, backupContent.configIni, 'utf8');
    }

    invalidateDbCache();
    const restoredDb = readDb();
    syncWithIni(restoredDb);
    await writeDb(restoredDb);
    syncDbWithDisk();
    
    addTerminalLog(`[Sistem] Yedek başarıyla geri yüklendi: ${filename}`, 'success');
    res.json({ success: true, message: 'Yedek başarıyla geri yüklendi. Sunucu verileri ve kategoriler güncellendi.' });
  } catch (err) {
    console.error('[Restore Error]:', err.message);
    res.status(500).json({ error: 'Yedek geri yüklenirken hata oluştu: ' + err.message });
  }
});

/**
 * Kullanıcının yüklediği ham yedek dosyasını (Base64 veya metin) geri yükler.
 * 
 * @name POST /api/settings/restore-upload
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {string} req.body.fileData - Base64 veya Metin formatında dosya içeriği
 * @param {string} req.body.filename - Orijinal dosya adı
 * @param {object} res - Express yanıt nesnesi
 * @returns {Promise<void>}
 */
router.post('/restore-upload', localhostOnly, async (req, res) => {
  const { fileData, filename } = req.body;
  if (!fileData) return res.status(400).json({ error: 'Yedek dosya verisi gereklidir.' });

  try {
    let buffer;
    if (fileData.startsWith('data:') && fileData.includes(';base64,')) {
      const base64Str = fileData.split(';base64,')[1];
      buffer = Buffer.from(base64Str, 'base64');
    } else {
      buffer = Buffer.from(fileData, 'utf8');
    }

    const backupContent = parseBackupBuffer(buffer, filename || 'uploaded_backup.json');
    const rootDir = path.resolve(process.cwd());

    if (backupContent.db) {
      await writeDb(backupContent.db);
      invalidateDbCache();
    }

    if (backupContent.channelsIni) {
      const channelsIniFilePath = path.join(dataRootDir, 'channels.ini');
      fs.writeFileSync(channelsIniFilePath, backupContent.channelsIni, 'utf8');
    }

    const catIniFilePath = path.join(dataRootDir, 'categories.ini');
    if (backupContent.categoriesIni) {
      fs.writeFileSync(catIniFilePath, backupContent.categoriesIni, 'utf8');
    } else if (backupContent.db && backupContent.db.categories) {
      saveCategoriesToIni(backupContent.db);
    }

    if (backupContent.configIni) {
      const configIniName = backupContent.configIniName || (os.platform() === 'win32' ? 'configwin.ini' : 'configunix.ini');
      const configPath = path.join(dataRootDir, configIniName);
      fs.writeFileSync(configPath, backupContent.configIni, 'utf8');
    }

    invalidateDbCache();
    const restoredDb = readDb();
    syncWithIni(restoredDb);
    await writeDb(restoredDb);
    syncDbWithDisk();

    addTerminalLog(`[Sistem] Karşıdan yüklenen yedek başarıyla sisteme aktarıldı.`, 'success');
    res.json({ success: true, message: 'Yüklenen yedek başarıyla sisteme aktarıldı ve geri yüklendi.' });
  } catch (err) {
    console.error('[Upload Restore Error]:', err.message);
    res.status(500).json({ error: 'Yüklenen yedek dosyası geçersiz veya bozuk: ' + err.message });
  }
});

/**
 * backup/ dizininden belirli bir yedek dosyasını siler.
 * 
 * @name DELETE /api/settings/backup/:filename
 * @function
 * @inner
 */
router.delete('/backup/:filename', localhostOnly, (req, res) => {
  const { filename } = req.params;
  if (!isSafeBackupFilename(filename)) {
    return res.status(400).json({ error: 'Geçersiz yedek dosya adı.' });
  }
  const backupsDir = path.join(dataRootDir, 'backup');
  const backupFilePath = path.join(backupsDir, filename);

  if (!fs.existsSync(backupFilePath)) {
    return res.status(404).json({ error: 'Yedek dosyası bulunamadı.' });
  }

  try {
    fs.unlinkSync(backupFilePath);
    addTerminalLog(`[Sistem] Manuel yedek silindi: ${filename}`, 'warning');
    res.json({ success: true, message: 'Yedek dosyası silindi.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * backup/ dizininden belirli bir yedek dosyasını indirmek üzere sunar.
 * 
 * @name GET /api/settings/backup/download/:filename
 * @function
 * @inner
 */
router.get('/backup/download/:filename', localhostOnly, (req, res) => {
  const { filename } = req.params;
  if (!isSafeBackupFilename(filename)) {
    return res.status(400).json({ error: 'Geçersiz yedek dosya adı.' });
  }
  const backupsDir = path.join(dataRootDir, 'backup');
  const backupFilePath = path.join(backupsDir, filename);

  if (!fs.existsSync(backupFilePath)) {
    return res.status(404).json({ error: 'Yedek dosyası bulunamadı.' });
  }

  res.download(backupFilePath, filename);
});

/**
 * Aktif geçici dosyalar (Temp) klasörünü işletim sistemi dosya gezgininde açar.
 * 
 * @name POST /api/settings/open-temp
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {object} res - Express yanıt nesnesi
 * @returns {void}
 */
router.post('/settings/open-temp', localhostOnly, (req, res) => {
  try {
    const tempDir = getLocalTempDir();
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }

    if (process.platform === 'win32') {
      const resolvedFolder = path.resolve(tempDir);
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
      open(tempDir);
    } else {
      exec(`xdg-open "${path.resolve(tempDir)}"`);
    }
    res.json({ success: true });
  } catch (err) {
    console.error('[Temp Open Error]:', err.message);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Sistem python'ının pip paket yöneticisini kullanarak yt-dlp paketini kurar veya günceller.
 * 
 * @name POST /api/settings/install-python-dep
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {object} res - Express yanıt nesnesi
 * @returns {void}
 */
router.post('/settings/install-python-dep', localhostOnly, (req, res) => {
  const db = readDb();
  const pythonCmd = db.settings?.pythonCmd || 'python';
  
  addTerminalLog(`[Sistem] Python bağımlılığı (yt-dlp) kurulumu başlatılıyor: "${pythonCmd} -m pip install -U yt-dlp"`, 'info');
  
  exec(`"${pythonCmd}" -m pip install -U yt-dlp`, (error, stdout, stderr) => {
    if (error) {
      console.error('[pip install error]:', error.message);
      addTerminalLog(`[Sistem] Bağımlılık kurulumu başarısız: ${error.message}`, 'error');
      return res.status(500).json({ success: false, error: error.message });
    }
    
    console.log('[pip install success]:', stdout);
    addTerminalLog(`[Sistem] Bağımlılık kurulumu/güncellemesi başarıyla tamamlandı.`, 'success');
    res.json({ success: true, output: stdout });
  });
});

/**
 * Disk senkronizasyonunu manuel olarak hemen tetikler.
 * 
 * @name POST /api/settings/sync-disk
 * @function
 * @inner
 */
router.post('/settings/sync-disk', localhostOnly, async (req, res) => {
  try {
    let mode = req.body?.mode || req.query?.mode;
    if (!mode) {
      // Geriye dönük uyumluluk: deep true ise 'smart' kabul et
      const deep = req.body?.deep === true || req.query?.deep === 'true';
      mode = deep ? 'smart' : 'fast';
    }
    const result = await syncDbWithDisk(true, mode);
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


/**
 * Tarayici eklentisi klasorunu isletim sistemi dosya yoneticisinde acar.
 * @name POST /api/tools/open-extension-folder
 */
router.post('/tools/open-extension-folder', localhostOnly, (req, res) => {
  try {
    const baseDir = path.resolve(dataRootDir);
    const possibleExtDir1 = path.join(baseDir, 'extension');
    const possibleExtDir2 = path.join(baseDir, 'main', 'extension');
    
    let extDir = possibleExtDir1;
    if (!fs.existsSync(possibleExtDir1) && fs.existsSync(possibleExtDir2)) {
      extDir = possibleExtDir2;
    } else if (!fs.existsSync(possibleExtDir1)) {
      fs.mkdirSync(possibleExtDir1, { recursive: true });
    }

    if (process.platform === 'win32') {
      // Windows Gezgini'ni bir ust dizinde acip extension klasorunu secili (highlight) goster
      const child = spawn('explorer.exe', [`/select,"${path.normalize(extDir)}"`], {
        windowsVerbatimArguments: true
      });
      child.on('error', () => {});
      child.unref();
    } else {
      open(path.dirname(extDir)).catch(() => {});
    }

    res.json({ success: true, path: extDir });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * CLI komutlarının ve haytool.cmd dosyasının bulunduğu ana dizini tespit eder.
 */
function getCliAppDir() {
  const candidates = [
    process.cwd(),
    dataRootDir,
    path.join(dataRootDir, 'main'),
    path.resolve(process.cwd(), 'main'),
    __dirname,
    path.resolve(__dirname, '..', '..')
  ];
  for (const dir of candidates) {
    if (dir && fs.existsSync(path.join(dir, 'haytool.cmd'))) {
      return path.normalize(dir);
    }
  }
  for (const dir of candidates) {
    if (dir && fs.existsSync(path.join(dir, 'Multimedia HaYTooL.exe'))) {
      return path.normalize(dir);
    }
  }
  return path.normalize(process.cwd());
}

let _cliPathStatusCache = null;
let _cliPathStatusInFlight = null;

/**
 * Windows Kullanıcı PATH durumunu sorgular.
 * @name GET /api/settings/cli-path-status
 */
router.get('/settings/cli-path-status', localhostOnly, async (req, res) => {
  if (process.platform !== 'win32') {
    return res.json({ success: true, supported: false, inPath: false, appDir: '' });
  }

  const appDir = getCliAppDir();
  if (_cliPathStatusCache && _cliPathStatusCache.appDir === appDir && req.query.force !== '1') {
    return res.json(_cliPathStatusCache);
  }

  if (!_cliPathStatusInFlight) {
    _cliPathStatusInFlight = new Promise((resolve, reject) => {
      execFile('powershell.exe', ['-NoProfile', '-Command', "[System.Environment]::GetEnvironmentVariable('Path', 'User')"], { windowsHide: true }, (err, stdout) => {
        if (err) return reject(err);
        const currentPath = (stdout || '').trim();
        const parts = currentPath.split(';').map(p => path.normalize(p.trim().replace(/^"|"$/g, '')).toLowerCase()).filter(Boolean);
        const target = path.normalize(appDir).toLowerCase();
        const inPath = parts.includes(target);
        const payload = {
          success: true,
          supported: true,
          inPath,
          appDir,
          registryKey: 'HKCU\\Environment\\Path'
        };
        _cliPathStatusCache = payload;
        resolve(payload);
      });
    }).finally(() => {
      _cliPathStatusInFlight = null;
    });
  }

  try {
    const result = await _cliPathStatusInFlight;
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Windows Kullanıcı PATH değişkenine ekler veya çıkarır.
 * @name POST /api/settings/cli-path-toggle
 */
router.post('/settings/cli-path-toggle', localhostOnly, (req, res) => {
  if (process.platform !== 'win32') {
    return res.status(400).json({ success: false, error: 'Bu özellik yalnızca Windows işletim sisteminde desteklenmektedir.' });
  }

  const action = req.body && req.body.action;
  if (!['enable', 'disable'].includes(action)) {
    return res.status(400).json({ success: false, error: 'Geçersiz eylem: enable veya disable olmalı.' });
  }

  const appDir = getCliAppDir();
  const targetNorm = path.normalize(appDir).toLowerCase();

  execFile('powershell.exe', ['-NoProfile', '-Command', "[System.Environment]::GetEnvironmentVariable('Path', 'User')"], { windowsHide: true }, (err, stdout) => {
    if (err) {
      return res.status(500).json({ success: false, error: 'PATH okunamadı: ' + err.message });
    }

    const currentPath = (stdout || '').trim();
    const rawParts = currentPath.split(';').map(p => p.trim()).filter(Boolean);
    const exists = rawParts.some(p => path.normalize(p.replace(/^"|"$/g, '')).toLowerCase() === targetNorm);

    let newParts = [...rawParts];

    if (action === 'enable') {
      if (!exists) {
        newParts.push(appDir);
      }
    } else if (action === 'disable') {
      newParts = newParts.filter(p => path.normalize(p.replace(/^"|"$/g, '')).toLowerCase() !== targetNorm);
    }

    const newPathVal = newParts.join(';');
    const b64 = Buffer.from(newPathVal, 'utf8').toString('base64');
    const psScript = `[System.Environment]::SetEnvironmentVariable('Path', [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')), 'User')`;

    execFile('powershell.exe', ['-NoProfile', '-Command', psScript], { windowsHide: true }, (setErr) => {
      if (setErr) {
        return res.status(500).json({ success: false, error: 'PATH güncellenemedi: ' + setErr.message });
      }

      _cliPathStatusCache = {
        success: true,
        supported: true,
        inPath: action === 'enable',
        appDir,
        registryKey: 'HKCU\\Environment\\Path'
      };

      res.json({
        success: true,
        action,
        inPath: action === 'enable',
        appDir
      });
    });
  });
});
