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
let _startupCookieCheckPromise = null;
let _queueHooks = {
  pauseForCookieRecovery: null,
  resumeFromCookieRecovery: null
};

/**
 * Türkçe Açıklama: İndirme kuyruğu duraklatma/devam kancalarını kaydeder (döngüsel import önler).
 * @param {{ pauseForCookieRecovery?: Function, resumeFromCookieRecovery?: Function }} hooks
 */
export function registerCookieQueueHooks(hooks = {}) {
  _queueHooks = { ..._queueHooks, ...hooks };
}

/**
 * Türkçe Açıklama: Tepsideki mevcut Oyun Modu (Birleştirmeyi Ertele / deferMerge) açık mı?
 * @returns {boolean}
 */
export function isGameModeActive() {
  try {
    const db = readDb();
    return Boolean(db?.settings?.deferMerge);
  } catch (e) {
    return false;
  }
}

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
 * tamamen görünmez (ekran dışı, görev çubuğunda görünmez, odak çalmaz) olarak açar.
 * Oyun Modu açıkken yenileme yapmaz; indirmeleri 360p koruması için duraklatır.
 * @param {string} [reason='']
 * @param {{ bypassCooldown?: boolean }} [opts={}]
 * @returns {boolean} Görünmez pencere tetiklendiyse true
 */
export function triggerAutoYouTubeLoginWindow(reason = '', opts = {}) {
  if (process.platform !== 'win32') return false;
  if (!hasCookieFileOnDisk()) return false;

  try {
    const db = readDb();
    if (db?.settings?.autoCookieRefresh === false) {
      return false;
    }
  } catch (e) {}

  const reasonSuffix = reason ? ` (${reason})` : '';

  // Oyun Modu açıkken hiçbir arka plan tarayıcı/pencere açılmaz; indirmeler 360p koruması için duraklatılır
  if (isGameModeActive()) {
    try { _queueHooks.pauseForCookieRecovery?.('game_mode'); } catch (_) {}
    addTerminalLog(`[Çerez Sağlık] Oyun Modu açıkken YouTube oturumu düştü${reasonSuffix}; yenileme ertelendi ve indirmeler 360p koruması için duraklatıldı. Oyun Modu kapanınca veya oturum yenilenince devam edecek.`, 'warning');
    broadcast('status_log', {
      message: 'Oyun Modu açıkken YouTube oturumu düştü — indirmeler duraklatıldı. Oyun bitince veya oturumu yenileyince devam edecek.',
      type: 'warning'
    });
    return false;
  }

  const now = Date.now();
  if (!opts.bypassCooldown && (now - lastAutoLoginWindowAt < AUTO_LOGIN_WINDOW_COOLDOWN_MS)) {
    return false;
  }

  const candidateExes = [
    path.resolve(rootDir, 'Multimedia HaYTooL.exe'),
    path.resolve(process.cwd(), 'Multimedia HaYTooL.exe')
  ];
  const targetExe = candidateExes.find(p => fs.existsSync(p));
  if (!targetExe) return false;

  lastAutoLoginWindowAt = now;
  try { _queueHooks.pauseForCookieRecovery?.('cookie_refresh'); } catch (_) {}
  addTerminalLog(`[Çerez Sağlık] YouTube oturumu düştü${reasonSuffix}; görünmez arka plan çerez yenileme başlatılıyor (ekrana pencere çıkmaz)...`, 'warning');
  broadcast('status_log', {
    message: 'YouTube oturumu düştü — arka planda görünmez çerez yenileme başlatıldı...',
    type: 'info'
  });

  try {
    execFile(targetExe, ['AUTO_YOUTUBE_LOGIN'], { windowsHide: true }, () => {});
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
 * oturum düzeldiyse çerez nedeniyle duraklatılan kuyruğu devam ettirir,
 * oturum düşmüşse ve autoOpen istenmişse görünmez oturum yenilemeyi tetikler.
 * @param {boolean} healthy
 * @param {{autoOpen?: boolean, bypassCooldown?: boolean, pauseDownloads?: boolean, reason?: string}} [options={}]
 */
export function publishCookieHealth(healthy, options = {}) {
  if (healthy) {
    lastAutoLoginWindowAt = 0;
  }
  lastCookieHealth = { healthy, checkedAt: Date.now() };
  try { broadcast('cookie_status', lastCookieHealth); } catch (e) {}

  if (healthy) {
    try { _queueHooks.resumeFromCookieRecovery?.(); } catch (_) {}
    return;
  }

  if (options.pauseDownloads !== false && hasCookieFileOnDisk()) {
    try {
      _queueHooks.pauseForCookieRecovery?.(isGameModeActive() ? 'game_mode' : 'cookie_dropped');
    } catch (_) {}
  }

  if (options && options.autoOpen) {
    triggerAutoYouTubeLoginWindow(options.reason || '', { bypassCooldown: !!options.bypassCooldown });
  }
}

/**
 * Türkçe Açıklama: Oyun Modu kapatıldığında çağrılır; oturum kırmızıdaysa görünmez yenilemeyi başlatır.
 */
export function handleGameModeDisabled() {
  if (!hasCookieFileOnDisk()) return;
  if (lastCookieHealth && lastCookieHealth.healthy === false) {
    lastAutoLoginWindowAt = 0;
    addTerminalLog('[Çerez Sağlık] Oyun Modu kapatıldı; bekleyen YouTube oturum yenilemesi başlatılıyor...', 'info');
    runCookieHealthCheck().catch(() => {});
  }
}

/**
 * Türkçe Açıklama: Kullanıcı/geliştirici testi için çerezi düşmüş varsayarak görünmez yenileme akışını anında sınar.
 */
export function simulateCookieDropForTest() {
  if (!hasCookieFileOnDisk()) {
    return { ok: false, message: '[Çerez Test] Diskte cookies.txt yok; önce saat yanındaki simgeden YouTube oturumu açın.' };
  }
  lastAutoLoginWindowAt = 0;
  const gameMode = isGameModeActive();
  addTerminalLog('[Çerez Test] Simülasyon başlatıldı: YouTube oturumu düşmüş varsayılıyor...', 'warning');
  publishCookieHealth(false, { autoOpen: true, bypassCooldown: true, reason: 'cookietest simülasyonu' });
  if (gameMode) {
    return {
      ok: true,
      gameMode: true,
      message: '[Çerez Test] Oyun Modu AÇIK olduğu için yenileme penceresi açılmadı ve indirmeler 360p korumasıyla duraklatıldı. Oyun Modunu kapatınca otomatik yenilenip devam edecek.'
    };
  }
  return {
    ok: true,
    gameMode: false,
    message: '[Çerez Test] Görünmez oturum yenileme tetiklendi (ekrana pencere çıkmaz). 5-15 sn içinde wv2_debug.log ve üst bar rozetinde sonucu görebilirsiniz.'
  };
}

/**
 * Türkçe Açıklama: Sunucu açılışında bekleyen indirmeler başlamadan önce çerez sağlığını doğrular;
 * çerez düşmüşse görünmez yenilemenin bitmesini (en fazla timeoutMs) bekler ki videolar 360p inmesin.
 * @param {number} [timeoutMs=12000]
 * @returns {Promise<'healthy'|'recovered'|'paused_game_mode'|'paused_needs_login'|'no_cookies'|'network_error'>}
 */
export async function waitForStartupCookieCheck(timeoutMs = 12000) {
  if (!hasCookieFileOnDisk()) return 'no_cookies';
  if (_startupCookieCheckPromise) return _startupCookieCheckPromise;

  _startupCookieCheckPromise = (async () => {
    try {
      const state = await checkYouTubeSessionHealth();
      if (state === 'healthy') {
        publishCookieHealth(true);
        return 'healthy';
      }
      if (state === 'network_error' || state === 'no_cookies') {
        return state;
      }

      // Oturum gerçekten düşmüş: 360p koruması için kuyruğu duraklat ve (Oyun Modu kapalıysa) görünmez yenilemeyi bekle
      publishCookieHealth(false, { autoOpen: true, reason: 'açılış 360p koruması' });
      if (isGameModeActive()) {
        return 'paused_game_mode';
      }

      const deadline = Date.now() + Math.max(3000, timeoutMs);
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 500));
        if (lastCookieHealth && lastCookieHealth.healthy === true) {
          addTerminalLog('[Çerez Sağlık] Açılışta görünmez oturum yenileme tamamlandı; kuyruk yüksek kalitede başlatılıyor.', 'success');
          return 'recovered';
        }
      }

      addTerminalLog('[Çerez Sağlık] Açılışta oturum doğrulanamadı; videoların 360p inmemesi için kuyruk bekletiliyor. Tepsi simgesinden oturum açtığınızda otomatik devam edecek.', 'warning');
      return 'paused_needs_login';
    } catch (e) {
      return 'network_error';
    } finally {
      _startupCookieCheckPromise = null;
    }
  })();

  return _startupCookieCheckPromise;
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

