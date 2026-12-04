// Background page: owns the inference worker, the job queue, the result
// cache and (optionally) the connection to a local LLM server.
//
// Privacy model: this page's CSP (see manifest.json) only allows connections
// to the extension itself and to loopback addresses. Image bytes are fetched
// by the content script inside the page that already displays them, so
// nothing here can reach the internet even by mistake.
import { loadSettings, saveSettings, hostOf } from '../shared/settings.js';
import { llmTranslate, listModels, assertLoopback } from '../core/translate-llm.js';

// --- worker pools -----------------------------------------------------------
// Firefox gives extension pages no SharedArrayBuffer, so ONNX Runtime runs
// single-threaded. To use more than one core, several workers run side by
// side: page detection, per-bubble OCR and translation each get their own.
class WorkerHandle {
  constructor(onDead) {
    this.load = 0;
    this.rid = 0;
    this.pending = new Map();
    this.chain = Promise.resolve();
    this.w = new Worker(browser.runtime.getURL('worker.js'), { type: 'module' });
    this.w.onmessage = (ev) => {
      const { rid, ok, result, error } = ev.data;
      const p = this.pending.get(rid);
      if (!p) return;
      this.pending.delete(rid);
      ok ? p.resolve(result) : p.reject(new Error(error));
    };
    this.w.onerror = (e) => {
      console.error('[fukidashi] worker crashed', e.message || e);
      for (const p of this.pending.values()) p.reject(new Error('worker crashed: ' + (e.message || 'unknown')));
      this.pending.clear();
      this.dead = true;
      onDead(this);
    };
  }
  // one task at a time per worker
  call(method, params, transfer = []) {
    this.load++;
    const run = this.chain.then(
      () =>
        new Promise((resolve, reject) => {
          if (this.dead) return reject(new Error('worker is gone'));
          const id = ++this.rid;
          this.pending.set(id, { resolve, reject });
          this.w.postMessage({ rid: id, method, params }, transfer);
        }),
    );
    this.chain = run.catch(() => {});
    return run.finally(() => this.load--);
  }
  terminate() {
    this.dead = true;
    this.w.terminate();
  }
}

class Pool {
  constructor(max) {
    this.max = max;
    this.workers = [];
  }
  pick() {
    const idle = this.workers.find((w) => w.load === 0);
    if (idle) return idle;
    if (this.workers.length < this.max) {
      const w = new WorkerHandle((dead) => (this.workers = this.workers.filter((x) => x !== dead)));
      this.workers.push(w);
      return w;
    }
    return this.workers.reduce((a, b) => (b.load < a.load ? b : a));
  }
  call(method, params, transfer) {
    return this.pick().call(method, params, transfer);
  }
  get busy() {
    return this.workers.some((w) => w.load > 0);
  }
  shutdown() {
    for (const w of this.workers) w.terminate();
    this.workers = [];
  }
}

const cores = navigator.hardwareConcurrency || 4;
const SIZES = cores >= 16 ? { detect: 2, ocr: 4 } : cores >= 8 ? { detect: 1, ocr: 3 } : { detect: 1, ocr: 2 };
const pools = { detect: new Pool(SIZES.detect), ocr: new Pool(SIZES.ocr), mt: new Pool(1) };

// Free the models' memory when nothing has been translated for a while.
const IDLE_MS = 5 * 60 * 1000;
let idleTimer = 0;
function touch() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (Object.values(pools).some((p) => p.busy)) return touch();
    for (const p of Object.values(pools)) p.shutdown();
  }, IDLE_MS);
}

// --- result cache (memory, LRU) ---------------------------------------------
const CACHE_MAX = 60;
const cache = new Map();
function cacheGet(k) {
  const v = cache.get(k);
  if (v) {
    cache.delete(k);
    cache.set(k, v);
  }
  return v;
}
function cacheSet(k, v) {
  cache.set(k, v);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

async function sha256(buf) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

// --- jobs -------------------------------------------------------------------
const stats = { queued: 0, done: 0, failed: 0, lastError: '', lastTimings: null, engineNote: '' };
let jobId = 0;
const inflight = new Map(); // cache key -> promise (same image requested twice)

// As many pages in flight as there are detector workers (+1 so OCR of one
// page overlaps detection of the next).
let running = 0;
const waiters = [];
async function slot() {
  if (running >= SIZES.detect + 1) await new Promise((r) => waiters.push(r));
  running++;
}
function release() {
  running--;
  const next = waiters.shift();
  if (next) next();
}

function updateBadge() {
  const n = stats.queued;
  browser.browserAction.setBadgeText({ text: n ? String(n) : '' });
  browser.browserAction.setBadgeBackgroundColor({ color: '#d6336c' });
}

const JA = /[぀-ヿ㐀-鿿]/;

async function translateTexts(texts, settings) {
  const { direction, engine, llm } = settings;
  let out = texts.map(() => null);
  stats.engineNote = '';
  if (engine === 'llm') {
    try {
      out = await llmTranslate(texts, { ...llm, direction });
      const missing = out.filter((s) => !s).length;
      if (missing) stats.engineNote = `LLM skipped/refused ${missing} line(s); built-in translator used for those.`;
    } catch (e) {
      console.warn('[fukidashi] local LLM failed, using built-in translator:', e);
      stats.engineNote = `Local LLM unavailable (${e.message}); built-in translator used.`;
    }
  }
  const todo = out.map((s, i) => (s ? -1 : i)).filter((i) => i >= 0);
  if (todo.length) {
    const mt = await pools.mt.call('mt', { texts: todo.map((i) => texts[i]), direction });
    todo.forEach((i, k) => (out[i] = mt[k]));
  }
  return out;
}

async function runJob(bytes, mime, settings) {
  const id = ++jobId;
  const det = pools.detect.pick(); // render must happen where the page was decoded
  const t0 = performance.now();
  try {
    const d = await det.call('detect', { id, bytes, mime }, [bytes]);
    const tD = performance.now();
    const read = await Promise.all(d.blocks.map((b) => pools.ocr.call('ocr', { crop: b.crop }, [b.crop.data.buffer])));
    const tO = performance.now();
    // Only translate what is actually Japanese; romaji, numbers and
    // unreadable scribbles stay untouched on the page.
    const keep = [];
    read.forEach((r, i) => {
      if (r.text && r.confidence >= 0.3 && (settings.direction !== 'ja-en' || JA.test(r.text))) keep.push(i);
    });
    if (!keep.length) {
      det.call('discard', { id }).catch(() => {});
      return { ok: true, unchanged: true, blocks: [] };
    }
    const texts = keep.map((i) => read[i].text);
    const translations = await translateTexts(texts, settings);
    const tT = performance.now();
    const items = keep.map((i, k) => ({ index: i, text: translations[k], srcLen: Array.from(texts[k]).length }));
    const r = await det.call('render', { id, items, style: { uppercase: settings.uppercase } });
    stats.lastTimings = {
      decode: d.timings.decode,
      detect: d.timings.detect,
      ocr: tO - tD,
      translate: tT - tO,
      render: performance.now() - tT,
      total: performance.now() - t0,
      blocks: keep.length,
    };
    return {
      ok: true,
      bytes: r.bytes,
      mime: r.mime,
      blocks: keep.map((i, k) => ({ box: d.blocks[i].box, text: texts[k], confidence: read[i].confidence, translation: translations[k] })),
    };
  } catch (e) {
    det.call('discard', { id }).catch(() => {});
    throw e;
  }
}

async function processImage(bytes, mime) {
  const settings = await loadSettings();
  const sig = [settings.direction, settings.engine, settings.engine === 'llm' ? settings.llm.model : '', settings.uppercase ? 'U' : 'u'].join('|');
  const key = (await sha256(bytes)) + '|' + sig;
  const hit = cacheGet(key);
  if (hit) return { ...hit, cached: true };
  if (inflight.has(key)) return inflight.get(key);

  stats.queued++;
  updateBadge();
  touch();
  const p = (async () => {
    await slot();
    try {
      const result = await runJob(bytes, mime, settings);
      cacheSet(key, result);
      stats.done++;
      return result;
    } catch (e) {
      stats.failed++;
      stats.lastError = String(e?.message || e);
      throw e;
    } finally {
      release();
      stats.queued--;
      updateBadge();
      inflight.delete(key);
      touch();
    }
  })();
  inflight.set(key, p);
  return p;
}

// --- messaging --------------------------------------------------------------
async function activeTab() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function tellTab(tabId, msg) {
  // all frames: readers are often embedded in iframes
  try {
    await browser.tabs.sendMessage(tabId, msg);
  } catch (e) {
    console.debug('[fukidashi] no content script in tab', e?.message);
  }
}

browser.runtime.onMessage.addListener((msg, sender) => {
  switch (msg?.type) {
    case 'hello':
      return loadSettings().then((s) => {
        const host = hostOf(sender.tab?.url || sender.url || '');
        return { settings: s, auto: !!s.autoSites[host], host };
      });
    case 'translate':
      return processImage(msg.bytes, msg.mime).catch((e) => ({ ok: false, error: String(e?.message || e) }));
    case 'status':
      return Promise.all([loadSettings(), pools.detect.workers[0] ? pools.detect.workers[0].call('info').catch(() => null) : null]).then(([settings, info]) => ({
        settings,
        stats,
        info,
        cacheSize: cache.size,
        workers: { detect: pools.detect.workers.length, ocr: pools.ocr.workers.length, mt: pools.mt.workers.length },
      }));
    case 'set-settings':
      return saveSettings(msg.patch);
    case 'translate-tab':
      return activeTab().then((t) => t && tellTab(t.id, { type: 'activate', once: true }));
    case 'toggle-original':
      return activeTab().then((t) => t && tellTab(t.id, { type: 'toggle-original' }));
    case 'set-auto':
      return loadSettings().then(async (s) => {
        const autoSites = { ...s.autoSites };
        if (msg.on) autoSites[msg.host] = true;
        else delete autoSites[msg.host];
        await saveSettings({ autoSites });
        const tabs = await browser.tabs.query({});
        for (const t of tabs) if (hostOf(t.url || '') === msg.host) tellTab(t.id, { type: msg.on ? 'activate' : 'deactivate' });
        return true;
      });
    case 'llm-models':
      return listModels(msg.llm).then(
        (models) => ({ ok: true, models }),
        (e) => ({ ok: false, error: String(e?.message || e) }),
      );
    case 'llm-check':
      try {
        assertLoopback(msg.url);
        return Promise.resolve({ ok: true });
      } catch (e) {
        return Promise.resolve({ ok: false, error: e.message });
      }
    case 'clear-cache':
      cache.clear();
      return Promise.resolve(true);
    case 'warmup':
      return loadSettings().then((s) => {
        touch();
        return Promise.all([
          pools.detect.call('warmup', { what: ['detect'] }),
          pools.ocr.call('warmup', { what: ['ocr'] }),
          pools.mt.call('warmup', { what: ['mt'], direction: s.direction }),
        ]).then(() => true);
      });
  }
});

// --- context menu & keyboard shortcuts --------------------------------------
browser.contextMenus.create({ id: 'fkd-image', title: 'Translate this image (Fukidashi)', contexts: ['image'] });
browser.contextMenus.create({ id: 'fkd-page', title: 'Translate manga on this page (Fukidashi)', contexts: ['page'] });
browser.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab) return;
  if (info.menuItemId === 'fkd-image') {
    browser.tabs.sendMessage(tab.id, { type: 'translate-image', srcUrl: info.srcUrl, targetElementId: info.targetElementId }, { frameId: info.frameId });
  } else if (info.menuItemId === 'fkd-page') tellTab(tab.id, { type: 'activate', once: true });
});

browser.commands.onCommand.addListener(async (cmd) => {
  const tab = await activeTab();
  if (!tab) return;
  if (cmd === 'translate-page') tellTab(tab.id, { type: 'activate', once: true });
  if (cmd === 'toggle-original') tellTab(tab.id, { type: 'toggle-original' });
});

updateBadge();
