/**
 * HaYTooL YT Downloader - Active DNS Lookup Module
 * public/modules/dnsLookup.js
 */

import { showToast } from '../components/toast.js';

let _lastDnsInfo = null;
let _lastPingResults = new Map();
let _isPinging = false;

const DNS_PROVIDERS = [
  { id: 'adguard-default', name: 'AdGuard DNS — Varsayılan', ipv4: ['94.140.14.14', '94.140.15.15'], ipv6: ['2a10:50c0::ad1:ff', '2a10:50c0::ad2:ff'] },
  { id: 'adguard-family', name: 'AdGuard DNS — Aile koruması', ipv4: ['94.140.14.15', '94.140.15.16'], ipv6: ['2a10:50c0::bad1:ff', '2a10:50c0::bad2:ff'] },
  { id: 'adguard-unfiltered', name: 'AdGuard DNS — Filtresiz', ipv4: ['94.140.14.140', '94.140.14.141'], ipv6: ['2a10:50c0::1:ff', '2a10:50c0::2:ff'] },
  { id: 'cleanbrowsing-adult', name: 'CleanBrowsing — Yetişkin Filtresi', ipv4: ['185.228.168.10', '185.228.169.11'], ipv6: ['2a0d:2a00:1::1', '2a0d:2a00:2::1'] },
  { id: 'cleanbrowsing-family', name: 'CleanBrowsing — Aile Filtresi', ipv4: ['185.228.168.168', '185.228.169.168'], ipv6: ['2a0d:2a00:1::', '2a0d:2a00:2::'] },
  { id: 'cleanbrowsing-security', name: 'CleanBrowsing — Güvenlik Filtresi', ipv4: ['185.228.168.9', '185.228.169.9'], ipv6: ['2a0d:2a00:1::2', '2a0d:2a00:2::2'] },
  { id: 'cloudflare-adult', name: 'Cloudflare — Yetişkin içerik filtreleme', ipv4: ['1.1.1.3', '1.0.0.3'], ipv6: ['2606:4700:4700::1113', '2606:4700:4700::1003'] },
  { id: 'cloudflare-malware', name: 'Cloudflare — Otomatik kötü amaçlı yazılım koruması', ipv4: ['1.1.1.2', '1.0.0.2'], ipv6: ['2606:4700:4700::1112', '2606:4700:4700::1002'] },
  { id: 'cloudflare-fast', name: 'Cloudflare — Filtresiz, Hızlı ve Gizli', ipv4: ['1.1.1.1', '1.0.0.1'], ipv6: ['2606:4700:4700::1111', '2606:4700:4700::1001'] },
  { id: 'controld-ads', name: 'Kontrol D — Reklamlar ve İzleme', ipv4: ['76.76.2.2', '76.76.10.2'], ipv6: ['2606:1a40::2', '2606:1a40:1::2'] },
  { id: 'controld-family', name: 'Kontrol D — Aile Dostu', ipv4: ['76.76.2.4', '76.76.10.4'], ipv6: ['2606:1a40::4', '2606:1a40:1::4'] },
  { id: 'controld-malware', name: 'Kontrol D — Kötü Amaçlı Yazılım', ipv4: ['76.76.2.3', '76.76.10.3'], ipv6: ['2606:1a40::3', '2606:1a40:1::3'] },
  { id: 'controld-uncensored', name: 'Kontrol D — Sansürsüz', ipv4: ['76.76.2.5', '76.76.10.5'], ipv6: ['2606:1a40::5', '2606:1a40:1::5'] },
  { id: 'controld-unfiltered', name: 'Kontrol D — Filtresiz', ipv4: ['76.76.2.0', '76.76.10.0'], ipv6: ['2606:1a40::0', '2606:1a40:1::0'] },
  { id: 'neustar-family', name: 'Neustar UltraDNS Public — Güvenli Aile', ipv4: ['156.154.70.3', '156.154.71.3'], ipv6: [] },
  { id: 'neustar-threat', name: 'Neustar UltraDNS Public — Tehdit Koruması', ipv4: ['156.154.70.2', '156.154.71.2'], ipv6: [] },
  { id: 'neustar-unfiltered', name: 'Neustar UltraDNS Public — Filtresiz', ipv4: ['64.6.64.6', '64.6.65.6'], ipv6: [] },
  { id: 'opendns-family', name: 'OpenDNS — FamilyShield', ipv4: ['208.67.222.123', '208.67.220.123'], ipv6: [] },
  { id: 'quad9-security', name: 'Quad9 — Güvenlik Koruması', ipv4: ['9.9.9.9', '149.112.112.112'], ipv6: [] },
  { id: 'yandex-standard', name: 'Yandex.DNS — Standart', ipv4: ['77.88.8.8', '77.88.8.1'], ipv6: ['2a02:6b8::feed:0ff', '2a02:6b8:0:1::feed:0ff'] },
  { id: 'yandex-family', name: 'Yandex.DNS — Aile', ipv4: ['77.88.8.7', '77.88.8.3'], ipv6: ['2a02:6b8::feed:a11', '2a02:6b8:0:1::feed:a11'] },
  { id: 'yandex-safe', name: 'Yandex.DNS — Güvenli', ipv4: ['77.88.8.88', '77.88.8.2'], ipv6: ['2a02:6b8::feed:bad'] }
];

function getActiveDict() {
  const lang = window.localDb?.settings?.lang || window.currentLang || 'tr';
  return (window.translations && (window.translations[lang] || window.translations.tr)) || {};
}

function escapeHtmlSafe(str) {
  return String(str || '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function isProviderActive(entry) {
  if (!_lastDnsInfo) return false;
  const localSet = new Set((_lastDnsInfo.localServers || []).map(s => String(s || '').trim().toLowerCase()));
  const resolverIp = String(_lastDnsInfo.resolverIp || '').trim().toLowerCase();
  const allIps = [...entry.ipv4, ...entry.ipv6].map(x => x.toLowerCase());
  if (allIps.some(ip => localSet.has(ip) || (resolverIp && ip === resolverIp))) return true;
  return false;
}

function buildCurrentActiveCustomEntry() {
  if (!_lastDnsInfo) return null;
  const matched = DNS_PROVIDERS.some(p => isProviderActive(p));
  if (matched) return null;
  const ipv4Re = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
  const rawLocal = (_lastDnsInfo.localServers || []).map(s => String(s || '').trim()).filter(Boolean);
  const resolverIp = String(_lastDnsInfo.resolverIp || '').trim();
  const ips = [...new Set([...(ipv4Re.test(resolverIp) ? [resolverIp] : []), ...rawLocal.filter(ip => ipv4Re.test(ip))])];
  if (ips.length === 0) return null;
  return {
    id: 'current-active-custom',
    name: `${_lastDnsInfo.provider || 'Mevcut DNS'}`,
    ipv4: ips,
    ipv6: [],
    isCustomActive: true
  };
}

function renderDnsPingList() {
  const listEl = document.getElementById('dns-ping-list');
  const titleEl = document.getElementById('dns-ping-title');
  const subEl = document.getElementById('dns-ping-subtitle');
  const retryTextEl = document.getElementById('dns-ping-retry-text');
  const bestEl = document.getElementById('dns-ping-best');
  if (!listEl) return;

  const t = getActiveDict();
  if (titleEl) titleEl.textContent = t.dns_ping_title || 'DNS Hız Testi (Ping)';
  if (subEl) subEl.textContent = t.dns_ping_subtitle || `${DNS_PROVIDERS.length} DNS sunucusu • Aktif olan en üstte, kalanlar hıza göre sıralı`;
  if (retryTextEl) retryTextEl.textContent = _isPinging ? (t.dns_ping_running || 'Ölçülüyor...') : (t.dns_ping_retry || 'Tekrar Ping At');

  const customActive = buildCurrentActiveCustomEntry();
  const sourceList = customActive ? [customActive, ...DNS_PROVIDERS] : DNS_PROVIDERS;
  const items = sourceList.map(entry => {
    const ping = _lastPingResults.get(entry.ipv4[0]);
    const ms = ping && ping.status === 'ok' && typeof ping.ms === 'number' ? ping.ms : null;
    const status = _isPinging && !ping ? 'pending' : (ping ? ping.status : 'pending');
    return { ...entry, ms, status, isActive: entry.isCustomActive ? true : isProviderActive(entry) };
  });

  // Aktif DNS her zaman en üstte; kalanlar en düşük ms'den en yükseğe (zaman aşımı en altta)
  items.sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    if (a.ms !== null && b.ms !== null) return a.ms - b.ms;
    if (a.ms !== null) return -1;
    if (b.ms !== null) return 1;
    return a.name.localeCompare(b.name, 'tr');
  });

  const validMs = items.map(i => i.ms).filter(v => v !== null);
  const minMs = validMs.length > 0 ? Math.min(...validMs) : null;
  const maxMs = validMs.length > 0 ? Math.max(...validMs) : null;

  if (bestEl) {
    if (minMs !== null) {
      bestEl.textContent = `${t.dns_ping_fastest || 'En Hızlı'}: ${minMs} ms`;
      bestEl.classList.remove('hidden');
    } else {
      bestEl.classList.add('hidden');
    }
  }

  let rankCounter = 0;
  listEl.innerHTML = items.map(item => {
    rankCounter++;
    let badgeClass = 'is-pending';
    let badgeText = t.dns_ping_pending || 'Ölçülüyor';
    let barColor = '#64748b';
    let barPct = 0;

    if (item.ms !== null) {
      badgeText = `${item.ms} ms`;
      if (item.ms < 30) {
        badgeClass = 'is-fast';
        barColor = '#10b981';
      } else if (item.ms <= 80) {
        badgeClass = 'is-mid';
        barColor = '#f59e0b';
      } else {
        badgeClass = 'is-slow';
        barColor = '#f43f5e';
      }
      const denom = (maxMs && maxMs > minMs) ? maxMs : 120;
      barPct = Math.max(12, Math.min(100, Math.round((1 - (item.ms - (minMs || 0)) / Math.max(1, denom)) * 100)));
    } else if (item.status === 'timeout') {
      badgeClass = 'is-timeout';
      badgeText = t.dns_ping_timeout || 'Zaman Aşımı';
    }

    const ipv4Chips = item.ipv4.map(ip =>
      `<button type="button" class="dns-ip-chip" onclick="copySingleDnsIp('${ip}', this)" title="${escapeHtmlSafe(t.dns_ping_copy_ip || 'IP kopyala')}"><i data-lucide="copy" style="width:10px;height:10px;"></i><span>${ip}</span></button>`
    ).join('');
    const ipv6Chips = item.ipv6.map(ip =>
      `<button type="button" class="dns-ip-chip is-v6" onclick="copySingleDnsIp('${ip}', this)" title="${escapeHtmlSafe(t.dns_ping_copy_ip || 'IPv6 kopyala')}"><i data-lucide="copy" style="width:9px;height:9px;"></i><span>${ip}</span></button>`
    ).join('');

    return `
      <div class="dns-ping-row${item.isActive ? ' is-active' : ''}">
        <div class="dns-row-head">
          <div class="dns-row-title-line">
            <span class="dns-rank-badge">#${rankCounter}</span>
            <span class="dns-row-name" title="${escapeHtmlSafe(item.name)}">${escapeHtmlSafe(item.name)}</span>
            ${item.isActive ? `<span class="dns-active-pill">${escapeHtmlSafe(t.dns_ping_active || 'AKTİF')}</span>` : ''}
          </div>
          <span class="dns-ms-badge ${badgeClass}">${badgeText}</span>
        </div>
        <div class="dns-ip-chips">${ipv4Chips}${ipv6Chips}</div>
        <div class="dns-ms-bar-track" style="width:100%;height:3px;"><div class="dns-ms-bar-fill" style="width:${barPct}%;background:${barColor};"></div></div>
      </div>
    `;
  }).join('');

  try { if (typeof window.lucide !== 'undefined') window.lucide.createIcons(); } catch {}
}

/**
 * 22 DNS sağlayıcısına backend üzerinden paralel ping testi yapar ve listeyi sıralar.
 * @returns {Promise<void>}
 */
export async function runDnsPingTest() {
  if (_isPinging) return;
  _isPinging = true;
  const retryBtn = document.getElementById('dns-ping-retry-btn');
  if (retryBtn) retryBtn.disabled = true;

  _lastPingResults = new Map();
  renderDnsPingList();

  try {
    const customActive = buildCurrentActiveCustomEntry();
    const ips = [...new Set([
      ...(customActive ? [customActive.ipv4[0]] : []),
      ...DNS_PROVIDERS.map(p => p.ipv4[0])
    ])];
    const res = await fetch('/api/tools/dns-ping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ips })
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data && Array.isArray(data.results)) {
      data.results.forEach(r => _lastPingResults.set(r.ip, r));
    }
  } catch (err) {
    console.error('[HaYTooL DNS Ping]', err);
    showToast('DNS ping testi başarısız oldu', 'error');
  } finally {
    _isPinging = false;
    if (retryBtn) retryBtn.disabled = false;
    renderDnsPingList();
  }
}

/**
 * Tekil DNS IP adresini panoya kopyalar ve buton üzerinde kısa onay gösterir.
 * @param {string} ip
 * @param {HTMLElement} [btnEl]
 */
export function copySingleDnsIp(ip, btnEl) {
  if (!ip) return;
  const t = getActiveDict();
  navigator.clipboard.writeText(ip).then(() => {
    if (btnEl) {
      btnEl.classList.add('copied');
      setTimeout(() => btnEl.classList.remove('copied'), 1200);
    }
    showToast(`${t.dns_ping_copied || 'Kopyalandı'}: ${ip}`, 'success');
  }).catch(() => {
    showToast('Panoya kopyalama başarısız oldu', 'error');
  });
}

/**
 * Backend üzerinden kullanıcının aktif DNS çözümleyicisini ve yerel ağ DNS IP'lerini çeker.
 * @returns {Promise<void>}
 */
export async function detectActiveDns() {
  const loadingEl = document.getElementById('dns-loading');
  const errorEl = document.getElementById('dns-error');
  const errorText = document.getElementById('dns-error-text');
  const resultsEl = document.getElementById('dns-results');
  const providerNameEl = document.getElementById('dns-provider-name');
  const resolverIpEl = document.getElementById('dns-resolver-ip');
  const resolverGeoEl = document.getElementById('dns-resolver-geo');
  const localServersEl = document.getElementById('dns-local-servers');
  const clientIpEl = document.getElementById('dns-client-ip');

  if (loadingEl) loadingEl.classList.remove('hidden');
  if (errorEl) errorEl.classList.add('hidden');
  if (resultsEl) resultsEl.classList.add('hidden');

  try {
    const res = await fetch('/api/system-dns');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    _lastDnsInfo = data;

    if (loadingEl) loadingEl.classList.add('hidden');

    if (providerNameEl) providerNameEl.textContent = data.provider || 'Bilinmeyen DNS Sağlayıcısı';
    if (resolverIpEl) resolverIpEl.textContent = data.resolverIp ? `${data.resolverIp} ${data.resolverHost && data.resolverHost !== '-' ? '(' + data.resolverHost + ')' : ''}` : '--';
    if (resolverGeoEl) resolverGeoEl.textContent = data.resolverGeo || '--';
    if (localServersEl) {
      localServersEl.textContent = (data.localServers && data.localServers.length > 0)
        ? data.localServers.join(', ')
        : 'Varsayılan Sistem Gateway';
    }
    if (clientIpEl) clientIpEl.textContent = data.clientIp || '--';

    if (resultsEl) resultsEl.classList.remove('hidden');
    try { if (typeof window.lucide !== 'undefined') window.lucide.createIcons(); } catch (e) {}

    runDnsPingTest();
  } catch (err) {
    if (loadingEl) loadingEl.classList.add('hidden');
    if (errorEl) errorEl.classList.remove('hidden');
    if (errorText) errorText.textContent = `DNS sunucusu analiz edilemedi: ${err.message}`;
    console.error('[HaYTooL System DNS]', err);
  }
}

/**
 * Aktif DNS Sunucusu modalını açar ve analiz sorgusunu başlatır.
 * @returns {void}
 */
export function openDnsLookupModal() {
  const modal = document.getElementById('dns-lookup-modal');
  if (modal) {
    if (modal.parentElement !== document.body) {
      document.body.appendChild(modal);
    }
    modal.classList.remove('hidden');
    try { if (typeof window.lucide !== 'undefined') window.lucide.createIcons(); } catch (e) {}
    
    // Araçlar dropdown'ı kapat
    const toolsDropdown = document.getElementById('tools-dropdown');
    if (toolsDropdown) toolsDropdown.classList.remove('active');

    // Otomatik olarak aktif DNS sunucusunu tara ve göster
    detectActiveDns();
  }
}

/**
 * Aktif DNS Sunucusu modalını kapatır.
 * @returns {void}
 */
export function closeDnsLookupModal() {
  const modal = document.getElementById('dns-lookup-modal');
  if (modal) modal.classList.add('hidden');
}

/**
 * Tespit edilen DNS bilgilerini panoya metin olarak kopyalar.
 * @returns {void}
 */
export function copyDnsInfo() {
  if (!_lastDnsInfo) {
    showToast('Kopyalanacak DNS bilgisi bulunamadı', 'warning');
    return;
  }
  const text = [
    `Sağlayıcı: ${_lastDnsInfo.provider}`,
    `Çözümleyici IP: ${_lastDnsInfo.resolverIp}`,
    `Host: ${_lastDnsInfo.resolverHost}`,
    `Konum/ASN: ${_lastDnsInfo.resolverGeo}`,
    `Sistem DNS: ${(_lastDnsInfo.localServers || []).join(', ')}`,
    `İstemci Dış IP: ${_lastDnsInfo.clientIp}`
  ].join('\n');

  navigator.clipboard.writeText(text).then(() => {
    showToast('DNS bilgileri panoya kopyalandı', 'success');
  }).catch(() => {
    showToast('Panoya kopyalama başarısız oldu', 'error');
  });
}

/**
 * DNS modülü olay dinleyicilerini başlatır.
 */
export function initDnsLookupEvents() {
  document.addEventListener('click', (e) => {
    const modal = document.getElementById('dns-lookup-modal');
    if (modal && !modal.classList.contains('hidden')) {
      if (e.target === modal) closeDnsLookupModal();
    }
  });
}

/**
 * Sistemin DNS önbelleğini temizler (ipconfig /flushdns).
 * @returns {Promise<void>}
 */
export async function flushSystemDns() {
  const btn = document.getElementById('dns-flush-btn');
  const txt = document.getElementById('dns-flush-text');
  if (btn) btn.disabled = true;
  if (txt) txt.textContent = 'Temizleniyor...';
  try {
    const res = await fetch('/api/tools/dns-flush', { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      showToast(data.message || 'DNS önbelleği temizlendi!', 'success');
    } else {
      showToast(data.error || 'DNS önbelleği temizlenemedi.', 'error');
    }
  } catch (err) {
    showToast(`DNS temizleme hatası: ${err.message}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
    if (txt) txt.textContent = 'DNS Temizle';
  }
}

// Global window bindings for inline HTML attribute callers
window.detectActiveDns = detectActiveDns;
window.openDnsLookupModal = openDnsLookupModal;
window.closeDnsLookupModal = closeDnsLookupModal;
window.copyDnsInfo = copyDnsInfo;
window.runDnsPingTest = runDnsPingTest;
window.copySingleDnsIp = copySingleDnsIp;
window.flushSystemDns = flushSystemDns;
