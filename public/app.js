/**
 * 雲端書閣 (Cloud Book Sanctuary) — NAS 私人小說線上閱讀平台
 * Supports:
 * 1. NAS Backend Server Mode (Docker / Node.js mounted /novels + WebDAV proxy + /api/sync)
 * 2. Direct WebDAV / Static GitHub Pages Mode (In-memory streaming + WebDAV .novel-reader-sync.json)
 * 3. Real-time Simplified-to-Traditional Chinese conversion (OpenCC s2twp / s2t / none)
 */

(function () {
  'use strict';

  // ==========================================================================
  // 1. Dynamic Vendor Loaders & Lazy OpenCC Converter / Boolean Search Compiler
  // ==========================================================================
  const vendorLoadPromises = Object.create(null);

  function loadVendorScript(src) {
    if (vendorLoadPromises[src]) return vendorLoadPromises[src];
    const p = new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[data-vendor-src="${src}"]`);
      if (existing && existing.dataset.loaded === '1') {
        resolve();
        return;
      }
      const script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.dataset.vendorSrc = src;
      script.onload = () => {
        script.dataset.loaded = '1';
        resolve();
      };
      script.onerror = () => {
        delete vendorLoadPromises[src];
        script.remove();
        reject(new Error(`無法載入元件：${src}`));
      };
      document.head.appendChild(script);
    });
    vendorLoadPromises[src] = p;
    return p;
  }

  function ensureOpenCC() {
    if (window.OpenCC && window.OpenCC.Converter) {
      return Promise.resolve(window.OpenCC);
    }
    return loadVendorScript('./vendor/opencc-cn2t.js').then(() => window.OpenCC || null);
  }

  function ensureJSZip() {
    if (window.JSZip) {
      return Promise.resolve(window.JSZip);
    }
    return loadVendorScript('./vendor/jszip.min.js').then(() => window.JSZip || null);
  }

  const openccConverters = {
    s2twp: undefined,
    s2t: undefined,
    t2s: undefined
  };

  function getOpenCCConverter(mode) {
    if (!mode || mode === 'none') return null;
    const key = mode === 's2t' ? 's2t' : mode === 't2s' ? 't2s' : 's2twp';
    if (!window.OpenCC || !window.OpenCC.Converter) return null;
    if (openccConverters[key] !== undefined) {
      return openccConverters[key];
    }
    const spec =
      key === 's2t'
        ? { from: 'cn', to: 'tw' }
        : key === 't2s'
        ? { from: 'tw', to: 'cn' }
        : { from: 'cn', to: 'twp' };
    // Avoid exception spam when vendor opencc-cn2t.js lacks `tw -> cn` dictionary
    const locale = window.OpenCC.Locale;
    if (
      locale &&
      locale.from &&
      locale.to &&
      (!locale.from[spec.from] || !locale.to[spec.to])
    ) {
      openccConverters[key] = null;
      return null;
    }
    try {
      openccConverters[key] = window.OpenCC.Converter(spec);
    } catch (_) {
      openccConverters[key] = null;
    }
    return openccConverters[key];
  }

  function convertStr(text, mode) {
    if (!text || typeof text !== 'string') return '';
    const activeMode = mode || state.settings.convertMode || 's2twp';
    if (activeMode === 'none') return text;
    const fn = getOpenCCConverter(activeMode);
    if (fn) return fn(text);
    if (activeMode === 's2t') {
      const fallback = getOpenCCConverter('s2twp');
      if (fallback) return fallback(text);
    }
    return text;
  }

  /**
   * Client-side boolean query compiler:
   * Supports AND (space, &, &&, AND), OR (|, ||, OR), NOT (-, !, NOT), and parentheses ()
   * with automatic Simplified/Traditional cross-matching.
   */
  function compileBooleanQueryClient(rawQuery) {
    if (!rawQuery || typeof rawQuery !== 'string' || !rawQuery.trim()) {
      return () => true;
    }

    const normalized = rawQuery
      .replace(/（/g, '(')
      .replace(/）/g, ')')
      .replace(/｜/g, '|')
      .replace(/＆/g, '&')
      .replace(/！/g, '!')
      .trim();

    const tokens = [];
    let i = 0;
    const len = normalized.length;

    while (i < len) {
      const ch = normalized[i];
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      if (ch === '(') {
        tokens.push({ type: 'LPAREN' });
        i++;
        continue;
      }
      if (ch === ')') {
        tokens.push({ type: 'RPAREN' });
        i++;
        continue;
      }
      if (ch === '|') {
        if (normalized[i + 1] === '|') i += 2;
        else i++;
        tokens.push({ type: 'OR' });
        continue;
      }
      if (ch === '&') {
        if (normalized[i + 1] === '&') i += 2;
        else i++;
        tokens.push({ type: 'AND' });
        continue;
      }
      if (ch === '!' || (ch === '-' && i + 1 < len && !/\s/.test(normalized[i + 1]))) {
        tokens.push({ type: 'NOT' });
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const quoteChar = ch;
        i++;
        let phrase = '';
        while (i < len && normalized[i] !== quoteChar) {
          phrase += normalized[i];
          i++;
        }
        if (i < len && normalized[i] === quoteChar) i++;
        if (phrase) tokens.push({ type: 'TERM', value: phrase });
        continue;
      }

      let word = '';
      while (
        i < len &&
        !/\s/.test(normalized[i]) &&
        normalized[i] !== '(' &&
        normalized[i] !== ')' &&
        normalized[i] !== '|' &&
        normalized[i] !== '&'
      ) {
        word += normalized[i];
        i++;
      }
      if (!word) continue;

      const upper = word.toUpperCase();
      if (upper === 'AND') tokens.push({ type: 'AND' });
      else if (upper === 'OR') tokens.push({ type: 'OR' });
      else if (upper === 'NOT') tokens.push({ type: 'NOT' });
      else tokens.push({ type: 'TERM', value: word });
    }

    if (tokens.length === 0) return () => true;

    const expanded = [];
    for (let idx = 0; idx < tokens.length; idx++) {
      const curr = tokens[idx];
      const prev = expanded[expanded.length - 1];
      if (prev) {
        const prevIsExprEnd = prev.type === 'TERM' || prev.type === 'RPAREN';
        const currIsExprStart =
          curr.type === 'TERM' || curr.type === 'LPAREN' || curr.type === 'NOT';
        if (prevIsExprEnd && currIsExprStart) {
          expanded.push({ type: 'AND' });
        }
      }
      expanded.push(curr);
    }

    function createTermPredicate(rawTerm) {
      const base = rawTerm.toLowerCase();
      const set = new Set([base]);
      const cS2TWP = getOpenCCConverter('s2twp');
      const cS2T = getOpenCCConverter('s2t');
      const cT2S = getOpenCCConverter('t2s');
      if (cS2TWP) set.add(cS2TWP(base).toLowerCase());
      if (cS2T) set.add(cS2T(base).toLowerCase());
      if (cT2S) set.add(cT2S(base).toLowerCase());
      const variants = Array.from(set).filter(Boolean);
      return (haystackLower) => {
        for (let v = 0; v < variants.length; v++) {
          if (haystackLower.includes(variants[v])) return true;
        }
        return false;
      };
    }

    let pos = 0;
    function parseExpr() {
      let left = parseOrExpr();
      while (pos < expanded.length && expanded[pos].type === 'AND') {
        pos++;
        const right = parseOrExpr();
        const prevLeft = left;
        left = (h) => prevLeft(h) && right(h);
      }
      return left;
    }
    function parseOrExpr() {
      let left = parseNotExpr();
      while (pos < expanded.length && expanded[pos].type === 'OR') {
        pos++;
        const right = parseNotExpr();
        const prevLeft = left;
        left = (h) => prevLeft(h) || right(h);
      }
      return left;
    }
    function parseNotExpr() {
      if (pos < expanded.length && expanded[pos].type === 'NOT') {
        pos++;
        const operand = parseNotExpr();
        return (h) => !operand(h);
      }
      return parsePrimary();
    }
    function parsePrimary() {
      if (pos >= expanded.length) return () => true;
      const tok = expanded[pos];
      if (tok.type === 'LPAREN') {
        pos++;
        const inner = parseExpr();
        if (pos < expanded.length && expanded[pos].type === 'RPAREN') pos++;
        return inner;
      }
      if (tok.type === 'TERM') {
        pos++;
        return createTermPredicate(tok.value);
      }
      pos++;
      return parsePrimary();
    }

    try {
      return parseExpr();
    } catch (_) {
      const preds = rawQuery.trim().split(/\s+/).filter(Boolean).map(createTermPredicate);
      return (h) => preds.every((fn) => fn(h));
    }
  }

  // ==========================================================================
  // 2. Application State & Local Cache
  // ==========================================================================
  const STORAGE_KEYS = {
    SYNC_KEY: 'novel_reader_sync_key',
    CUSTOM_API: 'novel_reader_custom_api',
    WEBDAV_CFG: 'novel_reader_webdav_cfg',
    LOCAL_SYNC_CACHE: 'novel_reader_sync_cache',
    LIBRARY_SNAPSHOT: 'novel_reader_library_snapshot_v1'
  };

  const state = {
    serverAvailable: false,
    connectionMode: 'checking', // 'nas-server' | 'webdav-direct' | 'static-demo'
    customApiUrl: localStorage.getItem(STORAGE_KEYS.CUSTOM_API) || '',
    syncKey: localStorage.getItem(STORAGE_KEYS.SYNC_KEY) || 'default',
    webdavConfig: loadLocalJson(STORAGE_KEYS.WEBDAV_CFG, {
      enableWebdav: false,
      webdavUrl: '',
      webdavUsername: '',
      webdavPassword: '',
      webdavBasePath: '/'
    }),

    books: [],
    inMemoryBooks: new Map(), // For static/WebDAV direct mode parsed books
    bookTocCache: new Map(), // LRU client cache: `${bookId}:${convertMode}` -> book TOC
    chapterCache: new Map(), // LRU client cache: `${bookId}:${chIdx}:${convertMode}` -> chapter
    inFlightPrefetches: new Map(),
    libraryScrollY: 0,
    selectedFolder: 'ALL',
    selectedFormat: 'ALL',
    selectedPubStatus: 'ALL',
    selectedReadStatus: 'ALL',
    offlineOnly: false,
    offlineBookIds: new Set(),
    offlineMetaMap: new Map(),
    downloadingBook: null,
    statusCounts: null,
    selectionMode: false,
    selectedBookIds: new Set(),
    editingStatusBookId: null,
    sortBy: 'recent',
    searchQuery: '',
    currentPage: 1,
    pageSize: 60,
    totalPages: 1,
    totalBooksCount: 0,
    folderCountsMap: {},
    folderEntries: [],

    // Synced User Data
    progress: {},
    bookmarks: {},
    annotations: {}, // { [bookId]: { highlights: [...], strokes: { [chIdx]: [...] } } }
    bookStatus: {},  // { [bookId]: { pubStatus?, readStatus?, updatedAt } }
    settings: {
      theme: 'sepia',
      fontSize: 19,
      lineHeight: 1.85,
      fontFamily: 'serif',
      maxWidth: 760,
      convertMode: 's2twp',
      writingMode: 'horizontal', // 'horizontal' | 'vertical'
      pdfReflowMode: 'reflow',   // 'reflow' (智慧重排) | 'raw' (原始斷行) | 'native' (原版 PDF)
      comicMode: 'scroll',       // 'scroll' (條漫捲動) | 'single' (單頁翻頁) | 'double' (雙頁對開)
      comicDirection: 'rtl',     // 'rtl' (日漫右至左) | 'ltr' (左至右)
      comicFit: 'fit-width',     // 'fit-width' | 'fit-contain' | 'original'
      comicVolumeFlip: true,     // 漫畫模式支援音量鍵／EinkBro 音量鍵翻頁
      einkMode: 'auto',          // 'auto' (偵測 EinkBro/BOOX) | 'on' | 'off'
      bottomSafePx: 'auto',      // 'auto' | 0 | 64 | 96 | 128 (EInkBro 底部工具列避讓留白)
      einkStylusOnly: false,     // BOOX 電磁筆防誤觸：僅限 pen 指標畫線，手指保留捲動
      pageTurnerMode: 'page',    // 'page' (標準頁內翻頁) | 'swapped' (反轉握持) | 'chapter' (整章切換)
      microGripMode: 'standard', // 'standard' (標準橫握) | 'right_hand' (右手直握) | 'left_hand' (左手直握)
      pageTurnerNextKey: '',     // Learned custom key token "code|key|keyCode|label"
      pageTurnerPrevKey: '',     // Learned custom key token "code|key|keyCode|label"
      pageTurnerRefreshKey: '',  // Learned custom ghost-refresh key token "code|key|keyCode|label"
      clickFlip: 'both',         // 'both' | 'left_next' | 'next_only' | 'off'
      autoFlipIntervalSec: 8,    // 自動翻頁間隔秒數 (1 ~ 120 秒)
      autoFlipRefreshEvery: 'auto' // 自動翻頁刷殘影頻率: 'auto' (墨水屏每5頁) | 0 (關閉) | 1 | 3 | 5 | 10
    },

    // Active Reader Session & Annotation Tools
    currentBook: null,      // { id, title, originalTitle, author, totalChapters, chapters: [...] }
    currentChapter: null,   // { index, title, originalTitle, content, rawLineContent, blocks, wordCount, prevIndex, nextIndex }
    pdfViewMode: 'reflow',  // 'reflow' | 'raw' | 'native'
    comicCurrentPage: 0,
    currentComicPages: [],
    comicBlobUrls: [],
    comicBlobChapterKey: null,
    comicResolvedChapterUrls: new Map(),
    activeDrawerTab: 'toc',
    tocSearchQuery: '',
    isRestoringScroll: false,
    readerFullscreen: false,
    nativeFullscreenEntered: false,
    autoFlipActive: false,
    autoFlipNextTickAt: 0,
    autoFlipPageCount: 0,
    annotToolbarOpen: false,
    annotTool: 'read',      // 'read' | 'highlighter' | 'pen' | 'eraser'
    annotColor: 'yellow',   // 'yellow' | 'green' | 'blue' | 'pink'
    pendingSelectionText: '',
    editingHighlightId: null,
    learningTurnerTarget: null // null | 'next' | 'prev' | 'refresh'
  };

  const AUTO_FLIP_MIN_SEC = 1;
  const AUTO_FLIP_MAX_SEC = 120;
  const AUTO_FLIP_DEFAULT_SEC = 8;
  let autoFlipTimerId = null;
  let autoFlipCountdownTimerId = null;
  let autoFlipAdvanceFn = null;
  let ghostRefreshTimers = [];

  function normalizeAutoFlipInterval(raw, fallback = AUTO_FLIP_DEFAULT_SEC) {
    const num = Number(raw);
    if (!Number.isFinite(num) || String(raw ?? '').trim() === '') {
      return fallback;
    }
    const rounded = Math.round(num);
    return Math.max(AUTO_FLIP_MIN_SEC, Math.min(AUTO_FLIP_MAX_SEC, rounded));
  }

  function formatAutoFlipIntervalLabel(sec) {
    const s = normalizeAutoFlipInterval(sec);
    if (s >= 60) {
      const mins = Math.floor(s / 60);
      const rem = s % 60;
      return rem === 0 ? `${mins} 分` : `${mins} 分 ${rem} 秒`;
    }
    return `${s} 秒`;
  }

  function computeAutoFlipRemainingSec(nextTickAt, now, intervalSec) {
    const safeInterval = normalizeAutoFlipInterval(intervalSec);
    if (!Number.isFinite(nextTickAt) || nextTickAt <= 0) return safeInterval;
    const diffMs = Math.max(0, nextTickAt - now);
    return Math.max(1, Math.min(safeInterval, Math.ceil(diffMs / 1000)));
  }

  function shouldPauseAutoFlipTick(ctx) {
    if (!ctx || !ctx.readerActive) return true;
    if (ctx.isHidden) return true;
    if (ctx.drawerOpen) return true;
    if (ctx.modalOpen) return true;
    if (ctx.annotTool && ctx.annotTool !== 'read') return true;
    return false;
  }

  function normalizeGhostRefreshSetting(raw) {
    if (raw === undefined || raw === null || raw === '' || raw === 'auto') return 'auto';
    if (raw === 0 || raw === '0' || raw === 'off' || raw === false) return 0;
    const num = Math.floor(Number(raw));
    if (!Number.isFinite(num) || num <= 0) return 0;
    return Math.min(50, Math.max(1, num));
  }

  function resolveGhostRefreshEvery(pref, einkActive) {
    const norm = normalizeGhostRefreshSetting(pref);
    if (norm === 0) return 0;
    if (norm === 'auto') return einkActive ? 5 : 0;
    return norm;
  }

  function shouldTriggerGhostRefresh(pageCount, pref, einkActive) {
    const every = resolveGhostRefreshEvery(pref, einkActive);
    if (every <= 0) return false;
    const count = Math.floor(Number(pageCount) || 0);
    return count > 0 && count % every === 0;
  }

  function formatGhostRefreshLabel(pref, einkActive) {
    const norm = normalizeGhostRefreshSetting(pref);
    if (norm === 0) return '已關閉';
    if (norm === 'auto') {
      return einkActive ? '墨水屏自動（每 5 頁）' : '自動（僅墨水屏啟用）';
    }
    return norm === 1 ? '每 1 頁（每次翻頁）' : `每 ${norm} 頁`;
  }

  function clearGhostRefreshOverlay() {
    ghostRefreshTimers.forEach((id) => clearTimeout(id));
    ghostRefreshTimers = [];
    const overlay = document.getElementById('eink-ghost-refresh-overlay');
    if (overlay) {
      overlay.classList.remove('phase-black', 'phase-white');
    }
  }

  function triggerGhostRefresh(options = {}) {
    const overlay = document.getElementById('eink-ghost-refresh-overlay');
    if (!overlay) return false;
    clearGhostRefreshOverlay();

    const delayMs = Math.max(0, Number(options.delayMs) || 0);
    const blackMs = Math.max(40, Number(options.blackMs) || 95);
    const whiteMs = Math.max(40, Number(options.whiteMs) || 95);

    const runFlash = () => {
      const prevCount = parseInt(overlay.dataset.refreshCount || '0', 10) || 0;
      overlay.dataset.refreshCount = String(prevCount + 1);
      overlay.classList.remove('phase-white');
      overlay.classList.add('phase-black');

      const t1 = setTimeout(() => {
        overlay.classList.remove('phase-black');
        overlay.classList.add('phase-white');
        const t2 = setTimeout(() => {
          overlay.classList.remove('phase-black', 'phase-white');
        }, whiteMs);
        ghostRefreshTimers.push(t2);
      }, blackMs);
      ghostRefreshTimers.push(t1);
    };

    if (delayMs > 0) {
      const t0 = setTimeout(runFlash, delayMs);
      ghostRefreshTimers.push(t0);
    } else {
      runFlash();
    }
    return true;
  }

  function getAutoFlipIntervalSec() {
    return normalizeAutoFlipInterval(state.settings.autoFlipIntervalSec, AUTO_FLIP_DEFAULT_SEC);
  }

  function clearAutoFlipTimers() {
    if (autoFlipTimerId) {
      clearTimeout(autoFlipTimerId);
      autoFlipTimerId = null;
    }
    if (autoFlipCountdownTimerId) {
      clearInterval(autoFlipCountdownTimerId);
      autoFlipCountdownTimerId = null;
    }
  }

  function getAutoFlipPauseContext() {
    return {
      readerActive: Boolean(document.getElementById('reader-view')?.classList.contains('active')),
      isHidden: Boolean(document.hidden),
      drawerOpen: Boolean(document.getElementById('toc-drawer')?.classList.contains('open')),
      modalOpen: Boolean(document.querySelector('.modal-dialog.open')),
      annotTool: state.annotTool || 'read'
    };
  }

  function updateAutoFlipUI() {
    const intervalSec = getAutoFlipIntervalSec();
    const active = Boolean(state.autoFlipActive);
    const labelText = formatAutoFlipIntervalLabel(intervalSec);
    const einkOn = isEinkActive();
    const remaining = active
      ? einkOn
        ? intervalSec
        : computeAutoFlipRemainingSec(state.autoFlipNextTickAt, Date.now(), intervalSec)
      : intervalSec;

    const topBtn = document.getElementById('reader-auto-flip-btn');
    const topText = document.getElementById('reader-auto-flip-text');
    if (topBtn) {
      topBtn.classList.toggle('btn-pill-active', active);
      topBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    if (topText) {
      topText.textContent = active ? `⏸ ${remaining}s` : '▶ 自動';
    }

    const hudBtn = document.getElementById('fullscreen-hud-auto-flip-btn');
    if (hudBtn) {
      hudBtn.classList.toggle('is-active', active);
      hudBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
      hudBtn.textContent = active ? `⏸ ${remaining}s` : '▶ 自動';
    }

    const statusEl = document.getElementById('auto-flip-status-label');
    if (statusEl) {
      statusEl.textContent = active ? `進行中 · 每 ${labelText}` : `已關閉 · ${labelText}`;
    }

    const settingsToggleBtn = document.getElementById('settings-auto-flip-toggle-btn');
    if (settingsToggleBtn) {
      settingsToggleBtn.classList.toggle('is-active', active);
      settingsToggleBtn.textContent = active
        ? `⏸ 暫停自動翻頁（每 ${labelText}）`
        : `▶ 開始自動翻頁（每 ${labelText}）`;
    }

    const slider = document.getElementById('auto-flip-slider');
    if (slider && document.activeElement !== slider) {
      slider.value = String(Math.min(60, Math.max(1, intervalSec)));
    }

    const input = document.getElementById('auto-flip-interval-input');
    if (input && document.activeElement !== input) {
      input.value = String(intervalSec);
    }

    document.querySelectorAll('[data-auto-flip-sec]').forEach((btn) => {
      btn.classList.toggle('active', parseInt(btn.dataset.autoFlipSec, 10) === intervalSec);
    });

    const ghostPref = normalizeGhostRefreshSetting(state.settings.autoFlipRefreshEvery);
    const ghostLabel = document.getElementById('auto-flip-ghost-refresh-label');
    if (ghostLabel) {
      ghostLabel.textContent = formatGhostRefreshLabel(ghostPref, einkOn);
    }
    document.querySelectorAll('[data-auto-flip-refresh]').forEach((btn) => {
      const optVal = normalizeGhostRefreshSetting(btn.dataset.autoFlipRefresh);
      btn.classList.toggle('active', optVal === ghostPref);
    });
  }

  function scheduleNextAutoFlipTick() {
    clearAutoFlipTimers();
    if (!state.autoFlipActive) return;

    const intervalSec = getAutoFlipIntervalSec();
    const delayMs = intervalSec * 1000;
    state.autoFlipNextTickAt = Date.now() + delayMs;
    updateAutoFlipUI();

    if (!isEinkActive()) {
      autoFlipCountdownTimerId = setInterval(() => {
        if (!state.autoFlipActive) {
          clearAutoFlipTimers();
          return;
        }
        updateAutoFlipUI();
      }, 500);
    }

    autoFlipTimerId = setTimeout(() => {
      if (!state.autoFlipActive) return;
      if (shouldPauseAutoFlipTick(getAutoFlipPauseContext())) {
        scheduleNextAutoFlipTick();
        return;
      }
      const advanced = typeof autoFlipAdvanceFn === 'function' ? autoFlipAdvanceFn() : false;
      if (!advanced) {
        stopAutoFlip({ silent: true });
        showToast('已讀至全書末尾，自動翻頁已停止');
        return;
      }
      state.autoFlipPageCount = (state.autoFlipPageCount || 0) + 1;
      if (
        shouldTriggerGhostRefresh(
          state.autoFlipPageCount,
          state.settings.autoFlipRefreshEvery,
          isEinkActive()
        )
      ) {
        triggerGhostRefresh({ delayMs: 60 });
      }
      scheduleNextAutoFlipTick();
    }, delayMs);
  }

  function resetAutoFlipCountdown() {
    if (!state.autoFlipActive) return;
    scheduleNextAutoFlipTick();
  }

  function startAutoFlip(options = {}) {
    if (!document.getElementById('reader-view')?.classList.contains('active') || !state.currentBook) {
      return false;
    }
    state.autoFlipActive = true;
    state.autoFlipPageCount = 0;
    scheduleNextAutoFlipTick();
    if (!options.silent) {
      const ghostEvery = resolveGhostRefreshEvery(
        state.settings.autoFlipRefreshEvery,
        isEinkActive()
      );
      const ghostHint = ghostEvery > 0 ? `，每 ${ghostEvery} 頁自動刷殘影` : '';
      showToast(
        `▶ 已開啟自動翻頁（每 ${formatAutoFlipIntervalLabel(getAutoFlipIntervalSec())} 翻頁${ghostHint}）`
      );
    }
    return true;
  }

  function stopAutoFlip(options = {}) {
    const wasActive = Boolean(state.autoFlipActive);
    state.autoFlipActive = false;
    state.autoFlipNextTickAt = 0;
    state.autoFlipPageCount = 0;
    clearAutoFlipTimers();
    clearGhostRefreshOverlay();
    updateAutoFlipUI();
    if (wasActive && !options.silent) {
      showToast('⏸ 已暫停自動翻頁');
    }
  }

  function toggleAutoFlip() {
    if (state.autoFlipActive) {
      stopAutoFlip();
    } else {
      startAutoFlip();
    }
  }

  function setAutoFlipInterval(rawSec, options = {}) {
    const nextSec = normalizeAutoFlipInterval(rawSec, getAutoFlipIntervalSec());
    state.settings.autoFlipIntervalSec = nextSec;
    if (state.autoFlipActive) {
      scheduleNextAutoFlipTick();
    } else {
      updateAutoFlipUI();
    }
    pushCloudSync();
    if (!options.silent) {
      showToast(`⏱️ 自動翻頁時間已設為每 ${formatAutoFlipIntervalLabel(nextSec)}`);
    }
    return nextSec;
  }

  function setAutoFlipRefreshEvery(rawVal, options = {}) {
    const nextPref = normalizeGhostRefreshSetting(rawVal);
    state.settings.autoFlipRefreshEvery = nextPref;
    state.autoFlipPageCount = 0;
    updateAutoFlipUI();
    pushCloudSync();
    if (!options.silent) {
      showToast(`✨ 自動刷殘影已設為：${formatGhostRefreshLabel(nextPref, isEinkActive())}`);
    }
    return nextPref;
  }

  function isEinkBrowserUA() {
    return /EinkBro|Onyx|BOOX|Note\s*Air|Tab\s*(?:Ultra|X)|Go\s*(?:Color|10)|Palma|Poke|Leaf|Nova|Mira/i.test(navigator.userAgent || '');
  }

  function isLikelyAndroidOrEink() {
    if (isEinkBrowserUA()) return true;
    const ua = navigator.userAgent || '';
    if (/Android|Mobile|Tablet|iPad/i.test(ua)) return true;
    try {
      if (
        (navigator.maxTouchPoints || 0) > 0 &&
        window.matchMedia &&
        window.matchMedia('(pointer: coarse)').matches
      ) {
        return true;
      }
    } catch (_) {}
    return false;
  }

  function isEinkActive() {
    const mode = state.settings.einkMode || 'auto';
    if (mode === 'on') return true;
    if (mode === 'off') return false;
    return isEinkBrowserUA();
  }

  function getEffectiveBottomSafePx() {
    if (state.readerFullscreen) return 0;
    const pref = state.settings.bottomSafePx;
    if (pref === 0 || pref === '0') return 0;
    const num = Number(pref);
    if (Number.isFinite(num) && num > 0) return num;
    if (isEinkActive()) return 104;
    return 0;
  }

  function getEffectiveViewportHeight() {
    const innerH = window.innerHeight || document.documentElement.clientHeight || 0;
    const vvH =
      window.visualViewport && window.visualViewport.height > 0
        ? Math.round(window.visualViewport.height)
        : 0;
    if (innerH > 0 && vvH > 0) return Math.min(innerH, vvH);
    return innerH || vvH || 800;
  }

  function getEffectiveTopSafePx() {
    if (state.readerFullscreen) return 0;
    const topbar = document.getElementById('reader-topbar');
    if (!topbar || topbar.classList.contains('hidden-bar')) return 0;
    const rect = topbar.getBoundingClientRect();
    if (rect.height <= 0 || rect.bottom <= 0) return 0;
    return Math.max(0, Math.round(rect.bottom));
  }

  function getHorizontalReadingMetrics() {
    const viewportHeight = getEffectiveViewportHeight();
    const topSafePx = getEffectiveTopSafePx();
    const bottomSafePx = getEffectiveBottomSafePx();
    const visibleHeight = Math.max(200, viewportHeight - topSafePx - bottomSafePx);
    return { viewportHeight, topSafePx, bottomSafePx, visibleHeight };
  }

  function getScrollBehavior() {
    return isEinkActive() ? 'instant' : 'smooth';
  }

  function scrollWindowImmediate(topPx) {
    const y = Math.max(0, Math.round(Number(topPx) || 0));
    const root = document.documentElement;
    const prevBehavior = root.style.scrollBehavior;
    root.style.scrollBehavior = 'auto';
    try {
      window.scrollTo({ top: y, left: 0, behavior: 'instant' });
    } catch (_) {
      window.scrollTo(0, y);
    }
    if (Math.abs((window.scrollY || window.pageYOffset || 0) - y) > 2) {
      root.scrollTop = y;
      if (document.body) document.body.scrollTop = y;
    }
    root.style.scrollBehavior = prevBehavior;
  }

  function safeWindowScrollTo(topPx, behavior = 'auto') {
    const y = Math.max(0, Math.round(Number(topPx) || 0));
    if (behavior === 'instant' || behavior === 'auto') {
      scrollWindowImmediate(y);
      return;
    }
    try {
      window.scrollTo({ top: y, left: 0, behavior });
    } catch (_) {
      scrollWindowImmediate(y);
    }
  }

  function getPageFlipOverlapRatio() {
    return 0.90;
  }

  function formatTurnerKeyLabel(e) {
    const key = e.key || '';
    const code = e.code || '';
    if (key === ' ' || code === 'Space') return '空白鍵';
    if (key === 'ArrowRight') return '→ 右鍵';
    if (key === 'ArrowLeft') return '← 左鍵';
    if (key === 'ArrowDown') return '↓ 下鍵';
    if (key === 'ArrowUp') return '↑ 上鍵';
    if (key === 'PageDown' || code === 'PageDown') return 'PageDown';
    if (key === 'PageUp' || code === 'PageUp') return 'PageUp';
    if (key === 'AudioVolumeDown' || key === 'VolumeDown') return '音量-';
    if (key === 'AudioVolumeUp' || key === 'VolumeUp') return '音量+';
    if (key === 'MediaTrackNext') return '下一曲鍵';
    if (key === 'MediaTrackPrevious') return '上一曲鍵';
    if (key && key !== 'Unidentified') return key;
    if (code) return code;
    return `Key#${e.keyCode || e.which || 0}`;
  }

  function encodeTurnerKeyBinding(e) {
    const code = e.code || '';
    const key = e.key || '';
    const keyCode = e.keyCode || e.which || 0;
    const label = formatTurnerKeyLabel(e).replace(/\|/g, '/');
    return `${code}|${key}|${keyCode}|${label}`;
  }

  function getTurnerBindingLabel(savedToken) {
    if (!savedToken) return '未綁定';
    const parts = String(savedToken).split('|');
    return parts[3] || parts[1] || parts[0] || '已綁定';
  }

  function matchesTurnerBinding(e, savedToken) {
    if (!savedToken) return false;
    const [sCode = '', sKey = '', sKc = '0'] = String(savedToken).split('|');
    if (sCode.startsWith('GP:')) return false;
    if (sCode && e.code && sCode === e.code) return true;
    if (sKey && sKey !== 'Unidentified' && e.key && e.key === sKey) return true;
    const kc = e.keyCode || e.which || 0;
    if (sKc && Number(sKc) > 0 && kc === Number(sKc) && (!sKey || sKey === 'Unidentified' || e.key === 'Unidentified')) {
      return true;
    }
    return false;
  }

  function setLruCache(map, key, value, maxItems = 24) {
    if (!map) return;
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    if (map.size > maxItems) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
    }
  }

  function loadLocalJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function saveLocalCache() {
    try {
      localStorage.setItem(
        STORAGE_KEYS.LOCAL_SYNC_CACHE,
        JSON.stringify({
          syncKey: state.syncKey,
          progress: state.progress,
          bookmarks: state.bookmarks,
          annotations: state.annotations,
          bookStatus: state.bookStatus,
          settings: state.settings,
          updatedAt: new Date().toISOString()
        })
      );
    } catch (_) {}
  }

  // Restore cached sync data immediately for zero-flicker startup
  const cachedSync = loadLocalJson(STORAGE_KEYS.LOCAL_SYNC_CACHE, null);
  if (cachedSync) {
    if (cachedSync.progress) state.progress = cachedSync.progress;
    if (cachedSync.bookmarks) state.bookmarks = cachedSync.bookmarks;
    if (cachedSync.annotations) state.annotations = cachedSync.annotations;
    if (cachedSync.bookStatus) state.bookStatus = cachedSync.bookStatus;
    if (cachedSync.settings) {
      state.settings = { ...state.settings, ...cachedSync.settings };
    }
  }

  const PUB_STATUS_LABELS = {
    ongoing: '連載中',
    completed: '已完結',
    oneshot: '全一冊',
    hiatus: '斷尾'
  };

  const READ_STATUS_LABELS = {
    unread: '未讀',
    reading: '正在讀',
    finished: '已讀完',
    dropped: '棄追'
  };

  function deriveBookPubStatusClient(book) {
    if (!book) return '';
    const manual = state.bookStatus?.[book.id]?.pubStatus;
    if (manual && PUB_STATUS_LABELS[manual]) return manual;
    if (book.pubStatus && PUB_STATUS_LABELS[book.pubStatus] && !state.bookStatus?.[book.id]) {
      return book.pubStatus;
    }
    const target = `${book.originalFolder || book.folder || ''} ${book.filename || book.originalTitle || ''}`;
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

  function deriveBookReadStatusClient(book) {
    if (!book) return 'unread';
    const manual = state.bookStatus?.[book.id]?.readStatus;
    if (manual && READ_STATUS_LABELS[manual]) return manual;
    const prog = state.progress?.[book.id];
    if (prog) {
      const totalCh = Math.max(1, prog.totalChapters || 1);
      const chIdx = prog.chapterIndex || 0;
      const pct = prog.scrollPercent || 0;
      if (chIdx >= totalCh - 1 && pct >= 92) {
        return 'finished';
      }
      return 'reading';
    }
    if (book.readStatus && READ_STATUS_LABELS[book.readStatus] && !state.bookStatus?.[book.id]) {
      return book.readStatus;
    }
    return 'unread';
  }

  // ==========================================================================
  // 3. API & Network Helper (Supports NAS Server, Custom Backend URL & WebDAV)
  // ==========================================================================
  function getApiBase() {
    if (state.customApiUrl) {
      return state.customApiUrl.replace(/\/+$/, '');
    }
    return '';
  }

  function getApiHeaders(extra = {}) {
    const headers = {
      'Content-Type': 'application/json',
      'X-Sync-Key': state.syncKey || 'default',
      ...extra
    };
    if (state.webdavConfig && state.webdavConfig.enableWebdav && state.webdavConfig.webdavUrl) {
      try {
        const encoded = btoa(
          unescape(
            encodeURIComponent(
              JSON.stringify({
                url: state.webdavConfig.webdavUrl,
                username: state.webdavConfig.webdavUsername,
                password: state.webdavConfig.webdavPassword,
                basePath: state.webdavConfig.webdavBasePath || '/'
              })
            )
          )
        );
        headers['X-Webdav-Config'] = encoded;
      } catch (_) {}
    }
    return headers;
  }

  async function apiFetch(endpoint, options = {}) {
    const url = `${getApiBase()}${endpoint}`;
    const { timeoutMs = 20000, ...fetchOpts } = options;
    let timerId = null;
    let controller = null;
    if (timeoutMs > 0 && !fetchOpts.signal && !fetchOpts.keepalive && typeof AbortController !== 'undefined') {
      controller = new AbortController();
      timerId = setTimeout(() => controller.abort(), timeoutMs);
    }
    try {
      const res = await fetch(url, {
        ...fetchOpts,
        signal: fetchOpts.signal || (controller ? controller.signal : undefined),
        headers: getApiHeaders(fetchOpts.headers || {})
      });
      if (!res.ok) {
        let errMsg = `HTTP ${res.status}`;
        try {
          const errData = await res.json();
          if (errData && errData.error) errMsg = errData.error;
        } catch (_) {}
        throw new Error(errMsg);
      }
      return await res.json();
    } finally {
      if (timerId) clearTimeout(timerId);
    }
  }

  // ==========================================================================
  // 3b. Optional Offline Book Storage (IndexedDB) & Local File Download
  // ==========================================================================
  const OFFLINE_DB_NAME = 'novel_reader_offline_db';
  const OFFLINE_STORE_NAME = 'books';

  function openOfflineDb() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('此瀏覽器不支援 IndexedDB 離線儲存'));
        return;
      }
      const req = indexedDB.open(OFFLINE_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(OFFLINE_STORE_NAME)) {
          db.createObjectStore(OFFLINE_STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('開啟離線資料庫失敗'));
    });
  }

  async function refreshOfflineCatalog() {
    try {
      const db = await openOfflineDb();
      const records = await new Promise((resolve, reject) => {
        const tx = db.transaction(OFFLINE_STORE_NAME, 'readonly');
        const store = tx.objectStore(OFFLINE_STORE_NAME);
        const all = [];
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = (ev) => {
          const cursor = ev.target.result;
          if (cursor) {
            const val = cursor.value || {};
            all.push({
              id: val.id,
              source: val.source || 'offline',
              relativePath: val.relativePath || val.filename || '',
              filename: val.filename || '',
              title: val.title || val.originalTitle || val.filename || '',
              originalTitle: val.originalTitle || val.title || val.filename || '',
              folder: val.folder || val.originalFolder || '離線書庫',
              originalFolder: val.originalFolder || val.folder || '離線書庫',
              format: val.format || 'txt',
              size: val.size || (val.buffer ? val.buffer.byteLength : 0),
              mtime: val.mtime || val.savedAt || '',
              savedAt: val.savedAt || ''
            });
            cursor.continue();
          } else {
            resolve(all);
          }
        };
        cursorReq.onerror = () => reject(cursorReq.error);
      });
      db.close();
      state.offlineBookIds = new Set(records.map((r) => r.id));
      state.offlineMetaMap = new Map(records.map((r) => [r.id, r]));
      return records;
    } catch (_) {
      return [];
    }
  }

  async function saveBookToOfflineStore(bookMeta, arrayBuffer) {
    const db = await openOfflineDb();
    const record = {
      id: bookMeta.id,
      source: bookMeta.source || 'local',
      relativePath: bookMeta.relativePath || bookMeta.filename || '',
      filename: bookMeta.filename || `${bookMeta.originalTitle || bookMeta.title || 'book'}.${bookMeta.format || 'txt'}`,
      title: bookMeta.title || bookMeta.originalTitle || '',
      originalTitle: bookMeta.originalTitle || bookMeta.title || '',
      folder: bookMeta.folder || bookMeta.originalFolder || '離線書庫',
      originalFolder: bookMeta.originalFolder || bookMeta.folder || '離線書庫',
      format: bookMeta.format || 'txt',
      size: arrayBuffer.byteLength || bookMeta.size || 0,
      mtime: bookMeta.mtime || '',
      savedAt: new Date().toISOString(),
      buffer: arrayBuffer
    };
    await new Promise((resolve, reject) => {
      const tx = db.transaction(OFFLINE_STORE_NAME, 'readwrite');
      tx.objectStore(OFFLINE_STORE_NAME).put(record);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error('儲存離線快取失敗'));
    });
    db.close();
    await refreshOfflineCatalog();
    return record;
  }

  async function getOfflineBookRecord(bookId) {
    try {
      const db = await openOfflineDb();
      const rec = await new Promise((resolve, reject) => {
        const tx = db.transaction(OFFLINE_STORE_NAME, 'readonly');
        const req = tx.objectStore(OFFLINE_STORE_NAME).get(bookId);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
      db.close();
      return rec;
    } catch (_) {
      return null;
    }
  }

  async function removeOfflineBook(bookId) {
    try {
      const db = await openOfflineDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(OFFLINE_STORE_NAME, 'readwrite');
        tx.objectStore(OFFLINE_STORE_NAME).delete(bookId);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      await refreshOfflineCatalog();
    } catch (_) {}
  }

  async function clearAllOfflineBooks() {
    try {
      const db = await openOfflineDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(OFFLINE_STORE_NAME, 'readwrite');
        tx.objectStore(OFFLINE_STORE_NAME).clear();
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      await refreshOfflineCatalog();
    } catch (_) {}
  }

  async function parseBookBufferClient(arrayBuffer, bookMeta) {
    const filename = bookMeta.filename || `${bookMeta.originalTitle || bookMeta.title || 'book'}.${bookMeta.format || 'txt'}`;
    const fmt = (bookMeta.format || '').toLowerCase();
    if (fmt === 'epub') return await parseEpubClient(arrayBuffer, filename);
    if (fmt === 'cbz') return await parseCbzClient(arrayBuffer, filename);
    if (fmt === 'mobi' || fmt === 'azw' || fmt === 'azw3') return parseMobiClient(arrayBuffer, filename);
    if (fmt === 'pdf') return await parsePdfClient(arrayBuffer, filename);
    return parseTxtClient(decodeArrayBufferClient(arrayBuffer), filename);
  }

  async function fetchBookRawArrayBuffer(bookMeta) {
    if (state.serverAvailable && !String(bookMeta.id).startsWith('local_upload_')) {
      const url = `${getApiBase()}/api/books/${encodeURIComponent(bookMeta.id)}/raw`;
      const headers = getApiHeaders();
      delete headers['Content-Type'];
      const res = await fetch(url, { headers });
      if (!res.ok) throw new Error(`下載失敗 (${res.status})`);
      return await res.arrayBuffer();
    }
    if (String(bookMeta.id).startsWith('webdav_direct_')) {
      const fileUrl = buildDirectWebdavUrl(bookMeta.relativePath);
      const res = await fetch(fileUrl, { method: 'GET', headers: getDirectWebdavHeaders() });
      if (!res.ok) throw new Error(`WebDAV 下載失敗 (${res.status})`);
      return await res.arrayBuffer();
    }
    const existingOffline = await getOfflineBookRecord(bookMeta.id);
    if (existingOffline && existingOffline.buffer) {
      return existingOffline.buffer;
    }
    const memBook = state.inMemoryBooks.get(bookMeta.id);
    if (memBook && Array.isArray(memBook.chapters)) {
      const text = memBook.chapters.map((c) => `${c.originalTitle || c.title}\n\n${c.content || ''}`).join('\n\n');
      return new TextEncoder().encode(text).buffer;
    }
    throw new Error('目前無法取得原始檔案，請先連線至 NAS 書庫');
  }

  async function downloadBookRawToDevice(bookMeta) {
    if (!bookMeta) return;
    const filename = bookMeta.filename || `${bookMeta.originalTitle || bookMeta.title || 'book'}.${bookMeta.format || 'txt'}`;
    if (state.serverAvailable && !String(bookMeta.id).startsWith('local_upload_') && !state.webdavConfig?.enableWebdav) {
      // Direct browser attachment download (works seamlessly in EInkBro / Chrome with original filename!)
      const url = `${getApiBase()}/api/books/${encodeURIComponent(bookMeta.id)}/raw?download=1`;
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      showToast(`⬇ 已開始下載「${filename}」至裝置下載資料夾`);
      return;
    }

    showToast(`⏳ 正在準備「${filename}」...`);
    const buf = await fetchBookRawArrayBuffer(bookMeta);
    const blob = new Blob([buf], { type: 'application/octet-stream' });
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);
    showToast(`⬇ 已下載「${filename}」至本機`);
  }

  function updateDownloadModalUI() {
    const book = state.downloadingBook;
    if (!book) return;
    const isCached = state.offlineBookIds.has(book.id);
    const saveBtn = document.getElementById('save-offline-cache-btn');
    const removeBtn = document.getElementById('remove-offline-cache-btn');
    if (saveBtn) {
      saveBtn.textContent = isCached
        ? '✅ 已快取於「雲端書閣」離線書庫（點擊可重新更新）'
        : '💾 儲存至「雲端書閣」離線快取（保留簡轉繁、直橫排、筆記與漫畫排版）';
    }
    if (removeBtn) {
      removeBtn.style.display = isCached ? 'inline-flex' : 'none';
    }
    const statsEl = document.getElementById('offline-storage-stats');
    if (statsEl) {
      let totalBytes = 0;
      state.offlineMetaMap.forEach((m) => {
        totalBytes += m.size || 0;
      });
      statsEl.textContent = `目前離線書庫：${state.offlineMetaMap.size} 本書籍（共 ${formatBytes(totalBytes)}）`;
    }
  }

  function openDownloadBookModal(book) {
    if (!book) return;
    state.downloadingBook = book;
    const nameEl = document.getElementById('download-modal-book-name');
    const metaEl = document.getElementById('download-modal-book-meta');
    if (nameEl) nameEl.textContent = convertStr(book.originalTitle || book.title);
    if (metaEl) {
      metaEl.textContent = `格式：${(book.format || 'txt').toUpperCase()} · 大小：${formatBytes(book.size)} · 檔名：${book.filename || ''}`;
    }
    updateDownloadModalUI();
    document.getElementById('drawer-backdrop').classList.add('open');
    document.getElementById('download-book-modal').classList.add('open');
  }

  // ==========================================================================
  // 4. Client-Side TXT & EPUB In-Memory Parser (For Static / Direct WebDAV Mode)
  // ==========================================================================
  function decodeArrayBufferClient(arrayBuffer) {
    const uint8 = new Uint8Array(arrayBuffer);
    // Try strict UTF-8 first
    try {
      const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
      return utf8Decoder.decode(uint8);
    } catch (_) {
      // Fallback to GB18030 (covers GBK / GB2312 Simplified Chinese novels)
      try {
        const gbkDecoder = new TextDecoder('gb18030');
        return gbkDecoder.decode(uint8);
      } catch (__) {
        return new TextDecoder('utf-8').decode(uint8);
      }
    }
  }

  function parseTxtClient(text, filename) {
    const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = normalized.split('\n');
    const rawTitle = filename.replace(/\.(txt|epub)$/i, '');
    const chapterRegex = /^\s*(?:正文\s*)?(?:第[零一二三四五六七八九十百千萬萬0-9０-９]+[章回節卷集部篇]|楔子|序章|序言|引子|前言|尾聲|後記|番外(?:\s*[零一二三四五六七八九十0-9]+)?|Chapter\s+\d+)(?:[\s　：:、.—\-].*)?$/i;

    const chapters = [];
    let currentTitle = '序幕 / 前言';
    let currentLines = [];

    const flush = (title, contentLines) => {
      const joined = contentLines.join('\n').trim();
      if (!joined && chapters.length === 0) return;
      chapters.push({
        index: chapters.length,
        title,
        originalTitle: title,
        content: joined,
        wordCount: joined.replace(/\s+/g, '').length
      });
    };

    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length > 0 && trimmed.length <= 65 && chapterRegex.test(trimmed)) {
        if (currentLines.length > 0) {
          flush(currentTitle, currentLines);
          currentLines = [];
        }
        currentTitle = trimmed;
      } else {
        currentLines.push(line);
      }
    }
    if (currentLines.length > 0 || chapters.length === 0) {
      flush(chapters.length === 0 ? rawTitle : currentTitle, currentLines);
    }

    return {
      title: rawTitle,
      originalTitle: rawTitle,
      author: '佚名',
      format: 'txt',
      totalChapters: chapters.length,
      totalWords: chapters.reduce((s, c) => s + c.wordCount, 0),
      chapters
    };
  }

  async function parseEpubClient(arrayBuffer, filename) {
    await ensureJSZip();
    if (!window.JSZip) throw new Error('JSZip 尚未載入');
    const zip = await window.JSZip.loadAsync(arrayBuffer);
    const parser = new DOMParser();

    const getText = async (filePath) => {
      const clean = filePath.replace(/^\/+/, '');
      const f = zip.file(clean) || zip.file(decodeURIComponent(clean));
      if (!f) return null;
      const buf = await f.async('arraybuffer');
      return decodeArrayBufferClient(buf);
    };

    let opfPath = '';
    const containerXml = await getText('META-INF/container.xml');
    if (containerXml) {
      const doc = parser.parseFromString(containerXml, 'application/xml');
      const rootfile = doc.querySelector('rootfile');
      if (rootfile) opfPath = rootfile.getAttribute('full-path') || '';
    }

    let title = filename.replace(/\.epub$/i, '');
    let author = '佚名';
    const manifest = new Map();
    const spinePaths = [];

    const resolveRel = (base, rel) => {
      if (!rel) return '';
      const cleanRel = decodeURIComponent(rel.split('#')[0]);
      const baseParts = base.split('/');
      baseParts.pop();
      for (const seg of cleanRel.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') baseParts.pop();
        else baseParts.push(seg);
      }
      return baseParts.join('/');
    };

    if (opfPath) {
      const opfXml = await getText(opfPath);
      if (opfXml) {
        const doc = parser.parseFromString(opfXml, 'application/xml');
        const tEl = doc.querySelector('title');
        const cEl = doc.querySelector('creator');
        if (tEl && tEl.textContent.trim()) title = tEl.textContent.trim();
        if (cEl && cEl.textContent.trim()) author = cEl.textContent.trim();

        doc.querySelectorAll('manifest > item').forEach((el) => {
          const id = el.getAttribute('id');
          const href = el.getAttribute('href');
          if (id && href) {
            manifest.set(id, resolveRel(opfPath, href));
          }
        });

        doc.querySelectorAll('spine > itemref').forEach((el) => {
          const idref = el.getAttribute('idref');
          if (idref && manifest.has(idref)) {
            spinePaths.push(manifest.get(idref));
          }
        });
      }
    }

    const chapters = [];
    for (let i = 0; i < spinePaths.length; i++) {
      const htmlStr = await getText(spinePaths[i]);
      if (!htmlStr) continue;
      const doc = parser.parseFromString(htmlStr, 'text/html');
      doc.querySelectorAll('script, style').forEach((s) => s.remove());
      const headingEl = doc.querySelector('h1, h2, h3, title');
      const chTitle =
        (headingEl && headingEl.textContent.trim()) || `第 ${chapters.length + 1} 章`;

      const paragraphs = [];
      doc.querySelectorAll('p, h1, h2, h3, h4, li, blockquote').forEach((p) => {
        const t = p.textContent.replace(/\s+/g, ' ').trim();
        if (t && t !== chTitle) paragraphs.push(t);
      });

      const content =
        paragraphs.length > 0
          ? paragraphs.join('\n\n')
          : (doc.body ? doc.body.textContent.trim() : '');
      if (!content) continue;

      chapters.push({
        index: chapters.length,
        title: chTitle,
        originalTitle: chTitle,
        content,
        wordCount: content.replace(/\s+/g, '').length
      });
    }

    return {
      title,
      originalTitle: title,
      author,
      format: 'epub',
      totalChapters: chapters.length,
      totalWords: chapters.reduce((s, c) => s + c.wordCount, 0),
      chapters
    };
  }

  function decompressPalmDocClient(uint8) {
    const out = [];
    let i = 0;
    const len = uint8.length;
    while (i < len) {
      const c = uint8[i++];
      if (c === 0x00) {
        out.push(0x00);
      } else if (c >= 0x01 && c <= 0x08) {
        for (let j = 0; j < c && i < len; j++) out.push(uint8[i++]);
      } else if (c >= 0x09 && c <= 0x7f) {
        out.push(c);
      } else if (c >= 0x80 && c <= 0xbf) {
        if (i >= len) break;
        const next = uint8[i++];
        const pair = (c << 8) | next;
        const distance = (pair >> 3) & 0x07ff;
        const length = (pair & 0x07) + 3;
        const startPos = out.length - distance;
        for (let j = 0; j < length; j++) {
          out.push(startPos + j >= 0 && startPos + j < out.length ? out[startPos + j] : 0x20);
        }
      } else {
        out.push(0x20, c ^ 0x80);
      }
    }
    return new Uint8Array(out);
  }

  function readAsciiClient(uint8, start, end) {
    let out = '';
    const lim = Math.min(uint8.length, end);
    for (let i = Math.max(0, start); i < lim; i++) {
      out += String.fromCharCode(uint8[i]);
    }
    return out;
  }

  function decodeUint8Client(uint8, forceUtf8 = false) {
    if (!uint8 || uint8.length === 0) return '';
    if (forceUtf8) {
      return new TextDecoder('utf-8', { fatal: false }).decode(uint8);
    }
    const sliced = uint8.buffer.slice(uint8.byteOffset, uint8.byteOffset + uint8.byteLength);
    return decodeArrayBufferClient(sliced);
  }

  function trimMobiTrailingClient(uint8, extraDataFlags) {
    if (!extraDataFlags || !uint8 || uint8.length === 0) return uint8;
    let end = uint8.length;
    let flags = extraDataFlags >> 1;
    while (flags > 0 && end > 0) {
      if (flags & 1) {
        let size = 0;
        let shift = 0;
        let pos = end - 1;
        while (pos >= 0 && shift < 28) {
          const b = uint8[pos--];
          size |= (b & 0x7f) << shift;
          shift += 7;
          if ((b & 0x80) !== 0) break;
        }
        if (size > 0 && size <= end) end -= size;
      }
      flags >>= 1;
    }
    if ((extraDataFlags & 1) !== 0 && end > 0) {
      const overlap = (uint8[end - 1] & 0x03) + 1;
      if (overlap <= end) end -= overlap;
    }
    return uint8.subarray(0, end);
  }

  class HuffCdicClient {
    constructor() {
      this.dict1 = new Array(256);
      this.mincode = new Array(33).fill(0);
      this.maxcode = new Array(33).fill(0);
      this.dictionary = [];
      this.initialized = false;
    }
    loadHuff(buf) {
      if (!buf || buf.length < 24 || readAsciiClient(buf, 0, 4) !== 'HUFF') return;
      const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const t1Off = v.getUint32(8, false);
      const t2Off = v.getUint32(12, false);
      if (t1Off + 1024 > buf.length || t2Off + 256 > buf.length) return;
      for (let i = 0; i < 256; i++) {
        const w = v.getUint32(t1Off + i * 4, false);
        const codelen = w & 0x1f;
        const term = (w & 0x80) !== 0;
        let maxcode = w >>> 8;
        maxcode =
          codelen > 0 ? Math.min(0xffffffff, (maxcode + 1) * 2 ** (32 - codelen) - 1) >>> 0 : 0xffffffff;
        this.dict1[i] = { codelen, term, maxcode };
      }
      this.mincode[0] = 0;
      this.maxcode[0] = 0xffffffff;
      for (let i = 1; i <= 32; i++) {
        const minVal = v.getUint32(t2Off + (i - 1) * 8, false);
        const maxVal = v.getUint32(t2Off + (i - 1) * 8 + 4, false);
        const mult = 2 ** (32 - i);
        this.mincode[i] = Math.min(0xffffffff, minVal * mult) >>> 0;
        this.maxcode[i] = Math.min(0xffffffff, (maxVal + 1) * mult - 1) >>> 0;
      }
      this.initialized = true;
    }
    loadCdic(buf) {
      if (!buf || buf.length < 16 || readAsciiClient(buf, 0, 4) !== 'CDIC') return;
      const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const phrases = v.getUint32(8, false);
      const bits = v.getUint32(12, false);
      const n = Math.min(1 << bits, Math.max(0, phrases - this.dictionary.length));
      for (let i = 0; i < n; i++) {
        if (16 + i * 2 + 2 > buf.length) break;
        const off = v.getUint16(16 + i * 2, false);
        const absOff = 16 + off;
        if (absOff + 2 > buf.length) {
          this.dictionary.push([new Uint8Array(0), 1]);
          continue;
        }
        const lenField = v.getUint16(absOff, false);
        const flag = (lenField & 0x8000) !== 0 ? 1 : 0;
        const sliceLen = lenField & 0x7fff;
        this.dictionary.push([buf.subarray(absOff + 2, Math.min(buf.length, absOff + 2 + sliceLen)), flag]);
      }
    }
    unpack(data, depth = 0) {
      if (!this.initialized || !data || data.length === 0) return data || new Uint8Array(0);
      if (depth > 32) return new Uint8Array(0);
      const padded = new Uint8Array(data.length + 8);
      padded.set(data);
      let bitsLeft = data.length * 8;
      let bitPos = 0;
      const chunks = [];
      let totalLen = 0;
      const read32 = (posBits) => {
        const byteIdx = posBits >>> 3;
        const bitShift = posBits & 7;
        const hi =
          ((padded[byteIdx] << 24) |
            (padded[byteIdx + 1] << 16) |
            (padded[byteIdx + 2] << 8) |
            padded[byteIdx + 3]) >>>
          0;
        return bitShift === 0 ? hi : ((hi << bitShift) | (padded[byteIdx + 4] >>> (8 - bitShift))) >>> 0;
      };
      while (bitsLeft > 0) {
        const x = read32(bitPos);
        const entry = this.dict1[x >>> 24];
        let codelen = entry.codelen;
        let maxcode = entry.maxcode;
        if (!entry.term) {
          while (codelen < 32 && x < this.mincode[codelen]) codelen++;
          maxcode = this.maxcode[codelen];
        }
        if (codelen === 0 || codelen > bitsLeft) break;
        const r = ((maxcode - x) >>> (32 - codelen)) >>> 0;
        bitPos += codelen;
        bitsLeft -= codelen;
        if (r >= this.dictionary.length) break;
        let [slice, flag] = this.dictionary[r];
        if (flag === 0) {
          slice = this.unpack(slice, depth + 1);
          this.dictionary[r] = [slice, 1];
        }
        chunks.push(slice);
        totalLen += slice.length;
      }
      const out = new Uint8Array(totalLen);
      let off = 0;
      for (const c of chunks) {
        out.set(c, off);
        off += c.length;
      }
      return out;
    }
  }

  function readVwiForwardClient(buf, pos) {
    let val = 0;
    while (pos < buf.length) {
      const b = buf[pos++];
      val = (val << 7) | (b & 0x7f);
      if ((b & 0x80) !== 0) break;
    }
    return { val, nextPos: pos };
  }

  function parseKf8IndxClient(getRec, indxStartIdx) {
    const hdr = getRec(indxStartIdx);
    if (!hdr || hdr.length < 192 || readAsciiClient(hdr, 0, 4) !== 'INDX') return null;
    const hv = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
    const headerLen = hv.getUint32(4, false);
    const idxCount = hv.getUint32(20, false);
    const encCode = hv.getUint32(24, false);
    const cncxCount = hv.getUint32(52, false);
    const isUtf8 = encCode === 65001;

    const cncxStart = indxStartIdx + 1 + idxCount;
    const cncxRecs = [];
    for (let i = 0; i < cncxCount; i++) cncxRecs.push(getRec(cncxStart + i));
    const readCncxString = (offset) => {
      let rem = offset;
      for (const cRec of cncxRecs) {
        if (rem < cRec.length) {
          const { val: sLen, nextPos } = readVwiForwardClient(cRec, rem);
          if (nextPos + sLen <= cRec.length) {
            return decodeUint8Client(cRec.subarray(nextPos, nextPos + sLen), isUtf8);
          }
          return '';
        }
        rem -= cRec.length;
      }
      return '';
    };

    const tags = [];
    let numCtrl = 0;
    if (headerLen + 12 <= hdr.length && readAsciiClient(hdr, headerLen, headerLen + 4) === 'TAGX') {
      const tagxLen = hv.getUint32(headerLen + 4, false);
      numCtrl = hv.getUint32(headerLen + 8, false);
      let p = headerLen + 12;
      const tagxEnd = Math.min(hdr.length, headerLen + tagxLen);
      while (p + 4 <= tagxEnd) {
        tags.push({ tag: hdr[p], numValues: hdr[p + 1], bitmask: hdr[p + 2], eof: hdr[p + 3] });
        p += 4;
      }
    }

    const entries = [];
    for (let r = 1; r <= idxCount; r++) {
      const rec = getRec(indxStartIdx + r);
      if (!rec || rec.length < 24 || readAsciiClient(rec, 0, 4) !== 'INDX') continue;
      const rv = new DataView(rec.buffer, rec.byteOffset, rec.byteLength);
      const idxtOff = rv.getUint32(16, false);
      const numEnt = rv.getUint32(20, false);
      if (idxtOff + 4 + numEnt * 2 > rec.length) continue;
      const entryOffsets = [];
      for (let e = 0; e < numEnt; e++) entryOffsets.push(rv.getUint16(idxtOff + 4 + e * 2, false));
      entryOffsets.push(idxtOff);

      for (let e = 0; e < numEnt; e++) {
        let pos = entryOffsets[e];
        const end = entryOffsets[e + 1];
        if (pos >= end || pos >= rec.length) continue;
        const keyLen = rec[pos++];
        if (pos + keyLen > end) continue;
        const key = decodeUint8Client(rec.subarray(pos, pos + keyLen), isUtf8);
        pos += keyLen;
        const tagValues = {};
        if (numCtrl > 0 && pos + numCtrl <= end) {
          const ctrlBytes = rec.subarray(pos, pos + numCtrl);
          pos += numCtrl;
          let ctrlIdx = 0;
          const ptv = [];
          for (const t of tags) {
            if (t.eof === 0x01) {
              ctrlIdx++;
              continue;
            }
            if (ctrlIdx >= ctrlBytes.length) break;
            const masked = ctrlBytes[ctrlIdx] & t.bitmask;
            if (masked !== 0) {
              let count = masked;
              let shift = 0;
              let mc = t.bitmask;
              while (mc && (mc & 1) === 0) {
                mc >>= 1;
                shift++;
              }
              count >>= shift;
              const isSingleBit = (t.bitmask & (t.bitmask - 1)) === 0;
              let numVals = t.numValues;
              let byteLen = null;
              if (!isSingleBit && masked === t.bitmask) {
                const vwi = readVwiForwardClient(rec, pos);
                byteLen = vwi.val;
                pos = vwi.nextPos;
              } else if (!isSingleBit) {
                numVals = count * t.numValues;
              }
              ptv.push({ tag: t.tag, numVals, byteLen });
            }
          }
          for (const item of ptv) {
            const vals = [];
            if (item.byteLen !== null) {
              const lim = Math.min(end, pos + item.byteLen);
              while (pos < lim) {
                const vwi = readVwiForwardClient(rec, pos);
                vals.push(vwi.val);
                pos = vwi.nextPos;
              }
            } else {
              for (let k = 0; k < item.numVals && pos < end; k++) {
                const vwi = readVwiForwardClient(rec, pos);
                vals.push(vwi.val);
                pos = vwi.nextPos;
              }
            }
            tagValues[item.tag] = vals;
          }
        }
        entries.push({ key, tags: tagValues });
      }
    }
    return { entries, readCncxString };
  }

  function detectImageMimeClient(uint8) {
    if (!uint8 || uint8.length < 4) return null;
    if (uint8[0] === 0xff && uint8[1] === 0xd8 && uint8[2] === 0xff) return 'image/jpeg';
    if (uint8[0] === 0x89 && uint8[1] === 0x50 && uint8[2] === 0x4e && uint8[3] === 0x47) return 'image/png';
    if (uint8[0] === 0x47 && uint8[1] === 0x49 && uint8[2] === 0x46 && uint8[3] === 0x38) return 'image/gif';
    if (uint8[0] === 0x42 && uint8[1] === 0x4d) return 'image/bmp';
    if (uint8.length >= 12 && readAsciiClient(uint8, 0, 4) === 'RIFF' && readAsciiClient(uint8, 8, 12) === 'WEBP') {
      return 'image/webp';
    }
    return null;
  }

  function readMobiHeaderClient(rec0, rawTitle) {
    if (!rec0 || rec0.length < 16) return null;
    const v = new DataView(rec0.buffer, rec0.byteOffset, rec0.byteLength);
    const compression = v.getUint16(0, false);
    const textRecordCount = v.getUint16(8, false);
    const encryptionType = v.getUint16(12, false);
    let textEncodingCode = 65001;
    let title = rawTitle;
    let author = '佚名';
    let fileVersion = 0;
    let mobiHeaderLen = 0;
    let firstImageIndex = 0xffffffff;
    let huffIndex = 0xffffffff;
    let huffCount = 0;
    let extraDataFlags = 0;
    let fdstIndex = 0xffffffff;
    let ncxIndex = 0xffffffff;
    let fragIndex = 0xffffffff;
    let skelIndex = 0xffffffff;
    let kf8BoundaryRec = null;

    if (rec0.length >= 132 && readAsciiClient(rec0, 16, 20) === 'MOBI') {
      mobiHeaderLen = v.getUint32(20, false);
      textEncodingCode = v.getUint32(28, false);
      fileVersion = v.getUint32(36, false);
      const fullNameOffset = v.getUint32(84, false);
      const fullNameLen = v.getUint32(88, false);
      if (rec0.length >= 120) {
        firstImageIndex = v.getUint32(108, false);
        huffIndex = v.getUint32(112, false);
        huffCount = v.getUint32(116, false);
      }
      if (rec0.length >= 244 && mobiHeaderLen >= 228) {
        extraDataFlags = v.getUint16(242, false);
      }
      if (fileVersion >= 8 && rec0.length >= 200) {
        fdstIndex = v.getUint32(192, false);
      }
      if (fileVersion >= 8 && rec0.length >= 256 && mobiHeaderLen >= 240) {
        ncxIndex = v.getUint32(244, false);
        fragIndex = v.getUint32(248, false);
        skelIndex = v.getUint32(252, false);
      }
      const isUtf8 = textEncodingCode === 65001;
      if (fullNameOffset > 0 && fullNameLen > 0 && fullNameOffset + fullNameLen <= rec0.length) {
        const extracted = decodeUint8Client(rec0.subarray(fullNameOffset, fullNameOffset + fullNameLen), isUtf8)
          .replace(/\0/g, '')
          .trim();
        if (extracted) title = extracted;
      }
      const exthFlag = rec0.length >= 132 ? v.getUint32(128, false) : 0;
      const exthOffset = 16 + mobiHeaderLen;
      if ((exthFlag & 0x40) !== 0 && exthOffset + 12 <= rec0.length && readAsciiClient(rec0, exthOffset, exthOffset + 4) === 'EXTH') {
        const exthCount = v.getUint32(exthOffset + 8, false);
        let pos = exthOffset + 12;
        for (let k = 0; k < exthCount && pos + 8 <= rec0.length; k++) {
          const recType = v.getUint32(pos, false);
          const recLen = v.getUint32(pos + 4, false);
          if (recLen < 8 || pos + recLen > rec0.length) break;
          const valBuf = rec0.subarray(pos + 8, pos + recLen);
          if (recType === 100) {
            const a = decodeUint8Client(valBuf, isUtf8).replace(/\0/g, '').trim();
            if (a) author = a;
          } else if (recType === 121 && valBuf.length >= 4) {
            const val = new DataView(valBuf.buffer, valBuf.byteOffset, valBuf.byteLength).getUint32(0, false);
            if (val !== 0xffffffff) kf8BoundaryRec = val;
          } else if (recType === 503) {
            const t = decodeUint8Client(valBuf, isUtf8).replace(/\0/g, '').trim();
            if (t) title = t;
          }
          pos += recLen;
        }
      }
    }

    return {
      compression,
      textRecordCount,
      encryptionType,
      textEncodingCode,
      fileVersion,
      title,
      author,
      firstImageIndex,
      huffIndex,
      huffCount,
      extraDataFlags,
      fdstIndex,
      ncxIndex,
      fragIndex,
      skelIndex,
      kf8BoundaryRec
    };
  }

  function parseMobiClient(arrayBuffer, filename) {
    const view = new DataView(arrayBuffer);
    const uint8 = new Uint8Array(arrayBuffer);
    const rawTitle = filename.replace(/\.(mobi|azw3|azw)$/i, '');
    const lowerFile = filename.toLowerCase();
    const format = lowerFile.endsWith('.azw3') ? 'azw3' : 'mobi';

    if (arrayBuffer.byteLength < 78) {
      return { ...parseTxtClient(decodeArrayBufferClient(arrayBuffer), filename), format };
    }

    try {
      const numRecords = view.getUint16(76, false);
      if (numRecords === 0 || 78 + numRecords * 8 > arrayBuffer.byteLength) {
        return { ...parseTxtClient(decodeArrayBufferClient(arrayBuffer), filename), format };
      }

      const offsets = [];
      for (let i = 0; i < numRecords; i++) {
        offsets.push(view.getUint32(78 + i * 8, false));
      }

      const getRec = (idx) => {
        if (idx < 0 || idx >= numRecords) return new Uint8Array(0);
        const s = offsets[idx];
        const e = idx + 1 < numRecords ? offsets[idx + 1] : arrayBuffer.byteLength;
        if (s >= arrayBuffer.byteLength || e <= s) return new Uint8Array(0);
        return uint8.subarray(s, Math.min(e, arrayBuffer.byteLength));
      };

      const primaryHdr = readMobiHeaderClient(getRec(0), rawTitle);
      if (!primaryHdr) {
        return { ...parseTxtClient(decodeArrayBufferClient(arrayBuffer), filename), format };
      }

      let activeHdr = primaryHdr;
      let headerRecIdx = 0;
      if (primaryHdr.fileVersion < 8) {
        let candidateKf8Rec = null;
        if (primaryHdr.kf8BoundaryRec !== null && primaryHdr.kf8BoundaryRec < numRecords) {
          const bRec = getRec(primaryHdr.kf8BoundaryRec);
          if (readAsciiClient(bRec, 0, 8) === 'BOUNDARY') {
            candidateKf8Rec = primaryHdr.kf8BoundaryRec + 1;
          } else if (readAsciiClient(bRec, 16, 20) === 'MOBI') {
            candidateKf8Rec = primaryHdr.kf8BoundaryRec;
          }
        }
        if (candidateKf8Rec === null) {
          for (let r = 1; r < numRecords - 1; r++) {
            const rec = getRec(r);
            if (rec.length === 8 && readAsciiClient(rec, 0, 8) === 'BOUNDARY') {
              candidateKf8Rec = r + 1;
              break;
            }
          }
        }
        if (candidateKf8Rec !== null && candidateKf8Rec < numRecords) {
          const kf8Hdr = readMobiHeaderClient(getRec(candidateKf8Rec), primaryHdr.title);
          if (kf8Hdr && kf8Hdr.fileVersion >= 8) {
            activeHdr = kf8Hdr;
            headerRecIdx = candidateKf8Rec;
          }
        }
      }

      const title = activeHdr.title || primaryHdr.title || rawTitle;
      const author = activeHdr.author !== '佚名' ? activeHdr.author : primaryHdr.author;

      if (activeHdr.encryptionType !== 0) {
        const msg = `此 ${format.toUpperCase()} 檔案受 Kindle DRM 加密保護，無法直接解密閱讀。請先使用 Calibre / DeDRM 解除保護後再匯入。`;
        return {
          title,
          originalTitle: title,
          author,
          format,
          totalChapters: 1,
          totalWords: msg.length,
          chapters: [{ index: 0, title: '檔案受 DRM 加密保護', content: msg, blocks: [{ type: 'paragraph', text: msg }], wordCount: msg.length }]
        };
      }

      const resolveMagic = (rawIdx, magic) => {
        if (rawIdx === undefined || rawIdx === null || rawIdx === 0xffffffff) return 0xffffffff;
        if (headerRecIdx > 0 && rawIdx + headerRecIdx < numRecords) {
          const shifted = getRec(rawIdx + headerRecIdx);
          if (!magic || readAsciiClient(shifted, 0, magic.length) === magic) return rawIdx + headerRecIdx;
        }
        if (rawIdx < numRecords) {
          const direct = getRec(rawIdx);
          if (!magic || readAsciiClient(direct, 0, magic.length) === magic) return rawIdx;
        }
        return 0xffffffff;
      };

      let huffReader = null;
      if (activeHdr.compression === 17480) {
        const huffStart = resolveMagic(activeHdr.huffIndex, 'HUFF');
        if (huffStart !== 0xffffffff) {
          huffReader = new HuffCdicClient();
          huffReader.loadHuff(getRec(huffStart));
          const totalDictRecs = Math.max(1, activeHdr.huffCount || 2);
          for (let k = 1; k < totalDictRecs && huffStart + k < numRecords; k++) {
            huffReader.loadCdic(getRec(huffStart + k));
          }
        }
      }

      const firstTextRec = headerRecIdx + 1;
      const textRecCount = activeHdr.textRecordCount || Math.max(0, numRecords - firstTextRec);
      const maxRec = Math.min(numRecords - 1, headerRecIdx + textRecCount);
      const chunks = [];
      let totalLen = 0;
      for (let r = firstTextRec; r <= maxRec; r++) {
        let rec = trimMobiTrailingClient(getRec(r), activeHdr.extraDataFlags);
        if (!rec.length) continue;
        const dec =
          activeHdr.compression === 2
            ? decompressPalmDocClient(rec)
            : activeHdr.compression === 17480 && huffReader && huffReader.initialized
            ? huffReader.unpack(rec)
            : rec;
        chunks.push(dec);
        totalLen += dec.length;
      }

      const merged = new Uint8Array(totalLen);
      let mOff = 0;
      for (const ch of chunks) {
        merged.set(ch, mOff);
        mOff += ch.length;
      }

      let rawMl = merged;
      const fdstIdx = resolveMagic(activeHdr.fdstIndex, 'FDST');
      if (fdstIdx !== 0xffffffff) {
        const fdst = getRec(fdstIdx);
        if (fdst.length >= 20 && readAsciiClient(fdst, 0, 4) === 'FDST') {
          const fv = new DataView(fdst.buffer, fdst.byteOffset, fdst.byteLength);
          const secStart = fv.getUint32(4, false);
          const numFlows = fv.getUint32(8, false);
          if (numFlows >= 1 && secStart + 8 <= fdst.length) {
            const f0Start = fv.getUint32(secStart, false);
            const f0End = fv.getUint32(secStart + 4, false);
            if (f0End > f0Start && f0Start < rawMl.length) {
              rawMl = rawMl.subarray(f0Start, Math.min(rawMl.length, f0End));
            }
          }
        }
      }

      const imgBases = [];
      if (activeHdr.firstImageIndex !== 0xffffffff) {
        if (headerRecIdx > 0 && activeHdr.firstImageIndex + headerRecIdx < numRecords) {
          imgBases.push(activeHdr.firstImageIndex + headerRecIdx);
        }
        if (activeHdr.firstImageIndex < numRecords) imgBases.push(activeHdr.firstImageIndex);
      }
      if (primaryHdr.firstImageIndex !== 0xffffffff && primaryHdr.firstImageIndex < numRecords && !imgBases.includes(primaryHdr.firstImageIndex)) {
        imgBases.push(primaryHdr.firstImageIndex);
      }
      const imgUrlCache = new Map();
      const resolveClientImg = (srcAttr, recAttr) => {
        let zeroOffset = -1;
        if (recAttr && /^\d+$/.test(String(recAttr).trim())) zeroOffset = parseInt(String(recAttr).trim(), 10) - 1;
        else if (srcAttr) {
          const m = String(srcAttr).match(/kindle:embed:([0-9a-zA-Z]+)/i);
          if (m) zeroOffset = parseInt(m[1], 32) - 1;
        }
        if (zeroOffset < 0) return '';
        for (const base of imgBases) {
          const rIdx = base + zeroOffset;
          if (rIdx > 0 && rIdx < numRecords) {
            if (imgUrlCache.has(rIdx)) return imgUrlCache.get(rIdx);
            const recBytes = getRec(rIdx);
            const mime = detectImageMimeClient(recBytes);
            if (mime) {
              const url = URL.createObjectURL(new Blob([recBytes], { type: mime }));
              imgUrlCache.set(rIdx, url);
              return url;
            }
          }
        }
        return '';
      };

      const isUtf8 = activeHdr.textEncodingCode === 65001;
      const chapters = [];

      const pushSegmentClient = (segHtml, hintTitle = '') => {
        const prepped = String(segHtml || '')
          .replace(/<mbp:pagebreak\s*\/?>/gi, '\n')
          .replace(/<\s*br\s*\/?>/gi, '\n');
        const doc = new DOMParser().parseFromString(prepped, 'text/html');
        doc.querySelectorAll('script, style, link, meta, noscript, title').forEach((n) => n.remove());

        let chTitle = hintTitle || '';
        if (!chTitle) {
          const hEl = doc.querySelector('h1, h2, h3');
          if (hEl) chTitle = hEl.textContent.replace(/\s+/g, ' ').trim();
        }
        const blocks = [];
        const root = doc.body || doc.documentElement;
        if (root) {
          root.querySelectorAll('h1, h2, h3, h4, h5, h6, p, div, li, blockquote, img').forEach((el) => {
            const tag = el.tagName.toLowerCase();
            if (tag === 'img') {
              const src = resolveClientImg(el.getAttribute('src') || '', el.getAttribute('recindex') || '');
              if (src) blocks.push({ type: 'image', src, alt: el.getAttribute('alt') || '' });
              return;
            }
            if (tag === 'div' && el.querySelector('p, div, h1, h2, h3, h4, h5, h6, blockquote, ul, ol')) return;
            const isHeading = /^h[1-6]$/.test(tag);
            (el.textContent || '')
              .split(/\n+/)
              .map((s) => s.replace(/\s+/g, ' ').trim())
              .filter(Boolean)
              .forEach((line) => blocks.push({ type: isHeading ? 'heading' : 'paragraph', text: line }));
          });
        }
        const content = blocks.filter((b) => b.text).map((b) => b.text).join('\n\n');
        const wordCount = content.replace(/\s+/g, '').length;
        if (wordCount === 0 && blocks.length === 0) return;

        if (wordCount > 25000 && chapters.length === 0 && !hintTitle) {
          const subParsed = parseTxtClient(content, `${title}.txt`);
          if (subParsed.chapters.length > 1) {
            subParsed.chapters.forEach((sub) => {
              chapters.push({
                index: chapters.length,
                title: sub.title,
                content: sub.content,
                blocks: sub.content.split(/\n+/).map((s) => s.trim()).filter(Boolean).map((t) => ({ type: 'paragraph', text: t })),
                wordCount: sub.wordCount
              });
            });
            return;
          }
        }
        chapters.push({
          index: chapters.length,
          title: chTitle || `第 ${chapters.length + 1} 節`,
          content,
          blocks,
          wordCount
        });
      };

      // Assemble KF8 SKEL + FRAG sections when present
      let usedKf8Sections = false;
      const skelIdx = resolveMagic(activeHdr.skelIndex, 'INDX');
      const fragIdx = resolveMagic(activeHdr.fragIndex, 'INDX');
      const ncxIdx = resolveMagic(activeHdr.ncxIndex, 'INDX');
      if (activeHdr.fileVersion >= 8 && skelIdx !== 0xffffffff && fragIdx !== 0xffffffff) {
        const skel = parseKf8IndxClient(getRec, skelIdx);
        const frag = parseKf8IndxClient(getRec, fragIdx);
        if (skel && frag && skel.entries.length > 0 && frag.entries.length > 0) {
          const ncxTitleByFileNum = new Map();
          const ncxTitleByPos = new Map();
          if (ncxIdx !== 0xffffffff) {
            const ncx = parseKf8IndxClient(getRec, ncxIdx);
            if (ncx) {
              for (const ent of ncx.entries) {
                const pos = ent.tags[1]?.[0];
                const cncxOff = ent.tags[3]?.[0];
                const fileNum = ent.tags[6]?.[0];
                if (cncxOff !== undefined) {
                  const lbl = ncx.readCncxString(cncxOff).replace(/\s+/g, ' ').trim();
                  if (lbl) {
                    if (fileNum !== undefined && !ncxTitleByFileNum.has(fileNum)) ncxTitleByFileNum.set(fileNum, lbl);
                    if (pos !== undefined && !ncxTitleByPos.has(pos)) ncxTitleByPos.set(pos, lbl);
                  }
                }
              }
            }
          }
          const assembledSections = [];
          let fCur = 0;
          let totalSecLen = 0;
          for (let sIdx = 0; sIdx < skel.entries.length; sIdx++) {
            const sEnt = skel.entries[sIdx];
            const fragCount = sEnt.tags[1]?.[0] || 0;
            const sStart = sEnt.tags[6]?.[0];
            const sLen = sEnt.tags[6]?.[1];
            if (sStart === undefined || sLen === undefined) continue;
            const sBuf = rawMl.subarray(sStart, Math.min(rawMl.length, sStart + sLen));
            const fileFrags = frag.entries.slice(fCur, fCur + fragCount);
            fCur += fragCount;
            const pieces = fileFrags
              .map((f) => {
                const insertPos = parseInt(f.key, 10) || 0;
                const fStart = f.tags[6]?.[0];
                const fLen = f.tags[6]?.[1];
                const fRaw = fStart !== undefined && fLen !== undefined ? rawMl.subarray(fStart, Math.min(rawMl.length, fStart + fLen)) : new Uint8Array(0);
                return { insertPos, fStart: fStart || 0, fRaw, cncxOff: f.tags[2]?.[0] };
              })
              .sort((a, b) => a.insertPos - b.insertPos);

            let assembled = sBuf;
            let delta = 0;
            let sTitle = ncxTitleByFileNum.get(sIdx) || ncxTitleByPos.get(sStart) || '';
            for (const p of pieces) {
              if (!sTitle && p.cncxOff !== undefined) {
                const m = frag.readCncxString(p.cncxOff).replace(/\s+/g, ' ').trim();
                if (m) sTitle = m;
              }
              if (!sTitle) sTitle = ncxTitleByPos.get(p.insertPos) || ncxTitleByPos.get(p.fStart) || '';
              const basePos = p.insertPos >= sStart ? p.insertPos - sStart : p.insertPos;
              const insAt = basePos <= sBuf.length ? Math.max(0, Math.min(assembled.length, basePos + delta)) : Math.max(0, Math.min(assembled.length, basePos));
              const nextBuf = new Uint8Array(assembled.length + p.fRaw.length);
              nextBuf.set(assembled.subarray(0, insAt), 0);
              nextBuf.set(p.fRaw, insAt);
              nextBuf.set(assembled.subarray(insAt), insAt + p.fRaw.length);
              assembled = nextBuf;
              delta += p.fRaw.length;
            }
            const html = decodeUint8Client(assembled, isUtf8);
            totalSecLen += html.length;
            assembledSections.push({ title: sTitle, html });
          }
          if (assembledSections.length > 0 && totalSecLen >= rawMl.length * 0.25) {
            usedKf8Sections = true;
            assembledSections.forEach((sec) => pushSegmentClient(sec.html, sec.title));
          }
        }
      }

      if (!usedKf8Sections || chapters.length === 0) {
        let htmlOrText = decodeUint8Client(rawMl, isUtf8);
        const lastHtmlEnd = htmlOrText.toLowerCase().lastIndexOf('</html>');
        if (lastHtmlEnd > 200 && htmlOrText.length - (lastHtmlEnd + 7) > 64) {
          htmlOrText = htmlOrText.slice(0, lastHtmlEnd + 7);
        }
        let segments = htmlOrText.split(/<mbp:pagebreak\s*\/?>/i);
        if (segments.length <= 1) {
          const byDoc = htmlOrText.split(/(?=<html[\s>])/i).filter((s) => s.trim().length > 0);
          if (byDoc.length >= 2) segments = byDoc;
        }
        if (segments.length >= 2) {
          segments.forEach((s) => pushSegmentClient(s, ''));
        } else {
          const byHeading = htmlOrText.split(/(?=<h[12][\s>])/i).filter((s) => s.trim().length > 0);
          if (byHeading.length >= 2) byHeading.forEach((s) => pushSegmentClient(s, ''));
          else pushSegmentClient(htmlOrText, '');
        }
      }

      if (chapters.length === 0) {
        const parsed = parseTxtClient(decodeUint8Client(rawMl, isUtf8), `${title}.txt`);
        return { ...parsed, title, originalTitle: title, author, format };
      }

      return {
        title,
        originalTitle: title,
        author,
        format,
        totalChapters: chapters.length,
        totalWords: chapters.reduce((acc, c) => acc + c.wordCount, 0),
        chapters
      };
    } catch (_) {
      return { ...parseTxtClient(decodeArrayBufferClient(arrayBuffer), filename), format };
    }
  }

  const PDF_CHAPTER_HEADING_REGEX_CLIENT =
    /^(?:第\s*[零一二三四五六七八九十百千万萬千0-9]+\s*[章節节回卷部篇集話话]|(?:Chapter|CHAPTER|Part|PART|Section|Book)\s+[0-9IVXLCDM]+|(?:序章|楔子|引子|プロローグ|前言|自序|導讀|导读|後記|后记|尾聲|尾声|番外|附錄|附录)(?:\s|$|[：:—\-])|[一二三四五六七八九十]+[、.．]\s*\S+)/;

  const PAGE_NUMBER_LINE_REGEX_CLIENT =
    /^(?:[-—–~～·•\s]*\d{1,5}[-—–~～·•\s]*|第\s*\d{1,5}\s*[頁页](?:\s*[\/／]\s*共?\s*\d{1,5}\s*[頁页])?|【\s*第\s*\d{1,5}\s*[頁页]\s*】|Page\s+\d{1,5}(?:\s+of\s+\d{1,5})?)$/i;

  const TERMINAL_PUNCT_REGEX_CLIENT = /[。！？!?…⋯」』”"》）)\.!;:]$/;
  const LIST_OR_DIALOGUE_START_REGEX_CLIENT =
    /^(?:[「『“"（(【《]|[-•·*]\s+|\d{1,3}[.、)）]\s*|[①②③④⑤⑥⑦⑧⑨⑩])/;

  function getVisualWidthClient(str) {
    let w = 0;
    for (let i = 0; i < str.length; i++) {
      w += str.charCodeAt(i) > 0xff ? 2 : 1;
    }
    return w;
  }

  function joinReflowedLinesClient(prev, next) {
    if (/[a-zA-Z]-$/.test(prev) && /^[a-z]/.test(next)) {
      return prev.slice(0, -1) + next;
    }
    const lastChar = prev.charAt(prev.length - 1);
    const firstChar = next.charAt(0);
    if (/[a-zA-Z0-9,.;:?!)]/.test(lastChar) && /[a-zA-Z0-9(]/.test(firstChar)) {
      return `${prev} ${next}`;
    }
    return prev + next;
  }

  function normalizePdfLineSpacingClient(line) {
    const cjkChar = '[\\u2E80-\\u9FFF\\uF900-\\uFAFF\\uFE30-\\uFE4F\\uFF00-\\uFFEF]';
    const spacedSingleCjkRegex = new RegExp(`(?:^|\\s)${cjkChar}\\s+${cjkChar}\\s+${cjkChar}`, '');
    if (!spacedSingleCjkRegex.test(line)) {
      return line;
    }
    const cjkClass =
      '[\\u2E80-\\u9FFF\\uF900-\\uFAFF\\uFE30-\\uFE4F\\uFF00-\\uFFEF「」『』《》〈〉【】〔〕（）—…]';
    const re = new RegExp(`(${cjkClass})[ \\t]+(?=${cjkClass})`, 'g');
    return line.replace(re, '$1');
  }

  /**
   * Client-side Smart PDF & Hard-Wrapped Text Reflow Engine
   */
  function reflowPdfTextClient(pagesOrText, options = {}) {
    const { stripHeadersFooters = true, mergeBrokenLines = true } = options;

    const rawPages = Array.isArray(pagesOrText)
      ? pagesOrText.map((p) => String(p || ''))
      : String(pagesOrText || '').split(/\f|\n(?=【第\s*\d+\s*[頁页]】)/);

    let removedArtifacts = 0;
    const pageLinesList = rawPages.map((pageStr) =>
      pageStr
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .split('\n')
    );

    const repeatedHeaderFooterSet = new Set();
    if (stripHeadersFooters && pageLinesList.length >= 3) {
      const edgeCounts = new Map();
      for (const lines of pageLinesList) {
        const nonEmpty = lines.map((l) => l.trim()).filter(Boolean);
        if (nonEmpty.length === 0) continue;
        const candidates = new Set([nonEmpty[0], nonEmpty[nonEmpty.length - 1]]);
        for (const c of candidates) {
          if (c.length <= 45 && !PDF_CHAPTER_HEADING_REGEX_CLIENT.test(c)) {
            edgeCounts.set(c, (edgeCounts.get(c) || 0) + 1);
          }
        }
      }
      const threshold = Math.max(2, Math.ceil(pageLinesList.length * 0.4));
      for (const [lineText, count] of edgeCounts.entries()) {
        if (count >= threshold) repeatedHeaderFooterSet.add(lineText);
      }
    }

    const cleanedLines = [];
    let rawLineCount = 0;

    for (const lines of pageLinesList) {
      let firstIdx = -1;
      let lastIdx = -1;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].trim()) {
          if (firstIdx === -1) firstIdx = i;
          lastIdx = i;
        }
      }

      for (let i = 0; i < lines.length; i++) {
        rawLineCount++;
        const rawLine = lines[i];
        const trimmed = rawLine.trim();

        if (!trimmed) {
          cleanedLines.push({ raw: '', trimmed: '', isBlank: true, isIndented: false });
          continue;
        }

        if (stripHeadersFooters) {
          if (PAGE_NUMBER_LINE_REGEX_CLIENT.test(trimmed)) {
            removedArtifacts++;
            continue;
          }
          if ((i === firstIdx || i === lastIdx) && repeatedHeaderFooterSet.has(trimmed)) {
            removedArtifacts++;
            continue;
          }
        }

        const normalizedTrimmed = normalizePdfLineSpacingClient(trimmed);
        const isIndented = /^(?:　+|\s{2,}|\t+)/.test(rawLine);

        cleanedLines.push({
          raw: rawLine,
          trimmed: normalizedTrimmed,
          isBlank: false,
          isIndented
        });
      }
    }

    if (!mergeBrokenLines) {
      const paragraphs = cleanedLines.filter((l) => !l.isBlank).map((l) => l.trimmed);
      return {
        paragraphs,
        text: paragraphs.join('\n\n'),
        stats: { rawLines: rawLineCount, reflowedParagraphs: paragraphs.length, removedArtifacts }
      };
    }

    const lengths = cleanedLines
      .filter((l) => !l.isBlank && l.trimmed.length > 5)
      .map((l) => getVisualWidthClient(l.trimmed))
      .sort((a, b) => a - b);

    const typicalFullWidth =
      lengths.length > 0
        ? lengths[Math.min(lengths.length - 1, Math.floor(lengths.length * 0.75))]
        : 60;

    const paragraphs = [];
    let currentPara = '';
    let prevLineWidth = 0;

    for (let i = 0; i < cleanedLines.length; i++) {
      const item = cleanedLines[i];
      if (item.isBlank) {
        if (currentPara) {
          paragraphs.push(currentPara);
          currentPara = '';
          prevLineWidth = 0;
        }
        continue;
      }

      const line = item.trimmed;
      const lineWidth = getVisualWidthClient(line);
      const isHeading = PDF_CHAPTER_HEADING_REGEX_CLIENT.test(line) && line.length <= 50;

      if (!currentPara) {
        currentPara = line;
        prevLineWidth = lineWidth;
        if (isHeading) {
          paragraphs.push(currentPara);
          currentPara = '';
          prevLineWidth = 0;
        }
        continue;
      }

      const prevEndsWithTerminal = TERMINAL_PUNCT_REGEX_CLIENT.test(currentPara);
      const prevWasShortLine = prevLineWidth < typicalFullWidth * 0.78;
      const nextStartsNewBlock =
        isHeading || item.isIndented || LIST_OR_DIALOGUE_START_REGEX_CLIENT.test(line);

      const shouldStartNewParagraph =
        isHeading ||
        item.isIndented ||
        (prevEndsWithTerminal && (prevWasShortLine || nextStartsNewBlock));

      if (shouldStartNewParagraph) {
        paragraphs.push(currentPara);
        currentPara = line;
        prevLineWidth = lineWidth;
        if (isHeading) {
          paragraphs.push(currentPara);
          currentPara = '';
          prevLineWidth = 0;
        }
      } else {
        currentPara = joinReflowedLinesClient(currentPara, line);
        prevLineWidth = lineWidth;
      }
    }

    if (currentPara) {
      paragraphs.push(currentPara);
    }

    return {
      paragraphs,
      text: paragraphs.join('\n\n'),
      stats: { rawLines: rawLineCount, reflowedParagraphs: paragraphs.length, removedArtifacts }
    };
  }

  async function inflateStreamClient(uint8Slice) {
    if (typeof DecompressionStream === 'undefined') {
      return new TextDecoder('latin1').decode(uint8Slice);
    }
    for (const format of ['deflate', 'deflate-raw']) {
      try {
        const ds = new DecompressionStream(format);
        const writer = ds.writable.getWriter();
        writer.write(uint8Slice);
        writer.close();
        const outBuf = await new Response(ds.readable).arrayBuffer();
        return new TextDecoder('latin1').decode(outBuf);
      } catch (_) {}
    }
    return new TextDecoder('latin1').decode(uint8Slice);
  }

  function normalizePdfUnicodeTextClient(str) {
    if (!str || typeof str !== 'string') return '';
    return str.replace(/[\u2E80-\u2FDF\uF900-\uFAFF]/g, (ch) => ch.normalize('NFKC'));
  }

  function isGarbledPdfTextClient(text) {
    if (!text || typeof text !== 'string') return true;
    const nonWs = text.replace(/\s+/g, '');
    if (nonWs.length === 0) return true;

    let controlOrPua = 0;
    let weirdOrExotic = 0;
    let readable = 0;
    let cjkCount = 0;
    let kanaCount = 0;
    let commonCjkCount = 0;
    const commonCjkSet = new Set(
      '的一是不了人在有我他這中大來上國個到說們為子和你地出道也時年得就那要下以生會自著去之過家學對可她裡后小心嗎啊呢吧，。、：；「」『』！？（）'
    );

    for (let i = 0; i < nonWs.length; i++) {
      const code = nonWs.charCodeAt(i);
      const ch = nonWs[i];
      if (
        code <= 0x1f ||
        (code >= 0x7f && code <= 0x9f) ||
        code === 0xfffd ||
        (code >= 0xe000 && code <= 0xf8ff) ||
        code >= 0xfff0
      ) {
        controlOrPua++;
        continue;
      }
      if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)) {
        cjkCount++;
        readable++;
        if (commonCjkSet.has(ch)) commonCjkCount++;
        continue;
      }
      if (code >= 0x3040 && code <= 0x30ff) {
        kanaCount++;
        readable++;
        continue;
      }
      if (
        (code >= 0x3000 && code <= 0x303f) ||
        (code >= 0xac00 && code <= 0xd7af) ||
        (code >= 0xff01 && code <= 0xff5e) ||
        (code >= 0x20 && code <= 0x7e) ||
        '—–…·•「」『』《》〈〉【】〔〕、。，．！？：；（）°±×÷©®§€£¥'.includes(ch)
      ) {
        readable++;
        if (commonCjkSet.has(ch)) commonCjkCount++;
        continue;
      }
      weirdOrExotic++;
    }

    const total = nonWs.length;
    if (controlOrPua / total > 0.05) return true;
    if (weirdOrExotic / total > 0.16) return true;
    if (readable / total < 0.58) return true;
    if (cjkCount >= 80 && kanaCount < 10 && commonCjkCount / cjkCount < 0.025) return true;
    return false;
  }

  function decodeHexUtf16BeClient(hex) {
    if (!hex) return '';
    const clean = hex.replace(/\s+/g, '');
    if (!clean) return '';
    if (clean.length === 2) return String.fromCharCode(parseInt(clean, 16));
    const padded = clean.length % 2 === 0 ? clean : '0' + clean;
    let out = '';
    for (let i = 0; i + 3 < padded.length; i += 4) {
      const code = parseInt(padded.slice(i, i + 4), 16);
      if (code === 0xfeff) continue;
      out += String.fromCharCode(code);
    }
    return out;
  }

  function parseToUnicodeCMapClient(cmapStr) {
    const map = new Map();
    const codespaces = [];
    let keyByteLen = 2;
    let saw1Byte = false;
    let saw2Byte = false;

    const csRegex = /begincodespacerange([\s\S]*?)endcodespacerange/g;
    let m;
    while ((m = csRegex.exec(cmapStr)) !== null) {
      const pairRegex = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
      let p;
      while ((p = pairRegex.exec(m[1])) !== null) {
        const lenBytes = Math.max(1, Math.ceil(p[1].length / 2));
        const start = parseInt(p[1], 16);
        const end = parseInt(p[2], 16);
        if (!Number.isNaN(start) && !Number.isNaN(end)) {
          codespaces.push({ lenBytes, start, end });
          if (lenBytes === 1) saw1Byte = true;
          else if (lenBytes === 2) saw2Byte = true;
        }
      }
    }

    const bfcharRegex = /beginbfchar([\s\S]*?)endbfchar/g;
    while ((m = bfcharRegex.exec(cmapStr)) !== null) {
      const pairRegex = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
      let p;
      while ((p = pairRegex.exec(m[1])) !== null) {
        if (p[1].length <= 2) saw1Byte = true;
        else saw2Byte = true;
        const code = parseInt(p[1], 16);
        const u = decodeHexUtf16BeClient(p[2]);
        if (!Number.isNaN(code) && u) map.set(code, u);
      }
    }

    const bfrangeRegex = /beginbfrange([\s\S]*?)endbfrange/g;
    while ((m = bfrangeRegex.exec(cmapStr)) !== null) {
      const rangeDirectRegex = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
      let r;
      while ((r = rangeDirectRegex.exec(m[1])) !== null) {
        const s = parseInt(r[1], 16);
        const e = parseInt(r[2], 16);
        const dstHex = r[3].replace(/\s+/g, '');
        if (r[1].length <= 2) saw1Byte = true;
        else saw2Byte = true;
        if (!Number.isNaN(s) && !Number.isNaN(e) && dstHex) {
          const lim = Math.min(e, s + 4096);
          if (dstHex.length <= 4) {
            const base = parseInt(dstHex, 16);
            if (!Number.isNaN(base)) {
              for (let c = s; c <= lim; c++) {
                const cp = base + (c - s);
                if (cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
                  map.set(c, String.fromCodePoint(cp));
                }
              }
            }
          } else {
            const prefixHex = dstHex.slice(0, dstHex.length - 4);
            const tailVal = parseInt(dstHex.slice(-4), 16);
            if (!Number.isNaN(tailVal)) {
              for (let c = s; c <= lim; c++) {
                const tailHex = ((tailVal + (c - s)) & 0xffff).toString(16).padStart(4, '0');
                const decoded = decodeHexUtf16BeClient(prefixHex + tailHex);
                if (decoded) map.set(c, decoded);
              }
            }
          }
        }
      }
      const rangeArrayRegex = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([\s\S]*?)\]/g;
      while ((r = rangeArrayRegex.exec(m[1])) !== null) {
        const s = parseInt(r[1], 16);
        const e = parseInt(r[2], 16);
        if (r[1].length <= 2) saw1Byte = true;
        else saw2Byte = true;
        const items = r[3].match(/<([0-9A-Fa-f]+)>/g) || [];
        for (let i = 0; i < items.length && s + i <= e; i++) {
          const decoded = decodeHexUtf16BeClient(items[i].slice(1, -1));
          if (decoded) map.set(s + i, decoded);
        }
      }
    }

    if (saw2Byte) keyByteLen = 2;
    else if (saw1Byte) keyByteLen = 1;
    return { map, keyByteLen, codespaces };
  }

  function decodeHexWithCMapClient(hexStr, cmapObj) {
    const clean = hexStr.replace(/\s+/g, '');
    if (!clean) return '';
    if (clean.toUpperCase().startsWith('FEFF') && clean.length >= 8) {
      return decodeHexUtf16BeClient(clean.slice(4));
    }
    if (cmapObj && cmapObj.map && cmapObj.map.size > 0) {
      const step = cmapObj.keyByteLen === 1 ? 2 : 4;
      let out = '';
      for (let i = 0; i < clean.length; i += step) {
        const slice = clean.slice(i, i + step);
        const code = parseInt(slice, 16);
        if (cmapObj.map.has(code)) {
          out += cmapObj.map.get(code);
        } else if (step === 4 && slice.length === 4) {
          const hi = parseInt(slice.slice(0, 2), 16);
          const lo = parseInt(slice.slice(2, 4), 16);
          if (cmapObj.map.has(hi) && cmapObj.map.has(lo)) {
            out += cmapObj.map.get(hi) + cmapObj.map.get(lo);
          } else if (hi === 0x00 && lo >= 0x20 && lo <= 0x7e) {
            out += String.fromCharCode(lo);
          }
        } else if (step === 2 && code >= 0x20 && code <= 0x7e) {
          out += String.fromCharCode(code);
        }
      }
      return out;
    }
    let allAscii = clean.length >= 4 && clean.length % 2 === 0;
    for (let i = 0; allAscii && i < clean.length; i += 2) {
      const b = parseInt(clean.slice(i, i + 2), 16);
      if (b !== 0x09 && b !== 0x0a && b !== 0x0d && (b < 0x20 || b > 0x7e)) allAscii = false;
    }
    if (allAscii) {
      let ascii = '';
      for (let i = 0; i < clean.length; i += 2) ascii += String.fromCharCode(parseInt(clean.slice(i, i + 2), 16));
      return ascii;
    }
    if (clean.length % 4 === 0) return decodeHexUtf16BeClient(clean);
    return clean;
  }

  function unescapePdfLiteralClient(str, cmapObj) {
    const raw = str
      .replace(/\\\r?\n/g, '')
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\\(/g, '(')
      .replace(/\\\)/g, ')')
      .replace(/\\\\/g, '\\')
      .replace(/\\([0-7]{1,3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));

    if (raw.length >= 2 && raw.charCodeAt(0) === 0xfe && raw.charCodeAt(1) === 0xff) {
      let out = '';
      for (let i = 2; i + 1 < raw.length; i += 2) {
        out += String.fromCharCode((raw.charCodeAt(i) << 8) | raw.charCodeAt(i + 1));
      }
      return out;
    }

    if (cmapObj && cmapObj.map && cmapObj.map.size > 0) {
      if (cmapObj.keyByteLen === 2 && raw.length >= 2 && raw.length % 2 === 0) {
        let mapped = '';
        let hits = 0;
        for (let i = 0; i + 1 < raw.length; i += 2) {
          const code = (raw.charCodeAt(i) << 8) | raw.charCodeAt(i + 1);
          if (cmapObj.map.has(code)) {
            mapped += cmapObj.map.get(code);
            hits++;
          } else if (raw.charCodeAt(i) === 0 && raw.charCodeAt(i + 1) >= 0x20 && raw.charCodeAt(i + 1) <= 0x7e) {
            mapped += raw[i + 1];
          }
        }
        if (hits > 0 || mapped.length > 0) return mapped;
      } else if (cmapObj.keyByteLen === 1) {
        let mapped = '';
        for (let i = 0; i < raw.length; i++) {
          const code = raw.charCodeAt(i);
          if (cmapObj.map.has(code)) mapped += cmapObj.map.get(code);
          else if (code >= 0x20 && code <= 0x7e) mapped += raw[i];
        }
        return mapped;
      }
    }
    return raw;
  }

  async function parsePdfClient(arrayBuffer, filename) {
    const rawTitle = filename.replace(/\.pdf$/i, '');
    const blob = new Blob([arrayBuffer], { type: 'application/pdf' });
    const blobUrl = URL.createObjectURL(blob);

    try {
      const rawLatin1 = new TextDecoder('latin1').decode(arrayBuffer);
      const uint8 = new Uint8Array(arrayBuffer);
      const pageMatches = rawLatin1.match(/\/Type\s*\/Page\b(?!s)/g);
      const numpages = pageMatches ? pageMatches.length : 1;

      const cmapsByObjId = new Map();
      const fontObjToCmapObj = new Map();
      const resourceNameToFontObj = new Map();
      const globalCMap1Map = new Map();
      const globalCMap2Map = new Map();
      const contentStreams = [];

      const scanDictClient = (dictStr, objId = null) => {
        if (objId !== null) {
          const toUni = dictStr.match(/\/ToUnicode\s+(\d+)\s+\d+\s+R/);
          if (toUni) fontObjToCmapObj.set(objId, parseInt(toUni[1], 10));
        }
        const fdRe = /\/([A-Za-z0-9_.+-]+)\s+(\d+)\s+\d+\s+R/g;
        let fm;
        while ((fm = fdRe.exec(dictStr)) !== null) {
          if (!['Type', 'Parent', 'Resources', 'Contents', 'MediaBox', 'CropBox', 'ToUnicode', 'FontDescriptor', 'BaseFont', 'Encoding', 'DescendantFonts'].includes(fm[1])) {
            resourceNameToFontObj.set(fm[1], parseInt(fm[2], 10));
          }
        }
      };

      const objRegex = /(\d+)\s+\d+\s+obj\b([\s\S]*?)endobj/g;
      let objMatch;
      while ((objMatch = objRegex.exec(rawLatin1)) !== null) {
        const objId = parseInt(objMatch[1], 10);
        const objBody = objMatch[2];
        scanDictClient(objBody, objId);

        const streamMatch = objBody.match(/stream(?:\r\n|\n)([\s\S]*?)endstream/);
        if (streamMatch) {
          const startOffset = objMatch.index + objMatch[0].indexOf(streamMatch[1]);
          const endOffset = startOffset + streamMatch[1].length;
          const contentStr = await inflateStreamClient(uint8.subarray(startOffset, endOffset));
          if (contentStr.includes('beginbfchar') || contentStr.includes('beginbfrange')) {
            const parsed = parseToUnicodeCMapClient(contentStr);
            cmapsByObjId.set(objId, parsed);
            const target = parsed.keyByteLen === 1 ? globalCMap1Map : globalCMap2Map;
            for (const [k, v] of parsed.map.entries()) if (!target.has(k)) target.set(k, v);
          } else if (contentStr.includes('BT') && contentStr.includes('ET')) {
            contentStreams.push(contentStr);
          } else if (contentStr.includes('/ToUnicode') || contentStr.includes('/Font')) {
            scanDictClient(contentStr, null);
          }
        }
      }

      if (contentStreams.length === 0) {
        const streamRegex = /stream(?:\r\n|\n)([\s\S]*?)endstream/g;
        let match;
        while ((match = streamRegex.exec(rawLatin1)) !== null) {
          const startOffset = match.index + match[0].indexOf(match[1]);
          const endOffset = startOffset + match[1].length;
          const contentStr = await inflateStreamClient(uint8.subarray(startOffset, endOffset));
          if (contentStr.includes('beginbfchar') || contentStr.includes('beginbfrange')) {
            const parsed = parseToUnicodeCMapClient(contentStr);
            const target = parsed.keyByteLen === 1 ? globalCMap1Map : globalCMap2Map;
            for (const [k, v] of parsed.map.entries()) if (!target.has(k)) target.set(k, v);
          } else if (contentStr.includes('BT') && contentStr.includes('ET')) {
            contentStreams.push(contentStr);
          }
        }
      }

      const defaultCmapObj =
        globalCMap2Map.size > 0
          ? { map: globalCMap2Map, keyByteLen: 2 }
          : globalCMap1Map.size > 0
          ? { map: globalCMap1Map, keyByteLen: 1 }
          : null;
      const pages = [];

      for (const contentStr of contentStreams) {
        const pageLines = [];
        let currentLine = '';
        let activeCmapObj = defaultCmapObj;
        let lastTmY = null;
        const btEtRegex = /\bBT\b([\s\S]*?)\bET\b/g;
        let btMatch;
        while ((btMatch = btEtRegex.exec(contentStr)) !== null) {
          const block = btMatch[1];
          const tokenRegex =
            /\/([A-Za-z0-9_.+-]+)\s+[-+]?\d+(?:\.\d+)?\s+Tf\b|(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+Tm\b|\[([\s\S]*?)\]\s*TJ|<([0-9A-Fa-f\s]+)>\s*Tj|\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*(?:Tj|'|")|(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+T[dD]\b|\bT\*/g;
          let tok;
          while ((tok = tokenRegex.exec(block)) !== null) {
            if (tok[1] !== undefined) {
              const fontObjId = resourceNameToFontObj.get(tok[1]);
              const cmapObjId = fontObjId ? fontObjToCmapObj.get(fontObjId) : null;
              activeCmapObj = cmapObjId && cmapsByObjId.has(cmapObjId) ? cmapsByObjId.get(cmapObjId) : defaultCmapObj;
            } else if (tok[7] !== undefined) {
              const tmY = parseFloat(tok[7]);
              if (lastTmY !== null && Math.abs(tmY - lastTmY) > 2 && currentLine.trim()) {
                pageLines.push(currentLine);
                currentLine = '';
              }
              lastTmY = tmY;
            } else if (tok[8] !== undefined) {
              const subRegex = /<([0-9A-Fa-f\s]+)>|\(([^()\\]*(?:\\.[^()\\]*)*)\)/g;
              let sub;
              while ((sub = subRegex.exec(tok[8])) !== null) {
                if (sub[1] !== undefined) currentLine += decodeHexWithCMapClient(sub[1], activeCmapObj);
                else if (sub[2] !== undefined) currentLine += unescapePdfLiteralClient(sub[2], activeCmapObj);
              }
            } else if (tok[9] !== undefined) {
              currentLine += decodeHexWithCMapClient(tok[9], activeCmapObj);
            } else if (tok[10] !== undefined) {
              currentLine += unescapePdfLiteralClient(tok[10], activeCmapObj);
            } else if (tok[11] !== undefined && tok[12] !== undefined) {
              if (Math.abs(parseFloat(tok[12])) > 0.1 && currentLine.trim()) {
                pageLines.push(currentLine);
                currentLine = '';
              }
            } else if (currentLine.trim()) {
              pageLines.push(currentLine);
              currentLine = '';
            }
          }
          if (currentLine.trim()) {
            pageLines.push(currentLine);
            currentLine = '';
          }
        }
        if (pageLines.length > 0) pages.push(normalizePdfUnicodeTextClient(pageLines.join('\n')));
      }

      const rawFullText = pages.join('\n\n').trim();
      if (rawFullText.replace(/\s+/g, '').length > 20 && !isGarbledPdfTextClient(rawFullText)) {
        const reflowed = reflowPdfTextClient(pages, {
          stripHeadersFooters: true,
          mergeBrokenLines: true
        });
        const parsedTxt = parseTxtClient(reflowed.text || rawFullText, `${rawTitle}.txt`);
        const chaptersWithRaw = parsedTxt.chapters.map((ch) => ({
          ...ch,
          rawLineContent: rawFullText
        }));
        return {
          ...parsedTxt,
          chapters: chaptersWithRaw,
          format: 'pdf',
          pdfReflowed: true,
          pdfPageCount: Math.max(numpages, pages.length),
          rawPdfUrl: blobUrl
        };
      }
    } catch (_) {}

    return {
      title: rawTitle,
      originalTitle: rawTitle,
      author: 'PDF 文件',
      format: 'pdf',
      rawPdfUrl: blobUrl,
      totalChapters: 1,
      totalWords: 0,
      chapters: [
        {
          index: 0,
          title: '原版 PDF 閱讀器',
          originalTitle: '原版 PDF 閱讀器',
          content: '此 PDF 未包含可直接重排之 Unicode 文字圖層，已為您自動切換為原版 PDF 檢視模式。',
          wordCount: 0
        }
      ]
    };
  }

  const COMIC_IMAGE_EXT_REGEX_CLIENT = /\.(jpe?g|png|webp|gif|bmp|avif)$/i;
  const naturalComicCollatorClient = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

  function compareNaturalComicPathClient(a, b) {
    const partsA = a.split('/');
    const partsB = b.split('/');
    const minLen = Math.min(partsA.length, partsB.length);
    for (let i = 0; i < minLen; i++) {
      if (partsA[i] !== partsB[i]) {
        return naturalComicCollatorClient.compare(partsA[i], partsB[i]);
      }
    }
    return partsA.length - partsB.length;
  }

  function isIgnoredComicEntryClient(entryName) {
    if (!entryName) return true;
    const normalized = entryName.replace(/\\/g, '/');
    if (normalized.startsWith('__MACOSX/') || normalized.includes('/__MACOSX/')) return true;
    const segments = normalized.split('/');
    if (segments.some((seg) => seg.startsWith('.') && seg !== '.' && seg !== '..')) return true;
    const base = segments[segments.length - 1].toLowerCase();
    if (base === 'thumbs.db' || base === 'desktop.ini') return true;
    return false;
  }

  function decodeXmlEntitiesClient(str) {
    return String(str || '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'");
  }

  function parseComicInfoXmlClient(xmlStr) {
    if (!xmlStr) return {};
    const extractTag = (tag) => {
      const m = xmlStr.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
      return m ? decodeXmlEntitiesClient(m[1].trim()) : '';
    };
    const series = extractTag('Series');
    const title = extractTag('Title');
    const number = extractTag('Number');
    const volume = extractTag('Volume');
    const writer = extractTag('Writer') || extractTag('Author') || extractTag('Penciller');
    const summary = extractTag('Summary');
    const mangaRaw = extractTag('Manga').toLowerCase();

    let fullTitle = title;
    if (series && title && !title.includes(series)) {
      fullTitle = `${series} - ${title}`;
    } else if (series && !title) {
      fullTitle = number ? `${series} 第${number}話` : volume ? `${series} 第${volume}卷` : series;
    }

    return {
      title: fullTitle,
      author: writer,
      description: summary,
      mangaRtl: mangaRaw === 'no' ? false : true
    };
  }

  function getComicMimeTypeClient(entryPath) {
    const clean = (entryPath || '').toLowerCase();
    if (clean.endsWith('.png')) return 'image/png';
    if (clean.endsWith('.webp')) return 'image/webp';
    if (clean.endsWith('.gif')) return 'image/gif';
    if (clean.endsWith('.bmp')) return 'image/bmp';
    if (clean.endsWith('.avif')) return 'image/avif';
    return 'image/jpeg';
  }

  async function parseCbzClient(arrayBuffer, filename) {
    await ensureJSZip();
    if (!window.JSZip) throw new Error('JSZip 尚未載入');
    const rawTitle = filename.replace(/\.cbz$/i, '');
    const uint8 = new Uint8Array(arrayBuffer);

    // Check RAR (CBR) magic bytes
    if (uint8.length >= 4 && uint8[0] === 0x52 && uint8[1] === 0x61 && uint8[2] === 0x72 && uint8[3] === 0x21) {
      return {
        title: rawTitle,
        originalTitle: rawTitle,
        author: '漫畫作品',
        format: 'cbz',
        isComic: true,
        mangaRtl: true,
        comicPageCount: 0,
        totalChapters: 1,
        totalWords: 0,
        chapters: [
          {
            index: 0,
            title: '格式提示',
            originalTitle: '格式提示',
            content:
              '此檔案內部為 RAR 壓縮格式（CBR），目前僅支援標準 ZIP 壓縮的 CBZ 漫畫格式，建議使用壓縮軟體轉存為 .cbz (ZIP) 後重新讀取。',
            blocks: [],
            wordCount: 0,
            pageCount: 0
          }
        ]
      };
    }

    const zip = await window.JSZip.loadAsync(arrayBuffer);
    let comicMeta = {};
    const allFiles = Object.values(zip.files).filter((f) => !f.dir);
    const comicInfoFile = allFiles.find((f) => /(?:^|\/)ComicInfo\.xml$/i.test(f.name.replace(/\\/g, '/')));
    if (comicInfoFile) {
      try {
        const xmlText = await comicInfoFile.async('string');
        comicMeta = parseComicInfoXmlClient(xmlText);
      } catch (_) {}
    }

    const imageEntries = allFiles
      .map((f) => ({ file: f, normPath: f.name.replace(/\\/g, '/') }))
      .filter((item) => !isIgnoredComicEntryClient(item.normPath) && COMIC_IMAGE_EXT_REGEX_CLIENT.test(item.normPath))
      .sort((a, b) => compareNaturalComicPathClient(a.normPath, b.normPath));

    const title = comicMeta.title || rawTitle;
    const author = comicMeta.author || '漫畫作品';

    if (imageEntries.length === 0) {
      return {
        title,
        originalTitle: title,
        author,
        format: 'cbz',
        isComic: true,
        mangaRtl: comicMeta.mangaRtl !== undefined ? comicMeta.mangaRtl : true,
        comicPageCount: 0,
        totalChapters: 1,
        totalWords: 0,
        chapters: [
          {
            index: 0,
            title: '空白漫畫檔',
            originalTitle: '空白漫畫檔',
            content: '此 CBZ 壓縮檔中未包含可顯示的圖片頁面（支援 JPG / PNG / WebP / GIF / AVIF）。',
            blocks: [],
            wordCount: 0,
            pageCount: 0
          }
        ]
      };
    }

    const folderGroups = new Map();
    for (const item of imageEntries) {
      const slashIdx = item.normPath.lastIndexOf('/');
      const groupKey = slashIdx === -1 ? '' : item.normPath.slice(0, slashIdx);
      if (!folderGroups.has(groupKey)) folderGroups.set(groupKey, []);
      folderGroups.get(groupKey).push(item);
    }

    const makeBlock = (item, idxInCh, globalPage) => {
      const parts = item.normPath.split('/');
      const base = parts[parts.length - 1];
      return {
        type: 'image',
        zipEntryPath: item.file.name,
        entryPath: item.normPath,
        alt: `第 ${globalPage} 頁 (${base})`,
        pageNumber: idxInCh + 1,
        globalPageNumber: globalPage
      };
    };

    const chapters = [];
    let globalPage = 1;
    const PAGES_PER_CHUNK = 25;

    if (folderGroups.size > 1) {
      const sortedGroups = Array.from(folderGroups.entries()).sort((a, b) =>
        compareNaturalComicPathClient(a[0], b[0])
      );
      for (const [folderName, list] of sortedGroups) {
        const displayLabel = folderName ? folderName.split('/').slice(-1)[0] : '封面 / 序頁';
        if (list.length <= 45) {
          const blocks = list.map((it, idx) => makeBlock(it, idx, globalPage++));
          const t = `${displayLabel} (${list.length} 頁)`;
          chapters.push({
            index: chapters.length,
            title: t,
            originalTitle: t,
            content: `${displayLabel}，共 ${list.length} 頁漫畫圖片`,
            blocks,
            wordCount: list.length,
            pageCount: list.length
          });
        } else {
          for (let i = 0; i < list.length; i += PAGES_PER_CHUNK) {
            const slice = list.slice(i, i + PAGES_PER_CHUNK);
            const blocks = slice.map((it, idx) => makeBlock(it, idx, globalPage++));
            const t = `${displayLabel} (P.${i + 1}~${i + slice.length})`;
            chapters.push({
              index: chapters.length,
              title: t,
              originalTitle: t,
              content: `${displayLabel} 第 ${i + 1}~${i + slice.length} 頁`,
              blocks,
              wordCount: slice.length,
              pageCount: slice.length
            });
          }
        }
      }
    } else if (imageEntries.length <= 30) {
      const blocks = imageEntries.map((it, idx) => makeBlock(it, idx, globalPage++));
      const t = `全一話 (共 ${imageEntries.length} 頁)`;
      chapters.push({
        index: 0,
        title: t,
        originalTitle: t,
        content: `共 ${imageEntries.length} 頁漫畫圖片`,
        blocks,
        wordCount: imageEntries.length,
        pageCount: imageEntries.length
      });
    } else {
      for (let i = 0; i < imageEntries.length; i += PAGES_PER_CHUNK) {
        const slice = imageEntries.slice(i, i + PAGES_PER_CHUNK);
        const startP = i + 1;
        const endP = i + slice.length;
        const blocks = slice.map((it, idx) => makeBlock(it, idx, globalPage++));
        const t = `第 ${startP} ~ ${endP} 頁`;
        chapters.push({
          index: chapters.length,
          title: t,
          originalTitle: t,
          content: `第 ${startP} ~ ${endP} 頁漫畫圖片`,
          blocks,
          wordCount: slice.length,
          pageCount: slice.length
        });
      }
    }

    return {
      title,
      originalTitle: title,
      author,
      format: 'cbz',
      isComic: true,
      cbzZip: zip,
      mangaRtl: comicMeta.mangaRtl !== undefined ? comicMeta.mangaRtl : true,
      comicPageCount: imageEntries.length,
      totalChapters: chapters.length,
      totalWords: imageEntries.length,
      chapters
    };
  }

  // ==========================================================================
  // 4B. Direct Browser WebDAV Client (For Pure Static GitHub Pages Mode)
  // ==========================================================================
  function getDirectWebdavHeaders(extra = {}, customCfg = null) {
    const cfg = customCfg || state.webdavConfig || {};
    const headers = { ...extra };
    if (cfg.webdavUsername || cfg.webdavPassword) {
      const token = btoa(
        unescape(encodeURIComponent(`${cfg.webdavUsername || ''}:${cfg.webdavPassword || ''}`))
      );
      headers['Authorization'] = `Basic ${token}`;
    }
    return headers;
  }

  function buildDirectWebdavUrl(relPath = '/', isDirectory = false, customCfg = null) {
    const cfg = customCfg || state.webdavConfig || {};
    const rawUrl = (cfg.webdavUrl || '').trim();
    const fullInputUrl = rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`;
    const parsed = new URL(fullInputUrl);
    const origin = parsed.origin;
    const urlPath = decodeURIComponent(parsed.pathname || '/').replace(/^\/+|\/+$/g, '');

    const cfgBase = (cfg.webdavBasePath || '/').replace(/^\/+|\/+$/g, '');
    const cleanRel = (relPath || '/').replace(/^\/+|\/+$/g, '');

    // Avoid duplicating path if user put /WebDAV/小說 in both URL and basePath
    let baseSegments = [];
    if (urlPath && cfgBase) {
      if (cfgBase.startsWith(urlPath)) {
        baseSegments = cfgBase.split('/');
      } else if (urlPath.startsWith(cfgBase)) {
        baseSegments = urlPath.split('/');
      } else {
        baseSegments = [...urlPath.split('/'), ...cfgBase.split('/')];
      }
    } else if (urlPath) {
      baseSegments = urlPath.split('/');
    } else if (cfgBase) {
      baseSegments = cfgBase.split('/');
    }

    const relSegments = cleanRel ? cleanRel.split('/') : [];
    const allSegments = [...baseSegments, ...relSegments].filter(Boolean);

    const encodedPath = allSegments
      .map((s) => encodeURIComponent(decodeURIComponent(s)))
      .join('/');

    let finalUrl = encodedPath ? `${origin}/${encodedPath}` : `${origin}/`;
    if (isDirectory && !finalUrl.endsWith('/')) {
      finalUrl += '/';
    }
    return finalUrl;
  }

  const DIRECT_WEBDAV_CACHE_TTL_MS = 60 * 1000;
  const DIRECT_WEBDAV_CONCURRENCY = 6;
  const directWebdavListCache = new Map();

  function clearDirectWebdavListCache() {
    directWebdavListCache.clear();
  }

  function buildDirectWebdavCacheKey(subPath, currentDepth, maxDepth, customCfg) {
    const cfg = customCfg || state.webdavConfig || {};
    return `${cfg.webdavUrl || ''}|${cfg.webdavBasePath || '/'}|${cfg.webdavUsername || ''}|${subPath || '/'}|${currentDepth}|${maxDepth}`;
  }

  async function propfindDirectWebdavDir(subPath, currentDepth, maxDepth, customCfg) {
    const url = buildDirectWebdavUrl(subPath, true, customCfg);
    const res = await fetch(url, {
      method: 'PROPFIND',
      headers: getDirectWebdavHeaders(
        {
          Depth: '1',
          'Content-Type': 'application/xml; charset=utf-8'
        },
        customCfg
      )
    });
    if (!res.ok && res.status !== 207) {
      throw new Error(`WebDAV HTTP ${res.status}`);
    }
    const xmlText = await res.text();
    const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
    const responses = Array.from(doc.querySelectorAll('response, *|response'));
    const books = [];
    const subDirs = [];

    const reqUrlObj = new URL(url);
    const reqPathClean = decodeURIComponent(reqUrlObj.pathname).replace(/\/+$/, '');

    responses.forEach((el, idx) => {
      const hrefEl = el.querySelector('href, *|href');
      if (!hrefEl) return;
      const decodedHref = decodeURIComponent(hrefEl.textContent.trim());
      const hrefPath = decodedHref.replace(/^https?:\/\/[^/]+/i, '').replace(/\/+$/, '');

      const isCollection =
        el.querySelectorAll('collection, *|collection').length > 0 ||
        decodedHref.endsWith('/');

      // Skip the current directory entry itself
      if (hrefPath === reqPathClean || (idx === 0 && isCollection)) {
        return;
      }

      const baseName = hrefPath.split('/').filter(Boolean).pop() || '';
      if (!baseName || baseName.startsWith('.') || baseName === '@eaDir' || baseName === '#recycle') {
        return;
      }

      const relFromRoot = [subPath.replace(/^\/+|\/+$/g, ''), baseName].filter(Boolean).join('/');

      if (isCollection) {
        if (currentDepth < maxDepth) {
          subDirs.push(relFromRoot);
        }
        return;
      }

      if (!/\.(txt|epub|pdf|mobi|azw3|azw|cbz)$/i.test(baseName)) return;

      const lowerName = baseName.toLowerCase();
      const ext = lowerName.endsWith('.epub')
        ? 'epub'
        : lowerName.endsWith('.cbz')
        ? 'cbz'
        : lowerName.endsWith('.pdf')
        ? 'pdf'
        : lowerName.endsWith('.azw3')
        ? 'azw3'
        : lowerName.endsWith('.mobi') || lowerName.endsWith('.azw')
        ? 'mobi'
        : 'txt';
      const rawTitle = baseName.replace(/\.(txt|epub|pdf|mobi|azw3|azw|cbz)$/i, '');
      const sizeEl = el.querySelector('getcontentlength, *|getcontentlength');
      const size = sizeEl ? parseInt(sizeEl.textContent.trim(), 10) || 0 : 0;
      const id = `webdav_direct_${btoa(unescape(encodeURIComponent(relFromRoot)))}`;

      const folderLabel = subPath.replace(/^\/+|\/+$/g, '') || 'WebDAV 書庫';

      books.push({
        id,
        source: 'webdav-direct',
        relativePath: relFromRoot,
        filename: baseName,
        title: convertStr(rawTitle),
        originalTitle: rawTitle,
        folder: convertStr(folderLabel),
        originalFolder: folderLabel,
        format: ext,
        size,
        mtime: new Date().toISOString()
      });
    });

    return { books, subDirs };
  }

  async function listDirectWebdavBooks(subPath = '/', currentDepth = 0, maxDepth = 3, customCfg = null, options = {}) {
    const bypassCache = Boolean(options && options.bypassCache);
    const startSubPath = subPath || '/';
    const cacheKey = buildDirectWebdavCacheKey(startSubPath, currentDepth, maxDepth, customCfg);
    if (!bypassCache) {
      const cached = directWebdavListCache.get(cacheKey);
      if (cached && Date.now() - cached.timestamp < DIRECT_WEBDAV_CACHE_TTL_MS) {
        return cached.books;
      }
    }

    const queue = [{ subPath: startSubPath, depth: currentDepth }];
    const books = [];
    let inFlight = 0;
    let rootError = null;

    await new Promise((resolve) => {
      const pump = () => {
        while (inFlight < DIRECT_WEBDAV_CONCURRENCY && queue.length > 0) {
          const item = queue.shift();
          inFlight++;
          propfindDirectWebdavDir(item.subPath, item.depth, maxDepth, customCfg)
            .then(({ books: dirBooks, subDirs }) => {
              for (let i = 0; i < dirBooks.length; i++) books.push(dirBooks[i]);
              for (let i = 0; i < subDirs.length; i++) {
                queue.push({ subPath: subDirs[i], depth: item.depth + 1 });
              }
            })
            .catch((err) => {
              if (item.depth === currentDepth && item.subPath === startSubPath) {
                rootError = err;
              }
            })
            .finally(() => {
              inFlight--;
              if (queue.length === 0 && inFlight === 0) {
                resolve();
              } else {
                pump();
              }
            });
        }
        if (queue.length === 0 && inFlight === 0) resolve();
      };
      pump();
    });

    if (rootError) throw rootError;

    directWebdavListCache.set(cacheKey, { books, timestamp: Date.now() });
    if (directWebdavListCache.size > 16) {
      const oldestKey = directWebdavListCache.keys().next().value;
      directWebdavListCache.delete(oldestKey);
    }
    return books;
  }

  // ==========================================================================
  // 5. Cloud Sync Engine (NAS Server /api/sync + Direct WebDAV .novel-reader-sync.json)
  // ==========================================================================
  let syncTimeout = null;

  function hasUnsyncedLocalData(remote) {
    const r = remote || {};
    for (const [bookId, lProg] of Object.entries(state.progress || {})) {
      if (!lProg) continue;
      const rProg = r.progress?.[bookId];
      if (!rProg || new Date(lProg.updatedAt || 0) > new Date(rProg.updatedAt || 0)) {
        return true;
      }
    }
    for (const [bookId, lStat] of Object.entries(state.bookStatus || {})) {
      if (!lStat) continue;
      const rStat = r.bookStatus?.[bookId];
      if (!rStat || new Date(lStat.updatedAt || 0) > new Date(rStat.updatedAt || 0)) {
        return true;
      }
    }
    for (const [bookId, lList] of Object.entries(state.bookmarks || {})) {
      if (Array.isArray(lList) && lList.length > 0 && (!r.bookmarks?.[bookId] || r.bookmarks[bookId].length === 0)) {
        return true;
      }
    }
    for (const [bookId, lAnnot] of Object.entries(state.annotations || {})) {
      if (lAnnot && typeof lAnnot === 'object' && !r.annotations?.[bookId]) {
        return true;
      }
    }
    return false;
  }

  async function pullCloudSync(silent = false, { skipRender = false } = {}) {
    updateSyncIndicator('同步中...');
    try {
      if (state.serverAvailable) {
        const res = await apiFetch(`/api/sync?syncKey=${encodeURIComponent(state.syncKey)}`);
        if (res.ok && res.data) {
          const needsBackfill = hasUnsyncedLocalData(res.data);
          mergeIncomingSyncData(res.data, { skipRender });
          if (needsBackfill) {
            await pushCloudSync();
          }
          updateSyncIndicator('☁️ 雲端進度已同步');
          if (!silent) showToast(`已同步「${state.syncKey}」的跨裝置閱讀紀錄`);
          return { synced: true, pushedLocal: needsBackfill };
        }
      } else if (state.webdavConfig?.enableWebdav && state.webdavConfig?.webdavUrl) {
        const syncUrl = buildDirectWebdavUrl('.novel-reader-sync.json');
        const res = await fetch(syncUrl, {
          method: 'GET',
          headers: getDirectWebdavHeaders()
        });
        if (res.ok) {
          const store = await res.json();
          const profile = store?.profiles?.[state.syncKey];
          if (profile) {
            const needsBackfill = hasUnsyncedLocalData(profile);
            mergeIncomingSyncData(profile, { skipRender });
            if (needsBackfill) {
              await pushCloudSync();
            }
            updateSyncIndicator('☁️ WebDAV 已同步');
            if (!silent) showToast(`已從 WebDAV 同步「${state.syncKey}」的閱讀紀錄`);
            return { synced: true, pushedLocal: needsBackfill };
          }
        }
      }
      updateSyncIndicator('☁️ 本機同步已就緒');
    } catch (err) {
      updateSyncIndicator('⚠️ 離線快取模式');
    }
    return { synced: false, pushedLocal: false };
  }

  function mergeIncomingSyncData(remote, { skipRender = false } = {}) {
    if (!remote) return;
    if (remote.progress && typeof remote.progress === 'object') {
      for (const [bookId, rProg] of Object.entries(remote.progress)) {
        const localProg = state.progress[bookId];
        if (
          !localProg ||
          !localProg.updatedAt ||
          new Date(rProg.updatedAt || 0) >= new Date(localProg.updatedAt)
        ) {
          state.progress[bookId] = rProg;
        }
      }
    }
    if (remote.bookmarks && typeof remote.bookmarks === 'object') {
      for (const [bookId, rList] of Object.entries(remote.bookmarks)) {
        if (Array.isArray(rList) && rList.length > 0) {
          state.bookmarks[bookId] = rList;
        }
      }
    }
    if (remote.annotations && typeof remote.annotations === 'object') {
      for (const [bookId, rAnnot] of Object.entries(remote.annotations)) {
        if (rAnnot && typeof rAnnot === 'object') {
          state.annotations[bookId] = rAnnot;
        }
      }
    }
    if (remote.bookStatus && typeof remote.bookStatus === 'object') {
      for (const [bookId, rStat] of Object.entries(remote.bookStatus)) {
        const localStat = state.bookStatus[bookId];
        if (
          !localStat ||
          !localStat.updatedAt ||
          new Date(rStat.updatedAt || 0) >= new Date(localStat.updatedAt)
        ) {
          state.bookStatus[bookId] = rStat;
        }
      }
    }
    if (remote.settings && typeof remote.settings === 'object') {
      state.settings = { ...state.settings, ...remote.settings };
      applyReaderSettingsToDOM();
    }
    saveLocalCache();
    if (!skipRender) {
      renderLibrary();
    }
  }

  async function pushCloudSync(singleBookProgress = null, { keepalive = false } = {}) {
    saveLocalCache();
    updateSyncIndicator('☁️ 正在儲存進度...');
    try {
      if (state.serverAvailable) {
        const payload = {
          syncKey: state.syncKey,
          singleProgress: singleBookProgress,
          progress: state.progress,
          bookmarks: state.bookmarks,
          annotations: state.annotations,
          bookStatus: state.bookStatus,
          settings: state.settings
        };
        await apiFetch('/api/sync', {
          method: 'POST',
          keepalive,
          body: JSON.stringify(payload)
        });
        updateSyncIndicator('☁️ 進度已同步');
      } else if (state.webdavConfig?.enableWebdav && state.webdavConfig?.webdavUrl) {
        const syncUrl = buildDirectWebdavUrl('.novel-reader-sync.json');
        const store = {
          profiles: {
            [state.syncKey]: {
              syncKey: state.syncKey,
              updatedAt: new Date().toISOString(),
              progress: state.progress,
              bookmarks: state.bookmarks,
              annotations: state.annotations,
              bookStatus: state.bookStatus,
              settings: state.settings
            }
          }
        };
        await fetch(syncUrl, {
          method: 'PUT',
          headers: getDirectWebdavHeaders({ 'Content-Type': 'application/json; charset=utf-8' }),
          body: JSON.stringify(store, null, 2)
        });
        updateSyncIndicator('☁️ 已同步至 WebDAV');
      } else {
        updateSyncIndicator('💾 已儲存至本機');
      }
    } catch (_) {
      updateSyncIndicator('⚠️ 暫存於本機');
    }
  }

  function scheduleProgressSync(immediate = false) {
    if (!state.currentBook || !state.currentChapter) return;

    const scrollPercent = calculateCurrentScrollPercent();
    const bookId = state.currentBook.id;

    const existingMeta = state.books.find((b) => b.id === bookId) || {};
    const record = {
      bookId,
      title: state.currentBook.originalTitle || state.currentBook.title,
      folder: existingMeta.originalFolder || existingMeta.folder || '書庫',
      format: state.currentBook.format || existingMeta.format || 'txt',
      chapterIndex: state.currentChapter.index,
      chapterTitle: state.currentChapter.originalTitle || state.currentChapter.title,
      totalChapters: state.currentBook.totalChapters || 1,
      scrollPercent,
      updatedAt: new Date().toISOString()
    };

    state.progress[bookId] = record;
    saveLocalCache();

    if (syncTimeout) clearTimeout(syncTimeout);
    if (immediate) {
      syncTimeout = null;
      pushCloudSync(record);
    } else {
      syncTimeout = setTimeout(() => {
        pushCloudSync(record);
      }, 900);
    }
  }

  function formatCompactReaderSyncLabel(text) {
    const raw = String(text || '');
    if (raw.includes('離線') || raw.includes('暫存')) return '⚠️ 離線';
    if (raw.includes('本機')) return '💾 已本機';
    if (raw.includes('正在') || raw.includes('同步中')) return '☁️ 同步中';
    return '☁️ 已同步';
  }

  function updateSyncIndicator(text) {
    const libBadge = document.getElementById('last-sync-badge');
    const readerBadge = document.getElementById('reader-sync-indicator');
    const syncKeyEl = document.getElementById('sync-key-badge');
    if (libBadge) libBadge.textContent = text;
    if (readerBadge) {
      const compact = formatCompactReaderSyncLabel(text);
      const isTransientSaving = compact === '☁️ 同步中';
      const curText = readerBadge.textContent || '';
      const alreadySettled = curText === '☁️ 已同步' || curText === '💾 已本機';
      // In E-Ink mode, avoid flashing the topbar badge on every routine background progress save
      if (!(isEinkActive() && isTransientSaving && alreadySettled) && curText !== compact) {
        readerBadge.textContent = compact;
      }
      readerBadge.title = text;
    }
    if (syncKeyEl) syncKeyEl.textContent = state.syncKey;
  }

  // ==========================================================================
  // 6. Initialize & Load Library Books
  // ==========================================================================
  async function probeNasHealthWithRetry() {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await apiFetch('/api/health', { timeoutMs: 6500 });
        if (res && res.ok) return res;
      } catch (_) {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 450));
        }
      }
    }
    return null;
  }

  function getOfflineBooksList() {
    return Array.from(state.offlineMetaMap.values()).map((b) => ({
      ...b,
      title: convertStr(b.originalTitle || b.title),
      folder: convertStr(b.originalFolder || b.folder)
    }));
  }

  function parseTimestampMsClient(val) {
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (!val) return 0;
    const ms = Date.parse(val);
    return Number.isFinite(ms) ? ms : 0;
  }

  function buildSortedFoldersListClient(books, dirMtimes = {}) {
    const statsMap = new Map();
    for (const item of books || []) {
      const folder = item.originalFolder || item.folder || '未分類書庫';
      let entry = statsMap.get(folder);
      if (!entry) {
        entry = {
          folder,
          count: 0,
          lastModified: parseTimestampMsClient(dirMtimes[folder])
        };
        statsMap.set(folder, entry);
      }
      entry.count += 1;
      const itemMs = parseTimestampMsClient(item.mtime || item.updatedAt);
      if (itemMs > entry.lastModified) {
        entry.lastModified = itemMs;
      }
    }

    return Array.from(statsMap.values()).sort((a, b) => {
      if (b.lastModified !== a.lastModified) return b.lastModified - a.lastModified;
      if (b.count !== a.count) return b.count - a.count;
      return a.folder.localeCompare(b.folder, 'zh-Hant');
    });
  }

  function applyFolderEntriesToState(entries) {
    state.folderEntries = Array.isArray(entries) ? entries : [];
    const map = {};
    state.folderEntries.forEach((e) => {
      if (e && e.folder) map[e.folder] = e.count || 0;
    });
    state.folderCountsMap = map;
  }

  function saveLibrarySnapshot(payload) {
    try {
      localStorage.setItem(STORAGE_KEYS.LIBRARY_SNAPSHOT, JSON.stringify(payload));
    } catch (_) {}
  }

  function hydrateLibrarySnapshot() {
    if (
      state.offlineOnly ||
      state.currentPage !== 1 ||
      state.selectedFolder !== 'ALL' ||
      state.selectedFormat !== 'ALL' ||
      state.selectedPubStatus !== 'ALL' ||
      state.selectedReadStatus !== 'ALL' ||
      (state.searchQuery && state.searchQuery.trim())
    ) {
      return false;
    }
    const snap = loadLocalJson(STORAGE_KEYS.LIBRARY_SNAPSHOT, null);
    if (!snap || !Array.isArray(snap.books) || snap.books.length === 0) return false;
    state.books = snap.books;
    state.totalBooksCount = snap.total || snap.books.length;
    state.totalPages = snap.totalPages || 1;
    state.statusCounts = snap.statusCounts || null;
    if (Array.isArray(snap.foldersList)) {
      applyFolderEntriesToState(snap.foldersList);
    } else {
      applyFolderEntriesToState(buildSortedFoldersListClient(snap.books));
    }
    const connText = document.getElementById('conn-status-text');
    if (connText) {
      const countDisplay = (snap.totalAll || snap.total || snap.books.length).toLocaleString();
      connText.textContent = `⚡ 已顯示快取書庫 (${countDisplay} 本) · 同步中...`;
    }
    renderLibrary();
    return true;
  }

  let hasBootConfigSynced = false;

  async function loadLibrary(page = state.currentPage, skipBackfillRefresh = false, options = {}) {
    state.currentPage = page;
    const connDot = document.getElementById('conn-dot');
    const connText = document.getElementById('conn-status-text');

    if (state.offlineOnly) {
      await ensureOpenCC().catch(() => {});
      await refreshOfflineCatalog();
      const offlineList = getOfflineBooksList();
      state.books = offlineList;
      state.totalBooksCount = offlineList.length;
      state.totalPages = 1;
      state.statusCounts = null;
      applyFolderEntriesToState(buildSortedFoldersListClient(offlineList));
      connDot.classList.remove('offline');
      connText.textContent = `💾 本機離線書庫 (${offlineList.length} 本已快取 · 省電零網路流量)`;
      renderLibrary();
      return;
    }

    // Fire offline catalog refresh without blocking network requests
    refreshOfflineCatalog().catch(() => {});

    let nasLoaded = false;
    let syncResult = null;
    try {
      const activeConvertMode = state.settings.convertMode || 's2twp';
      const queryParams = new URLSearchParams({
        convert: activeConvertMode,
        syncKey: state.syncKey || 'default',
        page: String(state.currentPage),
        limit: String(state.pageSize),
        folder: state.selectedFolder,
        format: state.selectedFormat,
        pubStatus: state.selectedPubStatus || 'ALL',
        readStatus: state.selectedReadStatus || 'ALL',
        sort: state.sortBy,
        q: state.searchQuery
      });

      const fetchBooksDirect = () =>
        apiFetch(`/api/books?${queryParams.toString()}`, { timeoutMs: 25000 });

      const shouldSyncMeta = Boolean(!skipBackfillRefresh && (options.syncMeta || !hasBootConfigSynced));
      const cfgPromise = shouldSyncMeta
        ? apiFetch('/api/config', { timeoutMs: 6500 }).catch(() => null)
        : Promise.resolve(null);
      const syncPromise = shouldSyncMeta
        ? pullCloudSync(true, { skipRender: true })
        : Promise.resolve({ synced: false, pushedLocal: false });

      let booksRes = null;
      try {
        // Direct parallel fetch skips serial /api/health round-trip!
        const [cfgRes, bRes, syncOutcome] = await Promise.all([
          cfgPromise,
          fetchBooksDirect(),
          syncPromise
        ]);
        booksRes = bRes;
        syncResult = syncOutcome;
        if (cfgRes && cfgRes.ok && cfgRes.config) {
          state.webdavConfig = {
            ...state.webdavConfig,
            enableWebdav: cfgRes.config.enableWebdav,
            webdavUrl: cfgRes.config.webdavUrl || state.webdavConfig.webdavUrl,
            webdavUsername: cfgRes.config.webdavUsername || state.webdavConfig.webdavUsername,
            webdavBasePath: cfgRes.config.webdavBasePath || state.webdavConfig.webdavBasePath
          };
        }
      } catch (_) {
        // Retry once via health probe in case Tailscale/NAS was waking up
        const healthOk = Boolean(await probeNasHealthWithRetry());
        if (healthOk) {
          booksRes = await fetchBooksDirect();
        }
      }

      if (booksRes && booksRes.ok) {
        if (shouldSyncMeta) hasBootConfigSynced = true;
        state.serverAvailable = true;
        state.connectionMode = 'nas-server';
        state.books = (booksRes.books || []).map((b) => ({
          ...b,
          _serverConvertMode: activeConvertMode
        }));
        state.totalBooksCount = booksRes.total || 0;
        state.totalPages = booksRes.totalPages || 1;
        state.statusCounts = booksRes.statusCounts || null;

        if (Array.isArray(booksRes.foldersList)) {
          applyFolderEntriesToState(
            booksRes.foldersList.map((entry) => ({
              ...entry,
              _serverConvertMode: activeConvertMode
            }))
          );
        } else {
          state.folderCountsMap = booksRes.folders || {};
          state.folderEntries = Object.entries(state.folderCountsMap).map(([folder, count]) => ({
            folder,
            count,
            lastModified: 0
          }));
        }

        if (
          state.currentPage === 1 &&
          state.selectedFolder === 'ALL' &&
          state.selectedFormat === 'ALL' &&
          state.selectedPubStatus === 'ALL' &&
          state.selectedReadStatus === 'ALL' &&
          !state.searchQuery.trim()
        ) {
          saveLibrarySnapshot({
            total: state.totalBooksCount,
            totalAll: booksRes.totalAll || state.totalBooksCount,
            totalPages: state.totalPages,
            statusCounts: state.statusCounts,
            foldersList: state.folderEntries,
            books: state.books
          });
        }

        connDot.classList.remove('offline');
        const countDisplay = (booksRes.totalAll || booksRes.total || 0).toLocaleString();
        connText.textContent = `NAS 伺服器已連線 (${countDisplay} 本小說)`;
        nasLoaded = true;
      }
    } catch (_) {
      state.serverAvailable = false;
    }

    if (nasLoaded) {
      if (syncResult?.pushedLocal && !skipBackfillRefresh) {
        return loadLibrary(state.currentPage, true);
      }
      renderLibrary();
      return;
    }

    // 2. Direct Browser WebDAV Mode (when hosted on GitHub Pages without backend)
    if (state.webdavConfig?.enableWebdav && state.webdavConfig?.webdavUrl) {
      try {
        await ensureOpenCC().catch(() => {});
        const directBooks = await listDirectWebdavBooks();
        state.connectionMode = 'webdav-direct';
        state.books = directBooks;
        applyFolderEntriesToState(buildSortedFoldersListClient(directBooks));
        connDot.classList.remove('offline');
        connText.textContent = `WebDAV 直接連線 (${state.books.length} 本小說)`;
        await pullCloudSync(true);
        renderLibrary();
        return;
      } catch (err) {
        showToast(`WebDAV 直接連線失敗 (${err.message})`);
      }
    }

    // 2b. Offline IndexedDB Library Mode (works with Wi-Fi / Tailscale turned off!)
    if (state.offlineMetaMap.size > 0) {
      await ensureOpenCC().catch(() => {});
      const offlineList = getOfflineBooksList();
      state.connectionMode = 'offline-db';
      state.books = offlineList;
      state.totalBooksCount = offlineList.length;
      state.totalPages = 1;
      state.statusCounts = null;
      applyFolderEntriesToState(buildSortedFoldersListClient(offlineList));
      connDot.classList.remove('offline');
      connText.textContent = `📴 離線閱讀模式 (${offlineList.length} 本本機離線書 · 省電中)`;
      renderLibrary();
      return;
    }

    // 3. Fallback: Static GitHub Pages Demo Mode (loads ./demo-books.json)
    try {
      await ensureOpenCC().catch(() => {});
      const res = await fetch('./demo-books.json');
      if (res.ok) {
        const demoBooks = await res.json();
        state.connectionMode = 'static-demo';
        state.books = demoBooks.map((b) => {
          state.inMemoryBooks.set(b.id, b);
          return {
            id: b.id,
            source: 'demo',
            relativePath: b.relativePath,
            filename: b.filename,
            title: convertStr(b.originalTitle || b.title),
            originalTitle: b.originalTitle || b.title,
            folder: convertStr(b.originalFolder || b.folder),
            originalFolder: b.originalFolder || b.folder,
            format: b.format,
            size: b.size,
            mtime: b.mtime
          };
        });
        applyFolderEntriesToState(buildSortedFoldersListClient(state.books));
        connDot.classList.remove('offline');
        connText.textContent = `雲端書庫展示模式 (${state.books.length} 本小說 · 可於設定連回私人 NAS)`;
        renderLibrary();
        return;
      }
    } catch (err) {
      connDot.classList.add('offline');
      connText.textContent = '尚未連線至 NAS 書庫，請點擊右上角「NAS 連線設定」';
    }
  }

  // ==========================================================================
  // 7. Render Bookshelf, Subfolder Categories & Continue Reading Shelf
  // ==========================================================================
  function formatBytes(bytes) {
    if (!bytes || bytes === 0) return '0 KB';
    const k = 1024;
    if (bytes < k * 1024) return `${Math.max(1, Math.round(bytes / k))} KB`;
    return `${(bytes / (k * 1024)).toFixed(1)} MB`;
  }

  function formatRelativeTime(isoStr) {
    if (!isoStr) return '';
    const diffSec = Math.floor((Date.now() - new Date(isoStr).getTime()) / 1000);
    if (diffSec < 60) return '剛剛';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分鐘前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小時前`;
    return `${Math.floor(diffSec / 86400)} 天前`;
  }

  function getCoverToneClass(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      hash = (hash << 5) - hash + str.charCodeAt(i);
      hash |= 0;
    }
    return `cover-tone-${Math.abs(hash) % 6}`;
  }

  function renderLibrary() {
    renderContinueReading();
    renderFolderTabs();
    renderStatusFilterTabs();
    renderBatchStatusBar();
    renderBooksGrid();
    renderPaginationBar();
    updateGlobalConvertButtonUI();
  }

  function computeClientStatusCounts() {
    let baseBooks = state.books || [];
    if (state.selectedFolder && state.selectedFolder !== 'ALL') {
      baseBooks = baseBooks.filter(
        (b) => (b.originalFolder || b.folder) === state.selectedFolder
      );
    }
    if (state.selectedFormat && state.selectedFormat !== 'ALL') {
      baseBooks = baseBooks.filter((b) => b.format === state.selectedFormat);
    }
    if (state.searchQuery && state.searchQuery.trim()) {
      const matchQuery = compileBooleanQueryClient(state.searchQuery);
      baseBooks = baseBooks.filter((b) => {
        const target = `${b.originalTitle || ''} ${b.title || ''} ${b.originalFolder || ''} ${
          b.folder || ''
        } ${b.filename || ''}`.toLowerCase();
        return matchQuery(target);
      });
    }

    const pub = { ALL: baseBooks.length, ongoing: 0, completed: 0, oneshot: 0, hiatus: 0 };
    const read = { ALL: baseBooks.length, unread: 0, reading: 0, finished: 0, dropped: 0 };
    baseBooks.forEach((b) => {
      const p = deriveBookPubStatusClient(b);
      const r = deriveBookReadStatusClient(b);
      if (p && pub[p] !== undefined) pub[p]++;
      if (r && read[r] !== undefined) read[r]++;
    });
    return { pub, read };
  }

  function renderStatusFilterTabs() {
    const counts =
      !state.offlineOnly && state.serverAvailable && state.statusCounts
        ? state.statusCounts
        : computeClientStatusCounts();
    const pubLabels = {
      ALL: '全部狀態',
      ongoing: '連載中',
      completed: '已完結',
      oneshot: '全一冊',
      hiatus: '斷尾'
    };
    const readLabels = {
      ALL: '全部閱讀',
      unread: '未讀',
      reading: '正在讀',
      finished: '已讀完',
      dropped: '棄追'
    };

    document.querySelectorAll('#pub-status-tabs [data-pub-status]').forEach((btn) => {
      const val = btn.dataset.pubStatus;
      btn.classList.toggle('active', state.selectedPubStatus === val);
      const cnt = counts?.pub?.[val];
      btn.innerHTML =
        typeof cnt === 'number' && cnt > 0
          ? `${pubLabels[val] || val} <span class="status-pill-count">${cnt}</span>`
          : `${pubLabels[val] || val}`;
    });

    document.querySelectorAll('#read-status-tabs [data-read-status]').forEach((btn) => {
      const val = btn.dataset.readStatus;
      btn.classList.toggle('active', state.selectedReadStatus === val);
      const cnt = counts?.read?.[val];
      btn.innerHTML =
        typeof cnt === 'number' && cnt > 0
          ? `${readLabels[val] || val} <span class="status-pill-count">${cnt}</span>`
          : `${readLabels[val] || val}`;
    });

    const offlineFilterBtn = document.getElementById('offline-filter-btn');
    if (offlineFilterBtn) {
      const offCount = state.offlineBookIds ? state.offlineBookIds.size : 0;
      offlineFilterBtn.classList.toggle('active', Boolean(state.offlineOnly));
      offlineFilterBtn.textContent = offCount > 0 ? `💾 離線書庫 (${offCount})` : '💾 離線書庫';
    }

    const selectTriggerBtn = document.getElementById('toggle-select-mode-btn');
    if (selectTriggerBtn) {
      selectTriggerBtn.classList.toggle('active', state.selectionMode);
      selectTriggerBtn.textContent = state.selectionMode
        ? '✓ 選取模式中（點書卡勾選）'
        : '長按進入選取模式';
    }
  }

  function renderBatchStatusBar() {
    const bar = document.getElementById('batch-status-bar');
    const countEl = document.getElementById('batch-selected-count');
    if (!bar) return;
    bar.style.display = state.selectionMode ? 'flex' : 'none';
    if (countEl) {
      countEl.textContent = `已選取 ${state.selectedBookIds.size} 本書籍`;
    }
  }

  function toggleSelectionMode(forceState = null) {
    const next = forceState !== null ? Boolean(forceState) : !state.selectionMode;
    state.selectionMode = next;
    if (!next) {
      state.selectedBookIds.clear();
    }
    renderStatusFilterTabs();
    renderBatchStatusBar();
    renderBooksGrid();
  }

  async function applyBookStatusUpdate(bookIds, patch) {
    if (!Array.isArray(bookIds) || bookIds.length === 0) return;
    const nowIso = new Date().toISOString();
    bookIds.forEach((bookId) => {
      const cur = state.bookStatus[bookId] || {};
      const next = { ...cur, updatedAt: nowIso };
      if (patch.pubStatus !== undefined) {
        if (patch.pubStatus) next.pubStatus = patch.pubStatus;
        else delete next.pubStatus;
      }
      if (patch.readStatus !== undefined) {
        if (patch.readStatus) next.readStatus = patch.readStatus;
        else delete next.readStatus;
      }
      if (!next.pubStatus && !next.readStatus) {
        delete state.bookStatus[bookId];
      } else {
        state.bookStatus[bookId] = next;
      }
    });

    await pushCloudSync();
    if (state.serverAvailable) {
      await loadLibrary(state.currentPage);
    } else {
      renderLibrary();
    }
  }

  function openBookStatusModal(book) {
    if (!book) return;
    state.editingStatusBookId = book.id;
    const titleEl = document.getElementById('status-modal-book-name');
    if (titleEl) {
      titleEl.textContent = convertStr(book.originalTitle || book.title);
    }

    const saved = state.bookStatus?.[book.id] || {};
    const activePub = saved.pubStatus || '';
    const activeRead = saved.readStatus || '';

    document.querySelectorAll('#modal-pub-status-group [data-modal-pub]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.modalPub === activePub);
    });
    document.querySelectorAll('#modal-read-status-group [data-modal-read]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.modalRead === activeRead);
    });

    document.getElementById('drawer-backdrop').classList.add('open');
    document.getElementById('book-status-modal').classList.add('open');
  }

  function scheduleBookPrefetch(bookId, chapterIdx = 0) {
    if (!bookId || !state.serverAvailable || state.offlineOnly || state.inMemoryBooks.has(bookId)) {
      return;
    }
    const mode = state.settings.convertMode || 's2twp';
    const tocKey = `${bookId}:${mode}`;
    const chKey = `${bookId}:${chapterIdx}:${mode}`;
    if (state.bookTocCache.has(tocKey) && state.chapterCache.has(chKey)) return;
    if (state.inFlightPrefetches.has(chKey)) return;

    const task = apiFetch(
      `/api/books/${encodeURIComponent(bookId)}/open?chapter=${chapterIdx}&convert=${encodeURIComponent(mode)}`,
      { timeoutMs: 8000 }
    )
      .then((res) => {
        if (res && res.ok && res.book) {
          setLruCache(state.bookTocCache, tocKey, res.book, 24);
          if (res.chapter) {
            setLruCache(
              state.chapterCache,
              `${bookId}:${res.chapter.index}:${mode}`,
              res.chapter,
              64
            );
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        state.inFlightPrefetches.delete(chKey);
      });

    state.inFlightPrefetches.set(chKey, task);
  }

  function renderContinueReading() {
    const section = document.getElementById('continue-reading-section');
    const grid = document.getElementById('continue-reading-grid');

    const progressEntries = Object.values(state.progress || {})
      .filter((p) => p && p.bookId)
      .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0))
      .slice(0, 3);

    if (progressEntries.length === 0) {
      section.style.display = 'none';
      return;
    }

    section.style.display = 'block';
    grid.innerHTML = '';
    const frag = document.createDocumentFragment();

    progressEntries.forEach((prog) => {
      const displayTitle = convertStr(prog.title || '未命名小說');
      const displayChapter = convertStr(prog.chapterTitle || `第 ${(prog.chapterIndex || 0) + 1} 章`);
      const totalCh = prog.totalChapters || 1;
      const overallPct = Math.min(
        100,
        Math.max(
          1,
          Math.round((((prog.chapterIndex || 0) + (prog.scrollPercent || 0) / 100) / totalCh) * 100)
        )
      );

      const card = document.createElement('div');
      card.className = 'continue-card';
      card.innerHTML = `
        <div class="mini-book-spine ${getCoverToneClass(prog.bookId)}">
          <span>${escapeHtml(displayTitle.slice(0, 2))}</span>
        </div>
        <div class="continue-info">
          <div class="continue-book-title">${escapeHtml(displayTitle)}</div>
          <div class="continue-chapter">${escapeHtml(displayChapter)} · ${formatRelativeTime(prog.updatedAt)}</div>
          <div class="progress-row">
            <div class="progress-track">
              <div class="progress-fill" style="width: ${overallPct}%"></div>
            </div>
            <span class="progress-pct">${overallPct}%</span>
          </div>
        </div>
      `;
      const prewarm = () => scheduleBookPrefetch(prog.bookId, prog.chapterIndex || 0);
      card.addEventListener('pointerenter', prewarm, { passive: true });
      card.addEventListener('touchstart', prewarm, { passive: true });
      card.addEventListener('click', () => {
        openBookReader(prog.bookId, prog.chapterIndex || 0, prog.scrollPercent || 0);
      });
      frag.appendChild(card);
    });
    grid.appendChild(frag);
  }

  function renderFolderTabs() {
    const container = document.getElementById('folder-tabs');
    container.innerHTML = '';
    const frag = document.createDocumentFragment();

    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = `folder-tab ${state.selectedFolder === 'ALL' ? 'active' : ''}`;
    allBtn.textContent = `全部書庫 (${state.totalBooksCount || state.books.length})`;
    allBtn.addEventListener('click', () => {
      state.selectedFolder = 'ALL';
      state.currentPage = 1;
      loadLibrary(1);
    });
    frag.appendChild(allBtn);

    // Sort folders by lastModified descending (most recently changed first)
    const rawEntries =
      Array.isArray(state.folderEntries) && state.folderEntries.length > 0
        ? state.folderEntries.slice()
        : Object.entries(state.folderCountsMap || {}).map(([folder, count]) => ({
            folder,
            count,
            lastModified: 0
          }));

    rawEntries.sort((a, b) => {
      const ma = parseTimestampMsClient(a.lastModified);
      const mb = parseTimestampMsClient(b.lastModified);
      if (mb !== ma) return mb - ma;
      if ((b.count || 0) !== (a.count || 0)) return (b.count || 0) - (a.count || 0);
      return String(a.folder || '').localeCompare(String(b.folder || ''), 'zh-Hant');
    });

    const topFolders = rawEntries.slice(0, 15);

    topFolders.forEach(({ folder, displayFolder: serverDisplayFolder, count, lastModified, _serverConvertMode }) => {
      const activeMode = state.settings.convertMode || 's2twp';
      const displayFolder =
        serverDisplayFolder && _serverConvertMode === activeMode
          ? serverDisplayFolder
          : convertStr(folder);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `folder-tab ${state.selectedFolder === folder ? 'active' : ''}`;
      btn.textContent = `📁 ${displayFolder} (${count})`;
      if (lastModified > 0) {
        btn.title = `上次變更：${new Date(lastModified).toLocaleString('zh-TW')}`;
      }
      btn.addEventListener('click', () => {
        state.selectedFolder = folder;
        state.currentPage = 1;
        loadLibrary(1);
      });
      frag.appendChild(btn);
    });
    container.appendChild(frag);
  }

  function renderPaginationBar() {
    const bar = document.getElementById('pagination-bar');
    const prevBtn = document.getElementById('prev-page-btn');
    const nextBtn = document.getElementById('next-page-btn');
    const indicator = document.getElementById('page-indicator');
    if (!bar) return;

    if (state.totalPages <= 1) {
      bar.style.display = 'none';
      return;
    }

    bar.style.display = 'flex';
    prevBtn.disabled = state.currentPage <= 1;
    nextBtn.disabled = state.currentPage >= state.totalPages;
    indicator.textContent = `第 ${state.currentPage} / ${state.totalPages} 頁 (共 ${state.totalBooksCount.toLocaleString()} 本)`;
  }

  let booksGridDelegated = false;
  const displayedBooksMap = new Map();

  function updateBookCardSelectionUI(card, isSelected) {
    if (!card) return;
    card.classList.toggle('selected', isSelected);
    const badge = card.querySelector('.book-select-badge');
    if (badge) badge.textContent = isSelected ? '✓' : '';
    const action = card.querySelector('.book-read-action');
    if (action) {
      action.textContent = state.selectionMode
        ? isSelected
          ? '已選取'
          : '點擊選取'
        : card.dataset.actionLabel || '開始閱讀 →';
    }
  }

  function bindBooksGridDelegation(grid) {
    if (booksGridDelegated || !grid) return;
    booksGridDelegated = true;

    let longPressTimer = null;
    let longPressTriggered = false;
    let startX = 0;
    let startY = 0;
    let lastPrewarmBookId = '';

    const cancelLongPress = () => {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    };

    grid.addEventListener('pointerdown', (e) => {
      const card = e.target.closest('.book-card[data-book-id]');
      if (!card || e.target.closest('.book-tag-btn, .book-download-btn')) return;
      if (state.selectionMode) return;
      const bookId = card.dataset.bookId;
      longPressTriggered = false;
      startX = e.clientX;
      startY = e.clientY;
      cancelLongPress();
      longPressTimer = setTimeout(() => {
        longPressTriggered = true;
        state.selectedBookIds.add(bookId);
        toggleSelectionMode(true);
        showToast('☑️ 已進入選取模式，可繼續點選其他書籍批次標記狀態或批次存離線');
      }, 520);
    });

    grid.addEventListener('pointermove', (e) => {
      if (!longPressTimer) return;
      if (Math.abs(e.clientX - startX) > 10 || Math.abs(e.clientY - startY) > 10) {
        cancelLongPress();
      }
    });
    grid.addEventListener('pointerup', cancelLongPress);
    grid.addEventListener('pointercancel', cancelLongPress);

    grid.addEventListener(
      'pointerover',
      (e) => {
        const card = e.target.closest('.book-card[data-book-id]');
        if (!card) return;
        const bookId = card.dataset.bookId;
        if (bookId === lastPrewarmBookId) return;
        lastPrewarmBookId = bookId;
        const prog = state.progress[bookId];
        scheduleBookPrefetch(bookId, prog ? prog.chapterIndex || 0 : 0);
      },
      { passive: true }
    );

    grid.addEventListener(
      'touchstart',
      (e) => {
        const card = e.target.closest('.book-card[data-book-id]');
        if (!card) return;
        const bookId = card.dataset.bookId;
        const prog = state.progress[bookId];
        scheduleBookPrefetch(bookId, prog ? prog.chapterIndex || 0 : 0);
      },
      { passive: true }
    );

    grid.addEventListener('click', (e) => {
      const card = e.target.closest('.book-card[data-book-id]');
      if (!card) return;
      const bookId = card.dataset.bookId;
      const book = displayedBooksMap.get(bookId);
      if (!book) return;

      if (e.target.closest('.book-tag-btn')) {
        e.stopPropagation();
        openBookStatusModal(book);
        return;
      }
      if (e.target.closest('.book-download-btn')) {
        e.stopPropagation();
        openDownloadBookModal(book);
        return;
      }
      if (longPressTriggered) {
        longPressTriggered = false;
        return;
      }
      if (state.selectionMode) {
        let nowSelected = false;
        if (state.selectedBookIds.has(bookId)) {
          state.selectedBookIds.delete(bookId);
        } else {
          state.selectedBookIds.add(bookId);
          nowSelected = true;
        }
        updateBookCardSelectionUI(card, nowSelected);
        renderBatchStatusBar();
        return;
      }
      const prog = state.progress[bookId];
      const startChapter = prog ? prog.chapterIndex || 0 : 0;
      const startScroll = prog ? prog.scrollPercent || 0 : 0;
      openBookReader(bookId, startChapter, startScroll);
    });
  }

  function renderBooksGrid() {
    const grid = document.getElementById('books-grid');
    if (!grid) return;
    bindBooksGridDelegation(grid);
    grid.innerHTML = '';
    displayedBooksMap.clear();

    let displayBooks = state.books || [];

    // When running in client-only or offline-only mode, apply boolean search & folder/format/status filter client-side
    if ((!state.serverAvailable || state.offlineOnly) && displayBooks.length > 0) {
      if (state.selectedFolder && state.selectedFolder !== 'ALL') {
        displayBooks = displayBooks.filter(
          (b) => (b.originalFolder || b.folder) === state.selectedFolder
        );
      }
      if (state.selectedFormat && state.selectedFormat !== 'ALL') {
        displayBooks = displayBooks.filter((b) => b.format === state.selectedFormat);
      }
      if (state.searchQuery && state.searchQuery.trim()) {
        const matchQuery = compileBooleanQueryClient(state.searchQuery);
        displayBooks = displayBooks.filter((b) => {
          const target = `${b.originalTitle || ''} ${b.title || ''} ${b.originalFolder || ''} ${
            b.folder || ''
          } ${b.filename || ''}`.toLowerCase();
          return matchQuery(target);
        });
      }
      if (state.selectedPubStatus && state.selectedPubStatus !== 'ALL') {
        displayBooks = displayBooks.filter(
          (b) => deriveBookPubStatusClient(b) === state.selectedPubStatus
        );
      }
      if (state.selectedReadStatus && state.selectedReadStatus !== 'ALL') {
        displayBooks = displayBooks.filter(
          (b) => deriveBookReadStatusClient(b) === state.selectedReadStatus
        );
      }
    }

    if (!displayBooks || displayBooks.length === 0) {
      grid.innerHTML = `
        <div class="empty-state" style="grid-column: 1 / -1;">
          <h3>${state.offlineOnly ? '目前尚未儲存任何離線書籍' : '找不到符合條件的小說檔案'}</h3>
          <p>${
            state.offlineOnly
              ? '請先取消「💾 離線書庫」篩選，並在想離線省電閱讀的書籍卡片上點擊「⬇ 下載」。'
              : '支援邏輯搜尋：<b>空白</b> 或 <b>&amp;</b> 代表「且 (AND)」、<b>|</b> 代表「或 (OR)」、<b>-關鍵字</b> 代表「排除 (NOT)」、<b>()</b> 代表括號分組。<br/>範例：<code>火影|海賊 系統 -後宮</code>'
          }</p>
        </div>
      `;
      return;
    }

    const frag = document.createDocumentFragment();
    const activeConvertMode = state.settings.convertMode || 's2twp';
    displayBooks.forEach((book) => {
      displayedBooksMap.set(book.id, book);
      const prog = state.progress[book.id];
      const toneClass = getCoverToneClass(book.id);
      const pubStatus = deriveBookPubStatusClient(book);
      const readStatus = deriveBookReadStatusClient(book);
      const isSelected = state.selectedBookIds.has(book.id);
      const isOfflineCached = state.offlineBookIds && state.offlineBookIds.has(book.id);

      const displayTitle =
        book._serverConvertMode === activeConvertMode
          ? book.title
          : convertStr(book.originalTitle || book.title);
      const displayFolder =
        book._serverConvertMode === activeConvertMode
          ? book.folder
          : convertStr(book.originalFolder || book.folder);

      let statusHtml = '尚未開始閱讀';
      let actionLabel = '開始閱讀 →';

      if (readStatus === 'finished') {
        statusHtml = prog
          ? `已讀完 · ${escapeHtml(convertStr(prog.chapterTitle || ''))}`
          : '已標記為讀完';
        actionLabel = '重溫 →';
      } else if (readStatus === 'dropped') {
        statusHtml = '已標記為棄追';
        actionLabel = '繼續閱讀 →';
      } else if (prog) {
        const chName = convertStr(prog.chapterTitle || `第 ${(prog.chapterIndex || 0) + 1} 章`);
        statusHtml = `讀至：${escapeHtml(chName)}`;
        actionLabel = '繼續閱讀 →';
      }

      const pubBadgeHtml = pubStatus
        ? `<span class="book-status-chip chip-pub-${pubStatus}">${PUB_STATUS_LABELS[pubStatus]}</span>`
        : '';
      const readBadgeHtml = `<span class="book-status-chip chip-read-${readStatus}">${
        READ_STATUS_LABELS[readStatus] || '未讀'
      }</span>`;
      const offlineBadgeHtml = isOfflineCached
        ? `<span class="book-status-chip chip-offline" title="已快取於本機離線書庫，不走網路即可省電閱讀">💾 已離線</span>`
        : '';

      const card = document.createElement('article');
      card.className = `book-card${state.selectionMode ? ' selectable' : ''}${
        isSelected ? ' selected' : ''
      }`;
      card.dataset.bookId = book.id;
      card.dataset.actionLabel = actionLabel;
      card.innerHTML = `
        <span class="book-select-badge" aria-hidden="true">${isSelected ? '✓' : ''}</span>
        <div class="book-card-top">
          <div class="book-cover ${toneClass}">
            <div class="book-cover-title">${escapeHtml(displayTitle)}</div>
            <span class="book-format-badge">${escapeHtml(book.format)}</span>
          </div>
          <div class="book-meta">
            <span class="book-folder-tag">📁 ${escapeHtml(displayFolder)}</span>
            <h3 class="book-title">${escapeHtml(displayTitle)}</h3>
            <div class="book-details-line">
              ${formatBytes(book.size)} · ${book.source.includes('webdav') ? 'WebDAV 遠端' : isOfflineCached ? '本機已離線' : 'NAS 書庫'}
            </div>
            <div class="book-status-badges">
              ${pubBadgeHtml}
              ${readBadgeHtml}
              ${offlineBadgeHtml}
              <button type="button" class="book-tag-btn" title="更改作品狀態（連載中/已完結）或閱讀狀態">🏷️ 分類</button>
              <button type="button" class="book-download-btn" title="下載原檔到本機或儲存為離線省電書庫">⬇ 下載</button>
            </div>
          </div>
        </div>
        <div class="book-card-footer">
          <span class="book-status-text">${statusHtml}</span>
          <span class="book-read-action">${state.selectionMode ? (isSelected ? '已選取' : '點擊選取') : actionLabel}</span>
        </div>
      `;

      frag.appendChild(card);
    });
    grid.appendChild(frag);
  }

  // ==========================================================================
  // 8. Immersive Reader Engine (Streaming Chapters & Instant S2T Conversion)
  // ==========================================================================
  function isComicBookActive() {
    return Boolean(
      state.currentBook && (state.currentBook.format === 'cbz' || state.currentBook.isComic)
    );
  }

  function isComicPagedMode() {
    return (
      isComicBookActive() &&
      Array.isArray(state.currentComicPages) &&
      state.currentComicPages.length > 0 &&
      (state.settings.comicMode === 'single' || state.settings.comicMode === 'double')
    );
  }

  function revokeComicBlobUrls() {
    if (Array.isArray(state.comicBlobUrls) && state.comicBlobUrls.length > 0) {
      state.comicBlobUrls.forEach((url) => {
        try {
          URL.revokeObjectURL(url);
        } catch (_) {}
      });
      state.comicBlobUrls = [];
    }
    if (state.comicResolvedChapterUrls && typeof state.comicResolvedChapterUrls.clear === 'function') {
      state.comicResolvedChapterUrls.clear();
    }
    state.comicBlobChapterKey = null;
  }

  async function openBookReader(bookId, chapterIndex = 0, targetScrollPercent = 0) {
    state.libraryScrollY = window.scrollY || window.pageYOffset || 0;
    document.getElementById('library-view').style.display = 'none';
    const readerView = document.getElementById('reader-view');
    readerView.classList.add('active');
    window.scrollTo({ top: 0, behavior: 'instant' });

    const knownMeta =
      state.books.find((b) => b.id === bookId) ||
      state.progress?.[bookId] ||
      null;
    const convertMode = state.settings.convertMode || 's2twp';
    const tocCacheKey = `${bookId}:${convertMode}`;
    const chCacheKey = `${bookId}:${chapterIndex}:${convertMode}`;

    const initialTitle = knownMeta
      ? convertStr(knownMeta.originalTitle || knownMeta.title || '載入中...')
      : '正在串流載入書籍...';
    document.getElementById('reader-book-title').textContent = initialTitle;

    if (!state.chapterCache.has(chCacheKey) && !state.inMemoryBooks.has(bookId)) {
      document.getElementById('chapter-main-title').textContent = '載入中...';
      document.getElementById('chapter-body').innerHTML = '<p>正在開啟書籍...</p>';
    }

    try {
      // 0. Check local IndexedDB offline cache first (zero Wi-Fi / Tailscale battery drain!)
      if (!state.inMemoryBooks.has(bookId) && state.offlineBookIds && state.offlineBookIds.has(bookId)) {
        await ensureOpenCC().catch(() => {});
        const offlineRec = await getOfflineBookRecord(bookId);
        if (offlineRec && offlineRec.buffer) {
          document.getElementById('chapter-body').innerHTML = '<p>💾 正在從閱讀器本機離線快取開啟（免連線省電模式）...</p>';
          const parsed = await parseBookBufferClient(offlineRec.buffer, offlineRec);
          const memObj = {
            ...offlineRec,
            ...parsed,
            id: bookId
          };
          state.inMemoryBooks.set(bookId, memObj);
        }
      }

      // 1. Load TOC + initial chapter (instant cache hit OR single-round-trip /open)
      if (state.inMemoryBooks.has(bookId)) {
        await ensureOpenCC().catch(() => {});
        const memBook = state.inMemoryBooks.get(bookId);
        state.currentBook = {
          ...memBook,
          title: convertStr(memBook.originalTitle || memBook.title),
          author: convertStr(memBook.author || '佚名'),
          chapters: memBook.chapters.map((c) => ({
            index: c.index,
            title: convertStr(c.originalTitle || c.title),
            originalTitle: c.originalTitle || c.title,
            wordCount: c.wordCount,
            pageCount: c.pageCount || null
          }))
        };
      } else if (state.serverAvailable) {
        const cachedToc = state.bookTocCache.get(tocCacheKey);
        if (cachedToc) {
          state.currentBook = cachedToc;
        } else {
          // Await matching hover-prefetch if already in flight
          if (state.inFlightPrefetches.has(chCacheKey)) {
            await state.inFlightPrefetches.get(chCacheKey).catch(() => {});
          }
          if (state.bookTocCache.has(tocCacheKey)) {
            state.currentBook = state.bookTocCache.get(tocCacheKey);
          } else {
            try {
              const openRes = await apiFetch(
                `/api/books/${encodeURIComponent(bookId)}/open?chapter=${chapterIndex}&convert=${encodeURIComponent(convertMode)}`
              );
              if (openRes && openRes.ok && openRes.book) {
                openRes.book._serverConvertMode = convertMode;
                state.currentBook = openRes.book;
                setLruCache(state.bookTocCache, tocCacheKey, openRes.book, 24);
                if (openRes.chapter) {
                  openRes.chapter._serverConvertMode = convertMode;
                  setLruCache(
                    state.chapterCache,
                    `${bookId}:${openRes.chapter.index}:${convertMode}`,
                    openRes.chapter,
                    64
                  );
                }
              }
            } catch (_) {
              const tocRes = await apiFetch(
                `/api/books/${encodeURIComponent(bookId)}/toc?convert=${encodeURIComponent(convertMode)}`
              );
              tocRes.book._serverConvertMode = convertMode;
              state.currentBook = tocRes.book;
              setLruCache(state.bookTocCache, tocCacheKey, tocRes.book, 24);
            }
          }
        }
      } else if (bookId.startsWith('webdav_direct_')) {
        await ensureOpenCC().catch(() => {});
        const bookMeta = state.books.find((b) => b.id === bookId);
        if (!bookMeta) throw new Error('找不到 WebDAV 書籍項目');
        const fileUrl = buildDirectWebdavUrl(bookMeta.relativePath);
        const res = await fetch(fileUrl, {
          method: 'GET',
          headers: getDirectWebdavHeaders()
        });
        if (!res.ok) throw new Error(`WebDAV 讀取失敗 (${res.status})`);
        const arrayBuf = await res.arrayBuffer();
        const parsed = await parseBookBufferClient(arrayBuf, bookMeta);
        const memObj = {
          ...bookMeta,
          ...parsed,
          id: bookId
        };
        state.inMemoryBooks.set(bookId, memObj);
        state.currentBook = memObj;
      } else {
        throw new Error('找不到該書籍資料');
      }

      // Default to 'reflow' (PDF 智慧重排) if the PDF has extractable text, or 'native' if image-only
      if (state.currentBook.format === 'pdf') {
        if ((state.currentBook.totalWords || 0) === 0) {
          state.pdfViewMode = 'native';
        } else {
          const savedPref = state.settings.pdfReflowMode || 'reflow';
          state.pdfViewMode = ['reflow', 'raw', 'native'].includes(savedPref) ? savedPref : 'reflow';
        }
      } else {
        state.pdfViewMode = state.settings.pdfReflowMode === 'raw' ? 'raw' : 'reflow';
      }
      applyReaderSettingsToDOM();

      document.getElementById('reader-book-title').textContent =
        state.currentBook._serverConvertMode === convertMode
          ? state.currentBook.title
          : convertStr(state.currentBook.originalTitle || state.currentBook.title);

      markDrawerTocDirty();
      await loadAndRenderChapter(chapterIndex, targetScrollPercent);
      requestAnimationFrame(() => {
        if (isTocDrawerVisible()) {
          renderDrawerToc();
        }
        renderDrawerBookmarks();
      });
    } catch (err) {
      showToast(`讀取失敗：${err.message}`);
      closeReaderView();
    }
  }

  function updatePdfModeButtonUI() {
    const btn = document.getElementById('reader-pdf-mode-btn');
    const txt = document.getElementById('reader-pdf-mode-text');
    const isPdf = Boolean(state.currentBook && state.currentBook.format === 'pdf');
    const mode = state.pdfViewMode || 'reflow';

    if (btn && txt) {
      if (isPdf) {
        btn.style.display = 'inline-flex';
        btn.classList.toggle('btn-pill-active', mode === 'reflow' || mode === 'native');
        txt.textContent =
          mode === 'reflow'
            ? '📐 PDF 重排'
            : mode === 'raw'
            ? '📝 PDF 原行'
            : '📄 原版 PDF';
      } else {
        btn.style.display = 'none';
      }
    }

    const reflowLabel = document.getElementById('pdf-reflow-label');
    if (reflowLabel) {
      reflowLabel.textContent =
        mode === 'reflow'
          ? '📐 智慧重排 (自動合併斷行)'
          : mode === 'raw'
          ? '📝 原始斷行'
          : '📄 原版 PDF 檢視';
    }

    const nativeOptBtn = document.getElementById('pdf-native-opt-btn');
    if (nativeOptBtn) {
      nativeOptBtn.style.display = isPdf ? '' : 'none';
    }

    document.querySelectorAll('[data-pdf-reflow-opt]').forEach((b) => {
      b.classList.toggle('active', b.dataset.pdfReflowOpt === mode);
    });
  }

  async function setPdfViewMode(newMode) {
    const isPdf = Boolean(state.currentBook && state.currentBook.format === 'pdf');
    if (newMode === 'native' && !isPdf) {
      newMode = 'reflow';
    }
    state.pdfViewMode = newMode;
    state.settings.pdfReflowMode = newMode;
    updatePdfModeButtonUI();
    pushCloudSync();

    if (document.getElementById('reader-view').classList.contains('active') && state.currentChapter) {
      const currentScroll = calculateCurrentScrollPercent();
      await loadAndRenderChapter(state.currentChapter.index, currentScroll);
    }

    const toastMap = {
      reflow: '📐 已切換至「PDF 智慧重排」：自動合併跨行斷句、過濾頁碼與頁眉，支援直橫排與字級縮放',
      raw: '📝 已切換至「原始斷行」：保留每行原始換行與頁碼標記',
      native: '📄 已切換至「原版 PDF 檢視模式」'
    };
    showToast(toastMap[newMode] || toastMap.reflow);
  }

  async function cyclePdfViewMode() {
    const isPdf = Boolean(state.currentBook && state.currentBook.format === 'pdf');
    const order = isPdf ? ['reflow', 'raw', 'native'] : ['reflow', 'raw'];
    const currentIdx = order.indexOf(state.pdfViewMode || 'reflow');
    const nextMode = order[(currentIdx + 1) % order.length];
    await setPdfViewMode(nextMode);
  }

  function updateComicModeUI() {
    const isComic = isComicBookActive();
    const mode = state.settings.comicMode || 'scroll';
    const dir = state.settings.comicDirection || 'rtl';
    const fit = state.settings.comicFit || 'fit-width';

    const comicBtn = document.getElementById('reader-comic-mode-btn');
    const comicTxt = document.getElementById('reader-comic-mode-text');
    if (comicBtn && comicTxt) {
      if (isComic) {
        comicBtn.style.display = 'inline-flex';
        comicBtn.classList.toggle('btn-pill-active', mode !== 'scroll');
        comicTxt.textContent =
          mode === 'double' ? '📖📖 雙頁' : mode === 'single' ? '📖 單頁' : '📜 條漫';
      } else {
        comicBtn.style.display = 'none';
      }
    }

    const dirBtn = document.getElementById('reader-direction-toggle');
    if (dirBtn) {
      dirBtn.style.display = isComic ? 'none' : '';
    }

    const comicSection = document.getElementById('comic-settings-section');
    if (comicSection) {
      comicSection.style.display = isComic ? '' : 'none';
    }

    const modeLabel = document.getElementById('comic-mode-label');
    if (modeLabel) {
      modeLabel.textContent =
        mode === 'double' ? '📖📖 雙頁對開' : mode === 'single' ? '📖 單頁翻頁' : '📜 條漫捲動';
    }

    const dirLabel = document.getElementById('comic-dir-label');
    if (dirLabel) {
      dirLabel.textContent = dir === 'rtl' ? '日漫 (右 → 左)' : '美漫 / 韓漫 (左 → 右)';
    }

    document.querySelectorAll('[data-comic-mode-opt]').forEach((b) => {
      b.classList.toggle('active', b.dataset.comicModeOpt === mode);
    });
    document.querySelectorAll('[data-comic-dir-opt]').forEach((b) => {
      b.classList.toggle('active', b.dataset.comicDirOpt === dir);
    });
    document.querySelectorAll('[data-comic-fit-opt]').forEach((b) => {
      b.classList.toggle('active', b.dataset.comicFitOpt === fit);
    });

    const volCb = document.getElementById('comic-volume-flip-checkbox');
    if (volCb) {
      volCb.checked = state.settings.comicVolumeFlip !== false;
    }

    const canvasEl = document.getElementById('reader-canvas');
    if (canvasEl) {
      canvasEl.classList.toggle('comic-reader-canvas', isComic);
      canvasEl.classList.toggle('comic-double-mode', isComic && mode === 'double');
      canvasEl.classList.toggle('comic-paged-scroll-trap', isComicScrollTrapActive());
      if (isComic) {
        canvasEl.classList.remove('vertical-mode');
      }
    }

    if (state.readerFullscreen && typeof updateFullscreenHUDInfo === 'function') {
      updateFullscreenHUDInfo();
    }
  }

  function isComicScrollTrapActive() {
    return Boolean(
      state.readerFullscreen &&
        isComicPagedMode() &&
        (state.settings.comicFit || 'fit-width') !== 'original' &&
        state.settings.comicVolumeFlip !== false
    );
  }

  function parkComicScrollTrap() {
    if (!isComicScrollTrapActive()) return;
    state.comicScrollTrapGuardUntil = Date.now() + 260;
    window.scrollTo({ top: 1000, behavior: 'instant' });
  }

  function classifyPageTurnerKey(e) {
    const key = e.key || '';
    const code = e.code || '';
    const kc = e.keyCode || e.which || 0;

    const isPgDown = key === 'PageDown' || code === 'PageDown' || kc === 34 || kc === 93;
    const isPgUp = key === 'PageUp' || code === 'PageUp' || kc === 33 || kc === 92;

    const isVolDown =
      key === 'AudioVolumeDown' ||
      key === 'VolumeDown' ||
      key === 'XF86AudioLowerVolume' ||
      code === 'AudioVolumeDown' ||
      code === 'VolumeDown' ||
      kc === 25 ||
      kc === 174 ||
      kc === 182 ||
      key === 'MediaTrackNext' ||
      code === 'MediaTrackNext';

    const isVolUp =
      key === 'AudioVolumeUp' ||
      key === 'VolumeUp' ||
      key === 'XF86AudioRaiseVolume' ||
      code === 'AudioVolumeUp' ||
      code === 'VolumeUp' ||
      kc === 24 ||
      kc === 175 ||
      kc === 183 ||
      key === 'MediaTrackPrevious' ||
      code === 'MediaTrackPrevious';

    const isSpaceNext = key === ' ' && !e.shiftKey;
    const isSpacePrev = key === ' ' && Boolean(e.shiftKey);
    const isEnterNext = key === 'Enter' || code === 'Enter' || code === 'NumpadEnter';
    const isBackspacePrev = key === 'Backspace' || code === 'Backspace';

    if (isVolDown) return { direction: 'next', isVolumeKey: true };
    if (isVolUp) return { direction: 'prev', isVolumeKey: true };
    if (isPgDown || isSpaceNext || isEnterNext || key === 'ArrowDown') {
      return { direction: 'next', isVolumeKey: false };
    }
    if (isPgUp || isSpacePrev || isBackspacePrev || key === 'ArrowUp') {
      return { direction: 'prev', isVolumeKey: false };
    }
    return null;
  }

  function formatGamepadInputLabel(inputCode) {
    const map = {
      'GP:BTN:0': '手把 A 鍵',
      'GP:BTN:1': '手把 B 鍵',
      'GP:BTN:2': '手把 X 鍵',
      'GP:BTN:3': '手把 Y 鍵',
      'GP:BTN:4': '手把 L1 鍵',
      'GP:BTN:5': '手把 R1 鍵',
      'GP:BTN:6': '手把 L2 鍵',
      'GP:BTN:7': '手把 R2 鍵',
      'GP:BTN:8': '手把 Select (-) 鍵',
      'GP:BTN:9': '手把 Start (+) 鍵',
      'GP:BTN:12': '手把 十字鍵 ↑',
      'GP:BTN:13': '手把 十字鍵 ↓',
      'GP:BTN:14': '手把 十字鍵 ←',
      'GP:BTN:15': '手把 十字鍵 →',
      'GP:BTN:16': '手把 Home 鍵',
      'GP:BTN:17': '手把 截圖鍵',
      'GP:AXIS:UP': '手把 搖桿/十字 ↑',
      'GP:AXIS:DOWN': '手把 搖桿/十字 ↓',
      'GP:AXIS:LEFT': '手把 搖桿/十字 ←',
      'GP:AXIS:RIGHT': '手把 搖桿/十字 →'
    };
    return map[inputCode] || inputCode;
  }

  function matchesGamepadBindingToken(inputCode, savedToken) {
    if (!savedToken || !inputCode) return false;
    const [sCode = ''] = String(savedToken).split('|');
    return sCode === inputCode;
  }

  function resolve8BitDoMicroAction(inputCode, options = {}) {
    const {
      gripMode = 'standard',
      turnerMode = 'page',
      isComic = false,
      comicDirection = 'rtl',
      isVertical = false,
      nextBinding = '',
      prevBinding = '',
      refreshBinding = ''
    } = options;

    if (matchesGamepadBindingToken(inputCode, nextBinding)) return 'next';
    if (matchesGamepadBindingToken(inputCode, prevBinding)) return 'prev';
    if (matchesGamepadBindingToken(inputCode, refreshBinding)) return 'refresh';

    const swapped = turnerMode === 'swapped';
    const invertAction = (act) => (swapped ? (act === 'next' ? 'prev' : 'next') : act);

    if (inputCode === 'GP:BTN:14' || inputCode === 'GP:AXIS:LEFT') {
      if (turnerMode === 'chapter') {
        return (isComic && comicDirection === 'rtl') || isVertical ? 'nextChapter' : 'prevChapter';
      }
      const naturalNext = (isComic && comicDirection === 'rtl') || isVertical;
      return invertAction(naturalNext ? 'next' : 'prev');
    }
    if (inputCode === 'GP:BTN:15' || inputCode === 'GP:AXIS:RIGHT') {
      if (turnerMode === 'chapter') {
        return (isComic && comicDirection === 'rtl') || isVertical ? 'prevChapter' : 'nextChapter';
      }
      const naturalNext = (isComic && comicDirection === 'rtl') || isVertical;
      return invertAction(naturalNext ? 'prev' : 'next');
    }

    if (gripMode === 'right_hand') {
      if (['GP:BTN:0', 'GP:BTN:1', 'GP:BTN:5', 'GP:BTN:13', 'GP:AXIS:DOWN'].includes(inputCode)) {
        return invertAction('next');
      }
      if (
        ['GP:BTN:2', 'GP:BTN:3', 'GP:BTN:7', 'GP:BTN:4', 'GP:BTN:6', 'GP:BTN:12', 'GP:AXIS:UP'].includes(
          inputCode
        )
      ) {
        return invertAction('prev');
      }
    } else if (gripMode === 'left_hand') {
      if (
        ['GP:BTN:4', 'GP:BTN:13', 'GP:AXIS:DOWN', 'GP:BTN:0', 'GP:BTN:5', 'GP:BTN:7'].includes(
          inputCode
        )
      ) {
        return invertAction('next');
      }
      if (['GP:BTN:6', 'GP:BTN:12', 'GP:AXIS:UP', 'GP:BTN:1'].includes(inputCode)) {
        return invertAction('prev');
      }
    } else {
      if (['GP:BTN:0', 'GP:BTN:5', 'GP:BTN:7', 'GP:BTN:13', 'GP:AXIS:DOWN'].includes(inputCode)) {
        return invertAction('next');
      }
      if (['GP:BTN:1', 'GP:BTN:4', 'GP:BTN:6', 'GP:BTN:12', 'GP:AXIS:UP'].includes(inputCode)) {
        return invertAction('prev');
      }
      if (inputCode === 'GP:BTN:2') return 'fullscreen';
      if (inputCode === 'GP:BTN:3') return 'autoflip';
    }

    if (inputCode === 'GP:BTN:8') return 'close';
    if (inputCode === 'GP:BTN:9') return 'jump';
    if (inputCode === 'GP:BTN:16') return 'fullscreen';
    if (inputCode === 'GP:BTN:17') return 'refresh';
    return null;
  }

  let gamepadRafId = null;
  const prevGamepadInputSet = new Set();
  let lastGamepadFlipAt = 0;

  function getConnectedGamepadsList() {
    if (!navigator || typeof navigator.getGamepads !== 'function') return [];
    try {
      return Array.from(navigator.getGamepads() || []).filter(Boolean);
    } catch (_) {
      return [];
    }
  }

  function updateGamepadStatusUI() {
    const el = document.getElementById('micro-gamepad-status');
    if (!el) return;
    const pads = getConnectedGamepadsList();
    if (pads.length > 0) {
      const name = (pads[0].id || '8BitDo Micro / 藍牙手把').slice(0, 42);
      el.innerHTML = `✅ 已連線手把：<strong style="color: var(--accent);">${escapeHtml(name)}</strong>（即插即用）`;
    } else {
      el.innerHTML =
        '🕹️ 支援 8BitDo Micro <strong>D / S 手把模式</strong>即插即用，或 <strong>K 鍵盤模式</strong>學習綁定';
    }
  }

  function startGamepadLoopIfNeeded() {
    const pads = getConnectedGamepadsList();
    updateGamepadStatusUI();
    if (pads.length === 0) {
      stopGamepadLoop();
      return;
    }
    if (gamepadRafId !== null) return;
    const step = () => {
      const activePads = getConnectedGamepadsList();
      if (activePads.length === 0) {
        stopGamepadLoop();
        updateGamepadStatusUI();
        return;
      }
      const readerOpen = document.getElementById('reader-view')?.classList.contains('active');
      if (readerOpen || state.learningTurnerTarget) {
        const currentPressed = new Set();
        for (const gp of activePads) {
          (gp.buttons || []).forEach((btn, idx) => {
            if (btn && (btn.pressed || (typeof btn.value === 'number' && btn.value > 0.55))) {
              currentPressed.add(`GP:BTN:${idx}`);
            }
          });
          const ax = gp.axes || [];
          if (typeof ax[0] === 'number') {
            if (ax[0] <= -0.65) currentPressed.add('GP:AXIS:LEFT');
            else if (ax[0] >= 0.65) currentPressed.add('GP:AXIS:RIGHT');
          }
          if (typeof ax[1] === 'number') {
            if (ax[1] <= -0.65) currentPressed.add('GP:AXIS:UP');
            else if (ax[1] >= 0.65) currentPressed.add('GP:AXIS:DOWN');
          }
        }

        for (const inputCode of currentPressed) {
          if (!prevGamepadInputSet.has(inputCode)) {
            if (typeof window.__handle8BitDoGamepadPress === 'function') {
              window.__handle8BitDoGamepadPress(inputCode);
            }
          }
        }
        prevGamepadInputSet.clear();
        currentPressed.forEach((k) => prevGamepadInputSet.add(k));
      }
      gamepadRafId = requestAnimationFrame(step);
    };
    gamepadRafId = requestAnimationFrame(step);
  }

  function stopGamepadLoop() {
    if (gamepadRafId !== null) {
      cancelAnimationFrame(gamepadRafId);
      gamepadRafId = null;
    }
    prevGamepadInputSet.clear();
  }

  function evaluateComicScrollTrapDelta(scrollY, restY = 1000, threshold = 25, swapped = false) {
    const delta = scrollY - restY;
    if (Math.abs(delta) < threshold) return 'none';
    const rawAction = delta > 0 ? 'next' : 'prev';
    if (swapped) return rawAction === 'next' ? 'prev' : 'next';
    return rawAction;
  }

  function getComicFitClassName(fit) {
    if (fit === 'fit-contain') return 'comic-fit-contain';
    if (fit === 'original') return 'comic-fit-original';
    return 'comic-fit-width';
  }

  function findComicFullscreenAnchor(pagesRects) {
    if (!Array.isArray(pagesRects) || pagesRects.length === 0) return null;
    for (let i = 0; i < pagesRects.length; i++) {
      const r = pagesRects[i];
      if (r.bottom > 12) {
        const ratioInPage =
          r.top < 0 && r.height > 0 ? Math.min(0.98, Math.max(0, -r.top / r.height)) : 0;
        return { pageIndex: i, ratioInPage };
      }
    }
    return { pageIndex: pagesRects.length - 1, ratioInPage: 0 };
  }

  function computeRestoredAnchorScrollY(targetPageDocTop, targetPageHeight, anchor) {
    if (!anchor) return null;
    const offset = Math.round((anchor.ratioInPage || 0) * (targetPageHeight || 0));
    return Math.max(0, Math.round(targetPageDocTop + offset));
  }

  function computeComicScrollTarget(
    pagesRects,
    viewportHeight,
    currentScrollY,
    maxScroll,
    direction,
    overlapRatio = 0.85
  ) {
    const usable = Math.max(240, viewportHeight);
    const step = Math.max(160, Math.floor(usable * overlapRatio));
    const minMeaningfulJump = Math.min(step, Math.max(160, Math.floor(usable * 0.25)));

    if (direction === 'next') {
      if (maxScroll - currentScrollY <= 40) {
        return { action: 'next-chapter', targetY: maxScroll };
      }
      if (Array.isArray(pagesRects) && pagesRects.length > 0) {
        for (let i = 0; i < pagesRects.length; i++) {
          const rect = pagesRects[i];
          if (rect.bottom > usable + 4) {
            if (rect.top >= minMeaningfulJump || (rect.top >= 48 && rect.height <= usable + 8)) {
              return {
                action: 'scroll',
                targetY: Math.min(
                  maxScroll,
                  Math.max(currentScrollY + 1, Math.round(currentScrollY + rect.top))
                )
              };
            }
            const remainingInPage = rect.bottom - usable;
            if (remainingInPage >= minMeaningfulJump && remainingInPage <= step * 1.15) {
              return {
                action: 'scroll',
                targetY: Math.min(
                  maxScroll,
                  Math.max(currentScrollY + 1, Math.round(currentScrollY + remainingInPage))
                )
              };
            }
            if (remainingInPage < minMeaningfulJump && i + 1 < pagesRects.length) {
              const nextRect = pagesRects[i + 1];
              if (nextRect.top >= minMeaningfulJump) {
                return {
                  action: 'scroll',
                  targetY: Math.min(maxScroll, Math.round(currentScrollY + nextRect.top))
                };
              }
            }
            return {
              action: 'scroll',
              targetY: Math.min(maxScroll, currentScrollY + step)
            };
          }
        }
      }
      return { action: 'scroll', targetY: Math.min(maxScroll, currentScrollY + step) };
    }

    if (currentScrollY <= 40) {
      return { action: 'prev-chapter', targetY: 0 };
    }
    if (Array.isArray(pagesRects) && pagesRects.length > 0) {
      for (let i = 0; i < pagesRects.length; i++) {
        const rect = pagesRects[i];
        if (rect.bottom > 12) {
          if (rect.top < -8) {
            const hiddenTop = -rect.top;
            if (
              (hiddenTop >= minMeaningfulJump || (hiddenTop >= 48 && rect.height <= usable + 8)) &&
              hiddenTop <= step * 1.15
            ) {
              return {
                action: 'scroll',
                targetY: Math.max(0, Math.round(currentScrollY + rect.top))
              };
            }
            if (hiddenTop < minMeaningfulJump && i > 0) {
              const prevRect = pagesRects[i - 1];
              if (prevRect.height <= usable + 8 && -prevRect.top >= minMeaningfulJump) {
                return {
                  action: 'scroll',
                  targetY: Math.max(0, Math.round(currentScrollY + prevRect.top))
                };
              }
            }
            return {
              action: 'scroll',
              targetY: Math.max(0, currentScrollY - step)
            };
          }
          if (i > 0) {
            const prevRect = pagesRects[i - 1];
            if (prevRect.height <= usable + 8 && -prevRect.top >= minMeaningfulJump) {
              return {
                action: 'scroll',
                targetY: Math.max(0, Math.round(currentScrollY + prevRect.top))
              };
            }
            return {
              action: 'scroll',
              targetY: Math.max(
                0,
                Math.round(currentScrollY + Math.min(-minMeaningfulJump, Math.max(prevRect.top, -step)))
              )
            };
          }
          break;
        }
      }
    }
    return { action: 'scroll', targetY: Math.max(0, currentScrollY - step) };
  }

  function resolveTapFlipAction(ratio, flipMode = 'both') {
    if (flipMode === 'off') return 'none';
    if (flipMode === 'next_only') return 'next';
    if (flipMode === 'left_next') {
      return ratio <= 0.65 ? 'next' : 'prev';
    }
    return ratio >= 0.35 ? 'next' : 'prev';
  }

  function parseTargetPageNumber(rawInput, totalPages) {
    const total = Math.max(0, Math.floor(Number(totalPages) || 0));
    if (total <= 0) return { valid: false, error: '目前無可用頁面' };
    const str = String(rawInput ?? '').trim();
    if (!str || !/^-?\d+(\.\d+)?$/.test(str)) {
      return { valid: false, error: '請輸入有效頁碼數字' };
    }
    const num = Math.floor(Number(str));
    if (!Number.isFinite(num)) {
      return { valid: false, error: '請輸入有效頁碼數字' };
    }
    const clamped = Math.max(1, Math.min(total, num));
    return { valid: true, page: clamped, clamped: clamped !== num };
  }

  function computeNovelPagination(scrolled, maxScroll, viewportSize, overlapRatio = 0.88) {
    const safeMax = Math.max(0, Number(maxScroll) || 0);
    const step = Math.max(160, Math.floor(Math.max(1, Number(viewportSize) || 1) * overlapRatio));
    if (safeMax <= 40) {
      return { currentPage: 1, totalPages: 1, step, maxScroll: safeMax };
    }
    const totalPages = Math.floor((safeMax - 41) / step) + 2;
    const pos = Math.max(0, Number(scrolled) || 0);
    const currentPage =
      pos >= safeMax - 40
        ? totalPages
        : Math.min(totalPages - 1, Math.max(1, Math.floor((pos + 20) / step) + 1));
    return { currentPage, totalPages, step, maxScroll: safeMax };
  }

  function computeNovelPageTargetScroll(targetPage, maxScroll, viewportSize, overlapRatio = 0.88) {
    const safeMax = Math.max(0, Number(maxScroll) || 0);
    const step = Math.max(160, Math.floor(Math.max(1, Number(viewportSize) || 1) * overlapRatio));
    const totalPages = safeMax <= 40 ? 1 : Math.floor((safeMax - 41) / step) + 2;
    const clampedPage = Math.max(1, Math.min(totalPages, Math.floor(Number(targetPage) || 1)));
    if (totalPages <= 1 || clampedPage <= 1) {
      return { page: 1, totalPages, targetScroll: 0 };
    }
    if (clampedPage >= totalPages) {
      return { page: totalPages, totalPages, targetScroll: safeMax };
    }
    return {
      page: clampedPage,
      totalPages,
      targetScroll: Math.min(safeMax, (clampedPage - 1) * step)
    };
  }

  function computeComicScrollPageIndex(pagesRects, viewportTopThreshold = 40) {
    if (!Array.isArray(pagesRects) || pagesRects.length === 0) return 1;
    for (let i = 0; i < pagesRects.length; i++) {
      if (pagesRects[i].bottom > viewportTopThreshold) {
        return i + 1;
      }
    }
    return pagesRects.length;
  }

  function resolveComicJumpTarget(targetPage, totalPages, comicMode = 'scroll') {
    const total = Math.max(1, Math.floor(Number(totalPages) || 1));
    const clampedPage = Math.max(1, Math.min(total, Math.floor(Number(targetPage) || 1)));
    const rawIdx = clampedPage - 1;
    if (comicMode === 'double') {
      const spreadIdx = rawIdx - (rawIdx % 2);
      const endPage = Math.min(total, spreadIdx + 2);
      return {
        mode: 'double',
        page: clampedPage,
        pageIndex: spreadIdx,
        displayLabel: spreadIdx + 1 === endPage ? `${spreadIdx + 1}` : `${spreadIdx + 1}-${endPage}`
      };
    }
    return {
      mode: comicMode,
      page: clampedPage,
      pageIndex: rawIdx,
      displayLabel: `${clampedPage}`
    };
  }

  function getVisibleComicPageRects() {
    const wraps = document.querySelectorAll('#chapter-body .comic-page-wrapper');
    const rects = [];
    wraps.forEach((w) => {
      const r = w.getBoundingClientRect();
      rects.push({ top: r.top, bottom: r.bottom, height: r.height });
    });
    return rects;
  }

  function getCurrentReaderPaginationInfo() {
    const totalChapters = Math.max(1, state.currentBook?.totalChapters || 1);
    const currentChapter = (state.currentChapter?.index || 0) + 1;

    if (isComicBookActive() && state.currentComicPages.length > 0) {
      const totalPages = state.currentComicPages.length;
      const mode = state.settings.comicMode || 'scroll';
      const modeLabel =
        mode === 'double' ? '雙頁漫畫' : mode === 'single' ? '單頁漫畫' : '條漫模式';
      let currentPage = 1;
      let displayPageLabel = '1';
      if (mode === 'scroll') {
        currentPage =
          state.comicPageObserverActive && state.comicVisiblePageIndex > 0
            ? Math.min(totalPages, state.comicVisiblePageIndex)
            : computeComicScrollPageIndex(getVisibleComicPageRects(), 40);
        displayPageLabel = `${currentPage}`;
      } else {
        currentPage = Math.min(totalPages, Math.max(1, (state.comicCurrentPage || 0) + 1));
        if (mode === 'double' && state.comicCurrentPage + 1 < totalPages) {
          displayPageLabel = `${state.comicCurrentPage + 1}-${state.comicCurrentPage + 2}`;
        } else {
          displayPageLabel = `${currentPage}`;
        }
      }
      return {
        isComic: true,
        comicMode: mode,
        modeLabel,
        currentPage,
        totalPages,
        displayPageLabel,
        currentChapter,
        totalChapters
      };
    }

    const overlapRatio = getPageFlipOverlapRatio();
    if (isVerticalMode()) {
      const { scrolled, maxScroll, viewportSize } = getVerticalScrollInfo();
      const info = computeNovelPagination(scrolled, maxScroll, viewportSize, overlapRatio);
      return {
        isComic: false,
        modeLabel: '小說直排',
        currentPage: info.currentPage,
        totalPages: info.totalPages,
        displayPageLabel: `${info.currentPage}`,
        maxScroll: info.maxScroll,
        viewportSize,
        overlapRatio,
        currentChapter,
        totalChapters
      };
    }

    const { viewportHeight, visibleHeight } = getHorizontalReadingMetrics();
    const scrollY = window.scrollY || window.pageYOffset || 0;
    const maxScroll = Math.max(0, document.documentElement.scrollHeight - viewportHeight);
    const info = computeNovelPagination(scrollY, maxScroll, visibleHeight, overlapRatio);
    return {
      isComic: false,
      modeLabel: '小說橫排',
      currentPage: info.currentPage,
      totalPages: info.totalPages,
      displayPageLabel: `${info.currentPage}`,
      maxScroll: info.maxScroll,
      viewportSize: visibleHeight,
      overlapRatio,
      currentChapter,
      totalChapters
    };
  }

  function updateReaderPageIndicator() {
    const textEl = document.getElementById('reader-jump-page-text');
    if (!textEl || !state.currentBook) return;
    const info = getCurrentReaderPaginationInfo();
    textEl.textContent = `${info.displayPageLabel}/${info.totalPages} 頁`;
  }

  function syncJumpPagePopoverUI() {
    const popover = document.getElementById('jump-page-popover');
    if (!popover || !state.currentBook) return;
    const info = getCurrentReaderPaginationInfo();

    const contextEl = document.getElementById('jump-page-context-label');
    if (contextEl) {
      contextEl.textContent = `${info.modeLabel} · 第 ${info.displayPageLabel} / ${info.totalPages} 頁`;
    }

    const rangeEl = document.getElementById('jump-page-range-label');
    if (rangeEl) {
      rangeEl.textContent = `${info.displayPageLabel} / ${info.totalPages} 頁`;
    }

    const slider = document.getElementById('jump-page-slider');
    if (slider) {
      slider.min = '1';
      slider.max = String(info.totalPages);
      slider.value = String(info.currentPage);
      slider.disabled = info.totalPages <= 1;
    }

    const input = document.getElementById('jump-page-input');
    if (input && document.activeElement !== input) {
      input.min = '1';
      input.max = String(info.totalPages);
      input.value = String(info.currentPage);
    }

    const chRow = document.getElementById('jump-chapter-row');
    if (chRow) {
      chRow.style.display = info.totalChapters > 1 ? '' : 'none';
    }
    const chTitleLabel = document.getElementById('jump-chapter-title-label');
    if (chTitleLabel) {
      chTitleLabel.textContent = info.isComic ? '切換話數' : '切換章節';
    }
    const chRangeLabel = document.getElementById('jump-chapter-range-label');
    if (chRangeLabel) {
      chRangeLabel.textContent = info.isComic
        ? `${info.currentChapter} / ${info.totalChapters} 話`
        : `${info.currentChapter} / ${info.totalChapters} 章`;
    }
    const chInput = document.getElementById('jump-chapter-input');
    if (chInput && document.activeElement !== chInput) {
      chInput.min = '1';
      chInput.max = String(info.totalChapters);
      chInput.value = String(info.currentChapter);
    }
  }

  function openJumpPagePopover() {
    const popover = document.getElementById('jump-page-popover');
    if (!popover || !state.currentBook) return;
    document.getElementById('reader-settings-popover')?.classList.remove('open');
    syncReaderViewportHeight();
    syncJumpPagePopoverUI();
    popover.classList.add('open');
    const input = document.getElementById('jump-page-input');
    if (input) {
      requestAnimationFrame(() => {
        input.focus();
        input.select();
      });
    }
  }

  function closeJumpPagePopover() {
    document.getElementById('jump-page-popover')?.classList.remove('open');
  }

  function toggleJumpPagePopover() {
    const popover = document.getElementById('jump-page-popover');
    if (!popover) return;
    if (popover.classList.contains('open')) {
      closeJumpPagePopover();
    } else {
      openJumpPagePopover();
    }
  }

  function jumpToReaderPage(rawPageInput, options = {}) {
    if (!state.currentBook || !state.currentChapter) return false;
    const info = getCurrentReaderPaginationInfo();
    const parsed = parseTargetPageNumber(rawPageInput, info.totalPages);
    if (!parsed.valid) {
      showToast(parsed.error);
      return false;
    }

    resetAutoFlipCountdown();

    if (info.isComic) {
      const mode = state.settings.comicMode || 'scroll';
      const resolved = resolveComicJumpTarget(parsed.page, info.totalPages, mode);
      if (mode === 'scroll') {
        const wraps = document.querySelectorAll('#chapter-body .comic-page-wrapper');
        const targetWrap = wraps[resolved.pageIndex];
        if (targetWrap) {
          const rect = targetWrap.getBoundingClientRect();
          const targetY = Math.max(0, Math.round((window.scrollY || window.pageYOffset || 0) + rect.top));
          window.scrollTo({ top: targetY, behavior: 'instant' });
        }
        requestAnimationFrame(() => {
          updateScrollRibbon();
          syncJumpPagePopoverUI();
          scheduleProgressSync();
        });
      } else {
        goToComicPage(resolved.pageIndex);
        syncJumpPagePopoverUI();
      }
      if (!options.silent) {
        showToast(`📄 已翻至第 ${resolved.displayLabel} / ${info.totalPages} 頁`);
      }
      if (options.closePopover !== false) closeJumpPagePopover();
      return true;
    }

    const target = computeNovelPageTargetScroll(
      parsed.page,
      info.maxScroll,
      info.viewportSize,
      info.overlapRatio
    );
    if (isVerticalMode()) {
      scrollVerticalTo(target.targetScroll, 'instant');
    } else {
      window.scrollTo({ top: target.targetScroll, behavior: 'instant' });
    }
    requestAnimationFrame(() => {
      updateScrollRibbon();
      syncJumpPagePopoverUI();
      scheduleProgressSync();
    });
    if (!options.silent) {
      showToast(`📄 已翻至第 ${target.page} / ${target.totalPages} 頁`);
    }
    if (options.closePopover !== false) closeJumpPagePopover();
    return true;
  }

  async function jumpToReaderChapter(rawChapterInput) {
    if (!state.currentBook) return false;
    const totalChapters = Math.max(1, state.currentBook.totalChapters || 1);
    const parsed = parseTargetPageNumber(rawChapterInput, totalChapters);
    if (!parsed.valid) {
      showToast(parsed.error);
      return false;
    }
    resetAutoFlipCountdown();
    closeJumpPagePopover();
    await loadAndRenderChapter(parsed.page - 1, 0);
    const unit = isComicBookActive() ? '話' : '章';
    showToast(`📑 已跳轉至第 ${parsed.page} / ${totalChapters} ${unit}`);
    return true;
  }

  function setComicMode(newMode) {
    const prevMode = state.settings.comicMode || 'scroll';
    const normalized = ['scroll', 'single', 'double'].includes(newMode) ? newMode : 'scroll';
    const prevPct = calculateCurrentScrollPercent();
    let visibleAnchorPageIdx = null;
    if (prevMode === 'scroll') {
      const anchor = findComicFullscreenAnchor(getVisibleComicPageRects());
      if (anchor) visibleAnchorPageIdx = anchor.pageIndex;
    } else {
      visibleAnchorPageIdx = state.comicCurrentPage || 0;
    }

    state.settings.comicMode = normalized;
    updateComicModeUI();
    pushCloudSync();

    if (
      document.getElementById('reader-view').classList.contains('active') &&
      isComicBookActive() &&
      state.currentComicPages.length > 0
    ) {
      if (normalized === 'single' || normalized === 'double') {
        const maxIdx = Math.max(0, state.currentComicPages.length - 1);
        let idx =
          visibleAnchorPageIdx !== null
            ? visibleAnchorPageIdx
            : Math.round((prevPct / 100) * maxIdx);
        idx = Math.min(maxIdx, Math.max(0, idx));
        if (normalized === 'double') idx = idx - (idx % 2);
        state.comicCurrentPage = idx;
      }
      renderComicStage();
      if (normalized === 'scroll') {
        requestAnimationFrame(() => {
          const wraps = document.querySelectorAll('#chapter-body .comic-page-wrapper');
          if (visibleAnchorPageIdx !== null && wraps[visibleAnchorPageIdx]) {
            const r = wraps[visibleAnchorPageIdx].getBoundingClientRect();
            window.scrollTo({
              top: Math.max(0, Math.round((window.scrollY || window.pageYOffset) + r.top)),
              behavior: 'instant'
            });
          } else if (prevPct > 0) {
            const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
            window.scrollTo({ top: Math.round((prevPct / 100) * maxScroll), behavior: 'instant' });
          }
        });
      } else if (isComicScrollTrapActive()) {
        parkComicScrollTrap();
      } else {
        window.scrollTo({ top: 0, behavior: 'instant' });
      }
      renderChapterHandwritingSVG();
      updateScrollRibbon();
      scheduleProgressSync();
    }

    const labels = {
      scroll: '📜 已切換至「條漫連續捲動模式」',
      single: '📖 已切換至「單頁翻頁模式」',
      double: '📖📖 已切換至「雙頁對開模式」'
    };
    showToast(labels[normalized]);
  }

  function cycleComicViewMode() {
    const order = ['scroll', 'single', 'double'];
    const idx = order.indexOf(state.settings.comicMode || 'scroll');
    setComicMode(order[(idx + 1) % order.length]);
  }

  function setComicDirection(dir) {
    state.settings.comicDirection = dir === 'ltr' ? 'ltr' : 'rtl';
    updateComicModeUI();
    pushCloudSync();
    if (
      document.getElementById('reader-view').classList.contains('active') &&
      isComicBookActive() &&
      state.currentComicPages.length > 0
    ) {
      renderComicStage();
      renderChapterHandwritingSVG();
    }
    showToast(
      state.settings.comicDirection === 'rtl'
        ? '⬅️ 已切換為「日漫閱讀方向（右 → 左）」'
        : '➡️ 已切換為「美漫 / 韓漫方向（左 → 右）」'
    );
  }

  function setComicFit(fit) {
    state.settings.comicFit = ['fit-width', 'fit-contain', 'original'].includes(fit)
      ? fit
      : 'fit-width';
    updateComicModeUI();
    pushCloudSync();
    if (
      document.getElementById('reader-view').classList.contains('active') &&
      isComicBookActive() &&
      state.currentComicPages.length > 0
    ) {
      renderComicStage();
      renderChapterHandwritingSVG();
    }
    const labels = {
      'fit-width': '適應閱讀寬度',
      'fit-contain': '完整顯示單頁（符合視窗高度）',
      original: '原始解析度寬度'
    };
    showToast(`🔍 圖片縮放：${labels[state.settings.comicFit]}`);
  }

  function cycleComicFitMode() {
    const order = ['fit-width', 'fit-contain', 'original'];
    const idx = order.indexOf(state.settings.comicFit || 'fit-width');
    setComicFit(order[(idx + 1) % order.length]);
  }

  function goToComicPage(newIdx) {
    const pages = state.currentComicPages || [];
    if (pages.length === 0) return;
    let clamped = Math.max(0, Math.min(pages.length - 1, newIdx));
    if (state.settings.comicMode === 'double') {
      clamped = clamped - (clamped % 2);
    }
    state.comicCurrentPage = clamped;
    renderComicStage();
    if (isComicScrollTrapActive()) {
      parkComicScrollTrap();
    } else {
      window.scrollTo({ top: 0, behavior: getScrollBehavior() });
    }
    renderChapterHandwritingSVG();
    updateScrollRibbon();
    scheduleProgressSync();
  }

  function getChapterTitleByIndex(chIdx) {
    const ch = state.currentBook?.chapters?.[chIdx];
    if (!ch) return '';
    const activeMode = state.settings.convertMode || 's2twp';
    if (state.currentBook._serverConvertMode === activeMode) {
      return ch.title || '';
    }
    return convertStr(ch.originalTitle || ch.title || '');
  }

  function comicNextPage(options = {}) {
    const pages = state.currentComicPages || [];
    if (pages.length === 0) return false;
    const step = state.settings.comicMode === 'double' ? 2 : 1;
    if (state.comicCurrentPage + step < pages.length) {
      goToComicPage(state.comicCurrentPage + step);
      return true;
    } else if (state.currentChapter && state.currentChapter.nextIndex !== null) {
      const targetIdx = state.currentChapter.nextIndex;
      const targetTitle = getChapterTitleByIndex(targetIdx);
      loadAndRenderChapter(targetIdx, 0);
      showToast(`已翻至下一話：${targetTitle}`);
      return true;
    } else {
      if (!options.silentEnd) showToast('已是全書最後一頁');
      return false;
    }
  }

  function comicPrevPage() {
    const pages = state.currentComicPages || [];
    if (pages.length === 0) return;
    const step = state.settings.comicMode === 'double' ? 2 : 1;
    if (state.comicCurrentPage > 0) {
      goToComicPage(Math.max(0, state.comicCurrentPage - step));
    } else if (state.currentChapter && state.currentChapter.prevIndex !== null) {
      const targetIdx = state.currentChapter.prevIndex;
      const targetTitle = getChapterTitleByIndex(targetIdx);
      loadAndRenderChapter(targetIdx, 100);
      showToast(`已翻至上一話末頁：${targetTitle}`);
    } else {
      showToast('已是第一話第一頁');
    }
  }

  let comicSvgSyncTimer = null;
  function scheduleComicSvgRefresh() {
    if (!state.currentBook || !state.currentChapter) return;
    const bookAnnot = getBookAnnotations(state.currentBook.id);
    const strokes = bookAnnot.strokes?.[state.currentChapter.index];
    if (!strokes || strokes.length === 0) return;
    if (comicSvgSyncTimer) clearTimeout(comicSvgSyncTimer);
    comicSvgSyncTimer = setTimeout(() => {
      renderChapterHandwritingSVG();
    }, 120);
  }

  function preloadAdjacentComicPages(pages, currentIdx) {
    const candidates = [currentIdx + 1, currentIdx + 2, currentIdx + 3, currentIdx - 1];
    candidates.forEach((idx) => {
      if (idx >= 0 && idx < pages.length && pages[idx].src && !pages[idx].src.startsWith('blob:')) {
        const preImg = new Image();
        preImg.src = pages[idx].src;
      }
    });
  }

  const inFlightCbzDecodes = new Map();
  let comicPageObserver = null;
  let comicVisiblePagesSet = new Set();

  function disconnectComicPageObserver() {
    if (comicPageObserver) {
      comicPageObserver.disconnect();
      comicPageObserver = null;
    }
    comicVisiblePagesSet.clear();
    state.comicPageObserverActive = false;
    state.comicVisiblePageIndex = 0;
  }

  function decodeOfflineCbzEntry(memBook, block, targetKey) {
    if (!memBook || !memBook.cbzZip || !block || !block.zipEntryPath) {
      return Promise.resolve('');
    }
    const entryPath = block.zipEntryPath;
    if (state.comicBlobChapterKey !== targetKey) {
      return Promise.resolve('');
    }
    const cached = state.comicResolvedChapterUrls.get(entryPath);
    if (cached) return Promise.resolve(cached);

    const inflightKey = `${targetKey}::${entryPath}`;
    if (inFlightCbzDecodes.has(inflightKey)) {
      return inFlightCbzDecodes.get(inflightKey);
    }

    const task = (async () => {
      const zipFile = memBook.cbzZip.file(entryPath);
      if (!zipFile) return '';
      const bytes = await zipFile.async('uint8array');
      if (state.comicBlobChapterKey !== targetKey) return '';
      const mime = getComicMimeTypeClient(block.entryPath || entryPath);
      const blobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
      state.comicBlobUrls.push(blobUrl);
      state.comicResolvedChapterUrls.set(entryPath, blobUrl);
      const liveImgs = document.querySelectorAll(
        `#chapter-body img.comic-page-img[data-zip-entry-path="${CSS.escape(entryPath)}"]`
      );
      liveImgs.forEach((imgEl) => {
        if (!imgEl.getAttribute('src')) imgEl.src = blobUrl;
      });
      return blobUrl;
    })()
      .catch(() => '')
      .finally(() => {
        inFlightCbzDecodes.delete(inflightKey);
      });

    inFlightCbzDecodes.set(inflightKey, task);
    return task;
  }

  function scheduleOfflineCbzBackgroundDecode(memBook, pages, initPage, targetKey, renderSeq) {
    if (!memBook || !memBook.cbzZip || !Array.isArray(pages) || pages.length <= 1) return;
    const order = [];
    for (let dist = 1; dist < pages.length; dist++) {
      if (initPage + dist < pages.length) order.push(initPage + dist);
      if (initPage - dist >= 0) order.push(initPage - dist);
    }

    let cursor = 0;
    const BATCH_SIZE = 3;
    const runNextBatch = () => {
      if (renderSeq !== chapterRenderSeq || state.comicBlobChapterKey !== targetKey) return;
      const batch = [];
      while (batch.length < BATCH_SIZE && cursor < order.length) {
        const p = pages[order[cursor++]];
        if (p && p.zipEntryPath && !state.comicResolvedChapterUrls.has(p.zipEntryPath)) {
          batch.push(p);
        }
      }
      if (batch.length === 0) return;
      Promise.all(
        batch.map(async (p) => {
          const url = await decodeOfflineCbzEntry(memBook, p, targetKey);
          if (url && state.comicBlobChapterKey === targetKey) p.src = url;
        })
      ).finally(() => {
        if (cursor < order.length && renderSeq === chapterRenderSeq && state.comicBlobChapterKey === targetKey) {
          if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(runNextBatch, { timeout: 250 });
          } else {
            setTimeout(runNextBatch, 24);
          }
        }
      });
    };
    setTimeout(runNextBatch, 30);
  }

  function attachComicPageObserver(scrollContainer, pages) {
    disconnectComicPageObserver();
    if (typeof IntersectionObserver !== 'function' || !scrollContainer) return;

    state.comicPageObserverActive = true;
    state.comicVisiblePageIndex = (state.comicCurrentPage || 0) + 1;

    comicPageObserver = new IntersectionObserver(
      (entries) => {
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          const pIdx = parseInt(entry.target.dataset.pageIndex, 10);
          if (isNaN(pIdx)) continue;
          if (entry.isIntersecting) {
            comicVisiblePagesSet.add(pIdx);
            const pObj = pages[pIdx];
            if (pObj && !pObj.src && pObj._memBook && pObj.zipEntryPath) {
              decodeOfflineCbzEntry(pObj._memBook, pObj, pObj._chapterKey).then((blobUrl) => {
                if (blobUrl && state.comicBlobChapterKey === pObj._chapterKey) {
                  pObj.src = blobUrl;
                }
              });
            }
          } else {
            comicVisiblePagesSet.delete(pIdx);
          }
        }
        if (comicVisiblePagesSet.size > 0) {
          let minIdx = Infinity;
          comicVisiblePagesSet.forEach((v) => {
            if (v < minIdx) minIdx = v;
          });
          if (minIdx !== Infinity) {
            state.comicVisiblePageIndex = minIdx + 1;
          }
        }
      },
      { root: null, rootMargin: '600px 0px', threshold: 0.01 }
    );

    const wraps = scrollContainer.querySelectorAll('.comic-page-wrapper');
    wraps.forEach((w) => comicPageObserver.observe(w));
  }

  function renderComicStage(options = {}) {
    disconnectComicPageObserver();
    const startAtEnd = Boolean(options && options.startAtEnd);
    const bodyEl = document.getElementById('chapter-body');
    if (!bodyEl) return;
    bodyEl.innerHTML = '';

    const pages = state.currentComicPages || [];
    const mode = state.settings.comicMode || 'scroll';
    const dir = state.settings.comicDirection || 'rtl';
    const fit = state.settings.comicFit || 'fit-width';

    // Top Interactive Comic Toolbar Banner
    const banner = document.createElement('div');
    banner.className = 'comic-toolbar-banner';

    const fitNextMap = {
      'fit-width': 'fit-contain',
      'fit-contain': 'original',
      original: 'fit-width'
    };
    const fitLabelMap = {
      'fit-width': '📐 適寬',
      'fit-contain': '🖼️ 整頁',
      original: '🔍 原寸'
    };

    const pageSummary =
      mode === 'scroll'
        ? `共 ${pages.length} 頁`
        : mode === 'double' && state.comicCurrentPage + 1 < pages.length
        ? `第 ${state.comicCurrentPage + 1}-${state.comicCurrentPage + 2} / ${pages.length} 頁`
        : `第 ${state.comicCurrentPage + 1} / ${pages.length} 頁`;

    banner.innerHTML = `
      <div class="comic-toolbar-group">
        <button type="button" class="btn comic-btn-sm ${mode === 'scroll' ? 'btn-pill-active' : ''}" data-banner-comic-mode="scroll">📜 條漫</button>
        <button type="button" class="btn comic-btn-sm ${mode === 'single' ? 'btn-pill-active' : ''}" data-banner-comic-mode="single">📖 單頁</button>
        <button type="button" class="btn comic-btn-sm ${mode === 'double' ? 'btn-pill-active' : ''}" data-banner-comic-mode="double">📖📖 雙頁</button>
      </div>
      <div class="comic-toolbar-group">
        <button type="button" class="btn comic-btn-sm" id="comic-banner-dir-btn" title="切換日漫(右→左)或韓/美漫(左→右)翻頁順序">
          ${dir === 'rtl' ? '⬅️ 日漫 右→左' : '➡️ 美漫 左→右'}
        </button>
        <button type="button" class="btn comic-btn-sm" id="comic-banner-fit-btn" title="切換圖片縮放方式">
          ${fitLabelMap[fit] || '📐 適寬'}
        </button>
        <button type="button" class="btn comic-btn-sm ${state.readerFullscreen ? 'btn-pill-active' : ''}" id="comic-banner-fullscreen-btn" title="全螢幕滿版閱讀（隱藏工具列與標題，適合看漫畫）">
          ⛶ 全螢幕
        </button>
        <button type="button" class="btn comic-btn-sm" id="comic-banner-jump-btn" title="翻頁到指定頁面 (G)">
          🔢 跳頁
        </button>
        <span class="comic-toolbar-info" style="font-family: var(--font-mono); margin-left: 0.25rem;">${pageSummary}</span>
      </div>
    `;

    banner.querySelectorAll('[data-banner-comic-mode]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        setComicMode(btn.dataset.bannerComicMode);
      });
    });
    banner.querySelector('#comic-banner-dir-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      setComicDirection(dir === 'rtl' ? 'ltr' : 'rtl');
    });
    banner.querySelector('#comic-banner-fit-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      setComicFit(fitNextMap[fit] || 'fit-width');
    });
    banner.querySelector('#comic-banner-fullscreen-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleReaderFullscreen();
    });
    banner.querySelector('#comic-banner-jump-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleJumpPagePopover();
    });

    bodyEl.appendChild(banner);
    if (typeof updateFullscreenHUDInfo === 'function') {
      updateFullscreenHUDInfo();
    }

    const buildPageEl = (pageObj, eager = false) => {
      const wrap = document.createElement('div');
      wrap.className = 'comic-page-wrapper';
      wrap.dataset.pageIndex = pageObj.pageNumber - 1;

      const img = document.createElement('img');
      img.className = 'comic-page-img';
      img.alt = pageObj.alt || `第 ${pageObj.pageNumber} 頁`;
      img.loading = eager ? 'eager' : 'lazy';
      img.decoding = 'async';
      img.draggable = false;
      img.addEventListener('load', scheduleComicSvgRefresh);

      const isOfflineZip = Boolean(pageObj._memBook && pageObj.zipEntryPath);
      if (pageObj.zipEntryPath) {
        img.dataset.zipEntryPath = pageObj.zipEntryPath;
      }
      if (pageObj.src) {
        img.src = pageObj.src;
      } else if (isOfflineZip && mode !== 'scroll') {
        decodeOfflineCbzEntry(pageObj._memBook, pageObj, pageObj._chapterKey).then((blobUrl) => {
          if (blobUrl && state.comicBlobChapterKey === pageObj._chapterKey) {
            pageObj.src = blobUrl;
            img.src = blobUrl;
          }
        });
      }

      const badge = document.createElement('span');
      badge.className = 'comic-page-badge';
      badge.textContent = `${pageObj.pageNumber} / ${pages.length}`;

      wrap.appendChild(img);
      wrap.appendChild(badge);
      return wrap;
    };

    const fitClass = getComicFitClassName(fit);

    if (mode === 'scroll') {
      const scrollContainer = document.createElement('div');
      scrollContainer.className = `comic-scroll-container ${fitClass}`;
      pages.forEach((p, idx) => {
        const isEager = startAtEnd ? idx >= Math.max(0, pages.length - 3) : idx < 3;
        scrollContainer.appendChild(buildPageEl(p, isEager));
      });
      bodyEl.appendChild(scrollContainer);
      attachComicPageObserver(scrollContainer, pages);
      return;
    }

    // Paged Single / Double Spread Stage
    const stage = document.createElement('div');
    stage.id = 'comic-paged-stage';
    stage.className = `comic-paged-stage ${fitClass}`;

    const spreadPair = document.createElement('div');
    const isDouble = mode === 'double';
    spreadPair.className = `comic-spread-pair${isDouble ? ' is-double' : ''}${
      isDouble && dir === 'rtl' ? ' rtl-spread' : ''
    }`;

    const firstPage = pages[state.comicCurrentPage];
    if (firstPage) {
      spreadPair.appendChild(buildPageEl(firstPage, true));
    }
    if (isDouble && state.comicCurrentPage + 1 < pages.length) {
      spreadPair.appendChild(buildPageEl(pages[state.comicCurrentPage + 1], true));
    }
    stage.appendChild(spreadPair);

    // Preload neighboring pages
    preloadAdjacentComicPages(pages, state.comicCurrentPage);

    // Touch Swipe Gesture Support for mobile & tablet
    let touchStartX = 0;
    let touchStartY = 0;
    stage.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length !== 1 || state.annotTool !== 'read') return;
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
      },
      { passive: true }
    );
    stage.addEventListener(
      'touchend',
      (e) => {
        if (state.annotTool !== 'read' || fit === 'original') return;
        if (!e.changedTouches || e.changedTouches.length !== 1) return;
        const dx = e.changedTouches[0].clientX - touchStartX;
        const dy = e.changedTouches[0].clientY - touchStartY;
        if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.3) {
          state.lastComicSwipeAt = Date.now();
          if (dir === 'rtl') {
            if (dx > 0) comicNextPage();
            else comicPrevPage();
          } else {
            if (dx < 0) comicNextPage();
            else comicPrevPage();
          }
        }
      },
      { passive: true }
    );

    const flipMode = state.settings.clickFlip || 'both';
    const tapHintText =
      flipMode === 'left_next'
        ? '點左側畫面下一頁'
        : flipMode === 'next_only'
        ? '點擊畫面任意處下一頁'
        : flipMode === 'off'
        ? '點擊翻頁已關閉'
        : '點擊右側畫面下一頁';

    // Bottom Pager Control Bar with Range Slider & Direct Jump Input
    const pagerBar = document.createElement('div');
    pagerBar.className = 'comic-pager-bar';
    pagerBar.innerHTML = `
      <button type="button" class="btn comic-btn-sm" id="comic-prev-page-btn">上一頁</button>
      <input type="range" class="comic-page-slider" id="comic-page-slider" min="0" max="${Math.max(
        0,
        pages.length - 1
      )}" value="${state.comicCurrentPage}" aria-label="漫畫頁數滑桿" />
      <span class="comic-pager-status">${pageSummary}</span>
      <form class="comic-pager-jump-group" id="comic-pager-jump-form">
        <input type="number" class="comic-pager-jump-input" id="comic-pager-jump-input" inputmode="numeric" min="1" max="${pages.length}" value="${
          state.comicCurrentPage + 1
        }" aria-label="指定漫畫頁碼" title="輸入頁碼後按 Enter" />
        <button type="submit" class="btn comic-btn-sm" id="comic-pager-jump-btn">跳頁</button>
      </form>
      <button type="button" class="btn btn-primary comic-btn-sm" id="comic-next-page-btn">下一頁</button>
      <div class="comic-pager-hint">
        ${
          dir === 'rtl'
            ? `日漫排序（右→左）：${tapHintText}／按 ← 方向鍵 翻下一頁`
            : `美漫排序（左→右）：${tapHintText}／按 → 方向鍵 翻下一頁`
        }
      </div>
    `;

    pagerBar.querySelector('#comic-prev-page-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      comicPrevPage();
    });
    pagerBar.querySelector('#comic-next-page-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      comicNextPage();
    });
    const slider = pagerBar.querySelector('#comic-page-slider');
    slider.addEventListener('click', (e) => e.stopPropagation());
    slider.addEventListener('input', (e) => {
      const idx = parseInt(e.target.value, 10) || 0;
      const statusEl = pagerBar.querySelector('.comic-pager-status');
      if (statusEl) {
        statusEl.textContent = `第 ${idx + 1} / ${pages.length} 頁`;
      }
      const jumpIn = pagerBar.querySelector('#comic-pager-jump-input');
      if (jumpIn) jumpIn.value = String(idx + 1);
    });
    slider.addEventListener('change', (e) => {
      const idx = parseInt(e.target.value, 10) || 0;
      goToComicPage(idx);
    });
    const pagerJumpForm = pagerBar.querySelector('#comic-pager-jump-form');
    const pagerJumpInput = pagerBar.querySelector('#comic-pager-jump-input');
    pagerJumpInput?.addEventListener('click', (e) => e.stopPropagation());
    pagerJumpForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      e.stopPropagation();
      jumpToReaderPage(pagerJumpInput?.value, { closePopover: false });
    });

    stage.appendChild(pagerBar);
    bodyEl.appendChild(stage);
  }

  function prefetchChapter(bookId, chIdx) {
    if (
      !bookId ||
      chIdx === null ||
      chIdx === undefined ||
      chIdx < 0 ||
      !state.serverAvailable ||
      state.inMemoryBooks.has(bookId)
    ) {
      return;
    }
    const mode = state.settings.convertMode || 's2twp';
    const key = `${bookId}:${chIdx}:${mode}`;
    if (state.chapterCache.has(key) || state.inFlightPrefetches.has(key)) return;
    const task = apiFetch(
      `/api/books/${encodeURIComponent(bookId)}/chapter/${chIdx}?convert=${encodeURIComponent(mode)}`,
      { timeoutMs: 12000 }
    )
      .then((res) => {
        if (res && res.chapter) {
          res.chapter._serverConvertMode = mode;
          setLruCache(state.chapterCache, key, res.chapter, 64);
        }
      })
      .catch(() => {})
      .finally(() => {
        state.inFlightPrefetches.delete(key);
      });
    state.inFlightPrefetches.set(key, task);
  }

  let chapterRenderSeq = 0;
  let chapterUserInteracted = false;

  async function loadAndRenderChapter(chapterIndex, targetScrollPercent = 0, options = {}) {
    if (!state.currentBook) return;
    const renderSeq = ++chapterRenderSeq;
    chapterUserInteracted = false;
    const bookId = state.currentBook.id;
    const clampedIndex = Math.max(
      0,
      Math.min(chapterIndex, (state.currentBook.totalChapters || 1) - 1)
    );
    const convertMode = state.settings.convertMode || 's2twp';
    const chCacheKey = `${bookId}:${clampedIndex}:${convertMode}`;

    let chapterData = null;

    if (state.serverAvailable && !state.inMemoryBooks.has(bookId)) {
      if (state.chapterCache.has(chCacheKey)) {
        chapterData = state.chapterCache.get(chCacheKey);
      } else {
        document.getElementById('reader-chapter-subtitle').textContent = '章節串流讀取中...';
        if (state.inFlightPrefetches.has(chCacheKey)) {
          await state.inFlightPrefetches.get(chCacheKey).catch(() => {});
          if (renderSeq !== chapterRenderSeq || !state.currentBook || state.currentBook.id !== bookId) return;
        }
        if (state.chapterCache.has(chCacheKey)) {
          chapterData = state.chapterCache.get(chCacheKey);
        } else {
          const res = await apiFetch(
            `/api/books/${encodeURIComponent(bookId)}/chapter/${clampedIndex}?convert=${encodeURIComponent(
              convertMode
            )}`
          );
          if (renderSeq !== chapterRenderSeq || !state.currentBook || state.currentBook.id !== bookId) return;
          chapterData = res.chapter;
          if (chapterData) {
            chapterData._serverConvertMode = convertMode;
            setLruCache(state.chapterCache, chCacheKey, chapterData, 64);
          }
        }
      }
    } else if (state.inMemoryBooks.has(bookId)) {
      const memBook = state.inMemoryBooks.get(bookId);
      const rawCh = memBook.chapters[clampedIndex];
      chapterData = {
        index: rawCh.index,
        title: convertStr(rawCh.originalTitle || rawCh.title),
        originalTitle: rawCh.originalTitle || rawCh.title,
        wordCount: rawCh.wordCount,
        pageCount: rawCh.pageCount || null,
        content: convertStr(rawCh.content),
        rawLineContent: rawCh.rawLineContent ? convertStr(rawCh.rawLineContent) : null,
        blocks: rawCh.blocks
          ? rawCh.blocks.map((b) =>
              b.type === 'image' ? b : { ...b, text: convertStr(b.text) }
            )
          : null,
        prevIndex: clampedIndex > 0 ? clampedIndex - 1 : null,
        nextIndex: clampedIndex < memBook.chapters.length - 1 ? clampedIndex + 1 : null
      };
    }

    if (renderSeq !== chapterRenderSeq || !chapterData) return;
    state.currentChapter = chapterData;
    const isComic = isComicBookActive();

    // Reuse server-converted titles directly when convertMode matches
    const displayBookTitle =
      state.currentBook._serverConvertMode === convertMode
        ? state.currentBook.title
        : convertStr(state.currentBook.originalTitle || state.currentBook.title);
    const displayChTitle =
      chapterData._serverConvertMode === convertMode
        ? chapterData.title
        : convertStr(chapterData.originalTitle || chapterData.title);

    document.getElementById('reader-book-title').textContent = displayBookTitle;
    document.getElementById('reader-chapter-subtitle').textContent = displayChTitle;
    document.getElementById('chapter-index-badge').textContent = isComic
      ? `第 ${chapterData.index + 1} / ${state.currentBook.totalChapters} 話`
      : `第 ${chapterData.index + 1} / ${state.currentBook.totalChapters} 章`;
    document.getElementById('chapter-wordcount-badge').textContent = isComic
      ? `${chapterData.pageCount || chapterData.wordCount || 0} 頁`
      : `${chapterData.wordCount.toLocaleString()} 字`;
    document.getElementById('chapter-main-title').textContent = displayChTitle;

    const bodyEl = document.getElementById('chapter-body');
    bodyEl.innerHTML = '';

    const isPdf = state.currentBook.format === 'pdf';
    const pdfMode = state.pdfViewMode || 'reflow';

    if (!isComic) {
      disconnectComicPageObserver();
      revokeComicBlobUrls();
      state.currentComicPages = [];
    }

    // 0. CBZ Comic Rendering (decode active page(s) first, then lazy-decode others in background)
    if (isComic) {
      const memBook = state.inMemoryBooks.get(bookId);
      const imageBlocks = (chapterData.blocks || []).filter((b) => b.type === 'image');
      const isOfflineZip = Boolean(memBook && memBook.cbzZip && imageBlocks.length > 0);
      const targetKey = `${bookId}:${clampedIndex}`;

      const maxIdx = Math.max(0, imageBlocks.length - 1);
      let initPage =
        targetScrollPercent > 0 ? Math.round((targetScrollPercent / 100) * maxIdx) : 0;
      initPage = Math.max(0, Math.min(maxIdx, initPage));
      if (state.settings.comicMode === 'double') {
        initPage = initPage - (initPage % 2);
      }

      if (isOfflineZip) {
        if (state.comicBlobChapterKey !== targetKey) {
          revokeComicBlobUrls();
          state.comicBlobChapterKey = targetKey;
        }
        const priorityIndices = [];
        priorityIndices.push(initPage);
        if (state.settings.comicMode === 'double' && initPage + 1 < imageBlocks.length) {
          priorityIndices.push(initPage + 1);
        }
        await Promise.all(
          priorityIndices.map((idx) => {
            const b = imageBlocks[idx];
            return b && b.zipEntryPath ? decodeOfflineCbzEntry(memBook, b, targetKey) : null;
          })
        );
        if (renderSeq !== chapterRenderSeq) return;
      }

      const resolvedPages = imageBlocks
        .map((b, idx) => {
          const url = b.zipEntryPath
            ? state.comicResolvedChapterUrls.get(b.zipEntryPath) || ''
            : b.src && b.src.startsWith('/api/')
            ? `${getApiBase()}${b.src}`
            : b.src || '';
          return {
            src: url,
            zipEntryPath: b.zipEntryPath || '',
            entryPath: b.entryPath || '',
            _memBook: isOfflineZip ? memBook : null,
            _chapterKey: targetKey,
            alt: b.alt || `第 ${idx + 1} 頁`,
            pageNumber: idx + 1,
            globalPageNumber: b.globalPageNumber || idx + 1
          };
        })
        .filter((p) => Boolean(p.src || p.zipEntryPath));

      state.currentComicPages = resolvedPages;
      document.getElementById('chapter-wordcount-badge').textContent = `${resolvedPages.length} 頁`;

      if (resolvedPages.length > 0) {
        const clampedInit = Math.max(0, Math.min(resolvedPages.length - 1, initPage));
        state.comicCurrentPage = clampedInit;
        renderComicStage({ startAtEnd: targetScrollPercent >= 95 });
        if (isOfflineZip) {
          scheduleOfflineCbzBackgroundDecode(memBook, resolvedPages, clampedInit, targetKey, renderSeq);
        }
      } else {
        const notice = document.createElement('div');
        notice.style.cssText =
          'padding: 1.5rem; border-radius: 10px; background: var(--bg-subtle); border: 1px dashed var(--border-subtle); text-align: center; color: var(--text-secondary);';
        const p = document.createElement('p');
        p.style.textIndent = '0';
        p.textContent = chapterData.content || '此 CBZ 漫畫章節目前沒有可顯示的圖片頁面。';
        notice.appendChild(p);
        bodyEl.appendChild(notice);
      }
    } else {
      state.currentComicPages = [];
    }

    // Render interactive PDF Reflow / Raw / Native switcher bar at top of PDF chapters
    if (isPdf) {
      const pdfSrc =
        state.currentBook.rawPdfUrl && state.currentBook.rawPdfUrl.startsWith('/api/')
          ? `${getApiBase()}${state.currentBook.rawPdfUrl}`
          : state.currentBook.rawPdfUrl || '';

      const pdfBar = document.createElement('div');
      pdfBar.className = 'pdf-reflow-banner';
      pdfBar.style.cssText =
        'display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.5rem; margin: 0 0 1.25rem; padding: 0.55rem 0.85rem; border-radius: 10px; background: var(--bg-elevated); border: 1px solid var(--border-subtle); font-size: 0.8rem;';

      const modeDesc =
        pdfMode === 'reflow'
          ? '📐 <strong>PDF 智慧重排模式</strong>（自動合併斷行、過濾頁碼，支援直橫排與字級縮放）'
          : pdfMode === 'raw'
          ? '📝 <strong>PDF 原始斷行模式</strong>（保留原始每行換行與頁碼標記）'
          : `📄 <strong>原版 PDF 檢視模式</strong>${
              state.currentBook.pdfPageCount ? `（共 ${state.currentBook.pdfPageCount} 頁）` : ''
            }`;

      pdfBar.innerHTML = `
        <div style="color: var(--text-secondary);">${modeDesc}</div>
        <div style="display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem;">
          <button type="button" class="btn ${pdfMode === 'reflow' ? 'btn-pill-active' : ''}" data-pdf-switch="reflow" style="padding: 0.22rem 0.6rem; font-size: 0.76rem;">📐 智慧重排</button>
          <button type="button" class="btn ${pdfMode === 'raw' ? 'btn-pill-active' : ''}" data-pdf-switch="raw" style="padding: 0.22rem 0.6rem; font-size: 0.76rem;">📝 原始斷行</button>
          ${
            pdfSrc
              ? `<button type="button" class="btn ${pdfMode === 'native' ? 'btn-pill-active' : ''}" data-pdf-switch="native" style="padding: 0.22rem 0.6rem; font-size: 0.76rem;">📄 原版 PDF</button>
                 <a href="${escapeHtml(pdfSrc)}" target="_blank" rel="noopener" style="margin-left: 0.25rem; color: var(--accent); font-weight: 600; text-decoration: none; font-size: 0.76rem;">↗ 新分頁開啟</a>`
              : ''
          }
        </div>
      `;

      pdfBar.querySelectorAll('[data-pdf-switch]').forEach((switchBtn) => {
        switchBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          setPdfViewMode(switchBtn.dataset.pdfSwitch);
        });
      });

      bodyEl.appendChild(pdfBar);
    }

    // 1. Native PDF Viewer Mode
    if (isComic) {
      // Already rendered via renderComicStage()
    } else if (isPdf && state.currentBook.rawPdfUrl && pdfMode === 'native') {
      const pdfSrc = state.currentBook.rawPdfUrl.startsWith('/api/')
        ? `${getApiBase()}${state.currentBook.rawPdfUrl}`
        : state.currentBook.rawPdfUrl;

      const pdfWrapper = document.createElement('div');
      pdfWrapper.style.cssText =
        'margin: 0.25rem 0 1.5rem; border-radius: 12px; overflow: hidden; border: 1px solid var(--border-subtle); background: #2a2a2a;';
      pdfWrapper.innerHTML = `
        <iframe
          src="${escapeHtml(pdfSrc)}"
          style="width: 100%; height: 78vh; height: calc(100dvh - 150px - var(--eink-bottom-safe, 0px)); border: none; display: block;"
          title="${escapeHtml(displayBookTitle)}"
        ></iframe>
      `;
      bodyEl.appendChild(pdfWrapper);
    } else if (chapterData.blocks && Array.isArray(chapterData.blocks) && chapterData.blocks.length > 0) {
      // 2. Rich EPUB / AZW3 blocks (single DocumentFragment pass)
      const frag = document.createDocumentFragment();
      chapterData.blocks.forEach((block) => {
        if (block.type === 'image' && block.src) {
          const fig = document.createElement('div');
          fig.className = 'epub-illustration';
          const img = document.createElement('img');
          img.src = block.src.startsWith('/api/') ? `${getApiBase()}${block.src}` : block.src;
          img.alt = block.alt || '';
          img.loading = 'lazy';
          fig.appendChild(img);
          frag.appendChild(fig);
        } else if (block.text) {
          if (block.type === 'heading' && block.text.trim() === displayChTitle.trim()) {
            return;
          }
          const el = document.createElement(block.type === 'heading' ? 'h3' : 'p');
          el.textContent = block.text;
          frag.appendChild(el);
        }
      });
      bodyEl.appendChild(frag);
    } else if (isPdf && (state.currentBook.totalWords || 0) === 0 && (chapterData.wordCount || 0) === 0) {
      // Scanned / Image-only PDF notice when user manually clicked Reflow/Raw
      const notice = document.createElement('div');
      notice.style.cssText =
        'padding: 1.5rem; border-radius: 10px; background: var(--bg-subtle); border: 1px dashed var(--border-subtle); text-align: center; color: var(--text-secondary);';
      notice.innerHTML = `
        <p style="margin-bottom: 0.75rem; text-indent: 0;">此 PDF 為純掃描圖片檔（未內嵌文字圖層），無法直接重排文字。</p>
        <button type="button" class="btn btn-primary" id="fallback-native-pdf-btn">📄 切換回原版 PDF 檢視器</button>
      `;
      bodyEl.appendChild(notice);
      const fbBtn = notice.querySelector('#fallback-native-pdf-btn');
      if (fbBtn) {
        fbBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          setPdfViewMode('native');
        });
      }
    } else if (pdfMode === 'raw') {
      // 3. Raw Line-Break Mode (single DocumentFragment pass)
      const sourceText = chapterData.rawLineContent || chapterData.content || '';
      const rawLines = sourceText.split(/\n+/);
      const frag = document.createDocumentFragment();
      rawLines.forEach((line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        const p = document.createElement('p');
        p.textContent = trimmed;
        frag.appendChild(p);
      });
      bodyEl.appendChild(frag);
    } else {
      // 4. Smart Reflow Mode (skip client reflow when server already reflowed PDF or for plain TXT/MOBI)
      const rawText = chapterData.content || '';
      const needsClientReflow = isPdf && !state.currentBook.pdfReflowed;
      const paragraphs = needsClientReflow
        ? (() => {
            const reflowedResult = reflowPdfTextClient(rawText, {
              stripHeadersFooters: true,
              mergeBrokenLines: true
            });
            return reflowedResult.paragraphs.length > 0
              ? reflowedResult.paragraphs
              : rawText.split(/\n+/).map((s) => s.trim()).filter(Boolean);
          })()
        : rawText.split(/\n+/).map((s) => s.trim()).filter(Boolean);

      const frag = document.createDocumentFragment();
      paragraphs.forEach((para) => {
        const trimmed = para.trim();
        if (!trimmed) return;
        if (
          PDF_CHAPTER_HEADING_REGEX_CLIENT.test(trimmed) &&
          trimmed.length <= 50 &&
          trimmed !== displayChTitle.trim()
        ) {
          const h3 = document.createElement('h3');
          h3.textContent = trimmed;
          frag.appendChild(h3);
        } else {
          const p = document.createElement('p');
          p.textContent = trimmed;
          frag.appendChild(p);
        }
      });
      bodyEl.appendChild(frag);
    }

    // Apply saved text highlights & render handwriting SVG strokes for this chapter
    if (!isComic) {
      applyChapterHighlightsToDOM();
    }
    renderChapterHandwritingSVG();

    // Update Prev / Next buttons
    const prevBtn = document.getElementById('prev-chapter-btn');
    const nextBtn = document.getElementById('next-chapter-btn');
    prevBtn.disabled = chapterData.prevIndex === null;
    nextBtn.disabled = chapterData.nextIndex === null;

    // Highlight active chapter in TOC drawer
    highlightActiveTocItem();

    const targetHighlightId = options && options.highlightId ? options.highlightId : null;
    const applyChapterScrollTarget = () => {
      if (renderSeq !== chapterRenderSeq) return;
      const targetMark =
        targetHighlightId && !isComic
          ? document.querySelector(`#chapter-body mark.reader-highlight[data-hl-id="${CSS.escape(targetHighlightId)}"]`)
          : null;

      if (targetMark) {
        scrollElementIntoReaderView(targetMark, 'instant');
      } else if (isComicPagedMode()) {
        if (isComicScrollTrapActive()) {
          parkComicScrollTrap();
        } else {
          scrollWindowImmediate(0);
        }
      } else if (isVerticalMode()) {
        scrollWindowImmediate(0);
        const { maxScroll } = getVerticalScrollInfo();
        const targetPx =
          targetScrollPercent >= 99
            ? maxScroll
            : targetScrollPercent > 0
            ? Math.round((targetScrollPercent / 100) * maxScroll)
            : 0;
        scrollVerticalTo(targetPx, 'instant');
      } else {
        const canvasEl = document.getElementById('reader-canvas');
        if (canvasEl) canvasEl.scrollLeft = 0;
        if (targetScrollPercent > 0) {
          const viewportHeight = getEffectiveViewportHeight();
          const maxScroll = Math.max(0, document.documentElement.scrollHeight - viewportHeight);
          const targetPx =
            targetScrollPercent >= 99
              ? maxScroll
              : Math.round((targetScrollPercent / 100) * maxScroll);
          scrollWindowImmediate(targetPx);
        } else {
          scrollWindowImmediate(0);
        }
      }
      renderChapterHandwritingSVG();
      updateScrollRibbon();
    };

    // Restore target scroll position (two-frame verify + image-load re-anchor for previous-chapter last page)
    state.isRestoringScroll = true;
    requestAnimationFrame(() => {
      if (renderSeq !== chapterRenderSeq) return;
      applyChapterScrollTarget();
      requestAnimationFrame(() => {
        if (renderSeq !== chapterRenderSeq) return;
        if (!chapterUserInteracted) {
          applyChapterScrollTarget();
        }
        setTimeout(() => {
          if (renderSeq !== chapterRenderSeq) return;
          state.isRestoringScroll = false;
          scheduleProgressSync(true);
          // Silently prefetch next & previous chapters for 0ms page-turn transitions
          if (chapterData.nextIndex !== null) prefetchChapter(bookId, chapterData.nextIndex);
          if (chapterData.prevIndex !== null) prefetchChapter(bookId, chapterData.prevIndex);
        }, 60);
      });
    });

    // When entering a chapter at the last page (e.g. pressing Previous Page from next chapter),
    // re-anchor to the bottom as lazy/eager illustrations or scroll-comic pages finish decoding.
    if (!targetHighlightId && targetScrollPercent >= 95 && !isComicPagedMode()) {
      const pendingImgs = Array.from(bodyEl.querySelectorAll('img')).filter((img) => !img.complete);
      pendingImgs.forEach((img) => {
        img.addEventListener(
          'load',
          () => {
            if (renderSeq !== chapterRenderSeq || chapterUserInteracted) return;
            const prevRestoring = state.isRestoringScroll;
            state.isRestoringScroll = true;
            applyChapterScrollTarget();
            state.isRestoringScroll = prevRestoring;
          },
          { once: true }
        );
      });
    }
  }

  function closeReaderView() {
    chapterRenderSeq++;
    stopAutoFlip({ silent: true });
    if (state.readerFullscreen) {
      setReaderFullscreen(false, { silent: true });
    }
    const closingRecord =
      state.currentBook && state.currentChapter
        ? (() => {
            scheduleProgressSync(false);
            return state.progress[state.currentBook.id] || null;
          })()
        : null;
    if (syncTimeout) {
      clearTimeout(syncTimeout);
      syncTimeout = null;
    }

    hideSelectionPopover();
    revokeComicBlobUrls();
    state.currentComicPages = [];
    state.comicCurrentPage = 0;
    state.currentBook = null;
    state.currentChapter = null;

    document.getElementById('reader-view').classList.remove('active');
    document.getElementById('reader-settings-popover').classList.remove('open');
    closeJumpPagePopover();
    closeDrawer();
    document.getElementById('library-view').style.display = 'block';
    scrollWindowImmediate(state.libraryScrollY || 0);

    applyReaderSettingsToDOM();
    renderLibrary();

    requestAnimationFrame(() => {
      const bodyEl = document.getElementById('chapter-body');
      if (bodyEl) bodyEl.innerHTML = '';
    });

    if (state.serverAvailable) {
      pushCloudSync(closingRecord, { keepalive: true });
      if (!state.books || state.books.length === 0) {
        loadLibrary(state.currentPage, true);
      }
    }
  }

  function isVerticalMode() {
    return state.settings.writingMode === 'vertical' && !isComicBookActive();
  }

  function getVerticalScrollInfo() {
    const canvasEl = document.getElementById('reader-canvas');
    if (!canvasEl) return { scrolled: 0, maxScroll: 0, viewportSize: 1 };
    const maxScroll = Math.max(0, canvasEl.scrollWidth - canvasEl.clientWidth);
    const cs = window.getComputedStyle ? window.getComputedStyle(canvasEl) : null;
    const padX = cs ? (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0) : 0;
    const viewportSize = Math.max(160, Math.floor(canvasEl.clientWidth - padX));
    if (maxScroll <= 0) {
      return { scrolled: 0, maxScroll: 0, viewportSize };
    }
    const raw = canvasEl.scrollLeft;
    const scrolled = raw <= 0 ? Math.min(maxScroll, Math.abs(raw)) : Math.max(0, maxScroll - raw);
    return { scrolled, maxScroll, viewportSize };
  }

  function scrollVerticalTo(targetScrolledFromRight, behavior = 'smooth') {
    const canvasEl = document.getElementById('reader-canvas');
    if (!canvasEl) return;
    const maxScroll = Math.max(0, canvasEl.scrollWidth - canvasEl.clientWidth);
    const clamped = Math.max(0, Math.min(maxScroll, Math.round(targetScrolledFromRight)));
    if (behavior === 'instant' || behavior === 'auto') {
      const prevBehavior = canvasEl.style.scrollBehavior;
      canvasEl.style.scrollBehavior = 'auto';
      canvasEl.scrollLeft = -clamped;
      canvasEl.style.scrollBehavior = prevBehavior;
      return;
    }
    try {
      canvasEl.scrollTo({ left: -clamped, behavior });
    } catch (_) {
      canvasEl.scrollLeft = -clamped;
    }
  }

  function calculateCurrentScrollPercent() {
    if (isComicPagedMode()) {
      const total = state.currentComicPages.length;
      if (total <= 1) return 0;
      const pct = Math.round((state.comicCurrentPage / (total - 1)) * 100);
      return Math.max(0, Math.min(100, pct));
    }
    if (isVerticalMode()) {
      const { scrolled, maxScroll } = getVerticalScrollInfo();
      if (maxScroll <= 0) return 0;
      const pct = Math.round((scrolled / maxScroll) * 100);
      return Math.max(0, Math.min(100, pct));
    }
    const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
    if (maxScroll <= 0) return 0;
    const pct = Math.round((window.scrollY / maxScroll) * 100);
    return Math.max(0, Math.min(100, pct));
  }

  function updateScrollRibbon() {
    const pct = calculateCurrentScrollPercent();
    const fill = document.getElementById('reader-ribbon-fill');
    if (fill) {
      const ratio = Math.max(0, Math.min(1, pct / 100));
      fill.style.transform = `scaleX(${ratio})`;
    }
    updateReaderPageIndicator();
    if (document.getElementById('jump-page-popover')?.classList.contains('open')) {
      syncJumpPagePopoverUI();
    }
    if (state.readerFullscreen) updateFullscreenHUDInfo();
  }

  // ==========================================================================
  // 8B. Highlighter, Text Notes, Freehand Handwriting & Eraser Engine
  // ==========================================================================
  const STROKE_COLORS = {
    yellow: '#EAB308',
    green: '#22C55E',
    blue: '#3B82F6',
    pink: '#EC4899'
  };

  function getBookAnnotations(bookId) {
    if (!state.annotations[bookId]) {
      state.annotations[bookId] = { highlights: [], strokes: {} };
    }
    if (!Array.isArray(state.annotations[bookId].highlights)) {
      state.annotations[bookId].highlights = [];
    }
    if (!state.annotations[bookId].strokes || typeof state.annotations[bookId].strokes !== 'object') {
      state.annotations[bookId].strokes = {};
    }
    return state.annotations[bookId];
  }

  function setAnnotationTool(tool) {
    state.annotTool = tool;
    document.querySelectorAll('[data-annot-tool]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.annotTool === tool);
    });

    const svgEl = document.getElementById('handwriting-svg');
    if (svgEl) {
      svgEl.classList.remove('drawing-active', 'eraser-active', 'stylus-only-mode');
      if (tool === 'pen' || tool === 'highlighter') {
        svgEl.classList.add('drawing-active');
        if (state.settings.einkStylusOnly) {
          svgEl.classList.add('stylus-only-mode');
        }
      } else if (tool === 'eraser') {
        svgEl.classList.add('eraser-active');
      }
    }

    const topBtn = document.getElementById('reader-annotate-btn');
    if (topBtn) {
      topBtn.classList.toggle('btn-pill-active', state.annotToolbarOpen || tool !== 'read');
    }
  }

  function setAnnotationColor(color) {
    state.annotColor = color;
    document.querySelectorAll('[data-annot-color]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.annotColor === color);
    });
  }

  function applyChapterHighlightsToDOM() {
    if (!state.currentBook || !state.currentChapter) return;
    const bodyEl = document.getElementById('chapter-body');
    if (!bodyEl) return;

    // First unwrap any existing mark.reader-highlight tags to avoid nested duplicates
    bodyEl.querySelectorAll('mark.reader-highlight').forEach((mark) => {
      const parent = mark.parentNode;
      if (parent) {
        parent.replaceChild(document.createTextNode(mark.textContent), mark);
        parent.normalize();
      }
    });

    const bookAnnot = getBookAnnotations(state.currentBook.id);
    const chIdx = state.currentChapter.index;
    const chHighlights = bookAnnot.highlights.filter((h) => h.chapterIndex === chIdx && h.text);
    if (chHighlights.length === 0) return;

    const paragraphs = Array.from(bodyEl.querySelectorAll('p, h3'));
    chHighlights.forEach((hl) => {
      const targetStr = convertStr(hl.text);
      if (!targetStr) return;

      for (const p of paragraphs) {
        if (!p.textContent.includes(targetStr)) continue;
        // Walk text nodes inside paragraph
        const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT, null);
        let textNode;
        let matched = false;
        while ((textNode = walker.nextNode())) {
          const val = textNode.nodeValue;
          const pos = val.indexOf(targetStr);
          if (pos !== -1) {
            const range = document.createRange();
            range.setStart(textNode, pos);
            range.setEnd(textNode, pos + targetStr.length);

            const mark = document.createElement('mark');
            mark.className = `reader-highlight hl-${hl.color || 'yellow'}${hl.note ? ' has-note' : ''}`;
            mark.dataset.hlId = hl.id;
            if (hl.note) mark.title = `筆記：${hl.note}`;
            range.surroundContents(mark);
            matched = true;
            break;
          }
        }
        if (matched) break;
      }
    });
  }

  function addOrUpdateHighlight({ text, color = 'yellow', note = '', existingId = null }) {
    if (!state.currentBook || !state.currentChapter) return null;
    const bookAnnot = getBookAnnotations(state.currentBook.id);
    const chIdx = state.currentChapter.index;

    if (existingId) {
      const found = bookAnnot.highlights.find((h) => h.id === existingId);
      if (found) {
        if (color) found.color = color;
        if (note !== undefined) found.note = note;
        found.updatedAt = new Date().toISOString();
        applyChapterHighlightsToDOM();
        pushCloudSync();
        renderDrawerNotes();
        return found;
      }
    }

    const cleanText = (text || '').trim();
    if (!cleanText) return null;

    // Check if identical highlight text in same chapter already exists
    const existingSame = bookAnnot.highlights.find(
      (h) => h.chapterIndex === chIdx && convertStr(h.text) === convertStr(cleanText)
    );
    if (existingSame) {
      existingSame.color = color || existingSame.color;
      if (note) existingSame.note = note;
      existingSame.updatedAt = new Date().toISOString();
      applyChapterHighlightsToDOM();
      pushCloudSync();
      renderDrawerNotes();
      return existingSame;
    }

    const newHl = {
      id: `hl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      chapterIndex: chIdx,
      chapterTitle: state.currentChapter.originalTitle || state.currentChapter.title,
      text: cleanText,
      color: color || state.annotColor || 'yellow',
      note: (note || '').trim(),
      scrollPercent: calculateCurrentScrollPercent(),
      createdAt: new Date().toISOString()
    };

    bookAnnot.highlights.unshift(newHl);
    applyChapterHighlightsToDOM();
    pushCloudSync();
    renderDrawerNotes();
    return newHl;
  }

  function removeHighlightById(hlId) {
    if (!state.currentBook) return;
    const bookAnnot = getBookAnnotations(state.currentBook.id);
    bookAnnot.highlights = bookAnnot.highlights.filter((h) => h.id !== hlId);
    applyChapterHighlightsToDOM();
    pushCloudSync();
    renderDrawerNotes();
    showToast('🧹 已擦除螢光筆與筆記');
  }

  function showSelectionPopover(rect, selectedText, existingHl = null) {
    const popover = document.getElementById('text-selection-popover');
    const noteEditor = document.getElementById('sel-note-editor');
    const noteInput = document.getElementById('sel-note-input');
    const removeBtn = document.getElementById('sel-remove-hl-btn');
    if (!popover) return;

    state.pendingSelectionText = selectedText || (existingHl ? existingHl.text : '');
    state.editingHighlightId = existingHl ? existingHl.id : null;

    removeBtn.style.display = existingHl ? 'inline-flex' : 'none';
    if (existingHl && existingHl.note) {
      noteEditor.style.display = 'flex';
      noteInput.value = existingHl.note;
    } else {
      noteEditor.style.display = 'none';
      noteInput.value = '';
    }

    popover.classList.add('open');

    // Measure actual popover size and clamp cleanly inside viewport in both horizontal and vertical modes
    const popRect = popover.getBoundingClientRect();
    const popWidth = Math.max(240, Math.round(popRect.width) || 310);
    const popHeight = Math.max(44, Math.round(popRect.height) || 56);
    const topbarH =
      parseInt(
        window.getComputedStyle(document.documentElement).getPropertyValue('--reader-topbar-height'),
        10
      ) || 64;
    const minTop = Math.max(12, state.readerFullscreen ? 12 : topbarH + 8);
    const maxTop = Math.max(minTop, window.innerHeight - popHeight - 12);

    const left = Math.max(
      12,
      Math.min(window.innerWidth - popWidth - 12, rect.left + rect.width / 2 - popWidth / 2)
    );
    const preferredTop =
      rect.top - popHeight - 10 >= minTop ? rect.top - popHeight - 10 : rect.bottom + 10;
    const top = Math.max(minTop, Math.min(maxTop, preferredTop));

    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
  }

  function clampSelectionPopoverToViewport() {
    const popover = document.getElementById('text-selection-popover');
    if (!popover || !popover.classList.contains('open')) return;
    const popRect = popover.getBoundingClientRect();
    const popWidth = Math.max(240, Math.round(popRect.width) || 310);
    const popHeight = Math.max(44, Math.round(popRect.height) || 56);
    const topbarH =
      parseInt(
        window.getComputedStyle(document.documentElement).getPropertyValue('--reader-topbar-height'),
        10
      ) || 64;
    const minTop = Math.max(12, state.readerFullscreen ? 12 : topbarH + 8);
    const maxTop = Math.max(minTop, window.innerHeight - popHeight - 12);
    const curLeft = parseFloat(popover.style.left) || popRect.left || 12;
    const curTop = parseFloat(popover.style.top) || popRect.top || minTop;
    const clampedLeft = Math.max(12, Math.min(window.innerWidth - popWidth - 12, curLeft));
    const clampedTop = Math.max(minTop, Math.min(maxTop, curTop));
    popover.style.left = `${Math.round(clampedLeft)}px`;
    popover.style.top = `${Math.round(clampedTop)}px`;
  }

  function hideSelectionPopover() {
    const popover = document.getElementById('text-selection-popover');
    if (popover) popover.classList.remove('open');
    state.pendingSelectionText = '';
    state.editingHighlightId = null;
  }

  // ==========================================================================
  // 8C. Reading Anchor & Cross-WritingMode Stroke Projection Engine
  // ==========================================================================
  function getReaderContentBlocks() {
    const bodyEl = document.getElementById('chapter-body');
    if (!bodyEl || isComicBookActive()) return [];
    return Array.from(bodyEl.querySelectorAll('p, h2, h3, .epub-illustration'));
  }

  function getReaderHorizontalTopEdge() {
    const rootStyle = window.getComputedStyle(document.documentElement);
    const topbarH = state.readerFullscreen
      ? 0
      : parseFloat(rootStyle.getPropertyValue('--reader-topbar-height')) || 64;
    const annotH = parseFloat(rootStyle.getPropertyValue('--annot-toolbar-height')) || 0;
    return topbarH + annotH + 16;
  }

  function scrollElementIntoReaderView(el, behavior = 'instant') {
    if (!el) return;
    if (isVerticalMode()) {
      const canvasEl = document.getElementById('reader-canvas');
      if (!canvasEl) return;
      window.scrollTo({ top: 0, behavior: 'instant' });
      const canvasRect = canvasEl.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      const { scrolled } = getVerticalScrollInfo();
      const targetCenterX = canvasRect.left + canvasRect.width / 2;
      const elCenterX = elRect.left + elRect.width / 2;
      scrollVerticalTo(scrolled + (targetCenterX - elCenterX), behavior);
      return;
    }
    const canvasEl = document.getElementById('reader-canvas');
    if (canvasEl) canvasEl.scrollLeft = 0;
    const elRect = el.getBoundingClientRect();
    const topEdge = getReaderHorizontalTopEdge();
    const availableH = Math.max(120, window.innerHeight - topEdge);
    const targetTop = Math.max(0, window.scrollY + elRect.top - topEdge - Math.min(120, availableH * 0.22));
    window.scrollTo({ top: Math.round(targetTop), behavior });
  }

  function captureReadingPositionAnchor() {
    const blocks = getReaderContentBlocks();
    if (blocks.length === 0) return null;

    if (isVerticalMode()) {
      const canvasEl = document.getElementById('reader-canvas');
      if (!canvasEl) return null;
      const canvasRect = canvasEl.getBoundingClientRect();
      const cs = window.getComputedStyle(canvasEl);
      const padRight = parseFloat(cs.paddingRight) || 0;
      const rightEdge = canvasRect.right - padRight - 12;

      for (let i = 0; i < blocks.length; i++) {
        const rect = blocks[i].getBoundingClientRect();
        if (rect.width <= 0 && rect.height <= 0) continue;
        if (rect.left < rightEdge) {
          const progress = Math.max(0, Math.min(1, (rect.right - rightEdge) / Math.max(1, rect.width)));
          return { blockIndex: i, progress };
        }
      }
      return { blockIndex: blocks.length - 1, progress: 0 };
    }

    const topEdge = getReaderHorizontalTopEdge();
    for (let i = 0; i < blocks.length; i++) {
      const rect = blocks[i].getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) continue;
      if (rect.bottom > topEdge) {
        const progress = Math.max(0, Math.min(1, (topEdge - rect.top) / Math.max(1, rect.height)));
        return { blockIndex: i, progress };
      }
    }
    return { blockIndex: blocks.length - 1, progress: 0 };
  }

  function restoreReadingPositionAnchor(anchor, fallbackScrollPercent = 0) {
    const canvasEl = document.getElementById('reader-canvas');
    const blocks = getReaderContentBlocks();
    const targetBlock =
      anchor && typeof anchor.blockIndex === 'number' && blocks[anchor.blockIndex]
        ? blocks[anchor.blockIndex]
        : null;

    if (isVerticalMode()) {
      window.scrollTo({ top: 0, behavior: 'instant' });
      if (targetBlock && canvasEl) {
        const canvasRect = canvasEl.getBoundingClientRect();
        const cs = window.getComputedStyle(canvasEl);
        const padRight = parseFloat(cs.paddingRight) || 0;
        const rightEdge = canvasRect.right - padRight - 12;
        const blockRect = targetBlock.getBoundingClientRect();
        const { scrolled } = getVerticalScrollInfo();
        const progress = Math.max(0, Math.min(1, anchor.progress || 0));
        const anchorX = blockRect.right - progress * blockRect.width;
        scrollVerticalTo(scrolled + (rightEdge - anchorX), 'instant');
        return;
      }
      const { maxScroll } = getVerticalScrollInfo();
      scrollVerticalTo(Math.round((fallbackScrollPercent / 100) * maxScroll), 'instant');
      return;
    }

    if (canvasEl) canvasEl.scrollLeft = 0;
    if (targetBlock) {
      const topEdge = getReaderHorizontalTopEdge();
      const blockRect = targetBlock.getBoundingClientRect();
      const progress = Math.max(0, Math.min(1, anchor.progress || 0));
      const targetTop = Math.max(0, window.scrollY + blockRect.top + progress * blockRect.height - topEdge);
      window.scrollTo({ top: Math.round(targetTop), behavior: 'instant' });
      return;
    }
    const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    window.scrollTo({
      top: Math.round((fallbackScrollPercent / 100) * maxScroll),
      behavior: 'instant'
    });
  }

  function getCurrentStrokeWritingMode() {
    return isVerticalMode() ? 'vertical' : 'horizontal';
  }

  function clamp01(v) {
    return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
  }

  function clampNum(v, min, max) {
    return Math.max(min, Math.min(max, Number.isFinite(v) ? v : min));
  }

  function toLogicalUV(px, py, blockRect, writingMode) {
    const bw = Math.max(1, blockRect.width);
    const bh = Math.max(1, blockRect.height);
    if (writingMode === 'vertical') {
      return {
        u: (py - blockRect.top) / bh,
        v: (blockRect.left + bw - px) / bw
      };
    }
    return {
      u: (px - blockRect.left) / bw,
      v: (py - blockRect.top) / bh
    };
  }

  function fromLogicalUV(u, v, blockRect, writingMode) {
    const bw = Math.max(1, blockRect.width);
    const bh = Math.max(1, blockRect.height);
    if (writingMode === 'vertical') {
      return [blockRect.left + bw - v * bw, blockRect.top + u * bh];
    }
    return [blockRect.left + u * bw, blockRect.top + v * bh];
  }

  function isLinearTextStroke(pixelPoints, writingMode, tool) {
    if (tool === 'highlighter') return true;
    if (!Array.isArray(pixelPoints) || pixelPoints.length < 2) return false;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [x, y] of pixelPoints) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const dx = maxX - minX;
    const dy = maxY - minY;
    const primary = writingMode === 'vertical' ? dy : dx;
    const secondary = writingMode === 'vertical' ? dx : dy;
    return primary >= 36 && primary >= Math.max(1, secondary) * 3.2;
  }

  function getTextCharOffsetInBlock(block, targetNode, targetOffset) {
    if (!block || !targetNode || !block.contains(targetNode)) return null;
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, null);
    let offset = 0;
    let node;
    while ((node = walker.nextNode())) {
      if (node === targetNode) {
        return offset + Math.max(0, Math.min(targetOffset, (node.nodeValue || '').length));
      }
      offset += (node.nodeValue || '').length;
    }
    return null;
  }

  function locateTextPositionInBlock(block, charOffset) {
    if (!block) return null;
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, null);
    let remaining = Math.max(0, Math.floor(charOffset || 0));
    let lastNode = null;
    let node;
    while ((node = walker.nextNode())) {
      const len = (node.nodeValue || '').length;
      if (len === 0) continue;
      lastNode = node;
      if (remaining < len) {
        return { node, offset: remaining, len };
      }
      remaining -= len;
    }
    if (lastNode) {
      const len = (lastNode.nodeValue || '').length;
      return { node: lastNode, offset: Math.max(0, len - 1), len };
    }
    return null;
  }

  function caretPointToBlockChar(clientX, clientY, blocks) {
    if (!blocks || blocks.length === 0) return null;
    let textNode = null;
    let textOffset = 0;
    try {
      if (typeof document.caretPositionFromPoint === 'function') {
        const pos = document.caretPositionFromPoint(clientX, clientY);
        if (pos && pos.offsetNode) {
          textNode = pos.offsetNode;
          textOffset = pos.offset || 0;
        }
      } else if (typeof document.caretRangeFromPoint === 'function') {
        const range = document.caretRangeFromPoint(clientX, clientY);
        if (range && range.startContainer) {
          textNode = range.startContainer;
          textOffset = range.startOffset || 0;
        }
      }
    } catch (_) {
      return null;
    }
    if (!textNode || textNode.nodeType !== Node.TEXT_NODE) return null;

    for (let i = 0; i < blocks.length; i++) {
      const blk = blocks[i];
      if (!blk.contains(textNode)) continue;
      const len = (textNode.nodeValue || '').length;
      if (len === 0) return null;
      const clampedOff = Math.max(0, Math.min(textOffset, len - 1));
      try {
        const r = document.createRange();
        r.setStart(textNode, clampedOff);
        r.setEnd(textNode, Math.min(len, clampedOff + 1));
        const cRect = r.getBoundingClientRect();
        if (cRect.width > 0 || cRect.height > 0) {
          const cx = cRect.left + cRect.width / 2;
          const cy = cRect.top + cRect.height / 2;
          if (Math.hypot(cx - clientX, cy - clientY) > 90) {
            return null;
          }
        }
      } catch (_) {}
      const charOffset = getTextCharOffsetInBlock(blk, textNode, clampedOff);
      if (charOffset !== null) {
        return { blockIndex: i, charOffset };
      }
      return null;
    }
    return null;
  }

  function resolveCharPointInStage(blockIndex, charOffset, blocks, stageRect) {
    const block = blocks && blocks[blockIndex];
    if (!block) return null;
    const pos = locateTextPositionInBlock(block, charOffset);
    if (!pos) return null;
    try {
      const r = document.createRange();
      const start = Math.max(0, Math.min(pos.offset, pos.len - 1));
      const end = Math.min(pos.len, start + 1);
      r.setStart(pos.node, start);
      r.setEnd(pos.node, end);
      const rect = r.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) return null;
      return [rect.left + rect.width / 2 - stageRect.left, rect.top + rect.height / 2 - stageRect.top];
    } catch (_) {
      return null;
    }
  }

  function resolveSpanRectsInStage(startAnchor, endAnchor, blocks, stageRect) {
    if (!startAnchor || !endAnchor || !blocks || blocks.length === 0) return null;
    let a = startAnchor;
    let b = endAnchor;
    if (
      a.blockIndex > b.blockIndex ||
      (a.blockIndex === b.blockIndex && (a.charOffset || 0) > (b.charOffset || 0))
    ) {
      a = endAnchor;
      b = startAnchor;
    }
    const startBlk = blocks[a.blockIndex];
    const endBlk = blocks[b.blockIndex];
    if (!startBlk || !endBlk) return null;
    const startPos = locateTextPositionInBlock(startBlk, a.charOffset || 0);
    const endPos = locateTextPositionInBlock(endBlk, b.charOffset || 0);
    if (!startPos || !endPos) return null;
    try {
      const range = document.createRange();
      range.setStart(startPos.node, Math.max(0, Math.min(startPos.offset, startPos.len)));
      range.setEnd(endPos.node, Math.min(endPos.len, endPos.offset + 1));
      const rects = Array.from(range.getClientRects())
        .filter((r) => r.width >= 1 && r.height >= 1)
        .map((r) => ({
          left: r.left - stageRect.left,
          top: r.top - stageRect.top,
          width: r.width,
          height: r.height
        }));
      return rects.length > 0 ? rects : null;
    } catch (_) {
      return null;
    }
  }

  function captureStrokeAnchor(pixelPoints, writingMode, tool, stageEl, svgEl) {
    const blocks = getReaderContentBlocks();
    if (!stageEl || blocks.length === 0 || !pixelPoints || pixelPoints.length < 2) return null;

    const stageRect = stageEl.getBoundingClientRect();
    let sumX = 0;
    let sumY = 0;
    for (const [x, y] of pixelPoints) {
      sumX += x;
      sumY += y;
    }
    const cx = sumX / pixelPoints.length;
    const cy = sumY / pixelPoints.length;

    const blockRects = blocks.map((blk) => {
      const r = blk.getBoundingClientRect();
      return {
        left: r.left - stageRect.left,
        top: r.top - stageRect.top,
        width: r.width,
        height: r.height
      };
    });

    // Pierce #handwriting-svg synchronously for <0.2ms to sample exact underlying text characters
    let centerCaret = null;
    let startCaret = null;
    let endCaret = null;
    const prevPe = svgEl ? svgEl.style.pointerEvents : '';
    try {
      if (svgEl) svgEl.style.pointerEvents = 'none';
      const firstPt = pixelPoints[0];
      const lastPt = pixelPoints[pixelPoints.length - 1];
      centerCaret = caretPointToBlockChar(stageRect.left + cx, stageRect.top + cy, blocks);
      startCaret = caretPointToBlockChar(stageRect.left + firstPt[0], stageRect.top + firstPt[1], blocks);
      endCaret = caretPointToBlockChar(stageRect.left + lastPt[0], stageRect.top + lastPt[1], blocks);
    } finally {
      if (svgEl) svgEl.style.pointerEvents = prevPe;
    }

    // Choose anchor block: prefer caret block, otherwise nearest block by distance to centroid
    let blockIndex = centerCaret
      ? centerCaret.blockIndex
      : startCaret
      ? startCaret.blockIndex
      : -1;

    if (blockIndex < 0 || !blockRects[blockIndex]) {
      let bestIdx = 0;
      let bestDistSq = Infinity;
      for (let i = 0; i < blockRects.length; i++) {
        const r = blockRects[i];
        const nearX = clampNum(cx, r.left, r.left + r.width);
        const nearY = clampNum(cy, r.top, r.top + r.height);
        const dSq = (cx - nearX) * (cx - nearX) + (cy - nearY) * (cy - nearY);
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          bestIdx = i;
        }
      }
      blockIndex = bestIdx;
    }

    const bRect = blockRects[blockIndex];
    const uvCenter = toLogicalUV(cx, cy, bRect, writingMode);
    const charOffset =
      centerCaret && centerCaret.blockIndex === blockIndex
        ? centerCaret.charOffset
        : startCaret && startCaret.blockIndex === blockIndex
        ? startCaret.charOffset
        : null;

    const charBasePt =
      charOffset !== null
        ? resolveCharPointInStage(blockIndex, charOffset, blocks, stageRect)
        : null;
    const basePt = charBasePt || [cx, cy];

    const localOffsets = pixelPoints.map(([x, y]) => [
      Number((x - basePt[0]).toFixed(1)),
      Number((y - basePt[1]).toFixed(1))
    ]);

    const isLinear = isLinearTextStroke(pixelPoints, writingMode, tool);
    const uvPoints = isLinear
      ? pixelPoints.map(([x, y]) => {
          const uv = toLogicalUV(x, y, bRect, writingMode);
          return [Number(uv.u.toFixed(4)), Number(uv.v.toFixed(4))];
        })
      : null;

    const anchor = {
      blockIndex,
      u: Number(uvCenter.u.toFixed(4)),
      v: Number(uvCenter.v.toFixed(4)),
      isLinear,
      localOffsets
    };
    if (charOffset !== null) {
      anchor.charOffset = charOffset;
    }
    if (isLinear && uvPoints) {
      anchor.uvPoints = uvPoints;
    }
    if (
      isLinear &&
      startCaret &&
      endCaret &&
      (startCaret.blockIndex !== endCaret.blockIndex ||
        Math.abs(startCaret.charOffset - endCaret.charOffset) >= 1)
    ) {
      anchor.startAnchor = startCaret;
      anchor.endAnchor = endCaret;
    }
    return anchor;
  }

  function projectStrokePolylines(stroke, stageEl, stageWidth, stageHeight, blocksCache, stageRectCache) {
    const w = Math.max(1, stageWidth);
    const h = Math.max(1, stageHeight);
    const rawPts = Array.isArray(stroke?.points) ? stroke.points : [];
    if (rawPts.length < 2) return [];

    const currentMode = getCurrentStrokeWritingMode();
    const nativeMode = stroke.writingMode === 'vertical' ? 'vertical' : 'horizontal';
    const sameMode = nativeMode === currentMode;
    const isComic = isComicBookActive();

    if (isComic || !stroke.anchor || typeof stroke.anchor.blockIndex !== 'number') {
      if (sameMode) {
        return [rawPts.map(([nx, ny]) => [nx * w, ny * h])];
      }
      if (nativeMode === 'horizontal' && currentMode === 'vertical') {
        return [rawPts.map(([nx, ny]) => [(1 - clamp01(ny)) * w, clamp01(nx) * h])];
      }
      return [rawPts.map(([nx, ny]) => [clamp01(ny) * w, (1 - clamp01(nx)) * h])];
    }

    const blocks = blocksCache || getReaderContentBlocks();
    const stageRect = stageRectCache || stageEl.getBoundingClientRect();
    const anchor = stroke.anchor;
    const targetBlock = blocks[anchor.blockIndex] || null;
    const blockRect = targetBlock
      ? (() => {
          const r = targetBlock.getBoundingClientRect();
          return {
            left: r.left - stageRect.left,
            top: r.top - stageRect.top,
            width: r.width,
            height: r.height
          };
        })()
      : null;

    if (sameMode) {
      const ss = stroke.stageSize;
      const sameSize =
        ss && Math.abs((ss.w || 0) - w) <= 2 && Math.abs((ss.h || 0) - h) <= 2;
      if (sameSize || !blockRect) {
        return [rawPts.map(([nx, ny]) => [nx * w, ny * h])];
      }
      if (
        anchor.isLinear &&
        anchor.startAnchor &&
        anchor.endAnchor
      ) {
        const rects = resolveSpanRectsInStage(anchor.startAnchor, anchor.endAnchor, blocks, stageRect);
        if (rects && rects.length > 0) {
          const isHighlight = stroke.tool === 'highlighter';
          const lines = rects.map((r) => {
            if (currentMode === 'vertical') {
              const x = isHighlight ? r.left + r.width / 2 : r.left + 2;
              return [[x, r.top], [x, r.top + r.height]];
            }
            const y = isHighlight ? r.top + r.height / 2 : r.top + r.height - 2;
            return [[r.left, y], [r.left + r.width, y]];
          });
          if (lines.length > 0) return lines;
        }
      }
      if (Array.isArray(anchor.localOffsets) && anchor.localOffsets.length === rawPts.length) {
        const charPt =
          typeof anchor.charOffset === 'number'
            ? resolveCharPointInStage(anchor.blockIndex, anchor.charOffset, blocks, stageRect)
            : null;
        const basePt = charPt || fromLogicalUV(anchor.u ?? 0.5, anchor.v ?? 0.5, blockRect, currentMode);
        return [
          anchor.localOffsets.map(([dx, dy]) => [
            clampNum(basePt[0] + dx, 0, w),
            clampNum(basePt[1] + dy, 0, h)
          ])
        ];
      }
      return [rawPts.map(([nx, ny]) => [nx * w, ny * h])];
    }

    // Opposite writingMode: project cleanly onto the exact anchored text/paragraph without mutating stored data
    if (anchor.isLinear && anchor.startAnchor && anchor.endAnchor) {
      const rects = resolveSpanRectsInStage(anchor.startAnchor, anchor.endAnchor, blocks, stageRect);
      if (rects && rects.length > 0) {
        const isHighlight = stroke.tool === 'highlighter';
        const lines = rects.map((r) => {
          if (currentMode === 'vertical') {
            const x = isHighlight ? r.left + r.width / 2 : r.left + 2;
            return [[x, r.top], [x, r.top + r.height]];
          }
          const y = isHighlight ? r.top + r.height / 2 : r.top + r.height - 2;
          return [[r.left, y], [r.left + r.width, y]];
        });
        if (lines.length > 0) return lines;
      }
    }

    if (anchor.isLinear && blockRect && Array.isArray(anchor.uvPoints) && anchor.uvPoints.length >= 2) {
      return [
        anchor.uvPoints.map(([u, v]) => {
          const [x, y] = fromLogicalUV(u, v, blockRect, currentMode);
          return [clampNum(x, 0, w), clampNum(y, 0, h)];
        })
      ];
    }

    if (blockRect && Array.isArray(anchor.localOffsets) && anchor.localOffsets.length >= 2) {
      const charPt =
        typeof anchor.charOffset === 'number'
          ? resolveCharPointInStage(anchor.blockIndex, anchor.charOffset, blocks, stageRect)
          : null;
      const basePt = charPt || fromLogicalUV(anchor.u ?? 0.5, anchor.v ?? 0.5, blockRect, currentMode);
      return [
        anchor.localOffsets.map(([dx, dy]) => [
          clampNum(basePt[0] + dx, 0, w),
          clampNum(basePt[1] + dy, 0, h)
        ])
      ];
    }

    if (nativeMode === 'horizontal' && currentMode === 'vertical') {
      return [rawPts.map(([nx, ny]) => [(1 - clamp01(ny)) * w, clamp01(nx) * h])];
    }
    return [rawPts.map(([nx, ny]) => [clamp01(ny) * w, (1 - clamp01(nx)) * h])];
  }

  function distancePointToSegmentSq(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq <= 0.0001) {
      const ddx = px - x1;
      const ddy = py - y1;
      return ddx * ddx + ddy * ddy;
    }
    const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
    const projX = x1 + t * dx;
    const projY = y1 + t * dy;
    const ddx = px - projX;
    const ddy = py - projY;
    return ddx * ddx + ddy * ddy;
  }

  let handwritingSyncRaf = null;
  function scheduleHandwritingSvgSync() {
    if (state.isDrawingStroke) return;
    if (handwritingSyncRaf) cancelAnimationFrame(handwritingSyncRaf);
    handwritingSyncRaf = requestAnimationFrame(() => {
      handwritingSyncRaf = null;
      if (state.isDrawingStroke) return;
      renderChapterHandwritingSVG();
    });
  }

  let handwritingStageResizeObserver = null;
  let lastObservedStageKey = '';
  function initHandwritingStageObserver() {
    if (handwritingStageResizeObserver || typeof ResizeObserver !== 'function') return;
    const stageEl = document.getElementById('chapter-stage');
    if (!stageEl) return;
    handwritingStageResizeObserver = new ResizeObserver((entries) => {
      if (state.isDrawingStroke) return;
      const readerView = document.getElementById('reader-view');
      if (!readerView || !readerView.classList.contains('active')) return;
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const w = Math.round(entry.contentRect.width);
      const h = Math.round(entry.contentRect.height);
      const key = `${w}x${h}:${getCurrentStrokeWritingMode()}`;
      if (key === lastObservedStageKey || (w <= 0 && h <= 0)) return;
      lastObservedStageKey = key;
      scheduleHandwritingSvgSync();
    });
    handwritingStageResizeObserver.observe(stageEl);
  }

  // Handwriting SVG Vector Layer (Anchored + Cross-WritingMode Projection)
  function renderChapterHandwritingSVG() {
    const svgEl = document.getElementById('handwriting-svg');
    const stageEl = document.getElementById('chapter-stage');
    if (!svgEl || !stageEl || !state.currentBook || !state.currentChapter) return;

    const bookAnnot = getBookAnnotations(state.currentBook.id);
    const chIdx = state.currentChapter.index;
    const strokes = bookAnnot.strokes[chIdx] || [];

    if (strokes.length === 0) {
      if (svgEl.firstChild) svgEl.innerHTML = '';
      lastObservedStageKey = '';
      return;
    }

    svgEl.innerHTML = '';
    const rect = stageEl.getBoundingClientRect();
    const stageWidth = Math.max(
      1,
      Math.round(rect.width) || stageEl.scrollWidth || stageEl.clientWidth || 720
    );
    const stageHeight = Math.max(
      1,
      Math.round(rect.height) || stageEl.scrollHeight || stageEl.clientHeight || 900
    );
    svgEl.setAttribute('viewBox', `0 0 ${stageWidth} ${stageHeight}`);
    lastObservedStageKey = `${stageWidth}x${stageHeight}:${getCurrentStrokeWritingMode()}`;

    const blocks = getReaderContentBlocks();
    strokes.forEach((st) => {
      const polylines = projectStrokePolylines(st, stageEl, stageWidth, stageHeight, blocks, rect);
      if (!polylines || polylines.length === 0) return;

      const dParts = [];
      for (const poly of polylines) {
        if (!poly || poly.length < 2) continue;
        const seg = poly
          .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt[0].toFixed(1)} ${pt[1].toFixed(1)}`)
          .join(' ');
        dParts.push(seg);
      }
      if (dParts.length === 0) return;

      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', dParts.join(' '));
      path.dataset.strokeId = st.id;
      const hex = STROKE_COLORS[st.color] || STROKE_COLORS.yellow;
      if (st.tool === 'highlighter') {
        path.setAttribute('stroke', hex);
        path.setAttribute('stroke-width', '20');
        path.setAttribute('stroke-opacity', '0.38');
      } else {
        path.setAttribute('stroke', hex);
        path.setAttribute('stroke-width', '3.2');
        path.setAttribute('stroke-opacity', '0.92');
      }
      svgEl.appendChild(path);
    });
  }

  // ==========================================================================
  // 9. TOC, Bookmarks & Notes Drawer
  // ==========================================================================
  function openDrawer(tab = 'toc') {
    state.activeDrawerTab = tab;
    document.getElementById('drawer-backdrop').classList.add('open');
    document.getElementById('toc-drawer').classList.add('open');
    switchDrawerTab(tab);
  }

  function closeDrawer() {
    document.getElementById('drawer-backdrop').classList.remove('open');
    document.getElementById('toc-drawer').classList.remove('open');
  }

  function switchDrawerTab(tab) {
    state.activeDrawerTab = tab;
    const tocBtn = document.getElementById('tab-toc-btn');
    const bmBtn = document.getElementById('tab-bookmarks-btn');
    const notesBtn = document.getElementById('tab-notes-btn');
    const tocList = document.getElementById('drawer-toc-list');
    const bmList = document.getElementById('drawer-bookmarks-list');
    const notesList = document.getElementById('drawer-notes-list');
    const searchBox = document.getElementById('toc-search-box');

    tocBtn.classList.toggle('active', tab === 'toc');
    bmBtn.classList.toggle('active', tab === 'bookmarks');
    if (notesBtn) notesBtn.classList.toggle('active', tab === 'notes');

    tocList.style.display = tab === 'toc' ? 'block' : 'none';
    bmList.style.display = tab === 'bookmarks' ? 'block' : 'none';
    if (notesList) notesList.style.display = tab === 'notes' ? 'block' : 'none';
    searchBox.style.display = tab === 'toc' ? 'block' : 'none';

    if (tab === 'toc') {
      renderDrawerToc();
    } else if (tab === 'bookmarks') {
      renderDrawerBookmarks();
    } else if (tab === 'notes') {
      renderDrawerNotes();
    }
  }

  function renderDrawerNotes() {
    const listEl = document.getElementById('drawer-notes-list');
    if (!listEl || !state.currentBook) return;
    const bookId = state.currentBook.id;
    const bookAnnot = getBookAnnotations(bookId);
    const hlList = bookAnnot.highlights || [];
    const strokeChapters = Object.entries(bookAnnot.strokes || {}).filter(
      ([_, arr]) => Array.isArray(arr) && arr.length > 0
    );

    listEl.innerHTML = '';

    if (hlList.length === 0 && strokeChapters.length === 0) {
      listEl.innerHTML = `
        <div style="text-align: center; padding: 2.5rem 1rem; color: var(--text-muted); font-size: 0.85rem; line-height: 1.6;">
          尚無螢光筆畫線或手寫筆記。<br/>
          💡 <b>使用方式：</b><br/>
          1. 直接在書頁<b>選取任何文字</b>即可標記四色螢光筆或撰寫想法筆記。<br/>
          2. 點擊上方「<b>🖍️ 畫線/手寫</b>」工具列，即可開啟手寫鋼筆、塗抹螢光筆與橡皮擦！
        </div>
      `;
      return;
    }

    const activeConvertMode = state.settings.convertMode || 's2twp';
    const bookIsServerConverted = state.currentBook._serverConvertMode === activeConvertMode;

    // Render Handwriting Stroke Chapters summary if any
    strokeChapters.forEach(([chIdxStr, arr]) => {
      const chIdx = parseInt(chIdxStr, 10);
      const chObj = state.currentBook.chapters?.[chIdx];
      const chTitle = chObj
        ? bookIsServerConverted
          ? chObj.title
          : convertStr(chObj.originalTitle || chObj.title)
        : `第 ${chIdx + 1} 章`;

      const card = document.createElement('div');
      card.className = 'bookmark-card';
      card.innerHTML = `
        <div class="bookmark-card-top">
          <span>✍️ 手寫批註 · ${escapeHtml(chTitle)} (${arr.length} 筆畫)</span>
          <button type="button" class="clear-ch-strokes-btn" title="擦除此章所有手寫筆跡" style="color: var(--text-muted); padding: 0 0.25rem;">🧹</button>
        </div>
        <div class="bookmark-excerpt" style="font-size: 0.8rem; color: var(--text-secondary);">點擊跳轉至此章節檢視手寫筆記</div>
      `;
      card.addEventListener('click', (e) => {
        if (e.target.closest('.clear-ch-strokes-btn')) {
          delete bookAnnot.strokes[chIdx];
          if (state.currentChapter && state.currentChapter.index === chIdx) {
            renderChapterHandwritingSVG();
          }
          pushCloudSync();
          renderDrawerNotes();
          showToast('🧹 已清除該章節手寫筆跡');
          return;
        }
        closeDrawer();
        loadAndRenderChapter(chIdx, 0);
      });
      listEl.appendChild(card);
    });

    // Render Text Highlights & Notes
    hlList.forEach((hl) => {
      const colorBadge =
        hl.color === 'green'
          ? '🟢'
          : hl.color === 'blue'
          ? '🔵'
          : hl.color === 'pink'
          ? '🌸'
          : '🟡';
      const card = document.createElement('div');
      card.className = 'bookmark-card';
      card.innerHTML = `
        <div class="bookmark-card-top">
          <span>${colorBadge} ${escapeHtml(convertStr(hl.chapterTitle || `第 ${(hl.chapterIndex || 0) + 1} 章`))}</span>
          <button type="button" class="delete-hl-btn" title="擦除此螢光筆筆記" style="color: var(--text-muted); padding: 0 0.25rem;">✕</button>
        </div>
        <div class="bookmark-excerpt">「${escapeHtml(convertStr(hl.text || ''))}」</div>
        ${
          hl.note
            ? `<div style="margin: 0.35rem 0; padding: 0.4rem 0.6rem; background: var(--bg-subtle); border-radius: 6px; font-size: 0.8rem; color: var(--text-primary);">📝 ${escapeHtml(
                convertStr(hl.note)
              )}</div>`
            : ''
        }
        <div class="bookmark-time">${formatRelativeTime(hl.createdAt)}</div>
      `;

      card.addEventListener('click', (e) => {
        if (e.target.closest('.delete-hl-btn')) {
          removeHighlightById(hl.id);
          return;
        }
        closeDrawer();
        const targetChIdx = hl.chapterIndex || 0;
        if (state.currentChapter && state.currentChapter.index === targetChIdx) {
          const targetMark = document.querySelector(
            `#chapter-body mark.reader-highlight[data-hl-id="${CSS.escape(hl.id)}"]`
          );
          if (targetMark) {
            scrollElementIntoReaderView(targetMark, isEinkActive() ? 'instant' : 'smooth');
            updateScrollRibbon();
            return;
          }
        }
        loadAndRenderChapter(targetChIdx, hl.scrollPercent || 0, { highlightId: hl.id });
      });

      listEl.appendChild(card);
    });
  }

  const TOC_ROW_HEIGHT = 42;
  const TOC_OVERSCAN = 8;
  const tocVirtualState = {
    filtered: [],
    isComic: false,
    dirty: true,
    activeIndex: -1,
    activeTocEl: null,
    spacerEl: null,
    windowEl: null,
    lastStart: -1,
    lastEnd: -1,
    lastKey: '',
    scrollRaf: null,
    bound: false
  };

  function isTocDrawerVisible() {
    const drawer = document.getElementById('toc-drawer');
    return Boolean(drawer && drawer.classList.contains('open') && state.activeDrawerTab === 'toc');
  }

  function markDrawerTocDirty() {
    tocVirtualState.dirty = true;
    tocVirtualState.lastKey = '';
  }

  function bindTocVirtualListeners(listEl) {
    if (tocVirtualState.bound || !listEl) return;
    tocVirtualState.bound = true;

    // Single delegated click listener for all virtualized chapter rows
    listEl.addEventListener('click', (e) => {
      const btn = e.target.closest('.toc-item');
      if (!btn) return;
      const chIdx = parseInt(btn.dataset.chIndex, 10);
      if (isNaN(chIdx)) return;
      closeDrawer();
      loadAndRenderChapter(chIdx, 0);
    });

    listEl.addEventListener(
      'scroll',
      () => {
        if (tocVirtualState.scrollRaf) return;
        tocVirtualState.scrollRaf = requestAnimationFrame(() => {
          tocVirtualState.scrollRaf = null;
          paintTocVirtualWindow(listEl, false);
        });
      },
      { passive: true }
    );
  }

  function paintTocVirtualWindow(listEl, force = false) {
    const items = tocVirtualState.filtered;
    const total = items.length;
    if (!listEl || !tocVirtualState.spacerEl || !tocVirtualState.windowEl) return;

    if (total === 0) {
      tocVirtualState.spacerEl.style.height = '0px';
      tocVirtualState.windowEl.style.transform = 'translateY(0px)';
      tocVirtualState.windowEl.innerHTML = '';
      tocVirtualState.activeTocEl = null;
      tocVirtualState.lastStart = -1;
      tocVirtualState.lastEnd = -1;
      return;
    }

    const scrollTop = listEl.scrollTop || 0;
    const viewH = listEl.clientHeight || 600;
    const start = Math.max(0, Math.floor(scrollTop / TOC_ROW_HEIGHT) - TOC_OVERSCAN);
    const end = Math.min(total, Math.ceil((scrollTop + viewH) / TOC_ROW_HEIGHT) + TOC_OVERSCAN);

    if (!force && start === tocVirtualState.lastStart && end === tocVirtualState.lastEnd) {
      return;
    }
    tocVirtualState.lastStart = start;
    tocVirtualState.lastEnd = end;

    tocVirtualState.spacerEl.style.height = `${total * TOC_ROW_HEIGHT}px`;
    tocVirtualState.windowEl.style.transform = `translateY(${start * TOC_ROW_HEIGHT}px)`;

    const frag = document.createDocumentFragment();
    const isComic = tocVirtualState.isComic;
    const activeIdx = tocVirtualState.activeIndex;
    let newActiveEl = null;

    for (let i = start; i < end; i++) {
      const entry = items[i];
      const btn = document.createElement('button');
      btn.type = 'button';
      const isActive = entry.index === activeIdx;
      btn.className = isActive ? 'toc-item active' : 'toc-item';
      btn.dataset.chIndex = entry.index;
      const countText = isComic ? `${entry.count} 頁` : `${entry.count} 字`;
      btn.innerHTML = `<span class="toc-item-title">${escapeHtml(entry.displayTitle)}</span><span class="toc-item-words">${countText}</span>`;
      if (isActive) newActiveEl = btn;
      frag.appendChild(btn);
    }

    tocVirtualState.windowEl.innerHTML = '';
    tocVirtualState.windowEl.appendChild(frag);
    tocVirtualState.activeTocEl = newActiveEl;
  }

  function renderDrawerToc(force = false) {
    const listEl = document.getElementById('drawer-toc-list');
    if (!listEl) return;
    bindTocVirtualListeners(listEl);

    if (!state.currentBook || !state.currentBook.chapters) {
      tocVirtualState.filtered = [];
      tocVirtualState.dirty = false;
      tocVirtualState.lastKey = '';
      tocVirtualState.activeTocEl = null;
      listEl.innerHTML = '';
      tocVirtualState.spacerEl = null;
      tocVirtualState.windowEl = null;
      return;
    }

    if (!force && !isTocDrawerVisible()) {
      tocVirtualState.dirty = true;
      return;
    }

    const activeConvertMode = state.settings.convertMode || 's2twp';
    const q = (state.tocSearchQuery || '').trim();
    const renderKey = `${state.currentBook.id}:${activeConvertMode}:${q}:${state.currentBook.chapters.length}`;
    const needRebuild = force || tocVirtualState.dirty || renderKey !== tocVirtualState.lastKey;

    if (!tocVirtualState.spacerEl || !tocVirtualState.windowEl || !listEl.contains(tocVirtualState.spacerEl)) {
      listEl.innerHTML = '';
      const spacer = document.createElement('div');
      spacer.className = 'toc-virtual-spacer';
      const win = document.createElement('div');
      win.className = 'toc-virtual-window';
      spacer.appendChild(win);
      listEl.appendChild(spacer);
      tocVirtualState.spacerEl = spacer;
      tocVirtualState.windowEl = win;
    }

    if (needRebuild) {
      const matchToc = q ? compileBooleanQueryClient(q) : null;
      const isServerConverted = state.currentBook._serverConvertMode === activeConvertMode;
      const filtered = [];
      const chapters = state.currentBook.chapters;
      const isComic = isComicBookActive();

      for (let i = 0; i < chapters.length; i++) {
        const ch = chapters[i];
        const displayTitle = isServerConverted
          ? ch.title
          : convertStr(ch.originalTitle || ch.title);
        if (matchToc && !matchToc(`${displayTitle} ${ch.originalTitle || ''}`.toLowerCase())) {
          continue;
        }
        filtered.push({
          index: ch.index,
          displayTitle,
          count: isComic ? ch.pageCount || ch.wordCount || 0 : ch.wordCount || 0
        });
      }

      tocVirtualState.filtered = filtered;
      tocVirtualState.isComic = isComic;
      tocVirtualState.dirty = false;
      tocVirtualState.lastKey = renderKey;
      tocVirtualState.activeIndex = state.currentChapter ? state.currentChapter.index : -1;

      if (!q && tocVirtualState.activeIndex >= 0) {
        const activePos = filtered.findIndex((x) => x.index === tocVirtualState.activeIndex);
        if (activePos >= 0) {
          const viewH = listEl.clientHeight || 600;
          listEl.scrollTop = Math.max(0, activePos * TOC_ROW_HEIGHT - Math.floor(viewH / 2) + TOC_ROW_HEIGHT / 2);
        } else {
          listEl.scrollTop = 0;
        }
      } else {
        listEl.scrollTop = 0;
      }
      paintTocVirtualWindow(listEl, true);
    } else {
      highlightActiveTocItem();
      paintTocVirtualWindow(listEl, false);
    }
  }

  function highlightActiveTocItem() {
    if (!state.currentChapter) return;
    const nextIdx = state.currentChapter.index;
    tocVirtualState.activeIndex = nextIdx;
    if (tocVirtualState.activeTocEl) {
      tocVirtualState.activeTocEl.classList.remove('active');
      tocVirtualState.activeTocEl = null;
    }
    if (tocVirtualState.windowEl && isTocDrawerVisible()) {
      const target = tocVirtualState.windowEl.querySelector(`.toc-item[data-ch-index="${nextIdx}"]`);
      if (target) {
        target.classList.add('active');
        tocVirtualState.activeTocEl = target;
      }
    }
  }

  function addBookmarkAtCurrentPosition() {
    if (!state.currentBook || !state.currentChapter) return;
    const bookId = state.currentBook.id;
    const scrollPercent = calculateCurrentScrollPercent();

    // Grab a short text snippet (or comic page number) near current viewport
    let excerpt = state.currentChapter.content
      ? state.currentChapter.content.slice(0, 90).replace(/\s+/g, ' ')
      : state.currentChapter.title;

    if (isComicBookActive() && state.currentComicPages.length > 0) {
      const totalP = state.currentComicPages.length;
      if (isComicPagedMode()) {
        const curP = state.currentComicPages[state.comicCurrentPage];
        excerpt = `第 ${state.comicCurrentPage + 1} / ${totalP} 頁${curP?.alt ? ` · ${curP.alt}` : ''}`;
      } else if (state.comicPageObserverActive && state.comicVisiblePageIndex > 0) {
        excerpt = `第 ${Math.min(totalP, state.comicVisiblePageIndex)} / ${totalP} 頁`;
      } else {
        const pageWraps = document.querySelectorAll('#chapter-body .comic-page-wrapper');
        for (const wrap of pageWraps) {
          const rect = wrap.getBoundingClientRect();
          if (rect.bottom >= 80 && rect.top <= window.innerHeight * 0.6) {
            const pNum = (parseInt(wrap.dataset.pageIndex, 10) || 0) + 1;
            excerpt = `第 ${pNum} / ${totalP} 頁`;
            break;
          }
        }
      }
    } else {
      const paragraphs = document.querySelectorAll('#chapter-body p');
      for (const p of paragraphs) {
        const rect = p.getBoundingClientRect();
        if (isVerticalMode()) {
          if (rect.right >= window.innerWidth * 0.35 && rect.left <= window.innerWidth * 0.92) {
            excerpt = p.textContent.trim().slice(0, 90);
            break;
          }
        } else {
          if (rect.top >= 40 && rect.top <= window.innerHeight * 0.6) {
            excerpt = p.textContent.trim().slice(0, 90);
            break;
          }
        }
      }
    }

    if (!state.bookmarks[bookId]) {
      state.bookmarks[bookId] = [];
    }

    const newBm = {
      id: `bm_${Date.now()}`,
      chapterIndex: state.currentChapter.index,
      chapterTitle: state.currentChapter.originalTitle || state.currentChapter.title,
      scrollPercent,
      excerpt,
      createdAt: new Date().toISOString()
    };

    state.bookmarks[bookId].unshift(newBm);
    pushCloudSync();
    renderDrawerBookmarks();
    showToast(`🔖 已加入書籤：${convertStr(newBm.chapterTitle)} (${scrollPercent}%)`);
  }

  function renderDrawerBookmarks() {
    const listEl = document.getElementById('drawer-bookmarks-list');
    if (!state.currentBook) return;
    const bookId = state.currentBook.id;
    const bmList = state.bookmarks[bookId] || [];

    listEl.innerHTML = '';
    if (bmList.length === 0) {
      listEl.innerHTML = `
        <div style="text-align: center; padding: 2.5rem 1rem; color: var(--text-muted); font-size: 0.85rem;">
          尚無書籤紀錄。<br/>閱讀時點擊上方「🔖 書籤」即可記錄目前段落位置並自動雲端同步。
        </div>
      `;
      return;
    }

    bmList.forEach((bm) => {
      const card = document.createElement('div');
      card.className = 'bookmark-card';
      card.innerHTML = `
        <div class="bookmark-card-top">
          <span>${escapeHtml(convertStr(bm.chapterTitle))} · ${bm.scrollPercent || 0}%</span>
          <button type="button" class="delete-bm-btn" title="刪除書籤" style="color: var(--text-muted); padding: 0 0.25rem;">✕</button>
        </div>
        <div class="bookmark-excerpt">「${escapeHtml(convertStr(bm.excerpt || ''))}」</div>
        <div class="bookmark-time">${formatRelativeTime(bm.createdAt)}</div>
      `;

      card.addEventListener('click', (e) => {
        if (e.target.closest('.delete-bm-btn')) {
          state.bookmarks[bookId] = state.bookmarks[bookId].filter((item) => item.id !== bm.id);
          pushCloudSync();
          renderDrawerBookmarks();
          showToast('已刪除書籤');
          return;
        }
        closeDrawer();
        loadAndRenderChapter(bm.chapterIndex, bm.scrollPercent || 0);
      });

      listEl.appendChild(card);
    });
  }

  // ==========================================================================
  // 10. Reader Typography, Theme & Conversion Settings
  // ==========================================================================
  const THEME_LABELS = {
    sepia: '暖調宣紙',
    day: '晨光純白',
    sage: '松石護眼',
    night: '靜夜深墨',
    eink: '墨水高對比'
  };

  const CONVERT_LABELS = {
    s2twp: '簡→繁 (台灣)',
    s2t: '簡→繁 (標準)',
    none: '顯示原文'
  };

  function updateEinkAndTurnerUI() {
    const s = state.settings;
    const active = isEinkActive();
    const mode = s.einkMode || 'auto';
    const turnerMode = s.pageTurnerMode || 'page';

    document.documentElement.classList.toggle('eink-mode', active);
    document.body.classList.toggle('eink-mode', active);

    const globalBtn = document.getElementById('global-eink-btn');
    const globalLabel = document.getElementById('global-eink-label');
    if (globalBtn) globalBtn.classList.toggle('btn-pill-active', active);
    if (globalLabel) {
      globalLabel.textContent =
        mode === 'on'
          ? '⚡ 墨水屏：開啟'
          : mode === 'off'
          ? '⚡ 墨水屏：關閉'
          : active
          ? '⚡ 墨水屏：自動(ON)'
          : '⚡ 墨水屏：自動';
    }

    const readerBtn = document.getElementById('reader-eink-btn');
    const readerLabel = document.getElementById('reader-eink-text');
    if (readerBtn) readerBtn.classList.toggle('btn-pill-active', active);
    if (readerLabel) {
      readerLabel.textContent = active ? '⚡ 墨水屏 ON' : '⚡ 墨水屏';
    }

    const einkStatusLabel = document.getElementById('eink-mode-status-label');
    if (einkStatusLabel) {
      einkStatusLabel.textContent =
        mode === 'on'
          ? '已強制開啟（無殘影）'
          : mode === 'off'
          ? '已停用'
          : isEinkBrowserUA()
          ? '已自動偵測 EinkBro / BOOX'
          : '自動偵測 (一般瀏覽器)';
    }

    document.querySelectorAll('[data-eink-opt]').forEach((b) => {
      b.classList.toggle('active', b.dataset.einkOpt === mode);
    });

    const stylusCb = document.getElementById('eink-stylus-only-checkbox');
    if (stylusCb) {
      stylusCb.checked = Boolean(s.einkStylusOnly);
    }
    const svgEl = document.getElementById('handwriting-svg');
    if (svgEl) {
      svgEl.classList.toggle(
        'stylus-only-mode',
        Boolean(s.einkStylusOnly) && (state.annotTool === 'pen' || state.annotTool === 'highlighter')
      );
    }

    document.querySelectorAll('[data-turner-opt]').forEach((b) => {
      b.classList.toggle('active', b.dataset.turnerOpt === turnerMode);
    });

    const gripMode = s.microGripMode || 'standard';
    document.querySelectorAll('[data-micro-grip-opt]').forEach((b) => {
      b.classList.toggle('active', b.dataset.microGripOpt === gripMode);
    });
    const gripLabel = document.getElementById('micro-grip-label');
    if (gripLabel) {
      gripLabel.textContent =
        gripMode === 'right_hand'
          ? '右手直握'
          : gripMode === 'left_hand'
          ? '左手直握'
          : '標準橫握';
    }
    updateGamepadStatusUI();

    const turnerLabel = document.getElementById('turner-mode-label');
    if (turnerLabel) {
      turnerLabel.textContent =
        turnerMode === 'swapped'
          ? '反轉對調（左手握持）'
          : turnerMode === 'chapter'
          ? '左右鍵直接換章'
          : '標準頁內翻頁';
    }

    const nextBtn = document.getElementById('learn-turner-next-btn');
    const prevBtn = document.getElementById('learn-turner-prev-btn');
    const refreshLearnBtn = document.getElementById('learn-turner-refresh-btn');
    if (nextBtn) {
      const listening = state.learningTurnerTarget === 'next';
      nextBtn.classList.toggle('listening', listening);
      nextBtn.textContent = listening
        ? '請按翻頁器「下一頁」... (Esc取消)'
        : `🎯 下一頁：${getTurnerBindingLabel(s.pageTurnerNextKey)}`;
    }
    if (prevBtn) {
      const listening = state.learningTurnerTarget === 'prev';
      prevBtn.classList.toggle('listening', listening);
      prevBtn.textContent = listening
        ? '請按翻頁器「上一頁」... (Esc取消)'
        : `🎯 上一頁：${getTurnerBindingLabel(s.pageTurnerPrevKey)}`;
    }
    if (refreshLearnBtn) {
      const listening = state.learningTurnerTarget === 'refresh';
      refreshLearnBtn.classList.toggle('listening', listening);
      refreshLearnBtn.textContent = listening
        ? '請按 8BitDo「刷殘影」按鍵... (Esc取消)'
        : s.pageTurnerRefreshKey
        ? `✨ 刷殘影：${getTurnerBindingLabel(s.pageTurnerRefreshKey)}`
        : '✨ 配對刷殘影鍵：預設 ★ / R';
    }

    const statusEl = document.getElementById('turner-keys-status');
    if (statusEl) {
      if (s.pageTurnerNextKey || s.pageTurnerPrevKey || s.pageTurnerRefreshKey) {
        const parts = [];
        if (s.pageTurnerNextKey) parts.push(`下=[${getTurnerBindingLabel(s.pageTurnerNextKey)}]`);
        if (s.pageTurnerPrevKey) parts.push(`上=[${getTurnerBindingLabel(s.pageTurnerPrevKey)}]`);
        if (s.pageTurnerRefreshKey) parts.push(`刷=[${getTurnerBindingLabel(s.pageTurnerRefreshKey)}]`);
        statusEl.textContent = `已綁定：${parts.join(' / ')}`;
      } else {
        statusEl.textContent = '自訂按鍵：尚未綁定（預設 ★ / R 刷殘影）';
      }
    }

    // Bottom Safe Clearance UI (EInkBro non-reader mode protection)
    const bottomSafePref = s.bottomSafePx === undefined ? 'auto' : String(s.bottomSafePx);
    const effectiveBottomPx = getEffectiveBottomSafePx();
    const bottomSafeLabel = document.getElementById('bottom-safe-label');
    if (bottomSafeLabel) {
      bottomSafeLabel.textContent =
        bottomSafePref === 'auto'
          ? `自動 (${effectiveBottomPx}px)`
          : effectiveBottomPx === 0
          ? '關閉 (0px)'
          : `${effectiveBottomPx}px`;
    }
    document.querySelectorAll('[data-bottom-safe-opt]').forEach((b) => {
      b.classList.toggle('active', String(b.dataset.bottomSafeOpt) === bottomSafePref);
    });

    const fsBtn = document.getElementById('reader-fullscreen-btn');
    if (fsBtn) {
      fsBtn.classList.toggle('btn-pill-active', Boolean(state.readerFullscreen));
    }
    const comicFsBtn = document.getElementById('comic-banner-fullscreen-btn');
    if (comicFsBtn) {
      comicFsBtn.classList.toggle('btn-pill-active', Boolean(state.readerFullscreen));
    }
  }

  function setBottomSafePx(rawVal) {
    if (rawVal === 'auto' || rawVal === undefined || rawVal === null) {
      state.settings.bottomSafePx = 'auto';
    } else {
      const n = Number(rawVal);
      state.settings.bottomSafePx = Number.isFinite(n) && n >= 0 ? n : 'auto';
    }
    applyReaderSettingsToDOM();
    pushCloudSync();
    const px = getEffectiveBottomSafePx();
    showToast(
      px > 0
        ? `📐 已設定底部防遮擋留白 ${px}px（避開 EInkBro 底部工具列）`
        : '📐 已關閉額外底部防遮擋留白'
    );
  }

  function syncReaderViewportHeight() {
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    if (vh > 0) {
      document.documentElement.style.setProperty('--reader-vh', `${vh}px`);
    }
    const topbar = document.getElementById('reader-topbar');
    if (topbar && !state.readerFullscreen) {
      const rect = topbar.getBoundingClientRect();
      if (rect.height > 0) {
        document.documentElement.style.setProperty('--reader-topbar-height', `${Math.ceil(rect.height)}px`);
      }
    }
    const annotToolbar = document.getElementById('annotation-toolbar');
    let annotH = 0;
    if (annotToolbar && window.getComputedStyle(annotToolbar).display !== 'none') {
      const aRect = annotToolbar.getBoundingClientRect();
      const cs = window.getComputedStyle(annotToolbar);
      const mt = parseFloat(cs.marginTop) || 0;
      const mb = parseFloat(cs.marginBottom) || 0;
      if (aRect.height > 0) {
        annotH = Math.ceil(aRect.height + mt + mb);
      }
    }
    document.documentElement.style.setProperty('--annot-toolbar-height', `${annotH}px`);
  }

  function updateFullscreenHUDInfo() {
    const infoEl = document.getElementById('fullscreen-hud-info');
    const hudModeBtn = document.getElementById('fullscreen-hud-comic-mode-btn');
    const hudFitBtn = document.getElementById('fullscreen-hud-comic-fit-btn');
    const isComic = isComicBookActive() && state.currentComicPages.length > 0;

    if (hudModeBtn) {
      if (isComic) {
        const mode = state.settings.comicMode || 'scroll';
        hudModeBtn.style.display = 'inline-flex';
        hudModeBtn.textContent =
          mode === 'double' ? '📖📖 雙頁' : mode === 'single' ? '📖 單頁' : '📜 條漫';
      } else {
        hudModeBtn.style.display = 'none';
      }
    }

    if (hudFitBtn) {
      if (isComic) {
        const fit = state.settings.comicFit || 'fit-width';
        hudFitBtn.style.display = 'inline-flex';
        hudFitBtn.textContent =
          fit === 'fit-contain' ? '🖼️ 整頁' : fit === 'original' ? '🔍 原寸' : '📐 適寬';
      } else {
        hudFitBtn.style.display = 'none';
      }
    }

    if (!infoEl) return;
    if (isComic) {
      const total = state.currentComicPages.length;
      const mode = state.settings.comicMode || 'scroll';
      if (mode === 'double' && state.comicCurrentPage + 1 < total) {
        infoEl.textContent = `${state.comicCurrentPage + 1}-${state.comicCurrentPage + 2} / ${total} 頁`;
      } else if (mode === 'scroll') {
        let currentVisiblePage = 1;
        if (state.comicPageObserverActive && state.comicVisiblePageIndex > 0) {
          currentVisiblePage = Math.min(total, state.comicVisiblePageIndex);
        } else {
          const wraps = document.querySelectorAll('#chapter-body .comic-page-wrapper');
          for (const w of wraps) {
            const r = w.getBoundingClientRect();
            if (r.bottom > 40) {
              currentVisiblePage = (parseInt(w.dataset.pageIndex, 10) || 0) + 1;
              break;
            }
          }
        }
        infoEl.textContent = `${currentVisiblePage} / ${total} 頁`;
      } else {
        infoEl.textContent = `${state.comicCurrentPage + 1} / ${total} 頁`;
      }
      return;
    }
    if (state.currentChapter && state.currentBook) {
      const info = getCurrentReaderPaginationInfo();
      infoEl.textContent = `${info.currentChapter}/${info.totalChapters} 章 · ${info.displayPageLabel}/${info.totalPages} 頁`;
      return;
    }
    infoEl.textContent = '全螢幕閱讀';
  }

  async function setReaderFullscreen(enabled, options = {}) {
    const next = Boolean(enabled);
    const isScrollComic =
      isComicBookActive() &&
      state.currentComicPages.length > 0 &&
      (state.settings.comicMode || 'scroll') === 'scroll';
    const scrollAnchor = isScrollComic
      ? findComicFullscreenAnchor(getVisibleComicPageRects())
      : null;

    state.readerFullscreen = next;
    document.body.classList.toggle('reader-fullscreen', next);

    if (next) {
      document.getElementById('reader-settings-popover')?.classList.remove('open');
      closeJumpPagePopover();
      closeDrawer();
      updateFullscreenHUDInfo();
      const rootEl = document.documentElement;
      const reqFs =
        rootEl.requestFullscreen ||
        rootEl.webkitRequestFullscreen ||
        rootEl.mozRequestFullScreen ||
        rootEl.msRequestFullscreen;
      if (reqFs && !document.fullscreenElement && !document.webkitFullscreenElement) {
        try {
          await reqFs.call(rootEl);
          state.nativeFullscreenEntered = true;
        } catch (_) {
          state.nativeFullscreenEntered = false;
        }
      }
    } else {
      state.nativeFullscreenEntered = false;
      const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
      if (fsEl) {
        const exitFs =
          document.exitFullscreen ||
          document.webkitExitFullscreen ||
          document.mozCancelFullScreen ||
          document.msExitFullscreen;
        if (exitFs) {
          try {
            await exitFs.call(document);
          } catch (_) {}
        }
      }
    }

    applyReaderSettingsToDOM();
    updateComicModeUI();
    if (isScrollComic && scrollAnchor) {
      requestAnimationFrame(() => {
        syncReaderViewportHeight();
        const wraps = document.querySelectorAll('#chapter-body .comic-page-wrapper');
        const targetWrap = wraps[scrollAnchor.pageIndex];
        if (targetWrap) {
          const rect = targetWrap.getBoundingClientRect();
          const docTop = (window.scrollY || window.pageYOffset) + rect.top;
          const targetY = computeRestoredAnchorScrollY(docTop, rect.height, scrollAnchor);
          if (targetY !== null) {
            window.scrollTo({ top: targetY, behavior: 'instant' });
          }
        }
        updateFullscreenHUDInfo();
      });
    } else if (isComicScrollTrapActive()) {
      requestAnimationFrame(() => {
        syncReaderViewportHeight();
        parkComicScrollTrap();
        updateFullscreenHUDInfo();
      });
    } else if (!next && isComicPagedMode()) {
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
    if (isComicBookActive() && state.currentComicPages.length > 0) {
      scheduleComicSvgRefresh();
    }
    if (!options.silent) {
      showToast(next ? '⛶ 已進入全螢幕閱讀（按右上角按鈕或 Esc 退出）' : '已退出全螢幕閱讀');
    }
  }

  function toggleReaderFullscreen() {
    setReaderFullscreen(!state.readerFullscreen);
  }

  function setEinkMode(newMode) {
    const normalized = ['auto', 'on', 'off'].includes(newMode) ? newMode : 'auto';
    state.settings.einkMode = normalized;
    applyReaderSettingsToDOM();
    pushCloudSync();
    const msgMap = {
      auto: isEinkBrowserUA()
        ? '⚡ 已偵測到 EinkBro / BOOX，自動套用墨水屏無殘影最佳化'
        : '⚡ 已切換為「自動偵測墨水屏」模式',
      on: '⚡ 已強制開啟「BOOX / EinkBro 墨水屏無殘影模式」（即時整頁跳轉）',
      off: '已關閉墨水屏最佳化模式'
    };
    showToast(msgMap[normalized]);
  }

  function cycleEinkMode() {
    const order = ['auto', 'on', 'off'];
    const idx = order.indexOf(state.settings.einkMode || 'auto');
    setEinkMode(order[(idx + 1) % order.length]);
  }

  function applyReaderSettingsToDOM() {
    const s = state.settings;
    document.body.setAttribute('data-theme', s.theme || 'sepia');
    document.body.classList.toggle('reader-fullscreen', Boolean(state.readerFullscreen));
    syncReaderViewportHeight();

    const root = document.documentElement;
    root.style.setProperty('--reader-font-size', `${s.fontSize || 19}px`);
    root.style.setProperty('--reader-line-height', `${s.lineHeight || 1.85}`);
    root.style.setProperty('--reader-max-width', `${s.maxWidth || 760}px`);
    root.style.setProperty('--eink-bottom-safe', `${getEffectiveBottomSafePx()}px`);

    const fontMap = {
      serif: "var(--font-serif)",
      sans: "var(--font-sans)",
      kai: "var(--font-kai)"
    };
    root.style.setProperty('--reader-font-family', fontMap[s.fontFamily] || fontMap.serif);

    // Apply Vertical / Horizontal writing mode (disabled for comic image mode)
    const isComic = isComicBookActive();
    const writingMode = s.writingMode === 'vertical' ? 'vertical' : 'horizontal';
    const canvasEl = document.getElementById('reader-canvas');
    if (canvasEl) {
      canvasEl.classList.toggle('vertical-mode', !isComic && writingMode === 'vertical');
    }

    document.querySelectorAll('[data-dir-opt]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.dirOpt === writingMode);
    });

    const dirLabel = document.getElementById('direction-name-label');
    if (dirLabel) {
      dirLabel.textContent =
        writingMode === 'vertical' ? '傳統直排 (由上而下，由右至左)' : '現代橫排 (由上而下)';
    }

    const dirBtn = document.getElementById('reader-direction-toggle');
    const dirBtnText = document.getElementById('reader-direction-text');
    if (dirBtn) {
      dirBtn.classList.toggle('btn-pill-active', writingMode === 'vertical');
    }
    if (dirBtnText) {
      dirBtnText.textContent = writingMode === 'vertical' ? '▤ 直排' : '☰ 橫排';
    }

    const prevChBtn = document.getElementById('prev-chapter-btn');
    const nextChBtn = document.getElementById('next-chapter-btn');
    if (prevChBtn && nextChBtn) {
      if (isComic) {
        prevChBtn.textContent = '← 上一話';
        nextChBtn.textContent = '下一話 →';
      } else if (writingMode === 'vertical') {
        nextChBtn.textContent = '← 下一章';
        prevChBtn.textContent = '上一章 →';
      } else {
        prevChBtn.textContent = '← 上一章';
        nextChBtn.textContent = '下一章 →';
      }
    }

    // Update Settings Popover UI active states
    const themeLabel = document.getElementById('theme-name-label');
    if (themeLabel) themeLabel.textContent = THEME_LABELS[s.theme] || '暖調宣紙';

    document.querySelectorAll('[data-theme-opt]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.themeOpt === s.theme);
    });

    document.querySelectorAll('[data-convert-opt]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.convertOpt === s.convertMode);
    });

    document.querySelectorAll('[data-font-opt]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.fontOpt === s.fontFamily);
    });

    document.querySelectorAll('[data-lh-opt]').forEach((btn) => {
      btn.classList.toggle('active', parseFloat(btn.dataset.lhOpt) === parseFloat(s.lineHeight));
    });

    document.querySelectorAll('[data-width-opt]').forEach((btn) => {
      btn.classList.toggle('active', parseInt(btn.dataset.widthOpt, 10) === parseInt(s.maxWidth, 10));
    });

    const flipMode = s.clickFlip || 'both';
    document.querySelectorAll('[data-flip-opt]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.flipOpt === flipMode);
    });
    const flipLabel = document.getElementById('click-flip-label');
    if (flipLabel) {
      flipLabel.textContent =
        flipMode === 'both'
          ? '點右下一頁 / 點左回翻'
          : flipMode === 'left_next'
          ? '點左下一頁 / 點右回翻'
          : flipMode === 'next_only'
          ? '全頁點擊下一頁'
          : '已關閉點擊翻頁';
    }

    const fsDisplay = document.getElementById('font-size-display');
    const fsVal = document.getElementById('font-size-val');
    if (fsDisplay) fsDisplay.textContent = `${s.fontSize}px`;
    if (fsVal) fsVal.textContent = `${s.fontSize} px`;

    updatePdfModeButtonUI();
    updateComicModeUI();
    updateGlobalConvertButtonUI();
    updateEinkAndTurnerUI();
    updateAutoFlipUI();
    if (document.getElementById('reader-view')?.classList.contains('active')) {
      requestAnimationFrame(() => {
        updateReaderPageIndicator();
        if (document.getElementById('jump-page-popover')?.classList.contains('open')) {
          syncJumpPagePopoverUI();
        }
      });
    }
  }

  function setWritingMode(newMode) {
    const isReading =
      document.getElementById('reader-view').classList.contains('active') && state.currentChapter;
    const currentScrollPct = isReading ? calculateCurrentScrollPercent() : 0;
    const readingAnchor = isReading ? captureReadingPositionAnchor() : null;

    const selPopover = document.getElementById('text-selection-popover');
    const editingHlId =
      selPopover && selPopover.classList.contains('open') ? state.editingHighlightId : null;
    if (selPopover && selPopover.classList.contains('open') && !editingHlId) {
      hideSelectionPopover();
    }

    state.settings.writingMode = newMode === 'vertical' ? 'vertical' : 'horizontal';
    applyReaderSettingsToDOM();
    pushCloudSync();

    showToast(
      state.settings.writingMode === 'vertical'
        ? '▤ 已切換為「直排閱讀模式（傳統直書右起）」'
        : '☰ 已切換為「橫排閱讀模式（現代橫書）」'
    );

    if (isReading) {
      state.isRestoringScroll = true;
      const canvasEl = document.getElementById('reader-canvas');
      if (canvasEl) {
        // Force synchronous reflow so stage dimensions and scroll limits are final immediately
        void canvasEl.offsetWidth;
      }
      restoreReadingPositionAnchor(readingAnchor, currentScrollPct);
      renderChapterHandwritingSVG();
      updateScrollRibbon();

      requestAnimationFrame(() => {
        syncReaderViewportHeight();
        restoreReadingPositionAnchor(readingAnchor, currentScrollPct);
        renderChapterHandwritingSVG();
        updateScrollRibbon();

        if (editingHlId && state.currentBook) {
          const markEl = document.querySelector(
            `#chapter-body mark.reader-highlight[data-hl-id="${CSS.escape(editingHlId)}"]`
          );
          const bookAnnot = getBookAnnotations(state.currentBook.id);
          const existingHl = bookAnnot.highlights.find((h) => h.id === editingHlId);
          if (markEl && existingHl) {
            showSelectionPopover(markEl.getBoundingClientRect(), existingHl.text, existingHl);
          } else {
            hideSelectionPopover();
          }
        }

        setTimeout(() => {
          state.isRestoringScroll = false;
          renderChapterHandwritingSVG();
          updateReaderPageIndicator();
          if (state.readerFullscreen) updateFullscreenHUDInfo();
          scheduleProgressSync();
        }, 120);
      });
    }
  }

  function toggleWritingMode() {
    setWritingMode(state.settings.writingMode === 'vertical' ? 'horizontal' : 'vertical');
  }

  function updateGlobalConvertButtonUI() {
    const mode = state.settings.convertMode || 's2twp';
    const globalBtn = document.getElementById('global-convert-btn');
    const globalLabel = document.getElementById('global-convert-label');
    const readerBtn = document.getElementById('reader-convert-toggle');
    const readerLabel = document.getElementById('reader-convert-text');

    if (globalLabel) globalLabel.textContent = CONVERT_LABELS[mode] || '簡→繁 (台灣)';
    if (globalBtn) globalBtn.classList.toggle('btn-pill-active', mode !== 'none');

    if (readerLabel) {
      readerLabel.textContent = mode === 'none' ? '原文' : mode === 's2t' ? '簡→繁' : '簡→繁(台)';
    }
    if (readerBtn) readerBtn.classList.toggle('btn-pill-active', mode !== 'none');
  }

  async function cycleConvertMode() {
    const order = ['s2twp', 's2t', 'none'];
    const nextIdx = (order.indexOf(state.settings.convertMode) + 1) % order.length;
    await setConvertMode(order[nextIdx]);
  }

  async function setConvertMode(newMode) {
    state.settings.convertMode = newMode;
    applyReaderSettingsToDOM();
    pushCloudSync();

    showToast(`已切換為：${CONVERT_LABELS[newMode]}`);

    if (document.getElementById('reader-view').classList.contains('active') && state.currentChapter) {
      const currentScroll = calculateCurrentScrollPercent();
      await loadAndRenderChapter(state.currentChapter.index, currentScroll);
      renderDrawerToc();
    } else {
      await loadLibrary();
    }
  }

  // ==========================================================================
  // 11. UI Event Listeners & Modal Handlers
  // ==========================================================================
  function showToast(msg) {
    const container = document.getElementById('toast-container');
    const el = document.createElement('div');
    el.className = 'toast-msg';
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 2800);
  }

  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function bindEvents() {
    // Search Box with 400ms debounce for 50,000+ books
    const searchInput = document.getElementById('search-input');
    const searchClear = document.getElementById('search-clear-btn');
    let searchDebounceTimer = null;

    searchInput.addEventListener('input', () => {
      state.searchQuery = searchInput.value;
      searchClear.style.display = state.searchQuery ? 'block' : 'none';
      if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(() => {
        state.currentPage = 1;
        loadLibrary(1);
      }, 350);
    });

    searchClear.addEventListener('click', () => {
      searchInput.value = '';
      state.searchQuery = '';
      searchClear.style.display = 'none';
      state.currentPage = 1;
      loadLibrary(1);
    });

    // Format & Sort Selectors
    document.getElementById('format-filter').addEventListener('change', (e) => {
      state.selectedFormat = e.target.value;
      state.currentPage = 1;
      loadLibrary(1);
    });

    document.getElementById('sort-select').addEventListener('change', (e) => {
      state.sortBy = e.target.value;
      state.currentPage = 1;
      loadLibrary(1);
    });

    // Pagination Controls
    const prevPageBtn = document.getElementById('prev-page-btn');
    const nextPageBtn = document.getElementById('next-page-btn');
    if (prevPageBtn) {
      prevPageBtn.addEventListener('click', () => {
        if (state.currentPage > 1) {
          window.scrollTo({ top: 0, behavior: getScrollBehavior() });
          loadLibrary(state.currentPage - 1);
        }
      });
    }
    if (nextPageBtn) {
      nextPageBtn.addEventListener('click', () => {
        if (state.currentPage < state.totalPages) {
          window.scrollTo({ top: 0, behavior: getScrollBehavior() });
          loadLibrary(state.currentPage + 1);
        }
      });
    }

    // Global & Reader Simplified-to-Traditional Toggle
    document.getElementById('global-convert-btn').addEventListener('click', cycleConvertMode);
    document.getElementById('reader-convert-toggle').addEventListener('click', cycleConvertMode);

    // BOOX / EinkBro E-Ink Mode Toggles
    const globalEinkBtn = document.getElementById('global-eink-btn');
    if (globalEinkBtn) globalEinkBtn.addEventListener('click', cycleEinkMode);
    const readerEinkBtn = document.getElementById('reader-eink-btn');
    if (readerEinkBtn) readerEinkBtn.addEventListener('click', cycleEinkMode);

    // Reader Vertical / Horizontal Writing Mode Toggle
    const readerDirToggle = document.getElementById('reader-direction-toggle');
    if (readerDirToggle) {
      readerDirToggle.addEventListener('click', toggleWritingMode);
    }

    // PDF Smart Reflow / Raw Line / Native Viewer Mode Toggle
    const pdfModeBtn = document.getElementById('reader-pdf-mode-btn');
    if (pdfModeBtn) {
      pdfModeBtn.addEventListener('click', () => {
        cyclePdfViewMode();
      });
    }

    // CBZ Comic Reading Mode Toggle
    const comicModeBtn = document.getElementById('reader-comic-mode-btn');
    if (comicModeBtn) {
      comicModeBtn.addEventListener('click', () => {
        cycleComicViewMode();
      });
    }

    // Manual Cloud Sync Button
    document.getElementById('sync-now-btn').addEventListener('click', () => pullCloudSync(false));
    document.getElementById('refresh-sync-btn').addEventListener('click', () => pullCloudSync(false));

    // Reader Navigation Controls
    document.getElementById('reader-back-btn').addEventListener('click', closeReaderView);

    document.getElementById('prev-chapter-btn').addEventListener('click', () => {
      if (state.currentChapter && state.currentChapter.prevIndex !== null) {
        resetAutoFlipCountdown();
        loadAndRenderChapter(state.currentChapter.prevIndex, 0);
      }
    });

    document.getElementById('next-chapter-btn').addEventListener('click', () => {
      if (state.currentChapter && state.currentChapter.nextIndex !== null) {
        resetAutoFlipCountdown();
        loadAndRenderChapter(state.currentChapter.nextIndex, 0);
      }
    });

    // Keyboard & Bluetooth Page-Turner Navigation in Reader View
    const triggerTurnerAction = (dirAction) => {
      resetAutoFlipCountdown();
      if (isComicPagedMode()) {
        if (dirAction === 'next') comicNextPage();
        else comicPrevPage();
      } else if (dirAction === 'next') {
        flipToNextPageOrChapter();
      } else {
        flipToPrevPageOrChapter();
      }
    };

    window.__handle8BitDoGamepadPress = (inputCode) => {
      if (state.learningTurnerTarget) {
        const label = formatGamepadInputLabel(inputCode);
        const token = `${inputCode}|${inputCode}|0|${label}`;
        if (state.learningTurnerTarget === 'next') {
          state.settings.pageTurnerNextKey = token;
          showToast(`✅ 已配對 8BitDo「下一頁」：${label}`);
        } else if (state.learningTurnerTarget === 'refresh') {
          state.settings.pageTurnerRefreshKey = token;
          showToast(`✨ 已配對 8BitDo「刷殘影」：${label}`);
        } else {
          state.settings.pageTurnerPrevKey = token;
          showToast(`✅ 已配對 8BitDo「上一頁」：${label}`);
        }
        state.learningTurnerTarget = null;
        updateEinkAndTurnerUI();
        pushCloudSync();
        return;
      }

      if (!document.getElementById('reader-view')?.classList.contains('active')) return;
      const now = Date.now();
      if (now - lastGamepadFlipAt < 160) return;
      lastGamepadFlipAt = now;

      const action = resolve8BitDoMicroAction(inputCode, {
        gripMode: state.settings.microGripMode || 'standard',
        turnerMode: state.settings.pageTurnerMode || 'page',
        isComic: isComicBookActive(),
        comicDirection: state.settings.comicDirection || 'rtl',
        isVertical: isVerticalMode(),
        nextBinding: state.settings.pageTurnerNextKey,
        prevBinding: state.settings.pageTurnerPrevKey,
        refreshBinding: state.settings.pageTurnerRefreshKey
      });
      if (!action) return;

      if (action === 'next' || action === 'prev') {
        triggerTurnerAction(action);
      } else if (action === 'nextChapter') {
        if (
          state.currentChapter?.nextIndex !== null &&
          state.currentChapter?.nextIndex !== undefined
        ) {
          loadAndRenderChapter(state.currentChapter.nextIndex, 0);
        }
      } else if (action === 'prevChapter') {
        if (
          state.currentChapter?.prevIndex !== null &&
          state.currentChapter?.prevIndex !== undefined
        ) {
          loadAndRenderChapter(state.currentChapter.prevIndex, 100);
        }
      } else if (action === 'fullscreen') {
        toggleReaderFullscreen();
      } else if (action === 'autoflip') {
        toggleAutoFlip();
      } else if (action === 'jump') {
        toggleJumpPagePopover();
      } else if (action === 'refresh') {
        triggerGhostRefresh({ delayMs: 20 });
      } else if (action === 'close') {
        closeReaderView();
      }
    };

    window.addEventListener('keydown', (e) => {
      // 1. Custom Bluetooth Page-Turner Key Learning Mode
      if (state.learningTurnerTarget) {
        if (e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt' || e.key === 'Meta') {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'Escape') {
          state.learningTurnerTarget = null;
          updateEinkAndTurnerUI();
          showToast('已取消翻頁器按鍵配對');
          return;
        }
        const token = encodeTurnerKeyBinding(e);
        const label = getTurnerBindingLabel(token);
        if (state.learningTurnerTarget === 'next') {
          state.settings.pageTurnerNextKey = token;
          showToast(`✅ 已配對「下一頁」按鍵：${label}`);
        } else if (state.learningTurnerTarget === 'refresh') {
          state.settings.pageTurnerRefreshKey = token;
          showToast(`✨ 已配對「刷殘影」按鍵：${label}`);
        } else {
          state.settings.pageTurnerPrevKey = token;
          showToast(`✅ 已配對「上一頁」按鍵：${label}`);
        }
        state.learningTurnerTarget = null;
        updateEinkAndTurnerUI();
        pushCloudSync();
        return;
      }

      if (!document.getElementById('reader-view').classList.contains('active')) return;
      if (e.key === 'Escape') {
        const jumpPopover = document.getElementById('jump-page-popover');
        if (jumpPopover && jumpPopover.classList.contains('open')) {
          closeJumpPagePopover();
          return;
        }
      }
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;

      if (e.key === 'Escape') {
        if (state.readerFullscreen) {
          setReaderFullscreen(false);
          return;
        }
        closeDrawer();
        document.getElementById('reader-settings-popover').classList.remove('open');
        closeJumpPagePopover();
        return;
      }

      // 2. Check Custom Learned Bluetooth Page-Turner / 8BitDo Micro Bindings first (takes priority over letter hotkeys)
      const isBluetoothRepeat = Boolean(e.repeat) && (isComicPagedMode() || isEinkActive());
      if (matchesTurnerBinding(e, state.settings.pageTurnerNextKey)) {
        e.preventDefault();
        if (isBluetoothRepeat) return;
        const nowTs = Date.now();
        if (state._lastTurnerAction === 'next' && nowTs - (state._lastTurnerKeyTs || 0) < 75 && (isComicPagedMode() || isEinkActive())) return;
        state._lastTurnerAction = 'next';
        state._lastTurnerKeyTs = nowTs;
        triggerTurnerAction('next');
        return;
      }
      if (matchesTurnerBinding(e, state.settings.pageTurnerPrevKey)) {
        e.preventDefault();
        if (isBluetoothRepeat) return;
        const nowTs = Date.now();
        if (state._lastTurnerAction === 'prev' && nowTs - (state._lastTurnerKeyTs || 0) < 75 && (isComicPagedMode() || isEinkActive())) return;
        state._lastTurnerAction = 'prev';
        state._lastTurnerKeyTs = nowTs;
        triggerTurnerAction('prev');
        return;
      }
      if (matchesTurnerBinding(e, state.settings.pageTurnerRefreshKey)) {
        e.preventDefault();
        if (isBluetoothRepeat) return;
        const nowTs = Date.now();
        if (state._lastTurnerAction === 'refresh' && nowTs - (state._lastTurnerKeyTs || 0) < 160) return;
        state._lastTurnerAction = 'refresh';
        state._lastTurnerKeyTs = nowTs;
        triggerGhostRefresh({ delayMs: 20 });
        return;
      }

      if ((e.key === 'f' || e.key === 'F') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        toggleReaderFullscreen();
        return;
      }

      if ((e.key === 'g' || e.key === 'G') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        toggleJumpPagePopover();
        return;
      }

      if ((e.key === 'a' || e.key === 'A') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        toggleAutoFlip();
        return;
      }

      if ((e.key === 'r' || e.key === 'R') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        triggerGhostRefresh({ delayMs: 20 });
        return;
      }

      const turnerMode = state.settings.pageTurnerMode || 'page';
      const swapped = turnerMode === 'swapped';

      // 3. Universal Page-Turner Keys (PageDown/Up, Space, Enter/Backspace, Volume keys, Media keys, Up/Down arrows)
      const matchedKey = classifyPageTurnerKey(e);
      if (matchedKey) {
        if (matchedKey.isVolumeKey && isComicBookActive() && state.settings.comicVolumeFlip === false) {
          return;
        }
        e.preventDefault();
        if (isBluetoothRepeat) return;
        const action = swapped
          ? (matchedKey.direction === 'next' ? 'prev' : 'next')
          : matchedKey.direction;
        const nowTs = Date.now();
        if (state._lastTurnerAction === action && nowTs - (state._lastTurnerKeyTs || 0) < 75 && (isComicPagedMode() || isEinkActive())) return;
        state._lastTurnerAction = action;
        state._lastTurnerKeyTs = nowTs;
        triggerTurnerAction(action);
        return;
      }

      // 4. Left / Right Arrow Keys (respect Comic RTL/LTR, Vertical Mode, & Turner Mode)
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        if (isComicPagedMode()) {
          const comicDir = state.settings.comicDirection || 'rtl';
          const naturalNext = comicDir === 'rtl' ? e.key === 'ArrowLeft' : e.key === 'ArrowRight';
          const goNext = swapped ? !naturalNext : naturalNext;
          if (goNext) comicNextPage();
          else comicPrevPage();
          return;
        }

        if (isComicBookActive()) {
          const comicDir = state.settings.comicDirection || 'rtl';
          const naturalNext = comicDir === 'rtl' ? e.key === 'ArrowLeft' : e.key === 'ArrowRight';
          const goNext = swapped ? !naturalNext : naturalNext;
          if (turnerMode === 'chapter') {
            const targetIdx = goNext ? state.currentChapter?.nextIndex : state.currentChapter?.prevIndex;
            if (targetIdx !== null && targetIdx !== undefined) loadAndRenderChapter(targetIdx, goNext ? 0 : 100);
          } else {
            triggerTurnerAction(goNext ? 'next' : 'prev');
          }
          return;
        }

        if (isVerticalMode()) {
          const naturalNext = e.key === 'ArrowLeft';
          const goNext = swapped ? !naturalNext : naturalNext;
          if (turnerMode === 'chapter') {
            const targetIdx = goNext ? state.currentChapter?.nextIndex : state.currentChapter?.prevIndex;
            if (targetIdx !== null && targetIdx !== undefined) loadAndRenderChapter(targetIdx, goNext ? 0 : 100);
          } else {
            triggerTurnerAction(goNext ? 'next' : 'prev');
          }
          return;
        }

        // Horizontal TXT / EPUB / PDF
        if (turnerMode === 'chapter') {
          if (e.key === 'ArrowLeft' && state.currentChapter?.prevIndex !== null) {
            loadAndRenderChapter(state.currentChapter.prevIndex, 100);
          } else if (e.key === 'ArrowRight' && state.currentChapter?.nextIndex !== null) {
            loadAndRenderChapter(state.currentChapter.nextIndex, 0);
          }
          return;
        }

        const goNext = swapped ? e.key === 'ArrowLeft' : e.key === 'ArrowRight';
        triggerTurnerAction(goNext ? 'next' : 'prev');
      }
    });

    // EinkBro / Android WebView guard: Space/Enter keyup on 8BitDo Micro K-mode must not activate focused toolbar buttons
    document.addEventListener('keyup', (e) => {
      if (!document.getElementById('reader-view').classList.contains('active')) return;
      if (state.learningTurnerTarget) return;
      const targetEl = e.target && typeof e.target.closest === 'function' ? e.target : null;
      if (targetEl && targetEl.closest('input, textarea, select, [contenteditable="true"], .modal-overlay.open, .settings-popover.open, .jump-page-popover.open')) return;
      if (e.key === ' ' || e.key === 'Spacebar' || e.key === 'Enter') {
        const isBoundTurner =
          matchesTurnerBinding(e, state.settings.pageTurnerNextKey) ||
          matchesTurnerBinding(e, state.settings.pageTurnerPrevKey) ||
          matchesTurnerBinding(e, state.settings.pageTurnerRefreshKey) ||
          Boolean(classifyPageTurnerKey(e));
        if (isBoundTurner) {
          e.preventDefault();
          const activeEl = document.activeElement;
          if (activeEl && activeEl.tagName === 'BUTTON' && activeEl.closest('#reader-topbar, #comic-pager-bar, #fullscreen-floating-hud')) {
            activeEl.blur();
          }
        }
      }
    });

    // Scroll listener for progress ribbon & auto-sync (rAF-throttled for smooth 60fps/e-ink scrolling)
    let readerScrollRaf = null;
    const handleReaderScroll = () => {
      if (!document.getElementById('reader-view').classList.contains('active')) return;
      if (isComicScrollTrapActive()) {
        if (Date.now() < (state.comicScrollTrapGuardUntil || 0)) return;
        const swapped = (state.settings.pageTurnerMode || 'page') === 'swapped';
        const action = evaluateComicScrollTrapDelta(
          window.scrollY || window.pageYOffset || 0,
          1000,
          25,
          swapped
        );
        if (action !== 'none') {
          parkComicScrollTrap();
          triggerTurnerAction(action);
        }
        return;
      }
      if (readerScrollRaf) return;
      readerScrollRaf = requestAnimationFrame(() => {
        readerScrollRaf = null;
        if (!document.getElementById('reader-view').classList.contains('active')) return;
        updateScrollRibbon();
        if (!state.isRestoringScroll) {
          scheduleProgressSync();
        }
      });
    };

    const nativeWindowScrollBy = window.scrollBy.bind(window);
    window.scrollBy = function (xOrOpts, y) {
      if (
        !state.isInternalScrollBy &&
        document.getElementById('reader-view')?.classList.contains('active') &&
        isComicPagedMode() &&
        state.settings.comicVolumeFlip !== false &&
        (state.settings.comicFit || 'fit-width') !== 'original'
      ) {
        let dx = 0;
        let dy = 0;
        if (xOrOpts && typeof xOrOpts === 'object') {
          dx = Number(xOrOpts.left) || 0;
          dy = Number(xOrOpts.top) || 0;
        } else {
          dx = Number(xOrOpts) || 0;
          dy = Number(y) || 0;
        }
        if (Math.abs(dy) >= 25 && Math.abs(dy) >= Math.abs(dx)) {
          const swapped = (state.settings.pageTurnerMode || 'page') === 'swapped';
          const rawAction = dy > 0 ? 'next' : 'prev';
          const action = swapped ? (rawAction === 'next' ? 'prev' : 'next') : rawAction;
          triggerTurnerAction(action);
          return;
        }
      }
      state.isInternalScrollBy = true;
      try {
        return nativeWindowScrollBy.apply(window, arguments);
      } finally {
        state.isInternalScrollBy = false;
      }
    };

    window.addEventListener('scroll', handleReaderScroll, { passive: true });
    window.addEventListener('touchstart', () => { chapterUserInteracted = true; }, { passive: true });
    window.addEventListener('wheel', () => { chapterUserInteracted = true; }, { passive: true });
    const readerCanvasEl = document.getElementById('reader-canvas');
    if (readerCanvasEl) {
      readerCanvasEl.addEventListener('scroll', handleReaderScroll, { passive: true });

      // Translate vertical mouse wheel to horizontal scroll when in Vertical Reading Mode
      readerCanvasEl.addEventListener(
        'wheel',
        (e) => {
          if (!isVerticalMode()) return;
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            e.preventDefault();
            readerCanvasEl.scrollLeft -= e.deltaY;
          }
        },
        { passive: false }
      );
    }

    // Helper functions for page flipping (scroll within chapter, change chapter at boundary)
    function flipToNextPageOrChapter(options = {}) {
      chapterUserInteracted = true;
      const overlapRatio = getPageFlipOverlapRatio();
      const scrollBehavior = getScrollBehavior();

      if (isVerticalMode()) {
        const { scrolled, maxScroll, viewportSize } = getVerticalScrollInfo();
        const remainingLeft = maxScroll - scrolled;
        if (remainingLeft <= 40) {
          if (state.currentChapter && state.currentChapter.nextIndex !== null) {
            const targetIdx = state.currentChapter.nextIndex;
            const targetTitle = getChapterTitleByIndex(targetIdx);
            loadAndRenderChapter(targetIdx, 0);
            showToast(`已翻至下一章：${targetTitle}`);
            return true;
          }
          if (!options.silentEnd) showToast('已是全書最後一章');
          return false;
        }
        const step = Math.max(160, Math.floor(viewportSize * overlapRatio));
        scrollVerticalTo(Math.min(maxScroll, scrolled + step), scrollBehavior);
        return true;
      }

      const { viewportHeight, visibleHeight } = getHorizontalReadingMetrics();
      const scrollY = window.scrollY || window.pageYOffset;
      const totalHeight = document.documentElement.scrollHeight;
      const maxScroll = Math.max(0, totalHeight - viewportHeight);

      if (isComicBookActive() && !isComicPagedMode()) {
        const res = computeComicScrollTarget(
          getVisibleComicPageRects(),
          visibleHeight,
          scrollY,
          maxScroll,
          'next',
          overlapRatio
        );
        if (res.action === 'next-chapter') {
          if (state.currentChapter && state.currentChapter.nextIndex !== null) {
            const targetIdx = state.currentChapter.nextIndex;
            const targetTitle = getChapterTitleByIndex(targetIdx);
            loadAndRenderChapter(targetIdx, 0);
            showToast(`已翻至下一話：${targetTitle}`);
            return true;
          }
          if (!options.silentEnd) showToast('已是全書最後一話');
          return false;
        }
        safeWindowScrollTo(res.targetY, scrollBehavior);
        return true;
      }

      // Distance from bottom of current chapter
      const remainingBottom = maxScroll - scrollY;

      // If already at or very near bottom (within 40px), transition to next chapter
      if (remainingBottom <= 40) {
        if (state.currentChapter && state.currentChapter.nextIndex !== null) {
          const targetIdx = state.currentChapter.nextIndex;
          const targetTitle = getChapterTitleByIndex(targetIdx);
          loadAndRenderChapter(targetIdx, 0);
          showToast(`已翻至下一章：${targetTitle}`);
          return true;
        }
        if (!options.silentEnd) showToast('已是全書最後一章');
        return false;
      }
      // Page down by visible reading area (excludes sticky topbar & EInkBro bottom toolbar)
      const step = Math.max(160, Math.floor(visibleHeight * overlapRatio));
      const target = Math.min(maxScroll, scrollY + step);
      safeWindowScrollTo(target, scrollBehavior);
      return true;
    }

    function flipToPrevPageOrChapter() {
      chapterUserInteracted = true;
      const overlapRatio = getPageFlipOverlapRatio();
      const scrollBehavior = getScrollBehavior();

      if (isVerticalMode()) {
        const { scrolled, viewportSize } = getVerticalScrollInfo();
        if (scrolled <= 40) {
          if (state.currentChapter && state.currentChapter.prevIndex !== null) {
            const targetIdx = state.currentChapter.prevIndex;
            const targetTitle = getChapterTitleByIndex(targetIdx);
            loadAndRenderChapter(targetIdx, 100);
            showToast(`已翻至上一章末頁：${targetTitle}`);
          } else {
            showToast('已是第一章起點');
          }
        } else {
          const step = Math.max(160, Math.floor(viewportSize * overlapRatio));
          scrollVerticalTo(Math.max(0, scrolled - step), scrollBehavior);
        }
        return;
      }

      const { viewportHeight, visibleHeight } = getHorizontalReadingMetrics();
      const scrollY = window.scrollY || window.pageYOffset;
      const maxScroll = Math.max(0, document.documentElement.scrollHeight - viewportHeight);

      if (isComicBookActive() && !isComicPagedMode()) {
        const res = computeComicScrollTarget(
          getVisibleComicPageRects(),
          visibleHeight,
          scrollY,
          maxScroll,
          'prev',
          overlapRatio
        );
        if (res.action === 'prev-chapter') {
          if (state.currentChapter && state.currentChapter.prevIndex !== null) {
            const targetIdx = state.currentChapter.prevIndex;
            const targetTitle = getChapterTitleByIndex(targetIdx);
            loadAndRenderChapter(targetIdx, 100);
            showToast(`已翻至上一話末頁：${targetTitle}`);
          } else {
            showToast('已是第一話頂部');
          }
        } else {
          safeWindowScrollTo(res.targetY, scrollBehavior);
        }
        return;
      }

      // If already at or very near top (within 40px), transition to previous chapter's last page
      if (scrollY <= 40) {
        if (state.currentChapter && state.currentChapter.prevIndex !== null) {
          const targetIdx = state.currentChapter.prevIndex;
          const targetTitle = getChapterTitleByIndex(targetIdx);
          loadAndRenderChapter(targetIdx, 100);
          showToast(`已翻至上一章末頁：${targetTitle}`);
        } else {
          showToast('已是第一章頂部');
        }
      } else {
        // Page up by visible reading area
        const step = Math.max(160, Math.floor(visibleHeight * overlapRatio));
        const target = Math.max(0, scrollY - step);
        safeWindowScrollTo(target, scrollBehavior);
      }
    }

    autoFlipAdvanceFn = () => {
      if (isComicPagedMode()) {
        return comicNextPage({ silentEnd: true });
      }
      return flipToNextPageOrChapter({ silentEnd: true });
    };

    // Tap reader view (including outer margins) to flip page/chapter (or interact with highlights)
    const readerViewEl = document.getElementById('reader-view');
    const READER_INTERACTIVE_IGNORE =
      'button, a, input, select, textarea, .reader-topbar, #fullscreen-floating-hud, #reader-settings-popover, #jump-page-popover, #annotation-toolbar, #text-selection-popover, .comic-toolbar-banner, .comic-pager-bar, .comic-pager-jump-group, .pdf-reflow-banner, .chapter-footer-nav';
    let comicTouchTap = null;
    let comicTapFallbackTimer = null;

    const executeReaderTapFlip = (clientX) => {
      if (!readerViewEl || !readerViewEl.classList.contains('active')) return;
      if (state.annotTool !== 'read') return;
      const flipMode = state.settings.clickFlip || 'both';
      if (flipMode === 'off') return;

      const winWidth = window.innerWidth || document.documentElement.clientWidth || 1;
      const ratio = clientX / winWidth;
      const action = resolveTapFlipAction(ratio, flipMode);
      if (action === 'none') return;

      resetAutoFlipCountdown();

      if (isComicPagedMode()) {
        if (action === 'next') comicNextPage();
        else comicPrevPage();
        return;
      }

      if (action === 'next') {
        flipToNextPageOrChapter();
      } else {
        flipToPrevPageOrChapter();
      }
    };

    readerViewEl.addEventListener('click', (e) => {
      if (!readerViewEl.classList.contains('active')) return;
      if (Date.now() - (state.lastComicSwipeAt || 0) < 350) return;

      // Ignore if user clicked a button, link, form control, comic toolbar/pager, or annotation UI
      if (e.target.closest(READER_INTERACTIVE_IGNORE)) {
        return;
      }

      // Check if user clicked on an existing text highlight
      const markEl = e.target.closest('mark.reader-highlight');
      if (markEl && state.currentBook) {
        e.stopPropagation();
        const hlId = markEl.dataset.hlId;
        if (state.annotTool === 'eraser') {
          removeHighlightById(hlId);
          return;
        }
        const bookAnnot = getBookAnnotations(state.currentBook.id);
        const existingHl = bookAnnot.highlights.find((h) => h.id === hlId);
        if (existingHl) {
          showSelectionPopover(markEl.getBoundingClientRect(), existingHl.text, existingHl);
          return;
        }
      }

      // Close text selection popover if open
      const selPopover = document.getElementById('text-selection-popover');
      if (selPopover && selPopover.classList.contains('open')) {
        hideSelectionPopover();
        return;
      }

      if (!isComicBookActive()) {
        const selection = window.getSelection();
        if (selection && selection.toString().trim().length > 0) return;
      }

      const popover = document.getElementById('reader-settings-popover');
      if (popover.classList.contains('open')) {
        popover.classList.remove('open');
        return;
      }

      const jumpPopover = document.getElementById('jump-page-popover');
      if (jumpPopover && jumpPopover.classList.contains('open')) {
        closeJumpPagePopover();
        return;
      }

      // Do not flip page when actively using highlighter/pen/eraser tools
      if (state.annotTool !== 'read') return;

      if (comicTapFallbackTimer) {
        clearTimeout(comicTapFallbackTimer);
        comicTapFallbackTimer = null;
      }
      state.lastReaderClickAt = Date.now();
      executeReaderTapFlip(e.clientX);
    });

    // E-Ink / mobile touch-wobble fallback: if finger jitters slightly (<= 18px) and WebView drops click, still flip reliably
    readerViewEl.addEventListener(
      'touchstart',
      (e) => {
        if (comicTapFallbackTimer) {
          clearTimeout(comicTapFallbackTimer);
          comicTapFallbackTimer = null;
        }
        if (
          e.touches.length !== 1 ||
          !isComicBookActive() ||
          state.annotTool !== 'read' ||
          e.target.closest(READER_INTERACTIVE_IGNORE)
        ) {
          comicTouchTap = null;
          return;
        }
        comicTouchTap = {
          x: e.touches[0].clientX,
          y: e.touches[0].clientY,
          t: Date.now()
        };
      },
      { passive: true }
    );
    readerViewEl.addEventListener(
      'touchmove',
      (e) => {
        if (!comicTouchTap || e.touches.length !== 1) {
          comicTouchTap = null;
          return;
        }
        const dx = e.touches[0].clientX - comicTouchTap.x;
        const dy = e.touches[0].clientY - comicTouchTap.y;
        if (Math.hypot(dx, dy) > 18) {
          comicTouchTap = null;
        }
      },
      { passive: true }
    );
    readerViewEl.addEventListener(
      'touchend',
      (e) => {
        const tap = comicTouchTap;
        comicTouchTap = null;
        if (!tap || !e.changedTouches || e.changedTouches.length !== 1) return;
        const touch = e.changedTouches[0];
        const dx = touch.clientX - tap.x;
        const dy = touch.clientY - tap.y;
        const dt = Date.now() - tap.t;
        if (Math.hypot(dx, dy) > 18 || dt > 450) return;
        const tapX = touch.clientX;
        const tapStartAt = tap.t;
        comicTapFallbackTimer = setTimeout(() => {
          comicTapFallbackTimer = null;
          if ((state.lastReaderClickAt || 0) >= tapStartAt) return;
          if ((state.lastComicSwipeAt || 0) >= tapStartAt) return;
          const popover = document.getElementById('reader-settings-popover');
          if (popover && popover.classList.contains('open')) return;
          const jumpPopover = document.getElementById('jump-page-popover');
          if (jumpPopover && jumpPopover.classList.contains('open')) return;
          state.lastReaderClickAt = Date.now();
          executeReaderTapFlip(tapX);
        }, 70);
      },
      { passive: true }
    );

    // Text Selection for Highlighter & Notes
    const handleTextSelectionEnd = () => {
      setTimeout(() => {
        if (!state.currentBook || !state.currentChapter) return;
        if (state.annotTool === 'pen' || state.annotTool === 'eraser') return;
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed) return;
        const selectedText = sel.toString().trim();
        if (!selectedText || selectedText.length < 1) return;

        const chapterBody = document.getElementById('chapter-body');
        if (!chapterBody || !chapterBody.contains(sel.anchorNode)) return;

        const range = sel.getRangeAt(0);
        const rect = range.getBoundingClientRect();

        if (state.annotTool === 'highlighter') {
          // Instant highlight when highlighter tool is active
          addOrUpdateHighlight({ text: selectedText, color: state.annotColor });
          sel.removeAllRanges();
          showToast('🖍️ 已標記螢光筆');
        } else {
          showSelectionPopover(rect, selectedText, null);
        }
      }, 30);
    };

    const chapterBodyEl = document.getElementById('chapter-body');
    if (chapterBodyEl) {
      chapterBodyEl.addEventListener('mouseup', handleTextSelectionEnd);
      chapterBodyEl.addEventListener('touchend', handleTextSelectionEnd);
    }

    // Text Selection Popover Actions
    document.querySelectorAll('[data-sel-hl]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const color = btn.dataset.selHl;
        const noteInput = document.getElementById('sel-note-input');
        const noteEditor = document.getElementById('sel-note-editor');
        const noteVal = noteEditor && noteEditor.style.display !== 'none' ? noteInput.value : undefined;
        addOrUpdateHighlight({
          text: state.pendingSelectionText,
          color,
          note: noteVal,
          existingId: state.editingHighlightId
        });
        window.getSelection()?.removeAllRanges();
        hideSelectionPopover();
        showToast('🖍️ 已儲存螢光筆畫線');
      });
    });

    const selAddNoteBtn = document.getElementById('sel-add-note-btn');
    if (selAddNoteBtn) {
      selAddNoteBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const noteEditor = document.getElementById('sel-note-editor');
        const noteInput = document.getElementById('sel-note-input');
        if (noteEditor) {
          noteEditor.style.display = 'flex';
          clampSelectionPopoverToViewport();
          noteInput?.focus();
        }
      });
    }

    const selRemoveHlBtn = document.getElementById('sel-remove-hl-btn');
    if (selRemoveHlBtn) {
      selRemoveHlBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (state.editingHighlightId) {
          removeHighlightById(state.editingHighlightId);
        }
        hideSelectionPopover();
      });
    }

    const selNoteSaveBtn = document.getElementById('sel-note-save');
    if (selNoteSaveBtn) {
      selNoteSaveBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const noteVal = document.getElementById('sel-note-input')?.value || '';
        addOrUpdateHighlight({
          text: state.pendingSelectionText,
          color: state.annotColor || 'yellow',
          note: noteVal,
          existingId: state.editingHighlightId
        });
        window.getSelection()?.removeAllRanges();
        hideSelectionPopover();
        showToast('📝 已儲存筆記與畫線');
      });
    }

    const selNoteCancelBtn = document.getElementById('sel-note-cancel');
    if (selNoteCancelBtn) {
      selNoteCancelBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        hideSelectionPopover();
      });
    }

    // Annotation & E-Reader Handwriting Toolbar Controls
    const readerAnnotBtn = document.getElementById('reader-annotate-btn');
    const annotToolbar = document.getElementById('annotation-toolbar');
    const setAnnotToolbarOpen = (open) => {
      if (!annotToolbar) return;
      state.annotToolbarOpen = Boolean(open);
      annotToolbar.classList.toggle('open', state.annotToolbarOpen);
      annotToolbar.style.display = state.annotToolbarOpen ? 'flex' : 'none';
      if (state.annotToolbarOpen) {
        setAnnotationTool('highlighter');
      } else {
        setAnnotationTool('read');
      }
      syncReaderViewportHeight();
      scheduleHandwritingSvgSync();
    };
    if (readerAnnotBtn && annotToolbar) {
      readerAnnotBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpen = window.getComputedStyle(annotToolbar).display !== 'none';
        setAnnotToolbarOpen(!isOpen);
      });
    }

    document.querySelectorAll('[data-annot-tool]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        setAnnotationTool(btn.dataset.annotTool);
      });
    });

    document.querySelectorAll('[data-annot-color]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        setAnnotationColor(btn.dataset.annotColor);
      });
    });

    const annotUndoBtn = document.getElementById('annot-undo-btn');
    if (annotUndoBtn) {
      annotUndoBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!state.currentBook || !state.currentChapter) return;
        const bookAnnot = getBookAnnotations(state.currentBook.id);
        const chIdx = state.currentChapter.index;
        const strokes = bookAnnot.strokes[chIdx] || [];
        if (strokes.length > 0) {
          strokes.pop();
          renderChapterHandwritingSVG();
          pushCloudSync();
          renderDrawerNotes();
          showToast('↩️ 已復原上一筆手寫');
        } else {
          showToast('本章目前無手寫筆跡可復原');
        }
      });
    }

    const annotClearBtn = document.getElementById('annot-clear-btn');
    if (annotClearBtn) {
      annotClearBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!state.currentBook || !state.currentChapter) return;
        const bookAnnot = getBookAnnotations(state.currentBook.id);
        const chIdx = state.currentChapter.index;
        const hasStrokes = (bookAnnot.strokes[chIdx] || []).length > 0;
        if (!hasStrokes) {
          showToast('本章目前無手寫筆跡');
          return;
        }
        bookAnnot.strokes[chIdx] = [];
        renderChapterHandwritingSVG();
        pushCloudSync();
        renderDrawerNotes();
        showToast('🗑️ 已清空本章手寫筆跡');
      });
    }

    const annotListBtn = document.getElementById('annot-list-btn');
    if (annotListBtn) {
      annotListBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openDrawer('notes');
      });
    }

    const annotCloseBtn = document.getElementById('annot-close-btn');
    if (annotCloseBtn && annotToolbar) {
      annotCloseBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        setAnnotToolbarOpen(false);
      });
    }

    // Handwriting SVG Pointer Events (Stylus / Apple Pencil / E-Reader Pen / Touch / Mouse)
    const svgEl = document.getElementById('handwriting-svg');
    const stageEl = document.getElementById('chapter-stage');
    initHandwritingStageObserver();
    if (svgEl && stageEl) {
      let currentPoints = [];
      let activePathEl = null;
      let activePathD = '';
      let activeStageRect = null;
      let activeStageWidth = 720;
      let activeStageHeight = 900;
      let eraserCache = null;

      const computeStageMetrics = () => {
        const sRect = stageEl.getBoundingClientRect();
        const w = Math.max(
          1,
          Math.round(sRect.width) || stageEl.scrollWidth || stageEl.clientWidth || 720
        );
        const h = Math.max(
          1,
          Math.round(sRect.height) || stageEl.scrollHeight || stageEl.clientHeight || 900
        );
        return { rect: sRect, w, h };
      };

      const getNormalizedPoint = (e, rectCache = null) => {
        const rect = rectCache || stageEl.getBoundingClientRect();
        const w = Math.max(1, rect.width);
        const h = Math.max(1, rect.height);
        const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / w));
        const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / h));
        return [Number(nx.toFixed(4)), Number(ny.toFixed(4))];
      };

      const buildEraserStrokeEntries = (strokes, rect, w, h, blocks) => {
        return strokes.map((st) => {
          const polylines = projectStrokePolylines(st, stageEl, w, h, blocks, rect);
          let minX = Infinity;
          let minY = Infinity;
          let maxX = -Infinity;
          let maxY = -Infinity;
          for (let p = 0; p < polylines.length; p++) {
            const poly = polylines[p];
            for (let i = 0; i < poly.length; i++) {
              const x = poly[i][0];
              const y = poly[i][1];
              if (x < minX) minX = x;
              if (y < minY) minY = y;
              if (x > maxX) maxX = x;
              if (y > maxY) maxY = y;
            }
          }
          return { stroke: st, polylines, minX, minY, maxX, maxY };
        });
      };

      const eraseStrokeNearPoint = (nx, ny) => {
        if (!state.currentBook || !state.currentChapter) return;
        const bookAnnot = getBookAnnotations(state.currentBook.id);
        const chIdx = state.currentChapter.index;
        const strokes = bookAnnot.strokes[chIdx] || [];
        if (strokes.length === 0) return;

        if (
          !eraserCache ||
          eraserCache.bookId !== state.currentBook.id ||
          eraserCache.chIdx !== chIdx ||
          eraserCache.strokeCount !== strokes.length
        ) {
          const m = computeStageMetrics();
          const blocks = getReaderContentBlocks();
          eraserCache = {
            bookId: state.currentBook.id,
            chIdx,
            strokeCount: strokes.length,
            rect: m.rect,
            w: m.w,
            h: m.h,
            entries: buildEraserStrokeEntries(strokes, m.rect, m.w, m.h, blocks)
          };
        }

        const { w, h, entries } = eraserCache;
        const px = nx * w;
        const py = ny * h;
        const hitRadius = 22;
        const hitRadiusSq = hitRadius * hitRadius;

        const keptEntries = [];
        const keptStrokes = [];
        for (let eIdx = 0; eIdx < entries.length; eIdx++) {
          const entry = entries[eIdx];
          let hit = false;
          if (
            px >= entry.minX - hitRadius &&
            px <= entry.maxX + hitRadius &&
            py >= entry.minY - hitRadius &&
            py <= entry.maxY + hitRadius
          ) {
            const polylines = entry.polylines;
            for (let p = 0; p < polylines.length && !hit; p++) {
              const poly = polylines[p];
              for (let i = 0; i < poly.length; i++) {
                const p1 = poly[i];
                const dx = p1[0] - px;
                const dy = p1[1] - py;
                if (dx * dx + dy * dy <= hitRadiusSq) {
                  hit = true;
                  break;
                }
                if (i + 1 < poly.length) {
                  const p2 = poly[i + 1];
                  if (distancePointToSegmentSq(px, py, p1[0], p1[1], p2[0], p2[1]) <= hitRadiusSq) {
                    hit = true;
                    break;
                  }
                }
              }
            }
          }
          if (!hit) {
            keptEntries.push(entry);
            keptStrokes.push(entry.stroke);
          }
        }

        if (keptStrokes.length !== strokes.length) {
          bookAnnot.strokes[chIdx] = keptStrokes;
          eraserCache.entries = keptEntries;
          eraserCache.strokeCount = keptStrokes.length;
          renderChapterHandwritingSVG();
          pushCloudSync();
          renderDrawerNotes();
        }
      };

      svgEl.addEventListener('pointerdown', (e) => {
        if (state.annotTool !== 'pen' && state.annotTool !== 'highlighter' && state.annotTool !== 'eraser') {
          return;
        }
        e.preventDefault();
        svgEl.setPointerCapture(e.pointerId);
        state.isDrawingStroke = true;

        const m = computeStageMetrics();
        activeStageRect = m.rect;
        activeStageWidth = m.w;
        activeStageHeight = m.h;

        const pt = getNormalizedPoint(e, activeStageRect);
        if (state.annotTool === 'eraser') {
          eraserCache = null;
          eraseStrokeNearPoint(pt[0], pt[1]);
          return;
        }

        currentPoints = [pt];
        svgEl.setAttribute('viewBox', `0 0 ${activeStageWidth} ${activeStageHeight}`);

        activePathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        const hex = STROKE_COLORS[state.annotColor] || STROKE_COLORS.yellow;
        if (state.annotTool === 'highlighter') {
          activePathEl.setAttribute('stroke', hex);
          activePathEl.setAttribute('stroke-width', '20');
          activePathEl.setAttribute('stroke-opacity', '0.38');
        } else {
          activePathEl.setAttribute('stroke', hex);
          activePathEl.setAttribute('stroke-width', '3.2');
          activePathEl.setAttribute('stroke-opacity', '0.92');
        }
        activePathD = `M ${(pt[0] * activeStageWidth).toFixed(1)} ${(pt[1] * activeStageHeight).toFixed(1)}`;
        activePathEl.setAttribute('d', activePathD);
        svgEl.appendChild(activePathEl);
      });

      svgEl.addEventListener('pointermove', (e) => {
        if (!state.isDrawingStroke) return;
        e.preventDefault();
        const pt = getNormalizedPoint(e, activeStageRect);

        if (state.annotTool === 'eraser') {
          eraseStrokeNearPoint(pt[0], pt[1]);
          return;
        }

        if (!activePathEl) return;
        currentPoints.push(pt);
        activePathD += ` L ${(pt[0] * activeStageWidth).toFixed(1)} ${(pt[1] * activeStageHeight).toFixed(1)}`;
        activePathEl.setAttribute('d', activePathD);
      });

      const finishStroke = (e) => {
        if (!state.isDrawingStroke) return;
        state.isDrawingStroke = false;
        try {
          svgEl.releasePointerCapture(e.pointerId);
        } catch (_) {}

        if (state.annotTool === 'eraser') {
          eraserCache = null;
          activeStageRect = null;
          return;
        }

        if (currentPoints.length >= 2 && state.currentBook && state.currentChapter) {
          const bookAnnot = getBookAnnotations(state.currentBook.id);
          const chIdx = state.currentChapter.index;
          if (!Array.isArray(bookAnnot.strokes[chIdx])) {
            bookAnnot.strokes[chIdx] = [];
          }
          const stageWidth = activeStageWidth;
          const stageHeight = activeStageHeight;
          const writingMode = getCurrentStrokeWritingMode();
          const tool = state.annotTool === 'highlighter' ? 'highlighter' : 'pen';
          const pixelPoints = currentPoints.map(([nx, ny]) => [nx * stageWidth, ny * stageHeight]);
          const anchor = isComicBookActive()
            ? null
            : captureStrokeAnchor(pixelPoints, writingMode, tool, stageEl, svgEl);

          const strokeRecord = {
            id: `st_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            tool,
            color: state.annotColor || 'yellow',
            writingMode,
            stageSize: { w: stageWidth, h: stageHeight },
            points: currentPoints,
            createdAt: new Date().toISOString()
          };
          if (anchor) {
            strokeRecord.anchor = anchor;
          }
          bookAnnot.strokes[chIdx].push(strokeRecord);
          eraserCache = null;
          pushCloudSync();
          renderDrawerNotes();
        } else if (activePathEl) {
          activePathEl.remove();
        }
        currentPoints = [];
        activePathEl = null;
        activePathD = '';
        activeStageRect = null;
      };

      svgEl.addEventListener('pointerup', finishStroke);
      svgEl.addEventListener('pointercancel', finishStroke);
    }

    // Bookmark, TOC & Notes Drawer Controls
    document.getElementById('reader-add-bookmark-btn').addEventListener('click', addBookmarkAtCurrentPosition);
    document.getElementById('reader-toc-btn').addEventListener('click', () => openDrawer('toc'));
    document.getElementById('footer-toc-btn').addEventListener('click', () => openDrawer('toc'));
    document.getElementById('close-drawer-btn').addEventListener('click', closeDrawer);
    document.getElementById('drawer-backdrop').addEventListener('click', () => {
      closeDrawer();
      closeModals();
    });

    document.getElementById('tab-toc-btn').addEventListener('click', () => switchDrawerTab('toc'));
    document.getElementById('tab-bookmarks-btn').addEventListener('click', () => switchDrawerTab('bookmarks'));
    const tabNotesBtn = document.getElementById('tab-notes-btn');
    if (tabNotesBtn) {
      tabNotesBtn.addEventListener('click', () => switchDrawerTab('notes'));
    }

    let tocSearchTimer = null;
    document.getElementById('toc-search-input').addEventListener('input', (e) => {
      state.tocSearchQuery = e.target.value;
      if (tocSearchTimer) clearTimeout(tocSearchTimer);
      tocSearchTimer = setTimeout(() => {
        tocSearchTimer = null;
        renderDrawerToc(true);
      }, 120);
    });

    // Reader Settings Popover Controls
    const settingsBtn = document.getElementById('reader-settings-btn');
    const settingsPopover = document.getElementById('reader-settings-popover');

    settingsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeJumpPagePopover();
      syncReaderViewportHeight();
      settingsPopover.classList.toggle('open');
    });

    const jumpPageBtn = document.getElementById('reader-jump-page-btn');
    if (jumpPageBtn) {
      jumpPageBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleJumpPagePopover();
      });
    }

    const footerJumpBtn = document.getElementById('footer-jump-page-btn');
    if (footerJumpBtn) {
      footerJumpBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openJumpPagePopover();
      });
    }

    const closeJumpBtn = document.getElementById('close-jump-page-btn');
    if (closeJumpBtn) {
      closeJumpBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeJumpPagePopover();
      });
    }

    const jumpPagePopover = document.getElementById('jump-page-popover');
    if (jumpPagePopover) {
      jumpPagePopover.addEventListener('click', (e) => e.stopPropagation());
    }

    const jumpPageForm = document.getElementById('jump-page-form');
    const jumpPageInput = document.getElementById('jump-page-input');
    const jumpPageSlider = document.getElementById('jump-page-slider');
    if (jumpPageSlider) {
      jumpPageSlider.addEventListener('input', (e) => {
        const val = parseInt(e.target.value, 10) || 1;
        if (jumpPageInput) jumpPageInput.value = String(val);
        const rangeEl = document.getElementById('jump-page-range-label');
        const total = parseInt(jumpPageSlider.max, 10) || 1;
        if (rangeEl) rangeEl.textContent = `${val} / ${total} 頁`;
      });
      jumpPageSlider.addEventListener('change', (e) => {
        jumpToReaderPage(e.target.value, { closePopover: false });
      });
    }
    if (jumpPageForm) {
      jumpPageForm.addEventListener('submit', (e) => {
        e.preventDefault();
        e.stopPropagation();
        jumpToReaderPage(jumpPageInput?.value);
      });
    }
    document.querySelectorAll('[data-jump-preset]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const info = getCurrentReaderPaginationInfo();
        const preset = btn.dataset.jumpPreset;
        let target = info.currentPage;
        if (preset === 'first') target = 1;
        else if (preset === 'last') target = info.totalPages;
        else if (preset === '-5') target = Math.max(1, info.currentPage - 5);
        else if (preset === '+5') target = Math.min(info.totalPages, info.currentPage + 5);
        if (jumpPageInput) jumpPageInput.value = String(target);
        jumpToReaderPage(target, { closePopover: false });
      });
    });

    const jumpChapterForm = document.getElementById('jump-chapter-form');
    const jumpChapterInput = document.getElementById('jump-chapter-input');
    if (jumpChapterForm) {
      jumpChapterForm.addEventListener('submit', (e) => {
        e.preventDefault();
        e.stopPropagation();
        jumpToReaderChapter(jumpChapterInput?.value);
      });
    }

    document.querySelectorAll('[data-dir-opt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setWritingMode(btn.dataset.dirOpt);
      });
    });

    document.querySelectorAll('[data-pdf-reflow-opt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setPdfViewMode(btn.dataset.pdfReflowOpt);
      });
    });

    document.querySelectorAll('[data-comic-mode-opt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setComicMode(btn.dataset.comicModeOpt);
      });
    });

    document.querySelectorAll('[data-comic-dir-opt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setComicDirection(btn.dataset.comicDirOpt);
      });
    });

    document.querySelectorAll('[data-comic-fit-opt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setComicFit(btn.dataset.comicFitOpt);
      });
    });

    const comicVolumeFlipCheckbox = document.getElementById('comic-volume-flip-checkbox');
    if (comicVolumeFlipCheckbox) {
      comicVolumeFlipCheckbox.addEventListener('change', (e) => {
        state.settings.comicVolumeFlip = Boolean(e.target.checked);
        updateComicModeUI();
        if (isComicScrollTrapActive()) {
          parkComicScrollTrap();
        } else if (isComicPagedMode()) {
          window.scrollTo({ top: 0, behavior: 'instant' });
        }
        pushCloudSync();
        showToast(
          state.settings.comicVolumeFlip
            ? '🔊 已開啟漫畫音量鍵翻頁'
            : '已關閉漫畫音量鍵翻頁（音量鍵將僅調整音量）'
        );
      });
    }

    document.querySelectorAll('[data-flip-opt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.settings.clickFlip = btn.dataset.flipOpt;
        applyReaderSettingsToDOM();
        pushCloudSync();
        const modeText =
          btn.dataset.flipOpt === 'both'
            ? '點右下一頁 / 點左上一頁'
            : btn.dataset.flipOpt === 'left_next'
            ? '點左下一頁 / 點右上一頁'
            : btn.dataset.flipOpt === 'next_only'
            ? '全頁點擊下一頁'
            : '已關閉點擊翻頁';
        showToast(`翻頁模式：${modeText}`);
      });
    });

    // Auto Page-Turning Controls (自動翻頁開關與間隔時間調整)
    const readerAutoFlipBtn = document.getElementById('reader-auto-flip-btn');
    if (readerAutoFlipBtn) {
      readerAutoFlipBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleAutoFlip();
      });
    }

    const settingsAutoFlipToggleBtn = document.getElementById('settings-auto-flip-toggle-btn');
    if (settingsAutoFlipToggleBtn) {
      settingsAutoFlipToggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleAutoFlip();
      });
    }

    const autoFlipSlider = document.getElementById('auto-flip-slider');
    const autoFlipInput = document.getElementById('auto-flip-interval-input');
    if (autoFlipSlider) {
      autoFlipSlider.addEventListener('input', (e) => {
        const val = normalizeAutoFlipInterval(e.target.value, getAutoFlipIntervalSec());
        if (autoFlipInput) autoFlipInput.value = String(val);
        const statusEl = document.getElementById('auto-flip-status-label');
        if (statusEl) {
          statusEl.textContent = state.autoFlipActive
            ? `進行中 · 每 ${formatAutoFlipIntervalLabel(val)}`
            : `已關閉 · ${formatAutoFlipIntervalLabel(val)}`;
        }
      });
      autoFlipSlider.addEventListener('change', (e) => {
        setAutoFlipInterval(e.target.value);
      });
    }

    if (autoFlipInput) {
      autoFlipInput.addEventListener('click', (e) => e.stopPropagation());
      autoFlipInput.addEventListener('change', (e) => {
        const nextSec = setAutoFlipInterval(e.target.value);
        autoFlipInput.value = String(nextSec);
      });
      autoFlipInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const nextSec = setAutoFlipInterval(autoFlipInput.value);
          autoFlipInput.value = String(nextSec);
        }
      });
    }

    const autoFlipDecBtn = document.getElementById('auto-flip-dec-btn');
    if (autoFlipDecBtn) {
      autoFlipDecBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        setAutoFlipInterval(getAutoFlipIntervalSec() - 1);
      });
    }

    const autoFlipIncBtn = document.getElementById('auto-flip-inc-btn');
    if (autoFlipIncBtn) {
      autoFlipIncBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        setAutoFlipInterval(getAutoFlipIntervalSec() + 1);
      });
    }

    document.querySelectorAll('[data-auto-flip-sec]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        setAutoFlipInterval(btn.dataset.autoFlipSec);
      });
    });

    document.querySelectorAll('[data-auto-flip-refresh]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        setAutoFlipRefreshEvery(btn.dataset.autoFlipRefresh);
      });
    });

    const manualGhostRefreshBtn = document.getElementById('manual-ghost-refresh-btn');
    if (manualGhostRefreshBtn) {
      manualGhostRefreshBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        manualGhostRefreshBtn.blur();
        document.getElementById('reader-settings-popover')?.classList.remove('open');
        triggerGhostRefresh({ delayMs: 20 });
      });
    }

    const readerGhostRefreshBtn = document.getElementById('reader-ghost-refresh-btn');
    if (readerGhostRefreshBtn) {
      readerGhostRefreshBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        readerGhostRefreshBtn.blur();
        triggerGhostRefresh({ delayMs: 20 });
      });
    }

    document.querySelectorAll('[data-theme-opt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.settings.theme = btn.dataset.themeOpt;
        applyReaderSettingsToDOM();
        pushCloudSync();
      });
    });

    document.querySelectorAll('[data-convert-opt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setConvertMode(btn.dataset.convertOpt);
      });
    });

    document.querySelectorAll('[data-font-opt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.settings.fontFamily = btn.dataset.fontOpt;
        applyReaderSettingsToDOM();
        pushCloudSync();
      });
    });

    document.getElementById('font-dec-btn').addEventListener('click', () => {
      state.settings.fontSize = Math.max(14, (state.settings.fontSize || 19) - 1);
      applyReaderSettingsToDOM();
      pushCloudSync();
    });

    document.getElementById('font-inc-btn').addEventListener('click', () => {
      state.settings.fontSize = Math.min(30, (state.settings.fontSize || 19) + 1);
      applyReaderSettingsToDOM();
      pushCloudSync();
    });

    document.querySelectorAll('[data-lh-opt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.settings.lineHeight = parseFloat(btn.dataset.lhOpt);
        applyReaderSettingsToDOM();
        pushCloudSync();
      });
    });

    document.querySelectorAll('[data-width-opt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.settings.maxWidth = parseInt(btn.dataset.widthOpt, 10);
        applyReaderSettingsToDOM();
        pushCloudSync();
      });
    });

    document.querySelectorAll('[data-eink-opt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setEinkMode(btn.dataset.einkOpt);
      });
    });

    document.querySelectorAll('[data-bottom-safe-opt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setBottomSafePx(btn.dataset.bottomSafeOpt);
      });
    });

    const readerFsBtn = document.getElementById('reader-fullscreen-btn');
    if (readerFsBtn) {
      readerFsBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleReaderFullscreen();
      });
    }

    const fsHudComicModeBtn = document.getElementById('fullscreen-hud-comic-mode-btn');
    if (fsHudComicModeBtn) {
      fsHudComicModeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        cycleComicViewMode();
      });
    }

    const fsHudComicFitBtn = document.getElementById('fullscreen-hud-comic-fit-btn');
    if (fsHudComicFitBtn) {
      fsHudComicFitBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        cycleComicFitMode();
      });
    }

    const fsHudInfo = document.getElementById('fullscreen-hud-info');
    if (fsHudInfo) {
      fsHudInfo.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleJumpPagePopover();
      });
    }

    const fsHudAutoFlipBtn = document.getElementById('fullscreen-hud-auto-flip-btn');
    if (fsHudAutoFlipBtn) {
      fsHudAutoFlipBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleAutoFlip();
      });
    }

    const fsHudJumpBtn = document.getElementById('fullscreen-hud-jump-btn');
    if (fsHudJumpBtn) {
      fsHudJumpBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleJumpPagePopover();
      });
    }

    const fsHudGhostRefreshBtn = document.getElementById('fullscreen-hud-ghost-refresh-btn');
    if (fsHudGhostRefreshBtn) {
      fsHudGhostRefreshBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        fsHudGhostRefreshBtn.blur();
        triggerGhostRefresh({ delayMs: 20 });
      });
    }

    const fsHudExitBtn = document.getElementById('fullscreen-hud-exit-btn');
    if (fsHudExitBtn) {
      fsHudExitBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        setReaderFullscreen(false);
      });
    }

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.autoFlipActive) {
        resetAutoFlipCountdown();
      }
    });

    const syncNativeFsExit = () => {
      syncReaderViewportHeight();
      const isNativeFs = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
      if (!isNativeFs && state.nativeFullscreenEntered && state.readerFullscreen) {
        state.nativeFullscreenEntered = false;
        state.readerFullscreen = false;
        applyReaderSettingsToDOM();
        if (isComicBookActive() && state.currentComicPages.length > 0) {
          scheduleComicSvgRefresh();
        }
      }
    };
    document.addEventListener('fullscreenchange', syncNativeFsExit);
    document.addEventListener('webkitfullscreenchange', syncNativeFsExit);
    window.addEventListener('resize', () => {
      syncReaderViewportHeight();
      updateReaderPageIndicator();
      scheduleHandwritingSvgSync();
      if (state.readerFullscreen) updateFullscreenHUDInfo();
      if (state.readerFullscreen && isComicBookActive() && state.currentComicPages.length > 0) {
        scheduleComicSvgRefresh();
      }
    });
    window.addEventListener('orientationchange', () => {
      setTimeout(() => {
        syncReaderViewportHeight();
        updateReaderPageIndicator();
        scheduleHandwritingSvgSync();
        if (state.readerFullscreen) updateFullscreenHUDInfo();
        if (state.readerFullscreen && isComicBookActive() && state.currentComicPages.length > 0) {
          scheduleComicSvgRefresh();
        }
      }, 150);
    });

    const stylusOnlyCb = document.getElementById('eink-stylus-only-checkbox');
    if (stylusOnlyCb) {
      stylusOnlyCb.addEventListener('change', (e) => {
        state.settings.einkStylusOnly = Boolean(e.target.checked);
        applyReaderSettingsToDOM();
        pushCloudSync();
        showToast(
          state.settings.einkStylusOnly
            ? '✍️ 已開啟「BOOX 電磁筆防誤觸」：手寫時僅感壓筆會畫線，手指維持滑動'
            : '已關閉電磁筆防誤觸限制'
        );
      });
    }

    document.querySelectorAll('[data-turner-opt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.settings.pageTurnerMode = btn.dataset.turnerOpt;
        applyReaderSettingsToDOM();
        pushCloudSync();
        const desc =
          btn.dataset.turnerOpt === 'swapped'
            ? '反轉對調（適合左手握持翻頁器）'
            : btn.dataset.turnerOpt === 'chapter'
            ? '左右鍵直接切換整章'
            : '標準頁內翻頁（章末自動接下一章）';
        showToast(`🎮 翻頁器模式：${desc}`);
      });
    });

    document.querySelectorAll('[data-micro-grip-opt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.settings.microGripMode = btn.dataset.microGripOpt || 'standard';
        applyReaderSettingsToDOM();
        pushCloudSync();
        const desc =
          state.settings.microGripMode === 'right_hand'
            ? '右手直握 (A/B/R1 下一頁，X/Y/R2 上一頁)'
            : state.settings.microGripMode === 'left_hand'
            ? '左手直握 (L1/↓ 下一頁，L2/↑ 上一頁)'
            : '標準橫握 (A/R1/R2/↓ 下一頁，B/L1/L2/↑ 上一頁)';
        showToast(`✋ 8BitDo Micro 握法：${desc}`);
      });
    });

    window.addEventListener('gamepadconnected', (e) => {
      startGamepadLoopIfNeeded();
      const name = (e?.gamepad?.id || '8BitDo Micro').slice(0, 32);
      showToast(`🎮 已偵測到手把連線：${name}（D/S 模式可直接翻頁）`);
    });
    window.addEventListener('gamepaddisconnected', () => {
      startGamepadLoopIfNeeded();
    });

    const learnNextBtn = document.getElementById('learn-turner-next-btn');
    if (learnNextBtn) {
      learnNextBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.learningTurnerTarget = state.learningTurnerTarget === 'next' ? null : 'next';
        updateEinkAndTurnerUI();
        if (state.learningTurnerTarget) {
          startGamepadLoopIfNeeded();
          showToast('請立即按下 8BitDo Micro / 藍牙翻頁器的「下一頁」按鈕進行配對...');
        }
      });
    }

    const learnPrevBtn = document.getElementById('learn-turner-prev-btn');
    if (learnPrevBtn) {
      learnPrevBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.learningTurnerTarget = state.learningTurnerTarget === 'prev' ? null : 'prev';
        updateEinkAndTurnerUI();
        if (state.learningTurnerTarget) {
          startGamepadLoopIfNeeded();
          showToast('請立即按下 8BitDo Micro / 藍牙翻頁器的「上一頁」按鈕進行配對...');
        }
      });
    }

    const learnRefreshBtn = document.getElementById('learn-turner-refresh-btn');
    if (learnRefreshBtn) {
      learnRefreshBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.learningTurnerTarget = state.learningTurnerTarget === 'refresh' ? null : 'refresh';
        updateEinkAndTurnerUI();
        if (state.learningTurnerTarget) {
          startGamepadLoopIfNeeded();
          showToast('請立即按下 8BitDo Micro / 藍牙翻頁器的「刷殘影」按鈕進行配對...');
        }
      });
    }

    const resetTurnerBtn = document.getElementById('reset-turner-keys-btn');
    if (resetTurnerBtn) {
      resetTurnerBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.learningTurnerTarget = null;
        state.settings.pageTurnerNextKey = '';
        state.settings.pageTurnerPrevKey = '';
        state.settings.pageTurnerRefreshKey = '';
        updateEinkAndTurnerUI();
        pushCloudSync();
        showToast('已清除自訂翻頁器按鍵綁定，恢復預設鍵位');
      });
    }

    // NAS Connection & Sync Settings Modal
    document.getElementById('nas-settings-btn').addEventListener('click', openNasModal);
    document.getElementById('close-nas-modal-btn').addEventListener('click', closeModals);
    document.getElementById('cancel-nas-modal-btn').addEventListener('click', closeModals);

    document.getElementById('test-webdav-btn').addEventListener('click', async () => {
      const resSpan = document.getElementById('webdav-test-result');
      resSpan.textContent = '連線測試中...';
      resSpan.style.color = 'var(--text-secondary)';

      const inputUrl = document.getElementById('webdav-url-input').value.trim();
      const inputUser = document.getElementById('webdav-user-input').value.trim();
      const inputPass = document.getElementById('webdav-pass-input').value;
      const inputPath = document.getElementById('webdav-path-input').value.trim() || '/';

      if (!inputUrl) {
        resSpan.textContent = '❌ 請先輸入 WebDAV 伺服器網址';
        resSpan.style.color = 'var(--accent)';
        return;
      }

      // If NAS backend server is available, test via backend proxy
      if (state.serverAvailable) {
        try {
          const payload = {
            webdavUrl: inputUrl,
            webdavUsername: inputUser,
            webdavPassword: inputPass,
            webdavBasePath: inputPath
          };
          const res = await apiFetch('/api/webdav/test', {
            method: 'POST',
            body: JSON.stringify(payload)
          });
          resSpan.textContent = `✅ ${res.message}`;
          resSpan.style.color = 'var(--success)';
        } catch (err) {
          resSpan.textContent = `❌ ${err.message}`;
          resSpan.style.color = 'var(--accent)';
        }
        return;
      }

      // If running on static GitHub Pages without backend: test directly from browser
      const tempCfg = {
        webdavUrl: inputUrl,
        webdavUsername: inputUser,
        webdavPassword:
          inputPass === '********' ? state.webdavConfig.webdavPassword : inputPass,
        webdavBasePath: inputPath
      };
      const targetUrl = buildDirectWebdavUrl('/', true, tempCfg);

      try {
        const res = await fetch(targetUrl, {
          method: 'PROPFIND',
          headers: getDirectWebdavHeaders(
            {
              Depth: '1',
              'Content-Type': 'application/xml; charset=utf-8'
            },
            tempCfg
          )
        });

        if (res.ok || res.status === 207) {
          const foundBooks = await listDirectWebdavBooks('/', 0, 2, tempCfg, { bypassCache: true });
          resSpan.textContent = `✅ WebDAV 連線成功！在「${inputPath}」及子資料夾共偵測到 ${foundBooks.length} 本小說。`;
          resSpan.style.color = 'var(--success)';
        } else if (res.status === 405) {
          resSpan.textContent = `❌ HTTP 405：目標路徑 (${targetUrl}) 不支援 PROPFIND，請確認 WebDAV Server 已啟用。`;
          resSpan.style.color = 'var(--accent)';
        } else if (res.status === 401 || res.status === 403) {
          resSpan.textContent = `❌ HTTP ${res.status}：帳號或密碼錯誤，或「${inputUser}」無權限存取「${inputPath}」。`;
          resSpan.style.color = 'var(--accent)';
        } else if (res.status === 404) {
          resSpan.textContent = `❌ HTTP 404：找不到資料夾「${inputPath}」，請檢查路徑名稱是否正確。`;
          resSpan.style.color = 'var(--accent)';
        } else {
          resSpan.textContent = `❌ HTTP ${res.status} ${res.statusText}`;
          resSpan.style.color = 'var(--accent)';
        }
      } catch (err) {
        if (err.name === 'TypeError' && err.message.includes('fetch')) {
          resSpan.textContent = '';
          resSpan.appendChild(document.createTextNode('❌ 瀏覽器攔截了跨域或自簽憑證連線。'));
          resSpan.appendChild(document.createElement('br'));
          resSpan.appendChild(document.createTextNode('👉 '));
          if (/^https?:\/\//i.test(targetUrl)) {
            const link = document.createElement('a');
            link.href = targetUrl;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.style.cssText = 'color: var(--accent); text-decoration: underline; font-weight: 600;';
            link.textContent = `請點此在新分頁開啟 ${targetUrl}`;
            resSpan.appendChild(link);
          } else {
            resSpan.appendChild(document.createTextNode(targetUrl));
          }
          resSpan.appendChild(
            document.createTextNode(
              '，點選「進階 → 繼續前往」信任憑證並輸入帳密驗證；若仍受瀏覽器 CORS 限制，建議於 NAS 啟用 Docker 容器。'
            )
          );
        } else {
          resSpan.textContent = `❌ ${err.message}`;
        }
        resSpan.style.color = 'var(--accent)';
      }
    });

    document.getElementById('nas-config-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const newSyncKey = document.getElementById('sync-key-input').value.trim() || 'default';
      const newCustomApi = document.getElementById('custom-api-url-input').value.trim();
      const enableWebdav = document.getElementById('enable-webdav-checkbox').checked;
      const webdavUrl = document.getElementById('webdav-url-input').value.trim();
      const webdavUsername = document.getElementById('webdav-user-input').value.trim();
      const webdavPassword = document.getElementById('webdav-pass-input').value;
      const webdavBasePath = document.getElementById('webdav-path-input').value.trim() || '/';

      state.syncKey = newSyncKey;
      state.customApiUrl = newCustomApi;
      localStorage.setItem(STORAGE_KEYS.SYNC_KEY, newSyncKey);
      localStorage.setItem(STORAGE_KEYS.CUSTOM_API, newCustomApi);

      state.webdavConfig = {
        enableWebdav,
        webdavUrl,
        webdavUsername,
        webdavPassword:
          webdavPassword === '********' ? state.webdavConfig.webdavPassword : webdavPassword,
        webdavBasePath
      };
      localStorage.setItem(STORAGE_KEYS.WEBDAV_CFG, JSON.stringify(state.webdavConfig));

      if (state.serverAvailable || newCustomApi) {
        try {
          await apiFetch('/api/config', {
            method: 'POST',
            body: JSON.stringify({
              enableWebdav,
              webdavUrl,
              webdavUsername,
              webdavPassword,
              webdavBasePath
            })
          });
        } catch (_) {}
      }

      closeModals();
      clearDirectWebdavListCache();
      showToast('設定已儲存，正在重新同步書庫與閱讀進度...');
      await loadLibrary(state.currentPage, false, { syncMeta: true });
    });

    // Upload Book Modal
    document.getElementById('upload-book-btn').addEventListener('click', () => {
      document.getElementById('drawer-backdrop').classList.add('open');
      document.getElementById('upload-modal').classList.add('open');
    });
    document.getElementById('close-upload-modal-btn').addEventListener('click', closeModals);
    document.getElementById('cancel-upload-modal-btn').addEventListener('click', closeModals);

    document.getElementById('upload-book-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fileInput = document.getElementById('upload-file-input');
      const folderInput = document.getElementById('upload-folder-input');
      const submitBtn = document.getElementById('submit-upload-btn');

      if (!fileInput.files || fileInput.files.length === 0) return;
      const file = fileInput.files[0];
      const folder = folderInput.value.trim() || '個人上傳';

      submitBtn.disabled = true;
      submitBtn.textContent = '正在處理檔案...';

      try {
        const arrayBuffer = await file.arrayBuffer();

        if (state.serverAvailable) {
          // Convert ArrayBuffer to Base64 and upload to NAS /novels folder
          const bytes = new Uint8Array(arrayBuffer);
          let binary = '';
          const chunkSize = 0x8000;
          for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
          }
          const base64Data = btoa(binary);

          await apiFetch('/api/books/upload', {
            method: 'POST',
            body: JSON.stringify({
              filename: file.name,
              folder,
              base64Data
            })
          });

          showToast(`✅ 已成功上傳「${file.name}」至 NAS 書庫`);
          closeModals();
          fileInput.value = '';
          await loadLibrary();
        } else {
          // Pure static mode: parse in memory immediately without backend
          await ensureOpenCC().catch(() => {});
          const lowerFileName = file.name.toLowerCase();
          const ext = lowerFileName.endsWith('.epub')
            ? 'epub'
            : lowerFileName.endsWith('.cbz')
            ? 'cbz'
            : lowerFileName.endsWith('.pdf')
            ? 'pdf'
            : lowerFileName.endsWith('.azw3')
            ? 'azw3'
            : lowerFileName.endsWith('.mobi') || lowerFileName.endsWith('.azw')
            ? 'mobi'
            : 'txt';
          let parsed;
          if (ext === 'epub') {
            parsed = await parseEpubClient(arrayBuffer, file.name);
          } else if (ext === 'cbz') {
            parsed = await parseCbzClient(arrayBuffer, file.name);
          } else if (ext === 'pdf') {
            parsed = await parsePdfClient(arrayBuffer, file.name);
          } else if (ext === 'mobi' || ext === 'azw3') {
            parsed = parseMobiClient(arrayBuffer, file.name);
          } else {
            parsed = parseTxtClient(decodeArrayBufferClient(arrayBuffer), file.name);
          }

          const id = `local_${Date.now()}`;
          const memBook = {
            id,
            source: 'memory',
            relativePath: `${folder}/${file.name}`,
            filename: file.name,
            title: parsed.title,
            originalTitle: parsed.originalTitle,
            author: parsed.author,
            folder,
            originalFolder: folder,
            format: ext,
            isComic: Boolean(parsed.isComic),
            cbzZip: parsed.cbzZip || null,
            mangaRtl: parsed.mangaRtl !== undefined ? parsed.mangaRtl : true,
            comicPageCount: parsed.comicPageCount || null,
            rawPdfUrl: parsed.rawPdfUrl || null,
            size: file.size,
            mtime: new Date().toISOString(),
            totalChapters: parsed.totalChapters,
            totalWords: parsed.totalWords,
            chapters: parsed.chapters
          };

          state.inMemoryBooks.set(id, memBook);
          state.books.unshift({
            ...memBook,
            title: convertStr(memBook.originalTitle),
            folder: convertStr(memBook.originalFolder)
          });
          applyFolderEntriesToState(buildSortedFoldersListClient(state.books));

          closeModals();
          fileInput.value = '';
          renderLibrary();
          showToast(`✅ 已載入「${convertStr(memBook.originalTitle)}」`);
        }
      } catch (err) {
        showToast(`處理失敗：${err.message}`);
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = '開始上傳並解析';
      }
    });

    // Book Classification Pill Filters, Multi-Select Batch Tagging & Single-Book Status Modal
    document.querySelectorAll('#pub-status-tabs [data-pub-status]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedPubStatus = btn.dataset.pubStatus || 'ALL';
        state.currentPage = 1;
        if (state.serverAvailable) {
          loadLibrary(1);
        } else {
          renderLibrary();
        }
      });
    });

    document.querySelectorAll('#read-status-tabs [data-read-status]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedReadStatus = btn.dataset.readStatus || 'ALL';
        state.currentPage = 1;
        if (state.serverAvailable) {
          loadLibrary(1);
        } else {
          renderLibrary();
        }
      });
    });

    const toggleSelectBtn = document.getElementById('toggle-select-mode-btn');
    if (toggleSelectBtn) {
      toggleSelectBtn.addEventListener('click', () => {
        toggleSelectionMode();
      });
    }

    const selectAllBtn = document.getElementById('batch-select-all-btn');
    if (selectAllBtn) {
      selectAllBtn.addEventListener('click', () => {
        document.querySelectorAll('#books-grid .book-card[data-book-id]').forEach((el) => {
          state.selectedBookIds.add(el.dataset.bookId);
          el.classList.add('selected');
          const badge = el.querySelector('.book-select-badge');
          if (badge) badge.textContent = '✓';
          const action = el.querySelector('.book-read-action');
          if (action) action.textContent = '已選取';
        });
        renderBatchStatusBar();
      });
    }

    const cancelSelectBtn = document.getElementById('batch-cancel-select-btn');
    if (cancelSelectBtn) {
      cancelSelectBtn.addEventListener('click', () => {
        toggleSelectionMode(false);
      });
    }

    document.querySelectorAll('[data-batch-pub]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const ids = Array.from(state.selectedBookIds);
        if (ids.length === 0) {
          showToast('請先點選至少一本書籍');
          return;
        }
        const val = btn.dataset.batchPub || '';
        await applyBookStatusUpdate(ids, { pubStatus: val });
        showToast(
          val
            ? `✅ 已將 ${ids.length} 本書籍設為「${PUB_STATUS_LABELS[val]}」`
            : `✅ 已清除 ${ids.length} 本書籍的作品狀態標記`
        );
      });
    });

    document.querySelectorAll('[data-batch-read]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const ids = Array.from(state.selectedBookIds);
        if (ids.length === 0) {
          showToast('請先點選至少一本書籍');
          return;
        }
        const val = btn.dataset.batchRead || '';
        await applyBookStatusUpdate(ids, { readStatus: val });
        showToast(
          val
            ? `✅ 已將 ${ids.length} 本書籍設為「${READ_STATUS_LABELS[val]}」`
            : `✅ 已將 ${ids.length} 本書籍設為「依進度自動判定」`
        );
      });
    });

    document.querySelectorAll('#modal-pub-status-group [data-modal-pub]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!state.editingStatusBookId) return;
        const val = btn.dataset.modalPub || '';
        document.querySelectorAll('#modal-pub-status-group [data-modal-pub]').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        await applyBookStatusUpdate([state.editingStatusBookId], { pubStatus: val });
        showToast(val ? `作品狀態：${PUB_STATUS_LABELS[val]}` : '已恢復自動偵測作品狀態');
      });
    });

    document.querySelectorAll('#modal-read-status-group [data-modal-read]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!state.editingStatusBookId) return;
        const val = btn.dataset.modalRead || '';
        document.querySelectorAll('#modal-read-status-group [data-modal-read]').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        await applyBookStatusUpdate([state.editingStatusBookId], { readStatus: val });
        showToast(val ? `閱讀狀態：${READ_STATUS_LABELS[val]}` : '已恢復依進度自動判定');
      });
    });

    const closeStatusModalBtn = document.getElementById('close-status-modal-btn');
    if (closeStatusModalBtn) closeStatusModalBtn.addEventListener('click', closeModals);
    const closeStatusModalFooterBtn = document.getElementById('close-status-modal-footer-btn');
    if (closeStatusModalFooterBtn) closeStatusModalFooterBtn.addEventListener('click', closeModals);

    const offlineFilterBtn = document.getElementById('offline-filter-btn');
    if (offlineFilterBtn) {
      offlineFilterBtn.addEventListener('click', () => {
        state.offlineOnly = !state.offlineOnly;
        state.currentPage = 1;
        loadLibrary(1);
      });
    }

    const batchDownloadOfflineBtn = document.getElementById('batch-download-offline-btn');
    if (batchDownloadOfflineBtn) {
      batchDownloadOfflineBtn.addEventListener('click', async () => {
        const ids = Array.from(state.selectedBookIds);
        if (ids.length === 0) {
          showToast('請先點選至少一本書籍');
          return;
        }
        batchDownloadOfflineBtn.disabled = true;
        let successCount = 0;
        let failCount = 0;
        try {
          for (let i = 0; i < ids.length; i += 1) {
            const bookId = ids[i];
            const bookMeta =
              state.books.find((b) => b.id === bookId) ||
              state.offlineMetaMap.get(bookId) ||
              null;
            if (!bookMeta) {
              failCount += 1;
              continue;
            }
            if (state.offlineBookIds.has(bookId)) {
              successCount += 1;
              continue;
            }
            showToast(`正在下載離線快取 (${i + 1}/${ids.length})：${bookMeta.title}`);
            try {
              const buf = await fetchBookRawArrayBuffer(bookMeta);
              await saveBookToOfflineStore(bookMeta, buf);
              successCount += 1;
            } catch (err) {
              console.warn('批次離線快取失敗:', bookMeta.title, err);
              failCount += 1;
            }
          }
          renderStatusFilterTabs();
          renderBooksGrid();
          showToast(
            failCount > 0
              ? `💾 離線快取完成：成功 ${successCount} 本，失敗 ${failCount} 本`
              : `💾 已將 ${successCount} 本書籍存入離線書庫，可關閉網路省電閱讀`
          );
        } finally {
          batchDownloadOfflineBtn.disabled = false;
        }
      });
    }

    const closeDownloadModalBtn = document.getElementById('close-download-modal-btn');
    if (closeDownloadModalBtn) closeDownloadModalBtn.addEventListener('click', closeModals);
    const closeDownloadModalFooterBtn = document.getElementById('close-download-modal-footer-btn');
    if (closeDownloadModalFooterBtn) {
      closeDownloadModalFooterBtn.addEventListener('click', closeModals);
    }

    const downloadRawFileBtn = document.getElementById('download-raw-file-btn');
    if (downloadRawFileBtn) {
      downloadRawFileBtn.addEventListener('click', async () => {
        if (!state.downloadingBook) return;
        downloadRawFileBtn.disabled = true;
        try {
          await downloadBookRawToDevice(state.downloadingBook);
          showToast(`📄 已觸發下載「${state.downloadingBook.title}」原始檔案`);
        } catch (err) {
          showToast(`下載原始檔案失敗：${err.message || err}`);
        } finally {
          downloadRawFileBtn.disabled = false;
        }
      });
    }

    const saveOfflineCacheBtn = document.getElementById('save-offline-cache-btn');
    if (saveOfflineCacheBtn) {
      saveOfflineCacheBtn.addEventListener('click', async () => {
        if (!state.downloadingBook) return;
        const targetBook = state.downloadingBook;
        saveOfflineCacheBtn.disabled = true;
        const prevText = saveOfflineCacheBtn.textContent;
        saveOfflineCacheBtn.textContent = '⏳ 正在下載快取...';
        try {
          const buf = await fetchBookRawArrayBuffer(targetBook);
          await saveBookToOfflineStore(targetBook, buf);
          updateDownloadModalUI();
          renderStatusFilterTabs();
          renderBooksGrid();
          showToast(`💾 「${targetBook.title}」已存入離線書庫，可關掉 Wi-Fi 閱讀`);
        } catch (err) {
          showToast(`儲存離線快取失敗：${err.message || err}`);
        } finally {
          saveOfflineCacheBtn.disabled = false;
          saveOfflineCacheBtn.textContent = prevText;
          updateDownloadModalUI();
        }
      });
    }

    const removeOfflineCacheBtn = document.getElementById('remove-offline-cache-btn');
    if (removeOfflineCacheBtn) {
      removeOfflineCacheBtn.addEventListener('click', async () => {
        if (!state.downloadingBook) return;
        const targetBook = state.downloadingBook;
        try {
          await removeOfflineBook(targetBook.id);
          updateDownloadModalUI();
          renderStatusFilterTabs();
          if (state.offlineOnly) {
            await loadLibrary(1);
          } else {
            renderBooksGrid();
          }
          showToast(`🗑️ 已從離線書庫移除「${targetBook.title}」`);
        } catch (err) {
          showToast(`移除離線快取失敗：${err.message || err}`);
        }
      });
    }

    const clearAllOfflineBtn = document.getElementById('clear-all-offline-btn');
    if (clearAllOfflineBtn) {
      clearAllOfflineBtn.addEventListener('click', async () => {
        try {
          await clearAllOfflineBooks();
          updateDownloadModalUI();
          renderStatusFilterTabs();
          if (state.offlineOnly) {
            await loadLibrary(1);
          } else {
            renderBooksGrid();
          }
          showToast('🧹 已清空全部離線快取書籍');
        } catch (err) {
          showToast(`清空離線快取失敗：${err.message || err}`);
        }
      });
    }

    // Homepage Feature Overview Collapse/Expand Toggle
    const introSection = document.getElementById('feature-intro-section');
    const toggleIntroBtn = document.getElementById('toggle-feature-intro-btn');
    if (introSection && toggleIntroBtn) {
      const applyIntroCollapsedState = (collapsed) => {
        introSection.classList.toggle('collapsed', collapsed);
        toggleIntroBtn.setAttribute('aria-expanded', String(!collapsed));
        toggleIntroBtn.textContent = collapsed ? '▼ 展開簡介' : '▲ 收合簡介';
      };
      applyIntroCollapsedState(localStorage.getItem(STORAGE_KEYS.INTRO_COLLAPSED) === '1');
      toggleIntroBtn.addEventListener('click', () => {
        const nextCollapsed = !introSection.classList.contains('collapsed');
        localStorage.setItem(STORAGE_KEYS.INTRO_COLLAPSED, nextCollapsed ? '1' : '0');
        applyIntroCollapsedState(nextCollapsed);
      });
    }

    // Sync immediately before page unload or visibility hidden (mobile app switch)
    const flushProgressOnLeave = () => {
      if (!state.currentBook || !state.currentChapter) return;
      scheduleProgressSync(false);
      if (syncTimeout) {
        clearTimeout(syncTimeout);
        syncTimeout = null;
      }
      const record = state.progress[state.currentBook.id] || null;
      pushCloudSync(record, { keepalive: true });
    };
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushProgressOnLeave();
      }
    });
    window.addEventListener('pagehide', flushProgressOnLeave);
  }

  function openNasModal() {
    document.getElementById('sync-key-input').value = state.syncKey || 'default';
    document.getElementById('custom-api-url-input').value = state.customApiUrl || '';
    document.getElementById('enable-webdav-checkbox').checked = Boolean(
      state.webdavConfig.enableWebdav
    );
    document.getElementById('webdav-url-input').value = state.webdavConfig.webdavUrl || '';
    document.getElementById('webdav-user-input').value = state.webdavConfig.webdavUsername || '';
    document.getElementById('webdav-pass-input').value = state.webdavConfig.webdavPassword
      ? '********'
      : '';
    document.getElementById('webdav-path-input').value = state.webdavConfig.webdavBasePath || '/';
    document.getElementById('webdav-test-result').textContent = '';

    document.getElementById('drawer-backdrop').classList.add('open');
    document.getElementById('nas-modal').classList.add('open');
  }

  function closeModals() {
    document.getElementById('drawer-backdrop').classList.remove('open');
    document.getElementById('nas-modal').classList.remove('open');
    document.getElementById('upload-modal').classList.remove('open');
    const statusModal = document.getElementById('book-status-modal');
    if (statusModal) statusModal.classList.remove('open');
    const downloadModal = document.getElementById('download-book-modal');
    if (downloadModal) downloadModal.classList.remove('open');
    state.editingStatusBookId = null;
    state.downloadingBook = null;
  }

  // ==========================================================================
  // 12. Bootstrap Application
  // ==========================================================================
  document.addEventListener('DOMContentLoaded', () => {
    applyReaderSettingsToDOM();
    bindEvents();
    if ('serviceWorker' in navigator && window.isSecureContext) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
    hydrateLibrarySnapshot();
    startGamepadLoopIfNeeded();
    refreshOfflineCatalog()
      .then(() => {
        renderStatusFilterTabs();
      })
      .catch(() => {});
    loadLibrary(1, false, { syncMeta: true });
  });
})();
