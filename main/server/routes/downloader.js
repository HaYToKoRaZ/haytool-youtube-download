import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { exec, spawn } from 'child_process';
import { ytdlpPath, getLocalTempDir, cleanMeiForPid, spawnYtdlp, execYtdlp, formatDurationStr } from '../services/paths.js';
import { downloadQueue, performYtdlpUpdate } from '../services/downloader.js';
import { readDb, writeDb } from '../database.js';
import { fetchVideoDuration, resolveMissingDurations } from '../services/rss.js';
import { addTerminalLog } from '../services/sse.js';
import { localhostOnly } from '../middleware/security.js';
import { getTempSpaceInfo, isTempExtractionError } from '../services/diskGuard.js';
import { extractStreamFromUrl } from '../services/streamExtractor.js';

export const router = express.Router();

// Helper to extract video ID from YouTube URL
/**
 * YouTube video bağlantısından veya adresinden 11 karakterli video ID'sini ayıklar.
 * 
 * @param {string} url - YouTube video bağlantı adresi
 * @returns {string|null} Bulunan video ID'si veya null
 */
function extractVideoId(url) {
  if (!url) return null;
  const youtubeRegex = /(?:youtu\.be\/|(?:music\.)?youtube\.com\/(?:embed\/|v\/|live\/|watch\?v=|watch\?.+&v=|shorts\/))([^?&"'>\s]{11})/;
  const match = url.match(youtubeRegex);
  return match ? match[1] : null;
}

function isFacebookUrl(u) {
  if (!u || typeof u !== 'string') return false;
  return /(?:^|\/\/|\.)(?:facebook\.com|fb\.watch|fb\.com)\//i.test(u);
}

/**
 * Facebook mobil/paylaşım (m.facebook.com, /share/v/, /share/r/, fb.watch) bağlantılarını
 * yt-dlp'nin doğrudan çözebileceği kanonik www.facebook.com adresine dönüştürür.
 */
async function normalizeFacebookUrl(rawUrl) {
  if (!rawUrl || !isFacebookUrl(rawUrl)) return rawUrl;
  let normalized = rawUrl.trim();
  try {
    const parsed = new URL(normalized);
    if (/^(?:m|web|mbasic|touch)\.facebook\.com$/i.test(parsed.hostname)) {
      parsed.hostname = 'www.facebook.com';
      normalized = parsed.href;
    }
    if (/facebook\.com\/share\/[vr]\/|fb\.watch\//i.test(normalized)) {
      const resp = await fetch(normalized, {
        method: 'GET',
        redirect: 'follow',
        signal: AbortSignal.timeout(6000),
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml'
        }
      });
      try { resp.body?.cancel(); } catch {}
      if (resp && resp.url) {
        const finalU = new URL(resp.url);
        if (finalU.pathname.startsWith('/login') && finalU.searchParams.get('next')) {
          const nextUrl = finalU.searchParams.get('next');
          if (isFacebookUrl(nextUrl)) return nextUrl;
        } else if (isFacebookUrl(resp.url) && !finalU.pathname.startsWith('/login')) {
          return resp.url;
        }
      }
    }
  } catch {}
  return normalized;
}

/**
 * Facebook'un "17K views · 175 reactions | Başlık | Sayfa Adı" biçimindeki başlıklarını temizler.
 */
function parseFacebookTitleAndAuthor(rawTitle = '', rawDesc = '', uploader = '', uploaderId = '') {
  let author = (uploader && uploader !== 'NA' && uploader.toLowerCase() !== 'facebook') ? uploader.trim() : '';
  let title = (rawTitle && rawTitle !== 'NA') ? rawTitle.trim() : '';

  const segments = title.split(/\s*[|｜]\s*/).map(s => s.trim()).filter(Boolean);
  const statsRe = /^(?:[\d.,]+\s*[KMBBinMrb]?\s*(?:views|görüntüleme|reactions|ifade|beğeni|likes|comments|yorum|shares|paylaşım|조회수|vues|Aufrufe|visualizaciones)\b[\s·•-]*)+$/i;

  if (segments.length >= 2) {
    while (segments.length > 1 && statsRe.test(segments[0])) {
      segments.shift();
    }
    if (segments.length >= 2) {
      const tail = segments[segments.length - 1];
      if (!author && tail.length >= 2 && tail.length <= 60 && !tail.includes('#') && !/^https?:/i.test(tail)) {
        author = tail;
        segments.pop();
      } else if (author && tail.toLowerCase() === author.toLowerCase()) {
        segments.pop();
      }
    }
    title = segments.join(' - ').trim();
  } else {
    title = title.replace(/^(?:[\d.,]+\s*[KMBBinMrb]?\s*(?:views|görüntüleme|reactions|ifade|beğeni|likes)\s*[·•|｜-]\s*)+/i, '').trim();
  }

  if ((!title || statsRe.test(title) || /^facebook\s*video/i.test(title)) && rawDesc && rawDesc !== 'NA' && !rawDesc.startsWith('http')) {
    title = rawDesc.trim();
  }
  if (!author && uploaderId && uploaderId !== 'NA') {
    author = uploaderId.trim();
  }
  if (!title) {
    title = author ? `${author} Facebook Videosu` : 'Facebook Videosu';
  }
  return { title, author: author || 'Facebook' };
}

/**
 * yt-dlp kullanarak videonun başlık, kanal adı ve kanal ID bilgilerini çeker.
 * 
 * @param {string} videoId YouTube Video ID'si
 * @returns {Promise<object|null>} Çözümlenen bilgiler veya null
 */
function fetchMetadataViaYtdlp(target, isDirectUrl = false) {
  return new Promise((resolve) => {
    const targetUrl = isDirectUrl ? target : `https://www.youtube.com/watch?v=${target}`;
    const args = [
      '--no-playlist',
      '--skip-download',
      '--encoding', 'utf-8',
      '--replace-in-metadata', 'description', '[\\r\\n]+', ' ',
      '--print', '%(title)s\t%(uploader)s\t%(uploader_id)s\t%(channel_id,id)s\t%(duration_string)s\t%(id)s\t%(thumbnail)s\t%(webpage_url)s\t%(description).120s\t%(view_count)s',
      targetUrl
    ];
    const localTemp = getLocalTempDir();
    const spawnOptions = {
      env: { ...process.env, TEMP: localTemp, TMP: localTemp, PYTHONIOENCODING: 'utf-8', LC_ALL: 'en_US.UTF-8' },
      ...(process.platform === 'win32' ? { windowsVerbatimArguments: false, windowsHide: true } : {})
    };
    
    const proc = spawnYtdlp(args, spawnOptions);
    let stdout = '';
    if (proc.stdout) {
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (data) => { stdout += data; });
    }
    proc.on('close', (code) => {
      cleanMeiForPid(proc.pid);
      if (code === 0 && stdout.trim()) {
        const parts = stdout.trim().split('\t');
        if (parts.length >= 3) {
          let rawTitle = parts[0]?.trim() || '';
          let uploader = parts[1]?.trim() || '';
          let uploaderId = parts[2]?.trim() || '';
          let channelId = parts[3]?.trim() || '';
          let rawDur = parts[4]?.trim() || '';
          let extractedId = parts[5]?.trim() || '';
          let thumbnail = parts[6]?.trim() || '';
          let webpageUrl = parts[7]?.trim() || '';
          let rawDesc = parts[8]?.trim() || '';

          let cleanTitle = rawTitle;
          let channelName = uploader || '';

          const isInstagram = isDirectUrl && (targetUrl.includes('instagram.com') || targetUrl.includes('/reel/') && !isFacebookUrl(targetUrl) || targetUrl.includes('/p/'));
          const isFacebook = isDirectUrl && isFacebookUrl(targetUrl);
          const isX = isDirectUrl && (targetUrl.includes('x.com') || targetUrl.includes('twitter.com'));
          const isTikTok = isDirectUrl && targetUrl.includes('tiktok.com');

          if (isFacebook) {
            const fbParsed = parseFacebookTitleAndAuthor(rawTitle, rawDesc, uploader, uploaderId);
            cleanTitle = fbParsed.title;
            channelName = fbParsed.author;
          } else if (isInstagram) {
            const igMatch = rawTitle.match(/^(?:Video|Post) by ([a-zA-Z0-9._]+)/i);
            const igUsername = (igMatch && igMatch[1]) ? igMatch[1] : (uploaderId || uploader);
            if (igUsername && igUsername.toLowerCase() !== 'instagram') {
              channelName = '@' + igUsername.replace(/^@+/, '');
            }
            if (rawDesc && rawDesc.length > 2 && !rawDesc.startsWith('http')) {
              cleanTitle = rawDesc;
            } else if (rawTitle && !rawTitle.startsWith('Video by ') && !rawTitle.startsWith('Post by ') && rawTitle !== 'NA') {
              cleanTitle = rawTitle;
            } else {
              cleanTitle = igUsername ? `${igUsername} Instagram Videosu` : 'Instagram Videosu';
            }
          } else if (isX) {
            const xHandle = uploaderId || uploader;
            if (xHandle) {
              channelName = '@' + xHandle.replace(/^@+/, '');
            }
            if ((!cleanTitle || cleanTitle === 'NA') && rawDesc) {
              cleanTitle = rawDesc;
            }
          } else if (isTikTok) {
            const ttUser = uploader || uploaderId;
            if (ttUser) {
              channelName = '@' + ttUser.replace(/^@+/, '');
            }
            if ((!cleanTitle || cleanTitle.startsWith('TikTok video') || cleanTitle === 'NA') && rawDesc) {
              cleanTitle = rawDesc;
            }
          }

          const rawViews = parts[9]?.trim();
          const parsedViews = parseInt(rawViews, 10);
          const viewCount = (!isNaN(parsedViews) && parsedViews >= 0) ? parsedViews : 0;

          return resolve({
            title: cleanTitle,
            channelName: channelName || parts[1]?.trim(),
            channelId: channelName ? channelName : channelId,
            duration: formatDurationStr(rawDur),
            extractedId: extractedId,
            thumbnail: thumbnail || '',
            webUrl: webpageUrl || targetUrl,
            viewCount: viewCount
          });
        }
      }
      resolve(null);
    });
    proc.on('error', () => resolve(null));
  });
}

/**
 * Belirtilen YouTube videosunu elle (manuel) indirme kuyruğuna ekler.
 * 
 * @name POST /api/downloader/download
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {string} req.body.url - YouTube video URL'si veya video ID'si
 * @param {string} [req.body.format] - İstenen video formatı (örn. 'video-best', 'mp3')
 * @param {string} [req.body.bitrate] - MP3 formatı için ses bit hızı (örn. '320', '192')
 * @param {string} [req.body.title] - Özel video başlığı
 * @param {string} [req.body.channelName] - Kanal adı
 * @param {string} [req.body.channelId] - Kanal ID'si
 * @param {object} res - Express yanıt nesnesi
 * @returns {Promise<void>}
 */
router.post('/download', localhostOnly, async (req, res) => {
  const { url, format, bitrate, quality } = req.body;

  // Format ve Kalite eşleştirmesini normalize et
  let customFormat = format || 'video-best';
  let audioBitrate = bitrate || '192';

  if (format === 'audio' || format === 'mp3' || format === 'audio-mp3') {
    customFormat = 'audio-mp3';
    audioBitrate = bitrate || quality || '320';
  } else if (format === 'video-best' || format === 'best' || format === '4k' || format === 'video-4k' || format === '2160' || quality === 'best' || quality === '4k' || quality === '2160') {
    customFormat = 'video-best';
  } else if (format === 'video-1440p' || format === '1440' || format === '2k' || quality === '1440' || quality === '2k') {
    customFormat = 'video-1440p';
  } else if (format === 'video-1080p' || format === '1080' || quality === '1080') {
    customFormat = 'video-1080p';
  } else if (format === 'video-720p' || format === '720' || quality === '720') {
    customFormat = 'video-720p';
  } else if (format === 'video-480p' || format === '480' || quality === '480') {
    customFormat = 'video-480p';
  } else if (format === 'video') {
    customFormat = 'video-best';
  }
  let { title, channelName, channelId } = req.body;
  let duration = req.body.duration || '';
  let thumbnail = req.body.thumbnail || '';
  const incomingPlatform = req.body.platform || '';
  const incomingReferer = req.body.referer || '';

  let targetVideoId = extractVideoId(url);
  let isDirectUrl = false;
  let finalDownloadUrl = '';
  let effectiveReferer = incomingReferer;

  function unwrapProxyStreamUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.includes('/api/tools/web-stream-proxy?')) {
      return { url: rawUrl || '', referer: '' };
    }
    try {
      const parsed = new URL(rawUrl, 'http://127.0.0.1');
      return {
        url: parsed.searchParams.get('url') || rawUrl,
        referer: parsed.searchParams.get('referer') || ''
      };
    } catch {
      return { url: rawUrl, referer: '' };
    }
  }

  function isDirectWebStreamUrl(u) {
    if (!u || typeof u !== 'string' || !/^https?:\/\//i.test(u)) return false;
    return u.includes('.m3u8') || u.includes('.mp4') || u.includes('.mpd') ||
      u.includes('master.txt') || u.includes('/m/') || u.includes('/mm/') ||
      u.includes('/mx/') || u.includes('workers.dev') || u.includes('cdnimage') ||
      /\/m[0-9a-z]\//i.test(u);
  }

  const normalizedIncoming = unwrapProxyStreamUrl(url);
  let effectiveIncomingUrl = normalizedIncoming.url || url;
  if (!effectiveReferer && normalizedIncoming.referer) {
    effectiveReferer = normalizedIncoming.referer;
  }

  // Web İzle'den indir tıklandığında kaynak sayfa bir Facebook videosuysa fbcdn tekil akışı yerine
  // doğrudan Facebook video sayfasını yt-dlp'ye vererek tam HD (video+ses birleşik) indirme sağla
  if (effectiveReferer && isFacebookUrl(effectiveReferer) && /(\/reel\/|\/reels\/|\/videos\/|watch\/?\?v=|\/share\/[vr]\/|fb\.watch\/|video\.php\?v=|story_fbid=)/i.test(effectiveReferer)) {
    effectiveIncomingUrl = effectiveReferer;
  }
  if (isFacebookUrl(effectiveIncomingUrl)) {
    effectiveIncomingUrl = await normalizeFacebookUrl(effectiveIncomingUrl);
  }

  const isSocialYtdlpUrl = isFacebookUrl(effectiveIncomingUrl) || /(?:instagram\.com|tiktok\.com|(?:twitter|x)\.com)\//i.test(effectiveIncomingUrl || '');
  const isKnownWebStreamSite = /(?:jetfilmizle|dizipal|fullhdfilmizlesene|hdfilmcehennemi|filmmakinesi)\./i.test(effectiveIncomingUrl || '');
  const isWebStreamRequest = !isSocialYtdlpUrl && (incomingPlatform === 'webstream' || isKnownWebStreamSite ||
    (effectiveIncomingUrl && (effectiveIncomingUrl.includes('.m3u8') || effectiveIncomingUrl.includes('.mpd') || (url && url.includes('/api/tools/web-stream-proxy?')))));

  if (isWebStreamRequest) {
    isDirectUrl = true;
    finalDownloadUrl = effectiveIncomingUrl;

    // Eğer gönderilen bağlantı doğrudan bir akış değil de embed veya web sayfası ise çözümle
    if (!isDirectWebStreamUrl(finalDownloadUrl)) {
      try {
        const extracted = await extractStreamFromUrl(finalDownloadUrl);
        let resolvedDirect = extracted?.directStreamUrl || null;
        if (!resolvedDirect && Array.isArray(extracted?.allStreams)) {
          const directCandidate = extracted.allStreams.find(s => s && !s.isTrailer && (s.type === 'm3u8' || s.type === 'mp4'));
          if (directCandidate) resolvedDirect = directCandidate.rawUrl || directCandidate.url;
        }
        if (!resolvedDirect && extracted?.streamType !== 'embed') {
          resolvedDirect = extracted?.streamUrl || null;
        }
        const unwrappedResolved = unwrapProxyStreamUrl(resolvedDirect);
        if (extracted && extracted.success && unwrappedResolved.url) {
          finalDownloadUrl = unwrappedResolved.url;
          effectiveReferer = unwrappedResolved.referer || extracted.streamReferer || extracted.referer || effectiveReferer;
          if (!title || title === 'Web Video' || title.startsWith('http')) {
            title = extracted.title;
          }
          if (!thumbnail && extracted.poster) {
            thumbnail = extracted.poster;
          }
        }
      } catch (_) {}
    }

    const hashId = crypto.createHash('md5').update(finalDownloadUrl).digest('hex').slice(0, 11);
    targetVideoId = 'ws_' + hashId;
  } else if (!targetVideoId) {
    // 11 haneli salt ID mi?
    if (/^[a-zA-Z0-9_-]{11}$/.test(url)) {
      targetVideoId = url;
      finalDownloadUrl = `https://www.youtube.com/watch?v=${targetVideoId}`;
    } else if (effectiveIncomingUrl && (effectiveIncomingUrl.startsWith('http://') || effectiveIncomingUrl.startsWith('https://'))) {
      // Çoklu platform (TikTok, Twitter/X, Instagram, Facebook veya diğer yt-dlp destekli URL'ler)
      isDirectUrl = true;
      finalDownloadUrl = effectiveIncomingUrl;
      // Benzersiz ID üret
      const hashId = crypto.createHash('md5').update(effectiveIncomingUrl).digest('hex').slice(0, 11);
      targetVideoId = 'ext_' + hashId;
    }
  } else {
    finalDownloadUrl = `https://www.youtube.com/watch?v=${targetVideoId}`;
  }

  if (!targetVideoId) {
    return res.status(400).json({ error: 'Geçersiz video bağlantısı veya Video ID.' });
  }

  // Varsayılan platform ismi ve platform tipi tespiti
  let defaultChannelName = 'Manuel İndirme';
  let detectedPlatform = 'youtube';
  const lowerUrl = (effectiveIncomingUrl || url || '').toLowerCase();
  if (isWebStreamRequest) {
    defaultChannelName = 'Web Dizi & Film';
    detectedPlatform = 'webstream';
  } else if (lowerUrl.includes('tiktok.com')) {
    defaultChannelName = 'TikTok';
    detectedPlatform = 'tiktok';
  } else if (lowerUrl.includes('twitter.com') || lowerUrl.includes('x.com')) {
    defaultChannelName = 'Twitter / X';
    detectedPlatform = 'x';
  } else if (lowerUrl.includes('instagram.com')) {
    defaultChannelName = 'Instagram';
    detectedPlatform = 'instagram';
  } else if (isFacebookUrl(lowerUrl)) {
    defaultChannelName = 'Facebook';
    detectedPlatform = 'facebook';
  } else if (isDirectUrl) {
    detectedPlatform = 'other';
  }

  // URL'den kullanıcı adı ön tespiti (Fallback)
  let extractedHandle = '';
  const sourceForHandle = effectiveIncomingUrl || url || '';
  if (detectedPlatform === 'x') {
    const m = sourceForHandle.match(/(?:twitter|x)\.com\/([a-zA-Z0-9_]+)\/status/i);
    if (m && m[1] && m[1].toLowerCase() !== 'i') extractedHandle = '@' + m[1];
  } else if (detectedPlatform === 'tiktok') {
    const m = sourceForHandle.match(/tiktok\.com\/@([a-zA-Z0-9_.-]+)/i);
    if (m && m[1]) extractedHandle = '@' + m[1];
  } else if (detectedPlatform === 'instagram') {
    const m = sourceForHandle.match(/instagram\.com\/([a-zA-Z0-9_.-]+)\/(?:reel|p)\//i);
    if (m && m[1] && !['reels', 'p', 'stories', 'tv'].includes(m[1].toLowerCase())) extractedHandle = '@' + m[1];
  } else if (detectedPlatform === 'facebook') {
    const m = sourceForHandle.match(/facebook\.com\/([a-zA-Z0-9_.-]+)\/(?:videos|posts)\//i);
    if (m && m[1] && !['watch', 'reel', 'reels', 'share', 'groups', 'events'].includes(m[1].toLowerCase())) {
      extractedHandle = m[1];
    }
  }
  if (extractedHandle) defaultChannelName = extractedHandle;

  let metadata = null;
  let resolvedPublishedAt = '';
  let resolvedViewCount = 0;

  // Eğer başlık veya kanal bilgisi yoksa veya başlık hatalı bir URL ise metadata çek
  if (!title || !channelName || title.startsWith('http')) {
    try {
      if (!isDirectUrl) {
        const details = await fetchVideoDuration(targetVideoId);
        if (details && details.title && !details.title.startsWith('http')) {
          title = title || details.title;
          channelName = channelName || details.channelName;
          channelId = channelId || details.channelId;
          if (!duration && details.duration) {
            duration = details.duration;
          }
          if (details.publishedAt) {
            resolvedPublishedAt = details.publishedAt;
          }
          if (details.viewCount) {
            resolvedViewCount = details.viewCount;
          }
        }
      }
      
      // Eğer hâlâ başlık yoksa veya doğrudan URL ise yt-dlp ile çözmeyi dene (webstream hariç)
      if (!isWebStreamRequest && (!title || !channelName || title.startsWith('http') || !duration || detectedPlatform === 'facebook')) {
        metadata = await fetchMetadataViaYtdlp(isDirectUrl ? finalDownloadUrl : targetVideoId, isDirectUrl);
        if (metadata) {
          title = metadata.title || title;
          channelName = metadata.channelName || channelName;
          channelId = metadata.channelId || channelId;
          if (metadata.duration) {
            duration = metadata.duration;
          }
          if (metadata.thumbnail) {
            thumbnail = metadata.thumbnail;
          }
          if (isDirectUrl && metadata.extractedId) {
            targetVideoId = 'ext_' + String(metadata.extractedId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(-16);
          }
        }
      }
    } catch (err) {
      console.error(`[Downloader API] Video detayları çekilemedi:`, err.message);
    }
  }

  // Harici platformlar için kullanıcı adı ve başlık temizliği güvencesi
  if (detectedPlatform !== 'youtube') {
    if (detectedPlatform === 'instagram') {
      const m = (title || '').match(/^(?:Video|Post) by ([a-zA-Z0-9._]+)/i);
      if (m && m[1]) {
        if (!channelName || channelName === 'Instagram' || channelName === 'Manuel İndirme') {
          channelName = '@' + m[1];
          channelId = channelName;
        }
        title = title.replace(/^(?:Video|Post) by [a-zA-Z0-9._]+[:\s-]*/i, '').trim() || `${m[1]} Instagram Videosu`;
      }
      if (title === 'NA' || !title) {
        title = (channelName && channelName !== 'Instagram') ? `${channelName} Instagram Videosu` : 'Instagram Videosu';
      }
    } else if (detectedPlatform === 'facebook') {
      const fbClean = parseFacebookTitleAndAuthor(title || '', '', channelName || '', '');
      title = fbClean.title;
      if (!channelName || channelName === 'Facebook' || channelName === 'Manuel İndirme') {
        channelName = fbClean.author || extractedHandle || 'Facebook';
      }
    }
    if (!channelName || channelName === 'Instagram' || channelName === 'Facebook' || channelName === 'TikTok' || channelName === 'Twitter / X' || channelName === 'Manuel İndirme') {
      if (extractedHandle) channelName = extractedHandle;
    }
    if (channelName && (!channelId || channelId === 'manual')) {
      channelId = channelName;
    }
  }
  // Eğer kuyruk duraklatılmışsa, manuel indirme isteğinde otomatik devam ettir
  if (downloadQueue.isPaused) {
    downloadQueue.isPaused = false;
    try {
      const db = readDb();
      if (db && db.settings) {
        db.settings.isPaused = false;
        writeDb(db);
      }
    } catch (e) {}
  }

  // Kuyruğa ekle
  await downloadQueue.add({
    id: targetVideoId,
    title: title || 'Bilinmeyen Video',
    channelId: channelId || 'manual',
    channelName: channelName || defaultChannelName,
    url: finalDownloadUrl,
    webUrl: url || finalDownloadUrl,
    referer: effectiveReferer || incomingReferer || url || '',
    platform: detectedPlatform,
    publishedAt: resolvedPublishedAt || new Date().toISOString(),
    skipChannelFolder: (detectedPlatform === 'webstream'), // Web dizi ve filmleri tek temiz klasörde toplamak için
    customFormat: customFormat,
    audioBitrate: audioBitrate,
    isStandalone: true,
    duration: duration || '',
    thumbnail: thumbnail || '',
    viewCount: Number(req.body.viewCount) || (metadata && metadata.viewCount) || resolvedViewCount || 0
  });

  // Eksik süreleri tamamla (yalnızca süre çözümlenemediyse tetikle)
  if (!isDirectUrl && !duration && typeof resolveMissingDurations === 'function') {
    resolveMissingDurations();
  }

  res.json({ success: true, message: 'İndirme kuyruğuna eklendi.', videoId: targetVideoId });
});

/**
 * Gönderilen YouTube oynatma listesini (playlist) hızlıca çözümler ve videoları listeler.
 * 
 * @name POST /api/downloader/resolve-playlist
 * @function
 * @inner
 * @param {object} req - Express istek nesnesi
 * @param {string} req.body.url - Oynatma listesi (playlist) bağlantı adresi
 * @param {object} res - Express yanıt nesnesi
 * @returns {void}
 */
router.post('/resolve-playlist', localhostOnly, (req, res) => {
  const { url } = req.body;

  if (!url) {
    return res.status(400).json({ error: 'Playlist URL gereklidir.' });
  }

  const db = readDb();
  const settings = db.settings || {};
  let langArg = '';
  if (settings.lang) {
    langArg = `--extractor-args "youtube:lang=${settings.lang}"`;
  }

  // flat-playlist ve dump-json ile hızlıca playlist içeriğini alıyoruz
  const cmd = `"${ytdlpPath}" ${langArg} --flat-playlist --dump-json --ignore-errors "${url}"`;

  const localTemp = getLocalTempDir();
  const execProc = execYtdlp(cmd, { maxBuffer: 1024 * 1024 * 10, env: { ...process.env, TEMP: localTemp, TMP: localTemp } }, (error, stdout, stderr) => {
    cleanMeiForPid(execProc.pid);
    if (error) {
      console.error(`[Playlist Resolve Error]:`, error);
      return res.status(500).json({ error: 'Playlist çözümlenirken bir hata oluştu.' });
    }

    const lines = stdout.split('\n').filter(line => line.trim() !== '');
    const videos = [];

    for (const line of lines) {
      try {
        const item = JSON.parse(line);
        // yt-dlp flat-playlist modunda genelde id, title, duration ve uploader alanlarını döner
        if (item.id) {
          videos.push({
            id: item.id,
            title: item.title || 'Bilinmeyen Video',
            duration: item.duration || 0,
            uploader: item.uploader || 'Bilinmeyen Kanal',
            thumbnail: item.thumbnail || `https://i.ytimg.com/vi/${item.id}/hqdefault.jpg`
          });
        }
      } catch (e) {
        // Hatalı satırları yoksay
      }
    }

    if (videos.length === 0) {
      return res.status(400).json({ error: 'Playlist içerisinde geçerli video bulunamadı.' });
    }

    res.json({ success: true, videos });
  });
});

// Türkçe Açıklama: Temp sürücüsünün boş alan durumunu döner (yt-dlp açılışı için gerekli); arayüz uyarı bannerı bunu kullanır.
router.get('/temp-space', localhostOnly, (req, res) => {
  res.json({ success: true, ...getTempSpaceInfo() });
});

const YTDLP_VERSION_CACHE_TTL_MS = 5 * 60 * 1000;
let _ytdlpVersionCache = null;
let _ytdlpVersionCacheAt = 0;
let _ytdlpVersionInFlight = null;

export function clearYtdlpVersionCache() {
  _ytdlpVersionCache = null;
  _ytdlpVersionCacheAt = 0;
}

// Türkçe Açıklama: Mevcut yt-dlp sürümünü, kanalını (nightly/stable) ve GitHub üzerindeki en güncel sürümleri sorgular ve döner.
/**
  * Gömülü yt-dlp motorunun yerel sürümünü, kanalını ve uzak sürümleri döndürür.
  * 
  * @route GET /api/downloader/ytdlp-version
  * @returns {{ version: string, channel: string, latestVersion: string|null, latestNightly: string|null, latestStable: string|null, recentNightly: Array, recentStable: Array }}
  */
router.get('/ytdlp-version', localhostOnly, async (req, res) => {
  const forceRefresh = req.query && req.query.force === '1';
  const now = Date.now();
  if (!forceRefresh && _ytdlpVersionCache && (now - _ytdlpVersionCacheAt) < YTDLP_VERSION_CACHE_TTL_MS) {
    return res.json(_ytdlpVersionCache);
  }

  if (!forceRefresh && _ytdlpVersionInFlight) {
    try {
      const shared = await _ytdlpVersionInFlight;
      return res.json(shared);
    } catch (err) {
      return res.status(500).json({ error: err.message || 'yt-dlp sürümü alınamadı.' });
    }
  }

  const fetchPromise = new Promise((resolve, reject) => {
    execYtdlp(`"${ytdlpPath}" --version`, { timeout: 10000 }, async (err, stdout, stderr) => {
      if (err && !fs.existsSync(ytdlpPath)) {
        return resolve({ version: 'Yüklü Değil', channel: 'none', latestNightly: null, latestStable: null, recentNightly: [], recentStable: [], cacheable: false });
      } else if (err && (isTempExtractionError(stderr) || isTempExtractionError(err.message))) {
        return resolve({ version: 'DISK_FULL', channel: 'none', diskFull: true, tempInfo: getTempSpaceInfo(), latestNightly: null, latestStable: null, recentNightly: [], recentStable: [], cacheable: false });
      } else if (err) {
        return reject(new Error('yt-dlp sürümü alınamadı: ' + (err.message || '')));
      }

      const localVersion = (stdout || '').trim();
      let latestStable = null;
      let latestNightly = null;
      let recentNightly = [];
      let recentStable = [];

      const isNightlyLocal = localVersion.includes('.') && (localVersion.split('.').length >= 4 || localVersion.includes('dev') || localVersion.length > 10);
      const currentChannel = isNightlyLocal ? 'nightly' : 'stable';

      try {
        const db = readDb();
        const token = db.settings?.githubToken;
        const headers = { 'User-Agent': 'HaYTooL-YT-Downloader' };
        if (token) headers['Authorization'] = `Bearer ${token.trim()}`;

        const fetchReleases = async (repoUrl, label) => {
          try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 6000);
            const r = await fetch(repoUrl, { headers, signal: controller.signal });
            clearTimeout(timeoutId);
            if (!r.ok) return [];
            const data = await r.json();
            if (!Array.isArray(data)) return [];
            return data.map(item => ({
              tag: item.tag_name ? item.tag_name.replace(/^v/, '') : '',
              name: item.name || item.tag_name,
              publishedAt: item.published_at
            })).filter(x => x.tag);
          } catch (e) {
            console.warn(`[yt-dlp] ${label} releases could not be fetched:`, e.message);
            return [];
          }
        };

        // Nightly ve Stable GitHub sürümlerini sıralı yerine paralel çek
        const [nightlyList, stableList] = await Promise.all([
          fetchReleases('https://api.github.com/repos/yt-dlp/yt-dlp-nightly-builds/releases?per_page=6', 'Nightly'),
          fetchReleases('https://api.github.com/repos/yt-dlp/yt-dlp/releases?per_page=6', 'Stable')
        ]);

        recentNightly = nightlyList;
        recentStable = stableList;
        if (recentNightly.length > 0) latestNightly = recentNightly[0].tag;
        if (recentStable.length > 0) latestStable = recentStable[0].tag;
      } catch (apiErr) {
        console.warn('[yt-dlp] GitHub API error:', apiErr.message);
      }

      resolve({
        version: localVersion,
        channel: currentChannel,
        latestNightly,
        latestStable,
        latestVersion: latestNightly || latestStable,
        recentNightly,
        recentStable,
        cacheable: true
      });
    });
  });

  if (!forceRefresh) _ytdlpVersionInFlight = fetchPromise;

  try {
    const rawResult = await fetchPromise;
    const { cacheable, ...payload } = rawResult;
    if (cacheable) {
      _ytdlpVersionCache = payload;
      _ytdlpVersionCacheAt = Date.now();
    }
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    if (_ytdlpVersionInFlight === fetchPromise) {
      _ytdlpVersionInFlight = null;
    }
  }
});

// Türkçe Açıklama: yt-dlp motorunu seçilen kanala veya belirtilen özel sürüme günceller / geri alır.
/**
  * Gömülü yt-dlp motorunu belirtilen hedefe (Nightly, Stable veya spesifik tag) günceller.
  * 
  * @route POST /api/downloader/ytdlp-update
  * @param {string} target - 'nightly' | 'stable' | 'nightly@tag' | 'stable@tag'
  * @returns {{ success: boolean, output: string, newVersion?: string }}
  */
router.post('/ytdlp-update', localhostOnly, async (req, res) => {
  const target = (req.body && req.body.target) ? req.body.target.trim() : 'nightly';
  try {
    const result = await performYtdlpUpdate(target);
    clearYtdlpVersionCache();
    res.json(result);
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

/**
 * Tray ve harici istemciler için anlık aktif indirme sayısını ve indirme durumunu döner.
 * 
 * @route GET /api/downloader/active-status
 * @returns {{ activeDownloads: number, isDownloading: boolean, queueLength: number }}
 */
router.get('/active-status', (req, res) => {
  const activeDownloads = (downloadQueue && typeof downloadQueue.activeDownloads === 'number') 
    ? downloadQueue.activeDownloads 
    : 0;
  const queueLength = (downloadQueue && Array.isArray(downloadQueue.queue))
    ? downloadQueue.queue.length
    : 0;
  res.json({
    activeDownloads,
    isDownloading: activeDownloads > 0,
    preventSleep: readDb()?.settings?.preventSleepOnDownload !== false,
    queueLength
  });
});

