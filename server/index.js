const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const {
  convertText,
  compileBooleanQuery,
  parseTxtBuffer,
  parseEpubBuffer,
  parseMobiBuffer,
  parsePdfBuffer,
  parseCbzBuffer,
  getEpubAsset,
  getMobiAsset,
  getZipAsset,
  clearZipCache
} = require('./parsers');
const {
  validateWebdavUrl,
  getWebdavOrigin,
  listWebdavNovels,
  clearWebdavListCache,
  fetchWebdavFileBuffer,
  saveWebdavSyncJson,
  loadWebdavSyncJson
} = require('./webdavClient');

const app = express();
const PORT = process.env.PORT || 3000;

// Resolve novels directory: priority: env NOVELS_DIR -> /novels (container mount) -> local ../novels
let NOVELS_DIR = process.env.NOVELS_DIR;
if (!NOVELS_DIR) {
  if (fs.existsSync('/novels')) {
    NOVELS_DIR = '/novels';
  } else {
    NOVELS_DIR = path.join(__dirname, '..', 'novels');
  }
}
NOVELS_DIR = path.resolve(NOVELS_DIR);

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));

// Ensure directories exist
if (!fs.existsSync(NOVELS_DIR)) fs.mkdirSync(NOVELS_DIR, { recursive: true });
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const SYNC_FILE = path.join(DATA_DIR, 'sync_store.json');
const CONFIG_FILE = path.join(DATA_DIR, 'nas_config.json');

/**
 * Strictly resolve a relative path inside baseDir, preventing both `..` traversal
 * and sibling prefix bypasses (e.g. `/novels-secret` matching `/novels`).
 */
function resolveSafeChildPath(baseDir, relPath) {
  const resolvedBase = path.resolve(baseDir);
  const raw = String(relPath || '');
  if (raw.includes('\0')) return null;
  const cleaned = raw.replace(/^[/\\]+/, '');
  const resolvedTarget = path.resolve(resolvedBase, cleaned);
  const relative = path.relative(resolvedBase, resolvedTarget);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return null;
  }
  return resolvedTarget;
}

// Restrict CORS by default to same-origin; opt in to cross-origin via CORS_ORIGINS
const rawCorsOrigins = (process.env.CORS_ORIGINS || '').trim();
const corsOptions =
  !rawCorsOrigins
    ? { origin: false }
    : rawCorsOrigins === '*'
    ? { origin: true }
    : {
        origin: rawCorsOrigins
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean)
      };

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});
app.use(cors(corsOptions));

// Built-in zero-dependency Brotli / Gzip compression middleware (cuts JSON/JS/CSS transfer size by ~80%+)
const staticCompressedCache = new Map();
const MAX_STATIC_CACHE_ENTRIES = 60;
const BROTLI_JSON_OPTS = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } };
const BROTLI_STATIC_OPTS = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 } };

function pickEncoding(acceptEnc) {
  const enc = String(acceptEnc || '').toLowerCase();
  if (enc.includes('br')) return 'br';
  if (enc.includes('gzip')) return 'gzip';
  return '';
}

function isEtagMatched(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  const raw = String(ifNoneMatch).trim();
  if (raw === '*') return true;
  const normalize = (t) => t.trim().replace(/^W\//i, '');
  const target = normalize(etag);
  return raw.split(',').some((part) => normalize(part) === target);
}

function getStaticCacheControl(relPath) {
  const norm = String(relPath || '').replace(/^\/+/, '');
  if (norm.startsWith('vendor/')) return 'public, max-age=31536000, immutable';
  if (norm === 'index.html' || norm === 'sw.js') return 'public, max-age=60, must-revalidate';
  return 'public, max-age=86400, must-revalidate';
}

app.use((req, res, next) => {
  const enc = pickEncoding(req.headers['accept-encoding']);
  if (!enc || req.method === 'HEAD') {
    return next();
  }
  const urlPath = req.path || '';
  if (urlPath.endsWith('/raw') || urlPath.includes('/asset/')) {
    return next();
  }

  res.json = (body) => {
    if (res.headersSent || res.writableEnded) return res;
    const jsonStr = JSON.stringify(body);
    if (jsonStr.length < 1024) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.send(jsonStr);
    }
    const rawBuf = Buffer.from(jsonStr, 'utf8');
    const onDone = (err, compressed) => {
      if (res.headersSent || res.writableEnded) return;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      if (err) {
        return res.send(jsonStr);
      }
      res.setHeader('Content-Encoding', enc);
      res.setHeader('Vary', 'Accept-Encoding');
      return res.send(compressed);
    };
    if (enc === 'br') {
      zlib.brotliCompress(rawBuf, BROTLI_JSON_OPTS, onDone);
    } else {
      zlib.gzip(rawBuf, { level: 1 }, onDone);
    }
    return res;
  };
  next();
});

// Pre-compressed static file handler for public/*.js, *.css, *.html, *.json, *.svg with ETag/304
const PUBLIC_DIR = path.resolve(path.join(__dirname, '..', 'public'));
const STATIC_MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};
app.use((req, res, next) => {
  if (req.method !== 'GET' || req.path.startsWith('/api/')) return next();
  const rel = req.path === '/' ? 'index.html' : req.path.replace(/^\/+/, '');
  const fullPath = resolveSafeChildPath(PUBLIC_DIR, rel);
  if (!fullPath) return next();
  const ext = path.extname(fullPath).toLowerCase();
  const mime = STATIC_MIME_MAP[ext];
  if (!mime) return next();

  fs.stat(fullPath, (statErr, st) => {
    if (res.headersSent || res.writableEnded) return;
    if (statErr || !st.isFile()) return next();

    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const cacheControl = getStaticCacheControl(rel);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', cacheControl);

    if (isEtagMatched(req.headers['if-none-match'], etag)) {
      res.status(304).end();
      return;
    }

    const enc = pickEncoding(req.headers['accept-encoding']);
    if (!enc) return next();

    const cacheKey = `${fullPath}:${st.mtimeMs}:${st.size}:${enc}`;
    const cachedBuf = staticCompressedCache.get(cacheKey);
    const sendCompressed = (buf) => {
      if (res.headersSent || res.writableEnded) return;
      res.setHeader('Content-Type', mime);
      res.setHeader('Content-Encoding', enc);
      res.setHeader('Vary', 'Accept-Encoding');
      res.send(buf);
    };
    if (cachedBuf) return sendCompressed(cachedBuf);

    fs.readFile(fullPath, (readErr, rawBuf) => {
      if (res.headersSent || res.writableEnded) return;
      if (readErr || rawBuf.length < 512) return next();
      const onCompressed = (compErr, compBuf) => {
        if (res.headersSent || res.writableEnded) return;
        if (compErr) return next();
        if (staticCompressedCache.size >= MAX_STATIC_CACHE_ENTRIES) {
          const oldestKey = staticCompressedCache.keys().next().value;
          staticCompressedCache.delete(oldestKey);
        }
        staticCompressedCache.set(cacheKey, compBuf);
        sendCompressed(compBuf);
      };
      if (enc === 'br') {
        zlib.brotliCompress(rawBuf, BROTLI_STATIC_OPTS, onCompressed);
      } else {
        zlib.gzip(rawBuf, { level: 6 }, onCompressed);
      }
    });
  });
});

app.use(express.json({ limit: '50mb' }));
app.use(
  express.static(PUBLIC_DIR, {
    etag: true,
    maxAge: 86400000,
    setHeaders: (res, filePath) => {
      const rel = path.relative(PUBLIC_DIR, filePath).split(path.sep).join('/');
      res.setHeader('Cache-Control', getStaticCacheControl(rel));
    }
  })
);

// In-memory LRU caches for parsed books & pre-converted TOC/chapters
const MAX_CACHE_ITEMS = 16;
const MAX_RAW_CACHE_ITEMS = 8;
const MAX_RAW_CACHE_BYTES = 128 * 1024 * 1024;
const MAX_SINGLE_RAW_BYTES = 48 * 1024 * 1024;
const parsedBookCache = new Map();
const rawBufferCache = new Map();
let rawBufferCacheBytes = 0;
const convertedTocCache = new Map();
const convertedChapterCache = new Map();
const inFlightParsePromises = new Map();

function setCache(map, key, value, maxItems = MAX_CACHE_ITEMS) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > maxItems) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
}

function setRawBufferCache(key, buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length > MAX_SINGLE_RAW_BYTES) return;
  if (rawBufferCache.has(key)) {
    rawBufferCacheBytes -= rawBufferCache.get(key).length;
    rawBufferCache.delete(key);
  }
  rawBufferCache.set(key, buffer);
  rawBufferCacheBytes += buffer.length;
  while (
    rawBufferCache.size > MAX_RAW_CACHE_ITEMS ||
    (rawBufferCacheBytes > MAX_RAW_CACHE_BYTES && rawBufferCache.size > 1)
  ) {
    const oldestKey = rawBufferCache.keys().next().value;
    const oldestBuf = rawBufferCache.get(oldestKey);
    rawBufferCacheBytes -= oldestBuf ? oldestBuf.length : 0;
    rawBufferCache.delete(oldestKey);
  }
}

/**
 * Load NAS configuration (in-memory cached, invalidated on saveNasConfig or file mtime change)
 */
let cachedNasConfig = null;
let cachedNasConfigMtimeMs = -1;

function getDefaultNasConfig() {
  return {
    webdavUrl: process.env.WEBDAV_URL || '',
    webdavUsername: process.env.WEBDAV_USERNAME || '',
    webdavPassword: process.env.WEBDAV_PASSWORD || '',
    webdavBasePath: process.env.WEBDAV_BASE_PATH || '/',
    enableWebdav: Boolean(process.env.WEBDAV_URL),
    accessPin: process.env.ACCESS_PIN || ''
  };
}

function loadNasConfig() {
  try {
    const st = fs.statSync(CONFIG_FILE);
    if (cachedNasConfig && st.mtimeMs === cachedNasConfigMtimeMs) {
      return cachedNasConfig;
    }
    const saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    cachedNasConfig = { ...getDefaultNasConfig(), ...saved };
    cachedNasConfigMtimeMs = st.mtimeMs;
    return cachedNasConfig;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      if (cachedNasConfig && cachedNasConfigMtimeMs === 0) {
        return cachedNasConfig;
      }
      cachedNasConfig = getDefaultNasConfig();
      cachedNasConfigMtimeMs = 0;
      return cachedNasConfig;
    }
    return cachedNasConfig || getDefaultNasConfig();
  }
}

function saveNasConfig(newCfg) {
  const current = loadNasConfig();
  const merged = { ...current, ...newCfg };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(merged, null, 2), 'utf8');
  try {
    cachedNasConfigMtimeMs = fs.statSync(CONFIG_FILE).mtimeMs;
  } catch (_) {
    cachedNasConfigMtimeMs = -1;
  }
  cachedNasConfig = merged;
  return merged;
}

/**
 * Load & save multi-device reading synchronization store (in-memory cached + 500ms debounced compact atomic flush)
 */
let cachedSyncStore = null;
let cachedSyncMtimeMs = 0;
let syncStoreDirty = false;
let syncDebounceTimer = null;
let syncWriteQueue = Promise.resolve();
const SYNC_DEBOUNCE_MS = 500;

function loadSyncStore() {
  if (syncStoreDirty && cachedSyncStore) {
    return cachedSyncStore;
  }
  try {
    const st = fs.statSync(SYNC_FILE);
    if (cachedSyncStore && st.mtimeMs === cachedSyncMtimeMs) {
      return cachedSyncStore;
    }
    cachedSyncStore = JSON.parse(fs.readFileSync(SYNC_FILE, 'utf8'));
    cachedSyncMtimeMs = st.mtimeMs;
    return cachedSyncStore;
  } catch (_) {}
  cachedSyncStore = cachedSyncStore || { profiles: {} };
  return cachedSyncStore;
}

function flushSyncStoreAsync() {
  syncDebounceTimer = null;
  if (!syncStoreDirty || !cachedSyncStore) return;
  const payload = JSON.stringify(cachedSyncStore);
  const tmpFile = `${SYNC_FILE}.tmp`;
  syncWriteQueue = syncWriteQueue
    .then(() => fs.promises.writeFile(tmpFile, payload, 'utf8'))
    .then(() => fs.promises.rename(tmpFile, SYNC_FILE))
    .then(() => fs.promises.stat(SYNC_FILE))
    .then((st) => {
      cachedSyncMtimeMs = st.mtimeMs;
      if (!syncDebounceTimer) syncStoreDirty = false;
    })
    .catch(() => {});
}

function saveSyncStore(store) {
  cachedSyncStore = store;
  syncStoreDirty = true;
  if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
  syncDebounceTimer = setTimeout(flushSyncStoreAsync, SYNC_DEBOUNCE_MS);
  if (typeof syncDebounceTimer.unref === 'function') syncDebounceTimer.unref();
}

function flushSyncStoreSync() {
  if (syncDebounceTimer) {
    clearTimeout(syncDebounceTimer);
    syncDebounceTimer = null;
  }
  if (!syncStoreDirty || !cachedSyncStore) return;
  try {
    const tmpFile = `${SYNC_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(cachedSyncStore), 'utf8');
    fs.renameSync(tmpFile, SYNC_FILE);
    syncStoreDirty = false;
  } catch (_) {}
}

function getProfileData(store, syncKey = 'default') {
  const key = (syncKey || 'default').trim() || 'default';
  if (!store.profiles) store.profiles = {};
  if (!store.profiles[key]) {
    store.profiles[key] = {
      syncKey: key,
      updatedAt: new Date().toISOString(),
      progress: {},
      bookmarks: {},
      annotations: {},
      bookStatus: {},
      settings: {
        theme: 'sepia',
        fontSize: 19,
        lineHeight: 1.85,
        fontFamily: 'serif',
        maxWidth: 760,
        convertMode: 's2twp'
      }
    };
  }
  if (!store.profiles[key].annotations) {
    store.profiles[key].annotations = {};
  }
  if (!store.profiles[key].bookStatus) {
    store.profiles[key].bookStatus = {};
  }
  return store.profiles[key];
}

const VALID_PUB_STATUSES = new Set(['ongoing', 'completed', 'oneshot', 'hiatus']);
const VALID_READ_STATUSES = new Set(['unread', 'reading', 'finished', 'dropped']);

function inferAutoPubStatus(folder, filename) {
  const target = `${folder || ''} ${filename || ''}`;
  if (/完結|完结|完本|全本|全集|大結局|大结局|\(完\)|\[完\]|【完】/i.test(target)) {
    return 'completed';
  }
  if (/連載|连载|更新中/i.test(target)) {
    return 'ongoing';
  }
  if (/全一冊|全一册|單行本|单行本|短篇/i.test(target)) {
    return 'oneshot';
  }
  if (/斷尾|断尾|斷更|断更|太監|太监|棄坑|弃坑/i.test(target)) {
    return 'hiatus';
  }
  return '';
}

function deriveBookPubStatus(item, profile, bookId) {
  const manual = profile?.bookStatus?.[bookId]?.pubStatus;
  if (manual && VALID_PUB_STATUSES.has(manual)) return manual;
  if (item._autoPubStatus !== undefined) return item._autoPubStatus;
  return (item._autoPubStatus = inferAutoPubStatus(item.folder, item.filename));
}

function deriveBookReadStatus(profile, bookId) {
  const manual = profile?.bookStatus?.[bookId]?.readStatus;
  if (manual && VALID_READ_STATUSES.has(manual)) return manual;
  const prog = profile?.progress?.[bookId];
  if (!prog) return 'unread';
  const totalCh = Math.max(1, prog.totalChapters || 1);
  const chIdx = prog.chapterIndex || 0;
  const pct = prog.scrollPercent || 0;
  if (chIdx >= totalCh - 1 && pct >= 92) {
    return 'finished';
  }
  return 'reading';
}

/**
 * Encode / Decode book ID safely
 * Format: source::relativePath (base64url)
 */
function encodeBookId(source, relativePath) {
  return Buffer.from(`${source}::${relativePath}`, 'utf8').toString('base64url');
}

function decodeBookId(bookId) {
  const decoded = Buffer.from(bookId, 'base64url').toString('utf8');
  const sepIndex = decoded.indexOf('::');
  if (sepIndex === -1) {
    return { source: 'local', relativePath: decoded };
  }
  return {
    source: decoded.slice(0, sepIndex),
    relativePath: decoded.slice(sepIndex + 2)
  };
}

/**
 * Recursively scan local NAS mounted directory for .txt, .epub, .pdf, .mobi, .azw3, .cbz files
 */
const SUPPORTED_EXTS = new Set(['.txt', '.epub', '.pdf', '.mobi', '.azw3', '.azw', '.cbz']);
const INDEX_CACHE_FILE = path.join(DATA_DIR, 'library_index_cache.json');

function buildLocalBookItem(baseDir, fullPath, entryName) {
  const ext = path.extname(entryName).toLowerCase();
  const relPath = path.relative(baseDir, fullPath).split(path.sep).join('/');
  const dirName = path.dirname(relPath);
  const folder = dirName === '.' ? '未分類書庫' : dirName;
  const rawFormat = ext.slice(1);
  const normalizedFormat = rawFormat === 'azw' ? 'mobi' : rawFormat;
  return {
    source: 'local',
    fullPath,
    relativePath: relPath,
    filename: entryName,
    folder,
    format: normalizedFormat,
    size: 0,
    mtime: '',
    _id: encodeBookId('local', relPath),
    _autoPubStatus: inferAutoPubStatus(folder, entryName),
    searchKey: `${entryName} ${folder} ${relPath}`.toLowerCase()
  };
}

function scanLocalNovels(dir, baseDir = dir, results = []) {
  if (!fs.existsSync(dir)) return results;

  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return results;
  }

  for (const entry of entries) {
    if (
      entry.name.startsWith('.') ||
      entry.name === '@eaDir' ||
      entry.name === '#recycle'
    ) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      scanLocalNovels(fullPath, baseDir, results);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (SUPPORTED_EXTS.has(ext)) {
        results.push(buildLocalBookItem(baseDir, fullPath, entry.name));
      }
    }
  }
  return results;
}

async function scanLocalNovelsAsync(baseDir, outFolderMtimes = null) {
  const results = [];
  if (!fs.existsSync(baseDir)) return results;

  const stack = [baseDir];
  let dirsProcessed = 0;

  while (stack.length > 0) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (_) {
      continue;
    }

    if (outFolderMtimes) {
      try {
        const dirStat = await fs.promises.stat(dir);
        const relDir = path.relative(baseDir, dir).split(path.sep).join('/');
        const folderKey = !relDir || relDir === '.' ? '未分類書庫' : relDir;
        outFolderMtimes[folderKey] = Math.max(outFolderMtimes[folderKey] || 0, dirStat.mtimeMs || 0);
      } catch (_) {}
    }

    for (const entry of entries) {
      if (
        entry.name.startsWith('.') ||
        entry.name === '@eaDir' ||
        entry.name === '#recycle'
      ) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (SUPPORTED_EXTS.has(ext)) {
          results.push(buildLocalBookItem(baseDir, fullPath, entry.name));
        }
      }
    }

    dirsProcessed++;
    if (dirsProcessed % 20 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  return results;
}

/**
 * Load and parse a book by its encoded bookId
 */
async function getParsedBook(bookId, customWebdavHeader = null) {
  const { source, relativePath } = decodeBookId(bookId);

  let mtimeKey = '';
  let fullPath = '';
  let webdavCfg = null;

  if (source === 'local') {
    fullPath = resolveSafeChildPath(NOVELS_DIR, relativePath);
    if (!fullPath) {
      throw new Error('找不到指定的小說檔案');
    }
    let stat;
    try {
      stat = await fs.promises.stat(fullPath);
    } catch (_) {
      throw new Error('找不到指定的小說檔案');
    }
    mtimeKey = `${bookId}:${stat.mtimeMs}:${stat.size}`;
    if (parsedBookCache.has(mtimeKey)) {
      return {
        parsed: parsedBookCache.get(mtimeKey),
        buffer: rawBufferCache.get(mtimeKey),
        mtimeKey
      };
    }
  } else if (source === 'webdav') {
    const cfg = customWebdavHeader || loadNasConfig();
    webdavCfg = {
      url: cfg.webdavUrl || cfg.url,
      username: cfg.webdavUsername || cfg.username,
      password: cfg.webdavPassword || cfg.password,
      basePath: cfg.webdavBasePath || cfg.basePath || '/'
    };
    mtimeKey = `${bookId}:webdav`;
    if (parsedBookCache.has(mtimeKey)) {
      return {
        parsed: parsedBookCache.get(mtimeKey),
        buffer: rawBufferCache.get(mtimeKey),
        mtimeKey
      };
    }
  } else {
    throw new Error('不支援的檔案來源');
  }

  if (inFlightParsePromises.has(mtimeKey)) {
    return await inFlightParsePromises.get(mtimeKey);
  }

  const parseTask = (async () => {
    const buffer =
      source === 'local'
        ? await fs.promises.readFile(fullPath)
        : await fetchWebdavFileBuffer(webdavCfg, relativePath);

    const ext = path.extname(relativePath).toLowerCase();
    let parsed;
    if (ext === '.epub') {
      parsed = parseEpubBuffer(buffer, path.basename(relativePath), bookId, mtimeKey);
    } else if (ext === '.cbz') {
      parsed = parseCbzBuffer(buffer, path.basename(relativePath), bookId, mtimeKey);
    } else if (ext === '.pdf') {
      parsed = await parsePdfBuffer(buffer, path.basename(relativePath), bookId);
    } else if (ext === '.mobi' || ext === '.azw3' || ext === '.azw') {
      parsed = parseMobiBuffer(buffer, path.basename(relativePath), bookId);
    } else {
      parsed = parseTxtBuffer(buffer, path.basename(relativePath));
    }

    setCache(parsedBookCache, mtimeKey, parsed);
    if (
      ext === '.epub' ||
      ext === '.pdf' ||
      ext === '.cbz' ||
      ext === '.mobi' ||
      ext === '.azw3' ||
      ext === '.azw'
    ) {
      setRawBufferCache(mtimeKey, buffer);
    }

    return { parsed, buffer, mtimeKey };
  })();

  inFlightParsePromises.set(mtimeKey, parseTask);
  try {
    return await parseTask;
  } finally {
    inFlightParsePromises.delete(mtimeKey);
  }
}

/**
 * Helper to extract optional runtime WebDAV config passed from frontend headers.
 * Prevents unauthenticated/cross-origin SSRF by rejecting arbitrary external origins
 * unless ALLOW_HEADER_WEBDAV_OVERRIDE=true or the target origin matches configured WebDAV.
 */
function getRequestWebdavConfig(req) {
  const headerVal = req.headers['x-webdav-config'];
  if (!headerVal) return null;
  try {
    const parsed = JSON.parse(Buffer.from(String(headerVal), 'base64').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    const candidateUrl = String(parsed.url || parsed.webdavUrl || '').trim();
    if (!candidateUrl) return null;

    const candidateOrigin = getWebdavOrigin(candidateUrl);
    if (!candidateOrigin) return null;

    const allowArbitraryOverride = process.env.ALLOW_HEADER_WEBDAV_OVERRIDE === 'true';
    if (!allowArbitraryOverride) {
      const serverCfg = loadNasConfig();
      const serverOrigin = getWebdavOrigin(serverCfg.webdavUrl);
      if (!serverOrigin || candidateOrigin !== serverOrigin) {
        return null;
      }
    }
    return parsed;
  } catch (_) {
    return null;
  }
}

// ============================================================================
// ACCESS_PIN AUTHENTICATION MIDDLEWARE (constant-time comparison + rate limit)
// ============================================================================
const PIN_RATE_WINDOW_MS = 10 * 60 * 1000;
const PIN_MAX_FAILURES = 20;
const pinFailureBuckets = new Map();

function verifyAccessPin(provided, expected) {
  if (!expected) return true;
  if (!provided || typeof provided !== 'string') return false;
  const a = Buffer.from(provided.trim(), 'utf8');
  const b = Buffer.from(String(expected).trim(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function getClientIp(req) {
  return req.socket?.remoteAddress || req.ip || 'unknown';
}

function isPinRateLimited(ip) {
  const now = Date.now();
  const bucket = pinFailureBuckets.get(ip);
  if (!bucket || now - bucket.windowStart > PIN_RATE_WINDOW_MS) {
    return false;
  }
  return bucket.count >= PIN_MAX_FAILURES;
}

function recordPinFailure(ip) {
  const now = Date.now();
  const bucket = pinFailureBuckets.get(ip);
  if (!bucket || now - bucket.windowStart > PIN_RATE_WINDOW_MS) {
    pinFailureBuckets.set(ip, { count: 1, windowStart: now });
  } else {
    bucket.count += 1;
  }
}

function clearPinFailures(ip) {
  pinFailureBuckets.delete(ip);
}

app.use('/api', (req, res, next) => {
  if (req.path === '/health' || req.method === 'OPTIONS') {
    return next();
  }
  const cfg = loadNasConfig();
  const expectedPin = String(cfg.accessPin || '').trim();
  if (!expectedPin) {
    return next();
  }

  const clientIp = getClientIp(req);
  if (isPinRateLimited(clientIp)) {
    return res.status(429).json({
      ok: false,
      error: 'PIN 驗證失敗次數過多，請 10 分鐘後再試'
    });
  }

  const authHeader = String(req.headers.authorization || '');
  const bearerPin = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const providedPin = String(
    req.headers['x-access-pin'] || bearerPin || req.query.pin || ''
  );

  if (!verifyAccessPin(providedPin, expectedPin)) {
    recordPinFailure(clientIp);
    return res.status(401).json({
      ok: false,
      error: '未通過存取驗證，請提供正確的 ACCESS_PIN'
    });
  }

  clearPinFailures(clientIp);
  return next();
});

// ============================================================================
// API ROUTES
// ============================================================================

/**
 * 1. Health & Server Info
 */
app.get('/api/health', (req, res) => {
  const cfg = loadNasConfig();
  res.json({
    ok: true,
    mode: 'nas-server',
    novelsDir: NOVELS_DIR,
    webdavEnabled: Boolean(cfg.enableWebdav && cfg.webdavUrl),
    requiresPin: Boolean(cfg.accessPin),
    timestamp: new Date().toISOString()
  });
});

// Global cached file index for high-speed response with 50,000+ novels
let cachedNovelsIndex = null;
let cachedFolderMtimes = {};
let lastScanTime = 0;
let activeScanPromise = null;
const SCAN_CACHE_TTL_MS = 30 * 60 * 1000; // Refresh index in background every 30 minutes

function parseTimestampMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (!val) return 0;
  const ms = Date.parse(val);
  return Number.isFinite(ms) ? ms : 0;
}

const zhHantCollator = new Intl.Collator('zh-Hant');
const convertedTitleCache = new Map();
const MAX_CONVERTED_TITLE_CACHE = 4096;
let derivedLibraryIndex = {
  titleSorted: [],
  folderBuckets: new Map(),
  foldersListBase: [],
  folderCountsBase: {}
};
let lastFolderMtimeCheckMs = 0;
let folderMtimeCheckInFlight = false;
const FOLDER_MTIME_CHECK_INTERVAL_MS = 60 * 1000;

function convertTextCached(text, convertMode) {
  if (!text) return '';
  if (!convertMode || convertMode === 'none') return text;
  const key = `${convertMode}:${text}`;
  const hit = convertedTitleCache.get(key);
  if (hit !== undefined) {
    return hit;
  }
  const converted = convertText(text, convertMode);
  if (convertedTitleCache.size >= MAX_CONVERTED_TITLE_CACHE) {
    const oldestKey = convertedTitleCache.keys().next().value;
    convertedTitleCache.delete(oldestKey);
  }
  convertedTitleCache.set(key, converted);
  return converted;
}

function buildSortedFoldersList(items, dirMtimes = {}) {
  const statsMap = new Map();
  for (let i = 0; i < (items || []).length; i++) {
    const item = items[i];
    const folder = item.originalFolder || item.folder || '未分類書庫';
    let entry = statsMap.get(folder);
    if (!entry) {
      entry = {
        folder,
        count: 0,
        lastModified: parseTimestampMs(dirMtimes[folder])
      };
      statsMap.set(folder, entry);
    }
    entry.count += 1;
    const itemMs = parseTimestampMs(item.mtime);
    if (itemMs > entry.lastModified) {
      entry.lastModified = itemMs;
    }
  }

  return Array.from(statsMap.values()).sort((a, b) => {
    if (b.lastModified !== a.lastModified) {
      return b.lastModified - a.lastModified;
    }
    if (b.count !== a.count) {
      return b.count - a.count;
    }
    return zhHantCollator.compare(a.folder, b.folder);
  });
}

function rebuildLibraryDerivedIndex(items) {
  const list = Array.isArray(items) ? items : [];
  const titleSorted = list.slice().sort((a, b) => zhHantCollator.compare(a.filename, b.filename));
  const folderBuckets = new Map();
  for (let i = 0; i < titleSorted.length; i++) {
    const item = titleSorted[i];
    const f = item.folder || '未分類書庫';
    let bucket = folderBuckets.get(f);
    if (!bucket) {
      bucket = [];
      folderBuckets.set(f, bucket);
    }
    bucket.push(item);
  }
  const foldersListBase = buildSortedFoldersList(list, cachedFolderMtimes);
  const folderCountsBase = {};
  for (let i = 0; i < foldersListBase.length; i++) {
    folderCountsBase[foldersListBase[i].folder] = foldersListBase[i].count;
  }
  derivedLibraryIndex = {
    titleSorted,
    folderBuckets,
    foldersListBase,
    folderCountsBase
  };
}

function scheduleRefreshLocalFolderMtimes(localItems) {
  const now = Date.now();
  if (folderMtimeCheckInFlight || now - lastFolderMtimeCheckMs < FOLDER_MTIME_CHECK_INTERVAL_MS) {
    return;
  }
  lastFolderMtimeCheckMs = now;
  folderMtimeCheckInFlight = true;
  refreshLocalFolderMtimes(localItems)
    .catch(() => {})
    .finally(() => {
      folderMtimeCheckInFlight = false;
    });
}

async function refreshLocalFolderMtimes(localItems) {
  if (!Array.isArray(localItems) || localItems.length === 0) return;
  const uniqueFolders = derivedLibraryIndex.folderBuckets.size > 0
    ? Array.from(derivedLibraryIndex.folderBuckets.keys())
    : Array.from(new Set(localItems.filter((it) => it.source === 'local' && it.folder).map((it) => it.folder)));
  if (uniqueFolders.length > 300) return;

  let detectedNewerThanScan = false;
  let mtimeChanged = false;
  await Promise.all(
    uniqueFolders.map(async (folder) => {
      const dirPath =
        folder === '未分類書庫' ? NOVELS_DIR : resolveSafeChildPath(NOVELS_DIR, folder);
      if (!dirPath) return;
      try {
        const st = await fs.promises.stat(dirPath);
        if (st && st.mtimeMs) {
          if (cachedFolderMtimes[folder] !== st.mtimeMs) {
            cachedFolderMtimes[folder] = st.mtimeMs;
            mtimeChanged = true;
          }
          if (lastScanTime > 0 && st.mtimeMs > lastScanTime) {
            detectedNewerThanScan = true;
          }
        }
      } catch (_) {}
    })
  );

  if (mtimeChanged && Array.isArray(cachedNovelsIndex)) {
    const foldersListBase = buildSortedFoldersList(cachedNovelsIndex, cachedFolderMtimes);
    const folderCountsBase = {};
    for (let i = 0; i < foldersListBase.length; i++) {
      folderCountsBase[foldersListBase[i].folder] = foldersListBase[i].count;
    }
    derivedLibraryIndex.foldersListBase = foldersListBase;
    derivedLibraryIndex.folderCountsBase = folderCountsBase;
  }

  if (detectedNewerThanScan) {
    refreshNovelsIndexInBackground().catch(() => {});
  }
}

function loadDiskIndexCache() {
  try {
    if (!fs.existsSync(INDEX_CACHE_FILE)) return false;
    const raw = JSON.parse(fs.readFileSync(INDEX_CACHE_FILE, 'utf8'));
    if (raw && raw.novelsDir === NOVELS_DIR && Array.isArray(raw.items)) {
      cachedNovelsIndex = raw.items.map((item) => {
        const lowerFile = String(item.filename || '').toLowerCase();
        const normalizedFmt = lowerFile.endsWith('.azw3')
          ? 'azw3'
          : lowerFile.endsWith('.azw')
          ? 'mobi'
          : item.format;
        return {
          ...item,
          format: normalizedFmt,
          fullPath: path.join(NOVELS_DIR, item.relativePath),
          _id: item._id || encodeBookId('local', item.relativePath),
          _autoPubStatus:
            item._autoPubStatus !== undefined
              ? item._autoPubStatus
              : inferAutoPubStatus(item.folder, item.filename),
          searchKey: item.searchKey || `${item.filename} ${item.folder} ${item.relativePath}`.toLowerCase()
        };
      });
      cachedFolderMtimes =
        raw.folderMtimes && typeof raw.folderMtimes === 'object' ? raw.folderMtimes : {};
      lastScanTime = raw.scannedAt || 0;
      rebuildLibraryDerivedIndex(cachedNovelsIndex);
      if (!raw.folderMtimes) {
        refreshNovelsIndexInBackground().catch(() => {});
      }
      console.log(`[Cache] Loaded ${cachedNovelsIndex.length} novels from disk index cache.`);
      return true;
    }
  } catch (_) {}
  return false;
}

function saveDiskIndexCache(items, folderMtimes = cachedFolderMtimes) {
  try {
    const slimItems = items.map((item) => ({
      source: item.source,
      relativePath: item.relativePath,
      filename: item.filename,
      folder: item.folder,
      format: item.format,
      _id: item._id,
      _autoPubStatus: item._autoPubStatus
    }));
    fs.writeFile(
      INDEX_CACHE_FILE,
      JSON.stringify({
        novelsDir: NOVELS_DIR,
        scannedAt: Date.now(),
        folderMtimes,
        items: slimItems
      }),
      'utf8',
      () => {}
    );
  } catch (_) {}
}

function refreshNovelsIndexInBackground() {
  if (activeScanPromise) return activeScanPromise;
  activeScanPromise = (async () => {
    try {
      console.log(`[Cache] Async scanning novels directory: ${NOVELS_DIR}`);
      const nextFolderMtimes = {};
      const scanned = await scanLocalNovelsAsync(NOVELS_DIR, nextFolderMtimes);
      cachedNovelsIndex = scanned;
      cachedFolderMtimes = nextFolderMtimes;
      lastScanTime = Date.now();
      rebuildLibraryDerivedIndex(scanned);
      console.log(`[Cache] Indexed ${cachedNovelsIndex.length} novels.`);
      saveDiskIndexCache(scanned, nextFolderMtimes);
      return scanned;
    } finally {
      activeScanPromise = null;
    }
  })();
  return activeScanPromise;
}

async function getCachedNovelsListAsync() {
  const now = Date.now();
  if (!cachedNovelsIndex) {
    loadDiskIndexCache();
  }
  if (cachedNovelsIndex) {
    if (now - lastScanTime > SCAN_CACHE_TTL_MS) {
      refreshNovelsIndexInBackground().catch(() => {});
    }
    return cachedNovelsIndex;
  }
  return await refreshNovelsIndexInBackground();
}

/**
 * 2. List books with server-side pagination, boolean search, folder & status filtering
 */
app.get('/api/books', async (req, res) => {
  try {
    const convertMode = req.query.convert || 's2twp';
    const syncKey = req.query.syncKey || req.headers['x-sync-key'] || 'default';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(10, parseInt(req.query.limit, 10) || 60));
    const search = (req.query.q || '').trim();
    const folderFilter = req.query.folder || 'ALL';
    const formatFilter = req.query.format || 'ALL';
    const pubStatusFilter = req.query.pubStatus || 'ALL';
    const readStatusFilter = req.query.readStatus || 'ALL';
    const sortBy = req.query.sort || 'recent';

    const syncStore = loadSyncStore();
    const profile = getProfileData(syncStore, syncKey);

    const localFiles = await getCachedNovelsListAsync();
    let allFiles = localFiles;
    let hasRemoteFiles = false;

    // Optional WebDAV addition if enabled
    const cfg = loadNasConfig();
    const headerWebdav = getRequestWebdavConfig(req);
    const activeWebdav =
      headerWebdav && headerWebdav.url
        ? headerWebdav
        : cfg.enableWebdav && cfg.webdavUrl
        ? {
            url: cfg.webdavUrl,
            username: cfg.webdavUsername,
            password: cfg.webdavPassword,
            basePath: cfg.webdavBasePath
          }
        : null;

    if (activeWebdav && activeWebdav.url) {
      try {
        const remoteFiles = await listWebdavNovels(activeWebdav);
        if (remoteFiles.length > 0) {
          allFiles = localFiles.concat(remoteFiles);
          hasRemoteFiles = true;
        }
      } catch (err) {}
    }

    // Non-blocking, 60s-throttled directory mtime check
    scheduleRefreshLocalFolderMtimes(localFiles);

    // Filter books using pre-sorted buckets when possible so sortBy='title' needs zero re-sort
    let filtered;
    const usePreSortedLocal = !hasRemoteFiles && derivedLibraryIndex.titleSorted.length === localFiles.length;
    if (usePreSortedLocal) {
      if (folderFilter !== 'ALL') {
        filtered = derivedLibraryIndex.folderBuckets.get(folderFilter) || [];
      } else {
        filtered = derivedLibraryIndex.titleSorted;
      }
    } else {
      filtered = allFiles;
      if (folderFilter !== 'ALL') {
        filtered = filtered.filter((item) => item.folder === folderFilter);
      }
    }
    if (formatFilter !== 'ALL') {
      filtered = filtered.filter((item) => item.format === formatFilter);
    }
    if (search) {
      const matchQuery = compileBooleanQuery(search);
      filtered = filtered.filter((item) => {
        const target =
          item.searchKey ||
          (item.searchKey = `${item.filename || ''} ${item.folder || ''} ${item.relativePath || ''}`.toLowerCase());
        return matchQuery(target);
      });
    }

    // Compute classification counts and filter by pubStatus / readStatus
    const pubCounts = { ALL: filtered.length, ongoing: 0, completed: 0, oneshot: 0, hiatus: 0 };
    const readCounts = { ALL: filtered.length, unread: 0, reading: 0, finished: 0, dropped: 0 };
    const statusMatched = [];

    for (let i = 0; i < filtered.length; i++) {
      const item = filtered[i];
      const id = item._id || (item._id = encodeBookId(item.source, item.relativePath));
      const pStatus = deriveBookPubStatus(item, profile, id);
      const rStatus = deriveBookReadStatus(profile, id);
      if (pStatus && pubCounts[pStatus] !== undefined) pubCounts[pStatus]++;
      if (rStatus && readCounts[rStatus] !== undefined) readCounts[rStatus]++;

      if (pubStatusFilter !== 'ALL' && pStatus !== pubStatusFilter) continue;
      if (readStatusFilter !== 'ALL' && rStatus !== readStatusFilter) continue;

      statusMatched.push({ item, id, pStatus, rStatus });
    }

    // Sort books (skip sort when titleSorted/folderBuckets already match order)
    if (sortBy === 'recent') {
      const progressMap = profile.progress;
      if (progressMap && Object.keys(progressMap).length > 0) {
        statusMatched.sort((a, b) => {
          const ta = progressMap[a.id]?.updatedAt || '';
          const tb = progressMap[b.id]?.updatedAt || '';
          if (ta === tb) return 0;
          return tb > ta ? 1 : -1;
        });
      }
    } else if (sortBy === 'title') {
      if (!usePreSortedLocal) {
        statusMatched.sort((a, b) => zhHantCollator.compare(a.item.filename, b.item.filename));
      }
    } else if (sortBy === 'size') {
      statusMatched.sort((a, b) => (b.item.size || 0) - (a.item.size || 0));
    } else if (sortBy === 'mtime') {
      statusMatched.sort((a, b) => {
        const ma = a.item.mtime || '';
        const mb = b.item.mtime || '';
        if (ma === mb) return 0;
        return mb > ma ? 1 : -1;
      });
    }

    const totalCount = statusMatched.length;
    const startIndex = (page - 1) * limit;
    const pagedItems = statusMatched.slice(startIndex, startIndex + limit);

    // Lazily stat only the items on the current page in parallel (non-blocking I/O)
    await Promise.all(
      pagedItems.map(async ({ item }) => {
        if (item.source === 'local' && !item.size && item.fullPath) {
          try {
            const st = await fs.promises.stat(item.fullPath);
            item.size = st.size;
            item.mtime = st.mtime.toISOString();
          } catch (_) {}
        }
      })
    );

    const books = pagedItems.map(({ item, id, pStatus, rStatus }) => {
      const rawTitle = path.basename(item.filename, path.extname(item.filename));
      return {
        id,
        source: item.source,
        relativePath: item.relativePath,
        filename: item.filename,
        title: convertTextCached(rawTitle, convertMode),
        originalTitle: rawTitle,
        folder: convertTextCached(item.folder, convertMode),
        originalFolder: item.folder,
        format: item.format,
        pubStatus: pStatus,
        readStatus: rStatus,
        size: item.size,
        mtime: item.mtime
      };
    });

    const rawFoldersList = !hasRemoteFiles
      ? derivedLibraryIndex.foldersListBase
      : buildSortedFoldersList(allFiles, cachedFolderMtimes);
    const folderCounts = !hasRemoteFiles
      ? derivedLibraryIndex.folderCountsBase
      : (() => {
          const fc = {};
          for (let i = 0; i < rawFoldersList.length; i++) {
            fc[rawFoldersList[i].folder] = rawFoldersList[i].count;
          }
          return fc;
        })();
    const foldersList = rawFoldersList.map((entry) => ({
      ...entry,
      displayFolder: convertTextCached(entry.folder, convertMode)
    }));

    res.json({
      ok: true,
      total: totalCount,
      totalAll: allFiles.length,
      page,
      limit,
      totalPages: Math.ceil(totalCount / limit),
      folders: folderCounts,
      foldersList,
      statusCounts: { pub: pubCounts, read: readCounts },
      novelsDir: NOVELS_DIR,
      books
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

function buildConvertedBookToc(id, parsed, mtimeKey, convertMode) {
  const cacheKey = `${mtimeKey}:${convertMode}`;
  const cached = convertedTocCache.get(cacheKey);
  if (cached) return cached;

  const chapters = parsed.chapters.map((ch) => ({
    index: ch.index,
    title: convertText(ch.title, convertMode),
    originalTitle: ch.title,
    wordCount: ch.wordCount,
    pageCount: ch.pageCount || null
  }));

  const book = {
    id,
    title: convertText(parsed.title, convertMode),
    originalTitle: parsed.title,
    author: convertText(parsed.author, convertMode),
    description: convertText(parsed.description, convertMode),
    format: parsed.format,
    encoding: parsed.encoding,
    isComic: Boolean(parsed.isComic),
    comicPageCount: parsed.comicPageCount || null,
    mangaRtl: parsed.mangaRtl !== undefined ? Boolean(parsed.mangaRtl) : true,
    rawPdfUrl: parsed.rawPdfUrl || null,
    pdfPageCount: parsed.pdfPageCount || null,
    pdfReflowed: Boolean(parsed.pdfReflowed),
    pdfReflowStats: parsed.pdfReflowStats || null,
    totalChapters: parsed.totalChapters,
    totalWords: parsed.totalWords,
    chapters
  };
  setCache(convertedTocCache, cacheKey, book, 32);
  return book;
}

function buildConvertedChapter(id, parsed, mtimeKey, chIdx, convertMode) {
  const cacheKey = `${mtimeKey}:${chIdx}:${convertMode}`;
  const cached = convertedChapterCache.get(cacheKey);
  if (cached) return cached;

  const chapter = parsed.chapters[chIdx];
  const convertedContent = convertText(chapter.content, convertMode);
  const convertedRawLineContent = chapter.rawLineContent
    ? convertText(chapter.rawLineContent, convertMode)
    : null;

  let convertedBlocks = null;
  if (chapter.blocks && Array.isArray(chapter.blocks)) {
    convertedBlocks = chapter.blocks.map((b) => {
      if (b.type === 'image') return b;
      return {
        ...b,
        text: convertText(b.text, convertMode)
      };
    });
  }

  const payload = {
    ok: true,
    bookId: id,
    bookTitle: convertText(parsed.title, convertMode),
    totalChapters: parsed.totalChapters,
    chapter: {
      index: chapter.index,
      title: convertText(chapter.title, convertMode),
      originalTitle: chapter.title,
      wordCount: chapter.wordCount,
      pageCount: chapter.pageCount || null,
      content: convertedContent,
      rawLineContent: convertedRawLineContent,
      blocks: convertedBlocks,
      prevIndex: chIdx > 0 ? chIdx - 1 : null,
      nextIndex: chIdx < parsed.chapters.length - 1 ? chIdx + 1 : null
    }
  };
  setCache(convertedChapterCache, cacheKey, payload, 96);
  return payload;
}

/**
 * 3. Get Book Table of Contents & Metadata (No full book download!)
 */
app.get('/api/books/:id/toc', async (req, res) => {
  try {
    const { id } = req.params;
    const convertMode = req.query.convert || 's2twp';
    const headerWebdav = getRequestWebdavConfig(req);

    const { parsed, mtimeKey } = await getParsedBook(id, headerWebdav);
    const book = buildConvertedBookToc(id, parsed, mtimeKey, convertMode);

    res.json({
      ok: true,
      book
    });
  } catch (err) {
    res.status(404).json({ ok: false, error: err.message });
  }
});

/**
 * 3a. Single-Round-Trip Open Book (TOC + target initial chapter in 1 HTTP call!)
 */
app.get('/api/books/:id/open', async (req, res) => {
  try {
    const { id } = req.params;
    const convertMode = req.query.convert || 's2twp';
    const rawIdx = parseInt(req.query.chapter, 10);
    const headerWebdav = getRequestWebdavConfig(req);

    const { parsed, mtimeKey } = await getParsedBook(id, headerWebdav);
    const book = buildConvertedBookToc(id, parsed, mtimeKey, convertMode);
    const total = Math.max(1, parsed.chapters.length);
    const clampedIdx = Math.max(0, Math.min(isNaN(rawIdx) ? 0 : rawIdx, total - 1));
    const chapterRes =
      parsed.chapters.length > 0
        ? buildConvertedChapter(id, parsed, mtimeKey, clampedIdx, convertMode)
        : null;

    res.json({
      ok: true,
      book,
      chapter: chapterRes ? chapterRes.chapter : null
    });
  } catch (err) {
    res.status(404).json({ ok: false, error: err.message });
  }
});

/**
 * 3b. Stream Raw File (e.g. Native PDF Viewer stream or offline original file download)
 */
app.get('/api/books/:id/raw', async (req, res) => {
  try {
    const { id } = req.params;
    const { source, relativePath } = decodeBookId(id);
    const filename = path.basename(relativePath) || 'book';
    const ext = path.extname(filename).toLowerCase();
    const isDownload = req.query.download === '1' || req.query.download === 'true';

    const contentType =
      ext === '.pdf'
        ? 'application/pdf'
        : ext === '.epub'
        ? 'application/epub+zip'
        : ext === '.cbz'
        ? 'application/vnd.comicbook+zip'
        : ext === '.txt'
        ? 'text/plain; charset=utf-8'
        : ext === '.mobi' || ext === '.azw' || ext === '.azw3'
        ? 'application/x-mobipocket-ebook'
        : 'application/octet-stream';

    const asciiFallbackName = filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_') || `book${ext}`;
    const disposition = isDownload
      ? `attachment; filename="${asciiFallbackName}"; filename*=UTF-8''${encodeURIComponent(filename)}`
      : 'inline';

    if (source === 'local') {
      const fullPath = resolveSafeChildPath(NOVELS_DIR, relativePath);
      if (!fullPath || !fs.existsSync(fullPath)) {
        return res.status(404).end();
      }
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', disposition);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res.sendFile(fullPath);
    }

    const headerWebdav = getRequestWebdavConfig(req);
    let { buffer } = await getParsedBook(id, headerWebdav);
    if (!buffer && source === 'webdav') {
      const cfg = headerWebdav || loadNasConfig();
      buffer = await fetchWebdavFileBuffer(
        {
          url: cfg.webdavUrl || cfg.url,
          username: cfg.webdavUsername || cfg.username,
          password: cfg.webdavPassword || cfg.password,
          basePath: cfg.webdavBasePath || cfg.basePath || '/'
        },
        relativePath
      );
    }
    if (!buffer) return res.status(404).end();

    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', disposition);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(buffer);
  } catch (_) {
    res.status(404).end();
  }
});

/**
 * 4. Stream Single Chapter Content On-Demand (Simplified -> Traditional converted)
 */
app.get('/api/books/:id/chapter/:index', async (req, res) => {
  try {
    const { id, index } = req.params;
    const chIdx = parseInt(index, 10);
    const convertMode = req.query.convert || 's2twp';
    const headerWebdav = getRequestWebdavConfig(req);

    const { parsed, mtimeKey } = await getParsedBook(id, headerWebdav);
    if (isNaN(chIdx) || chIdx < 0 || chIdx >= parsed.chapters.length) {
      return res.status(404).json({ ok: false, error: '章節索引超出範圍' });
    }

    res.json(buildConvertedChapter(id, parsed, mtimeKey, chIdx, convertMode));
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * 5. Stream Embedded EPUB / CBZ Image Assets On-Demand
 */
app.get('/api/books/:id/asset/*assetPath', async (req, res) => {
  try {
    const { id } = req.params;
    const rawParam = req.params.assetPath;
    const assetPath = Array.isArray(rawParam) ? rawParam.join('/') : rawParam || '';
    const headerWebdav = getRequestWebdavConfig(req);

    let { buffer, mtimeKey } = await getParsedBook(id, headerWebdav);
    if (!buffer) {
      // Fallback: if rawBufferCache evicted buffer, re-read directly
      const { source, relativePath } = decodeBookId(id);
      if (source === 'local') {
        const fullPath = resolveSafeChildPath(NOVELS_DIR, relativePath);
        if (fullPath && fs.existsSync(fullPath)) {
          buffer = fs.readFileSync(fullPath);
        }
      }
    }
    if (!buffer) {
      return res.status(404).end();
    }

    const asset = assetPath.startsWith('mobi-img/')
      ? getMobiAsset(buffer, assetPath)
      : (getZipAsset || getEpubAsset)(buffer, assetPath, mtimeKey);
    if (!asset) {
      return res.status(404).end();
    }

    const contentType = String(asset.contentType || 'application/octet-stream');
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    if (/(?:svg|html|xml)/i.test(contentType)) {
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    }
    res.send(asset.data);
  } catch (_) {
    res.status(404).end();
  }
});

/**
 * 6. Upload .txt, .epub, .pdf, .mobi, or .cbz directly to NAS local library via Web UI
 */
app.post('/api/books/upload', (req, res) => {
  try {
    const { filename, folder = '', base64Data } = req.body;
    if (!filename || !base64Data) {
      return res.status(400).json({ ok: false, error: '缺少檔案名稱或內容' });
    }

    const ext = path.extname(filename).toLowerCase();
    if (!SUPPORTED_EXTS.has(ext)) {
      return res.status(400).json({ ok: false, error: '僅支援 .txt, .epub, .pdf, .mobi, .azw3, .cbz 格式' });
    }

    const targetDir = folder ? resolveSafeChildPath(NOVELS_DIR, folder) : NOVELS_DIR;
    if (!targetDir) {
      return res.status(400).json({ ok: false, error: '不合法的資料夾路徑' });
    }

    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    const safeFilename = path.basename(filename);
    const targetPath = path.join(targetDir, safeFilename);
    const buffer = Buffer.from(base64Data, 'base64');
    fs.writeFileSync(targetPath, buffer);

    // Update index incrementally so newly uploaded book appears immediately without full 50k+ rescan
    const uploadedItem = buildLocalBookItem(NOVELS_DIR, targetPath, safeFilename);
    const nowMs = Date.now();
    uploadedItem.mtime = new Date(nowMs).toISOString();
    cachedFolderMtimes[uploadedItem.folder] = nowMs;
    if (Array.isArray(cachedNovelsIndex)) {
      const existingIdx = cachedNovelsIndex.findIndex((x) => x._id === uploadedItem._id);
      if (existingIdx >= 0) cachedNovelsIndex[existingIdx] = uploadedItem;
      else cachedNovelsIndex.unshift(uploadedItem);
      rebuildLibraryDerivedIndex(cachedNovelsIndex);
      saveDiskIndexCache(cachedNovelsIndex, cachedFolderMtimes);
    } else {
      refreshNovelsIndexInBackground().catch(() => {});
    }

    res.json({
      ok: true,
      message: `已成功儲存至 NAS 書庫：${safeFilename}`
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * 7. Multi-Device Online Reading Record Sync (GET & POST)
 */
app.get('/api/sync', async (req, res) => {
  try {
    const syncKey = req.query.syncKey || req.headers['x-sync-key'] || 'default';
    const store = loadSyncStore();
    const profile = getProfileData(store, syncKey);

    // If WebDAV sync is also active and local profile is empty, try loading from WebDAV
    const cfg = loadNasConfig();
    if (
      Object.keys(profile.progress).length === 0 &&
      cfg.enableWebdav &&
      cfg.webdavUrl
    ) {
      try {
        const remoteStore = await loadWebdavSyncJson({
          url: cfg.webdavUrl,
          username: cfg.webdavUsername,
          password: cfg.webdavPassword,
          basePath: cfg.webdavBasePath
        });
        if (remoteStore && remoteStore.profiles && remoteStore.profiles[syncKey]) {
          store.profiles[syncKey] = remoteStore.profiles[syncKey];
          saveSyncStore(store);
        }
      } catch (_) {
        // Ignore remote sync fetch error
      }
    }

    res.json({
      ok: true,
      syncKey,
      data: getProfileData(store, syncKey)
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/sync', async (req, res) => {
  try {
    const syncKey = req.body.syncKey || req.headers['x-sync-key'] || 'default';
    const { progress, bookmarks, annotations, bookStatus, settings, singleProgress } = req.body;

    const store = loadSyncStore();
    const profile = getProfileData(store, syncKey);

    // Merge single book progress update (most common during reading)
    if (singleProgress && singleProgress.bookId) {
      const existing = profile.progress[singleProgress.bookId];
      if (
        !existing ||
        !existing.updatedAt ||
        new Date(singleProgress.updatedAt || Date.now()) >= new Date(existing.updatedAt)
      ) {
        profile.progress[singleProgress.bookId] = {
          ...existing,
          ...singleProgress,
          updatedAt: singleProgress.updatedAt || new Date().toISOString()
        };
      }
    }

    // Merge full progress map if provided
    if (progress && typeof progress === 'object') {
      for (const [bId, item] of Object.entries(progress)) {
        const existing = profile.progress[bId];
        if (
          !existing ||
          !existing.updatedAt ||
          new Date(item.updatedAt || 0) >= new Date(existing.updatedAt)
        ) {
          profile.progress[bId] = { ...existing, ...item };
        }
      }
    }

    // Merge bookmarks map if provided
    if (bookmarks && typeof bookmarks === 'object') {
      profile.bookmarks = {
        ...profile.bookmarks,
        ...bookmarks
      };
    }

    // Merge annotations (highlights, notes, handwriting ink strokes) if provided
    if (annotations && typeof annotations === 'object') {
      profile.annotations = {
        ...(profile.annotations || {}),
        ...annotations
      };
    }

    // Merge bookStatus classification (pubStatus & readStatus) if provided
    if (bookStatus && typeof bookStatus === 'object') {
      if (!profile.bookStatus) profile.bookStatus = {};
      for (const [bId, item] of Object.entries(bookStatus)) {
        if (!item || typeof item !== 'object') continue;
        const existing = profile.bookStatus[bId];
        if (
          !existing ||
          !existing.updatedAt ||
          new Date(item.updatedAt || 0) >= new Date(existing.updatedAt)
        ) {
          profile.bookStatus[bId] = {
            ...existing,
            ...item
          };
        }
      }
    }

    // Merge reader settings if provided
    if (settings && typeof settings === 'object') {
      profile.settings = {
        ...profile.settings,
        ...settings
      };
    }

    profile.updatedAt = new Date().toISOString();
    saveSyncStore(store);

    // Mirror asynchronously to WebDAV NAS folder if configured
    const cfg = loadNasConfig();
    if (cfg.enableWebdav && cfg.webdavUrl) {
      saveWebdavSyncJson(
        {
          url: cfg.webdavUrl,
          username: cfg.webdavUsername,
          password: cfg.webdavPassword,
          basePath: cfg.webdavBasePath
        },
        store
      ).catch(() => {});
    }

    res.json({
      ok: true,
      syncKey,
      updatedAt: profile.updatedAt,
      data: profile
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * 8. NAS & WebDAV Connection Configuration API
 */
app.get('/api/config', (req, res) => {
  const cfg = loadNasConfig();
  res.json({
    ok: true,
    config: {
      novelsDir: NOVELS_DIR,
      webdavUrl: cfg.webdavUrl,
      webdavUsername: cfg.webdavUsername,
      webdavHasPassword: Boolean(cfg.webdavPassword),
      webdavBasePath: cfg.webdavBasePath || '/',
      enableWebdav: Boolean(cfg.enableWebdav)
    }
  });
});

app.post('/api/config', async (req, res) => {
  try {
    const {
      webdavUrl,
      webdavUsername,
      webdavPassword,
      webdavBasePath,
      enableWebdav
    } = req.body;

    const current = loadNasConfig();
    const nextUrl = webdavUrl !== undefined ? String(webdavUrl).trim() : current.webdavUrl;
    if (nextUrl) {
      try {
        validateWebdavUrl(nextUrl);
      } catch (valErr) {
        return res.status(400).json({ ok: false, error: valErr.message });
      }
    }

    const currentOrigin = getWebdavOrigin(current.webdavUrl);
    const nextOrigin = getWebdavOrigin(nextUrl);
    const originChanged = Boolean(nextOrigin && currentOrigin && nextOrigin !== currentOrigin);

    const hasNewPassword = webdavPassword !== undefined && webdavPassword !== '********';
    if (originChanged && !hasNewPassword && current.webdavPassword) {
      return res.status(400).json({
        ok: false,
        error: '變更 WebDAV 伺服器位址時，基於安全原則不可沿用舊密碼，請重新輸入密碼'
      });
    }

    const updated = saveNasConfig({
      webdavUrl: nextUrl,
      webdavUsername: webdavUsername !== undefined ? String(webdavUsername).trim() : current.webdavUsername,
      webdavPassword: hasNewPassword ? String(webdavPassword) : originChanged ? '' : current.webdavPassword,
      webdavBasePath: webdavBasePath !== undefined ? String(webdavBasePath).trim() || '/' : current.webdavBasePath,
      enableWebdav: enableWebdav !== undefined ? Boolean(enableWebdav) : current.enableWebdav
    });

    // Clear cache when config changes
    parsedBookCache.clear();
    rawBufferCache.clear();
    rawBufferCacheBytes = 0;
    convertedTocCache.clear();
    convertedChapterCache.clear();
    convertedTitleCache.clear();
    clearZipCache();
    clearWebdavListCache();

    res.json({
      ok: true,
      message: 'NAS 連線設定已儲存',
      config: {
        novelsDir: NOVELS_DIR,
        webdavUrl: updated.webdavUrl,
        webdavUsername: updated.webdavUsername,
        webdavHasPassword: Boolean(updated.webdavPassword),
        webdavBasePath: updated.webdavBasePath,
        enableWebdav: updated.enableWebdav
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/webdav/test', async (req, res) => {
  try {
    const current = loadNasConfig();
    const targetUrl = String(req.body.webdavUrl || current.webdavUrl || '').trim();
    if (!targetUrl) {
      return res.status(400).json({ ok: false, error: '請輸入 WebDAV 伺服器網址' });
    }

    validateWebdavUrl(targetUrl);

    const currentOrigin = getWebdavOrigin(current.webdavUrl);
    const targetOrigin = getWebdavOrigin(targetUrl);
    const sameOriginAsSaved = Boolean(currentOrigin && targetOrigin && currentOrigin === targetOrigin);
    const providedPassword =
      req.body.webdavPassword && req.body.webdavPassword !== '********'
        ? String(req.body.webdavPassword)
        : '';

    // Never forward stored WebDAV credentials to a different host/origin (prevents SSRF credential theft)
    if (!sameOriginAsSaved && !providedPassword && req.body.webdavPassword === '********') {
      return res.status(400).json({
        ok: false,
        error: '基於安全原則，測試不同主機時不可沿用已儲存的 WebDAV 密碼，請重新輸入密碼'
      });
    }

    const testCfg = {
      url: targetUrl,
      username:
        req.body.webdavUsername !== undefined
          ? String(req.body.webdavUsername).trim()
          : sameOriginAsSaved
          ? String(current.webdavUsername || '').trim()
          : '',
      password: providedPassword || (sameOriginAsSaved ? String(current.webdavPassword || '') : ''),
      basePath: String(req.body.webdavBasePath || current.webdavBasePath || '/').trim()
    };

    const files = await listWebdavNovels(testCfg, '/', 0, 1, { bypassCache: true });
    res.json({
      ok: true,
      message: `連線成功！在目標資料夾偵測到 ${files.length} 本小說檔案。`,
      count: files.length
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: `WebDAV 連線測試失敗：${err.message}` });
  }
});

// Express global error middleware (prevents malformed URI / body parser errors from crashing process)
app.use((err, req, res, next) => {
  if (!err) return next();
  console.error(`[HTTP Error] ${req?.method || 'REQ'} ${req?.originalUrl || ''}:`, err.message || err);
  if (res.headersSent || res.writableEnded) return;
  res.status(err.status || err.statusCode || 500).json({
    ok: false,
    error: err.message || '伺服器內部錯誤'
  });
});

if (require.main === module) {
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`====================================================`);
    console.log(`📚 雲端書閣 NAS 小說閱讀平台已啟動`);
    console.log(`🌐 存取網址: http://localhost:${PORT}`);
    console.log(`📂 本機 NAS 掛載書庫路徑: ${NOVELS_DIR}`);
    console.log(`💾 閱讀紀錄同步儲存路徑: ${DATA_DIR}`);
    console.log(`====================================================`);
    loadDiskIndexCache();
    refreshNovelsIndexInBackground().catch(() => {});
  });

  server.on('error', (err) => {
    console.error('[Server Error]', err);
    if (err && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
      process.exit(1);
    }
  });

  // Prevent transient client socket drops, bad files, or WebDAV timeouts from crashing container
  process.on('uncaughtException', (err) => {
    console.error(`[UncaughtException ${new Date().toISOString()}]`, err && err.stack ? err.stack : err);
  });

  process.on('unhandledRejection', (reason) => {
    console.error(`[UnhandledRejection ${new Date().toISOString()}]`, reason && reason.stack ? reason.stack : reason);
  });

  // Graceful shutdown for Synology Container Manager / Docker stop & restart -> exits with code 0
  let shuttingDown = false;
  function gracefulShutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Shutdown] Received ${signal}, flushing sync data and closing server cleanly...`);
    flushSyncStoreSync();
    const forceTimer = setTimeout(() => {
      process.exit(0);
    }, 3000);
    forceTimer.unref();
    server.close(() => {
      clearTimeout(forceTimer);
      process.exit(0);
    });
  }

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

module.exports = {
  app,
  resolveSafeChildPath,
  verifyAccessPin,
  getRequestWebdavConfig
};
