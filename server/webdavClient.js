const path = require('path');
const net = require('net');
const cheerio = require('cheerio');

// Only disable TLS certificate verification when explicitly opted in via WEBDAV_ALLOW_INSECURE_TLS=1.
// Prefer mounting a custom CA certificate via NODE_EXTRA_CA_CERTS for self-signed NAS certificates.
if (
  process.env.WEBDAV_ALLOW_INSECURE_TLS === '1' &&
  process.env.NODE_TLS_REJECT_UNAUTHORIZED === undefined
) {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
}

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  'fd00:ec2::254'
]);

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);

function normalizeHostname(rawHost) {
  return String(rawHost || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
}

function isLoopbackIp(host) {
  if (LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost')) return true;
  if (net.isIPv4(host)) {
    return host.startsWith('127.') || host === '0.0.0.0';
  }
  if (net.isIPv6(host)) {
    const clean = host.replace(/^::ffff:/, '');
    return clean === '::1' || clean === '::' || clean.startsWith('127.') || clean === '0.0.0.0';
  }
  return false;
}

function isCloudMetadataIp(host) {
  if (BLOCKED_METADATA_HOSTS.has(host)) return true;
  const clean = host.replace(/^::ffff:/, '');
  if (net.isIPv4(clean) && clean.startsWith('169.254.')) return true;
  return false;
}

/**
 * Validate WebDAV target URL against protocol abuse, embedded credentials,
 * cloud metadata SSRF, and loopback access (unless explicitly opted in).
 */
function validateWebdavUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('請輸入有效的 WebDAV 伺服器網址');
  }
  let parsed;
  try {
    const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
    parsed = new URL(withScheme);
  } catch (_) {
    throw new Error('WebDAV 伺服器網址格式不正確');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('WebDAV 僅支援 http:// 或 https:// 協定');
  }
  if (parsed.username || parsed.password) {
    throw new Error('請勿在 WebDAV 網址中內嵌帳號或密碼，請改用專用欄位');
  }
  const host = normalizeHostname(parsed.hostname);
  if (!host) {
    throw new Error('WebDAV 伺服器主機名稱不可為空');
  }
  if (isCloudMetadataIp(host)) {
    throw new Error('基於安全政策，禁止連線至雲端中繼資料或 Link-Local 位址');
  }
  const allowLoopback = process.env.WEBDAV_ALLOW_LOOPBACK === '1';
  if (!allowLoopback && isLoopbackIp(host)) {
    throw new Error('基於安全政策，禁止連線至本機 Loopback 位址（如需啟用請設定 WEBDAV_ALLOW_LOOPBACK=1）');
  }
  return parsed;
}

function getWebdavOrigin(rawUrl) {
  if (!rawUrl || !String(rawUrl).trim()) return '';
  try {
    return validateWebdavUrl(rawUrl).origin.toLowerCase();
  } catch (_) {
    return '';
  }
}

function safeDecodeURIComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch (_) {
    return str;
  }
}

/**
 * Normalize WebDAV base URL and relative path into a full request URL.
 * Intelligently handles cases where the user includes part of the path in baseUrl.
 */
function buildWebdavUrl(baseUrl, remotePath = '/', isDirectory = false) {
  const parsedUrl = validateWebdavUrl(baseUrl);
  const origin = parsedUrl.origin;
  const urlPath = safeDecodeURIComponent(parsedUrl.pathname || '/').replace(/\/+$/, '');

  let cleanRel = ('/' + remotePath.replace(/^\/+/, '')).replace(/\/+/g, '/');

  // Avoid duplicating base path if user put /WebDAV/小說 in both URL and basePath
  let combinedPath = cleanRel;
  if (urlPath && urlPath !== '/') {
    if (!cleanRel.startsWith(urlPath)) {
      combinedPath = path.posix.join(urlPath, cleanRel);
    }
  }

  const encodedSegments = combinedPath
    .split('/')
    .map((seg) => (seg ? encodeURIComponent(safeDecodeURIComponent(seg)) : ''))
    .join('/');

  let finalUrl = `${origin}${encodedSegments.startsWith('/') ? '' : '/'}${encodedSegments}`;
  if (isDirectory && !finalUrl.endsWith('/')) {
    finalUrl += '/';
  }
  return finalUrl;
}

/**
 * Build Basic Authorization header for WebDAV
 */
function getAuthHeaders(username, password, extra = {}) {
  const headers = { ...extra };
  if (username || password) {
    const token = Buffer.from(`${username || ''}:${password || ''}`, 'utf8').toString('base64');
    headers['Authorization'] = `Basic ${token}`;
  }
  return headers;
}

/**
 * List files in a WebDAV directory (supports recursive listing up to maxDepth = 4)
 */
async function listWebdavNovels(config, subPath = '/', currentDepth = 0, maxDepth = 4) {
  const { url, username, password, basePath = '/' } = config;
  if (!url) return [];

  const targetDir = path.posix.join('/', basePath || '/', subPath || '/');
  const fullUrl = buildWebdavUrl(url, targetDir, true);

  const response = await fetch(fullUrl, {
    method: 'PROPFIND',
    signal: AbortSignal.timeout(15000),
    headers: getAuthHeaders(username, password, {
      Depth: '1',
      'Content-Type': 'application/xml; charset=utf-8'
    })
  });

  if (!response.ok && response.status !== 207) {
    throw new Error(`WebDAV 連線回應錯誤 (${response.status} ${response.statusText})`);
  }

  const xmlText = await response.text();
  const $ = cheerio.load(xmlText, { xmlMode: true });

  const results = [];
  const subDirs = [];

  const fullUrlObj = new URL(fullUrl);
  const currentReqPath = safeDecodeURIComponent(fullUrlObj.pathname).replace(/\/+$/, '');

  // Parse WebDAV multistatus response nodes
  $('response, d\\:response, D\\:response, lp1\\:response').each((idx, el) => {
    const hrefRaw = $(el).find('href, d\\:href, D\\:href').first().text().trim();
    if (!hrefRaw) return;

    const decodedHref = safeDecodeURIComponent(hrefRaw);
    const isCollection =
      $(el).find('collection, d\\:collection, D\\:collection').length > 0 ||
      decodedHref.endsWith('/');

    const hrefPath = decodedHref.replace(/^https?:\/\/[^/]+/i, '').replace(/\/+$/, '');
    // Skip the current directory entry itself
    if (hrefPath === currentReqPath || (idx === 0 && isCollection)) {
      return;
    }

    const baseName = path.posix.basename(hrefPath);
    if (!baseName || baseName.startsWith('.') || baseName === '@eaDir' || baseName === '#recycle') {
      return;
    }

    const relFromSub = path.posix.join(subPath, baseName);

    if (isCollection) {
      if (currentDepth < maxDepth) {
        subDirs.push(relFromSub);
      }
      return;
    }

    const ext = path.posix.extname(baseName).toLowerCase();
    if (!['.txt', '.epub', '.pdf', '.mobi', '.azw3', '.azw', '.cbz'].includes(ext)) return;

    const sizeText =
      $(el).find('getcontentlength, d\\:getcontentlength, D\\:getcontentlength').first().text().trim() || '0';
    const lastModText =
      $(el).find('getlastmodified, d\\:getlastmodified, D\\:getlastmodified').first().text().trim() || '';

    const folderCategory =
      subPath === '/' || !subPath ? 'WebDAV 根目錄' : subPath.replace(/^\/+|\/+$/g, '');

    results.push({
      source: 'webdav',
      relativePath: relFromSub.replace(/^\/+/, ''),
      filename: baseName,
      folder: folderCategory,
      format: ext === '.azw' ? 'mobi' : ext.slice(1),
      size: parseInt(sizeText, 10) || 0,
      mtime: lastModText ? new Date(lastModText).toISOString() : new Date().toISOString()
    });
  });

  for (const dir of subDirs) {
    try {
      const childFiles = await listWebdavNovels(config, dir, currentDepth + 1, maxDepth);
      results.push(...childFiles);
    } catch (_) {
      // Ignore inaccessible subdirectory
    }
  }

  return results;
}

/**
 * Fetch a file buffer from WebDAV into memory (no local file download required)
 */
async function fetchWebdavFileBuffer(config, relativePath) {
  const { url, username, password, basePath = '/' } = config;
  const targetFile = path.posix.join('/', basePath || '/', relativePath);
  const fullUrl = buildWebdavUrl(url, targetFile, false);

  const response = await fetch(fullUrl, {
    method: 'GET',
    signal: AbortSignal.timeout(45000),
    headers: getAuthHeaders(username, password)
  });

  if (!response.ok) {
    throw new Error(`無法從 WebDAV 讀取檔案 (${response.status} ${response.statusText})`);
  }

  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

/**
 * Save or load JSON sync state directly on the NAS WebDAV folder
 */
async function saveWebdavSyncJson(config, syncData) {
  if (!config || !config.url) return false;
  const { url, username, password, basePath = '/' } = config;
  const targetFile = path.posix.join('/', basePath || '/', '.novel-reader-sync.json');
  const fullUrl = buildWebdavUrl(url, targetFile, false);

  const response = await fetch(fullUrl, {
    method: 'PUT',
    signal: AbortSignal.timeout(15000),
    headers: getAuthHeaders(username, password, {
      'Content-Type': 'application/json; charset=utf-8'
    }),
    body: JSON.stringify(syncData, null, 2)
  });

  return response.ok || response.status === 201 || response.status === 204;
}

async function loadWebdavSyncJson(config) {
  if (!config || !config.url) return null;
  const { url, username, password, basePath = '/' } = config;
  const targetFile = path.posix.join('/', basePath || '/', '.novel-reader-sync.json');
  const fullUrl = buildWebdavUrl(url, targetFile, false);

  const response = await fetch(fullUrl, {
    method: 'GET',
    signal: AbortSignal.timeout(15000),
    headers: getAuthHeaders(username, password)
  });

  if (!response.ok) return null;
  return await response.json();
}

module.exports = {
  validateWebdavUrl,
  getWebdavOrigin,
  listWebdavNovels,
  fetchWebdavFileBuffer,
  saveWebdavSyncJson,
  loadWebdavSyncJson
};
