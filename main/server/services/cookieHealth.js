// Türkçe Açıklama: YouTube oturum çerezlerinin geçerliliğini periyodik olarak kontrol eden,
// geçersizse otomatik sessiz yenileme tetikleyen ve kullanıcıya net bildirim gösteren modül.
// Description: Periodically validates YouTube session cookies, triggers silent refresh when
// invalid, and notifies the user with a clear message when automatic renewal fails.
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { fileURLToPath } from 'url';
import { addTerminalLog, broadcast } from './sse.js';
import { readDb } from '../database.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..', '..');

// YouTube izleme geçmişi sayfası kontrolü:
// Oturum açıkken HTML içinde "LOGGED_IN":true veya "SESSION_INDEX" bulunur.
// Anonim modda ise "LOGGED_IN":false döner veya giriş sayfasına yönlendirir.
const CHECK_INTERVAL_MS = 30 * 60 * 1000; // 30 dakika
const FIRST_CHECK_DELAY_MS = 15 * 1000;   // Sunucu açılışında ilk gerçek oturum doğrulaması için 15 sn bekle
const AUTO_LOGIN_WINDOW_COOLDOWN_MS = 10 * 60 * 1000; // Otomatik oturum penceresi tekrar açma bekleme süresi (10 dk)

let cookieHealthTimer = null;
let lastCookieHealth = null; // { healthy: boolean, checkedAt: number } | null
let lastAutoLoginWindowAt = 0;

/**
 * Türkçe Açıklama: Diskte daha önce oluşturulmuş bir cookies.txt dosyası olup olmadığını döner.
 * Kullanıcı kasıtlı olarak "Oturumu Kapat" dediğinde dosyalar silindiği için false döner ve otomatik pencere açılmaz.
 * @returns {boolean}
 */
export function hasCookieFileOnDisk() {
  const rootCookiesTxt = path.resolve(rootDir, 'cookies.txt');
  const binCookiesTxt = path.resolve(rootDir, 'bin', 'cookies.txt');
  return fs.existsSync(rootCookiesTxt) || fs.existsSync(binCookiesTxt);
}

/**
 * Türkçe Açıklama: Oturum kırmızıya düştüğünde masaüstü uygulamasındaki izole YouTube oturum penceresini
 * odak çalmadan (ShowActivated=false) otomatik açar; Google oturumu geçerliyse çerezleri yenileyip kendiliğinden kapanır.
 * @param {string} [reason='']
 * @returns {boolean} Pencere tetiklendiyse true
 */
export function triggerAutoYouTubeLoginWindow(reason = '') {
  if (process.platform !== 'win32') return false;
  if (!hasCookieFileOnDisk()) return false;

  try {
    const db = readDb();
    if (db?.settings?.autoCookieRefresh === false) {
      return false;
    }
  } catch (e) {}

  const now = Date.now();
  if (now - lastAutoLoginWindowAt < AUTO_LOGIN_WINDOW_COOLDOWN_MS) {
    return false;
  }

  const candidateExes = [
    path.resolve(rootDir, 'Multimedia HaYTooL.exe'),
    path.resolve(process.cwd(), 'Multimedia HaYTooL.exe')
  ];
  const targetExe = candidateExes.find(p => fs.existsSync(p));
  if (!targetExe) return false;

  lastAutoLoginWindowAt = now;
  const reasonSuffix = reason ? ` (${reason})` : '';
  addTerminalLog(`[Çerez Sağlık] YouTube oturumu düştü${reasonSuffix}; oturum yenileme penceresi otomatik açılıyor...`, 'warning');
  broadcast('status_log', {
    message: 'YouTube oturumu düştü — oturum yenileme penceresi otomatik açılıyor...',
    type: 'info'
  });

  try {
    execFile(targetExe, ['AUTO_YOUTUBE_LOGIN'], { windowsHide: false }, () => {});
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Türkçe Açıklama: Son periyodik çerez sağlık sonucunu döner (henüz kontrol yapılmadıysa null).
 * @returns {{healthy: boolean, checkedAt: number}|null}
 */
export function getLastCookieHealth() {
  return lastCookieHealth;
}

/**
 * Türkçe Açıklama: Sağlık sonucunu saklar, arayüzdeki topbar çerez rozetini SSE ile günceller;
 * oturum düşmüşse ve autoOpen istenmişse otomatik oturum yenileme penceresini tetikler.
 * @param {boolean} healthy
 * @param {{autoOpen?: boolean, reason?: string}} [options={}]
 */
export function publishCookieHealth(healthy, options = {}) {
  if (healthy) {
    lastAutoLoginWindowAt = 0;
  }
  lastCookieHealth = { healthy, checkedAt: Date.now() };
  try { broadcast('cookie_status', lastCookieHealth); } catch (e) {}

  if (!healthy && options && options.autoOpen) {
    triggerAutoYouTubeLoginWindow(options.reason || '');
  }
}

/**
 * Türkçe Açıklama: Kök ve bin/ çerez dosyalarını birleştirip tek Cookie header'ı üretir.
 * 
 * @returns {string} Cookie header değeri (çerez yoksa boş string)
 */
export function buildCookieHeader() {
  const rootCookiesTxt = path.resolve(rootDir, 'cookies.txt');
  const binCookiesTxt = path.resolve(rootDir, 'bin', 'cookies.txt');
  const cookiesObj = {};
  for (const cookieFile of [rootCookiesTxt, binCookiesTxt]) {
    if (!fs.existsSync(cookieFile)) continue;
    const content = fs.readFileSync(cookieFile, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      const cleanLine = trimmed.startsWith('#HttpOnly_') ? trimmed.slice(10) : trimmed;
      if (!cleanLine || cleanLine.startsWith('#')) continue;
      const parts = cleanLine.split('\t');
      if (parts.length >= 7) {
        cookiesObj[parts[5]] = parts[6];
      }
    }
  }
  return Object.entries(cookiesObj).map(([k, v]) => `${k}=${v}`).join('; ');
}

/**
 * Türkçe Açıklama: Mevcut çerezlerle YouTube izleme geçmişi sayfasını çekip oturumun durumunu
 * ağ hatalarından (network_error) ayırt ederek doğrular.
 *
 * @returns {Promise<'healthy'|'logged_out'|'no_cookies'|'network_error'>}
 */
export async function checkYouTubeSessionHealth() {
  const cookieHeader = buildCookieHeader();
  if (!cookieHeader) return 'no_cookies';
  try {
    const res = await fetch('https://www.youtube.com/feed/history', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Cookie': cookieHeader,
        'Accept-Language': 'tr-TR,tr;q=0.9,en;q=0.8'
      },
      redirect: 'follow'
    });
    if (res.status >= 500 || res.status === 429) return 'network_error';
    if (res.status !== 200) return 'logged_out';
    const html = await res.text();

    // 1. Kesin kontrol: ytcfg içinde "LOGGED_IN":true bulunması
    if (/"LOGGED_IN"\s*:\s*true/.test(html)) {
      return 'healthy';
    }

    // 2. Yedek kontrol: Eğer "LOGGED_IN":false ise oturum kesinlikle kapalıdır
    if (/"LOGGED_IN"\s*:\s*false/.test(html)) {
      return 'logged_out';
    }

    // 3. Ek göstergeler: SESSION_INDEX veya zengin içerik
    if (html.includes('"SESSION_INDEX"') || (html.length >= 800000 && html.includes('ytInitialData'))) {
      return 'healthy';
    }

    return 'logged_out';
  } catch (e) {
    return 'network_error';
  }
}

/**
 * Türkçe Açıklama: Mevcut çerezlerle YouTube oturumunun geçerli olup olmadığını boolean olarak döner.
 * Ağ kesintisinde mevcut son bilinen sağlık durumunu korur.
 * 
 * @returns {Promise<boolean>} Oturum geçerliyse true
 */
export async function isYouTubeSessionHealthy() {
  const state = await checkYouTubeSessionHealth();
  if (state === 'healthy') return true;
  if (state === 'network_error') {
    return lastCookieHealth ? Boolean(lastCookieHealth.healthy) : true;
  }
  return false;
}

/**
 * Türkçe Açıklama: Çerez sağlık kontrolünü çalıştırır; oturum gerçekten düşmüşse üst bar rozetini anında kırmızıya
 * çevirir ve izole YouTube oturum penceresini otomatik açarak çerezlerin yenilenmesini sağlar.
 */
export async function runCookieHealthCheck() {
  const state = await checkYouTubeSessionHealth();

  if (state === 'network_error') {
    return lastCookieHealth ? Boolean(lastCookieHealth.healthy) : true;
  }

  if (state === 'no_cookies') {
    publishCookieHealth(false, { autoOpen: hasCookieFileOnDisk(), reason: 'eksik oturum çerezi' });
    return false;
  }

  if (state === 'healthy') {
    publishCookieHealth(true);
    return true;
  }

  publishCookieHealth(false, { autoOpen: true, reason: 'periyodik sağlık denetimi' });
  return false;
}

/**
 * Türkçe Açıklama: Sunucu başlangıcında ve ayar değişikliklerinde çerez sağlık kontrolünü yapılandırır.
 * autoCookieRefresh kapalıysa zamanlayıcıyı durdurur; açıksa belirlenen dakika aralığında çalıştırır.
 * 
 * @param {object} [customSettings=null] - İsteğe bağlı güncel ayarlar nesnesi
 */
export function restartCookieHealthCheck(customSettings = null) {
  if (cookieHealthTimer) {
    clearInterval(cookieHealthTimer);
    cookieHealthTimer = null;
  }

  let autoRefresh = true;
  let intervalMins = 30;

  try {
    const db = readDb();
    const settings = customSettings || db.settings || {};
    autoRefresh = settings.autoCookieRefresh !== false;
    intervalMins = parseInt(settings.cookieRefreshInterval, 10) || 30;
  } catch (e) {
    if (customSettings) {
      autoRefresh = customSettings.autoCookieRefresh !== false;
      intervalMins = parseInt(customSettings.cookieRefreshInterval, 10) || 30;
    }
  }

  if (!autoRefresh) {
    console.log('[Çerez Sağlık] Otomatik YouTube çerez yenileme devre dışı bırakıldı (Kapalı).');
    return;
  }

  const intervalMs = Math.max(5, intervalMins) * 60 * 1000;
  console.log(`[Çerez Sağlık] Otomatik çerez denetleme ve yenileme devrede. Aralık: ${intervalMins} dakika.`);
  cookieHealthTimer = setInterval(() => { runCookieHealthCheck().catch(() => {}); }, intervalMs);
}

/**
 * Türkçe Açıklama: Sunucu başlangıcında gecikmeli ilk kontrolü yapar ve periyodik zamanlayıcıyı başlatır.
 */
export function startCookieHealthCheck() {
  let autoRefresh = true;
  let intervalMins = 30;

  try {
    const db = readDb();
    autoRefresh = db.settings?.autoCookieRefresh !== false;
    intervalMins = parseInt(db.settings?.cookieRefreshInterval, 10) || 30;
  } catch (e) {}

  if (!autoRefresh) {
    console.log('[Çerez Sağlık] Otomatik YouTube çerez yenileme açılışta kapalı.');
    return;
  }

  setTimeout(() => { runCookieHealthCheck().catch(() => {}); }, FIRST_CHECK_DELAY_MS);
  restartCookieHealthCheck({ autoCookieRefresh: autoRefresh, cookieRefreshInterval: intervalMins });
}

