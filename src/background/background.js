// Background page: owns the inference workers, the job scheduling, the
// saved-page cache and the connections to local helpers (the Fukidashi
// desktop app, a local LLM server, LibreTranslate).
//
// Privacy model: this page's CSP (see manifest.json) only allows connections
// to the extension itself and to loopback addresses. Image bytes are fetched
// by the content script inside the page that already displays them, so
// nothing here can reach the internet even by mistake.
import { loadSettings, saveSettings, langsFor, hostOf } from '../shared/settings.js';
import { listModels, assertLoopback, PRESETS, ollamaUnloadAll } from '../core/translate-llm.js';
import { translateTexts, findLocalLLM, forgetLocalLLM, probeNote } from '../core/translate.js';
import { keepText } from '../core/pipeline.js';
import { LANGS, mtRoute } from '../core/langs.js';
import * as cache from './cache.js';

// Bump when the pipeline changes in a way that makes old saved pages stale.
const PIPELINE_VERSION = 2;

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
let manifest = null; // what this build bundles (translation pairs, OCR engines)
async function getManifest() {
  if (!manifest) manifest = await fetch(browser.runtime.getURL('models/manifest.json')).then((r) => r.json());
  return manifest;
}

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

async function sha256(buf) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

// --- the desktop app (optional fast path) ------------------------------------
// When "npm run app" is running, pages are processed natively there: several
// times faster than WASM in the browser, and every language pair is available.
const appState = { at: 0, ok: false, info: null, error: '' };
async function appAvailable(settings, force = false) {
  if (settings.app.mode === 'off') return false;
  if (!force && Date.now() - appState.at < (appState.ok ? 30000 : 8000)) return appState.ok;
  appState.at = Date.now();
  try {
    const origin = assertLoopback(settings.app.url);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 1200);
    const res = await fetch(origin + '/api/health', { signal: ctl.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
    clearTimeout(timer);
    const info = await res.json();
    appState.ok = !!info && info.app === 'fukidashi';
    appState.info = appState.ok ? info : null;
    appState.error = '';
  } catch (e) {
    appState.ok = false;
    appState.info = null;
    appState.error = String(e?.message || e);
  }
  return appState.ok;
}

function fromBase64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

async function runViaApp(bytes, cfg) {
  const origin = assertLoopback(cfg.app.url);
  const body = { source: cfg.source, target: cfg.target, engine: cfg.engine, llm: cfg.llm, libre: cfg.libre, uppercase: cfg.uppercase, format: 'webp', context: cfg.context };
  const res = await fetch(origin + '/api/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-Fukidashi-Settings': encodeURIComponent(JSON.stringify(body)) },
    body: bytes,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || `desktop app answered ${res.status}`);
  if (data.unchanged) return { ok: true, unchanged: true, blocks: [], engine: 'app' };
  return { ok: true, bytes: fromBase64(data.image), mime: data.mime, blocks: data.blocks, engine: `app · ${data.engine}`, note: data.note, timings: data.timings };
}

// --- jobs -------------------------------------------------------------------
const stats = { queued: 0, done: 0, failed: 0, lastError: '', lastTimings: null, engine: '', note: '' };
let jobId = 0;
const inflight = new Map(); // cache key -> promise (same image requested twice)
const contexts = new Map(); // tabId -> last translated lines, for continuity between pages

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

const host = { builtin: (texts, source, target) => pools.mt.call('mt', { texts, source, target }) };

async function runInBrowser(bytes, mime, cfg) {
  const id = ++jobId;
  const det = pools.detect.pick(); // render must happen where the page was decoded
  const t0 = performance.now();
  try {
    const d = await det.call('detect', { id, bytes, mime, source: cfg.source }, [bytes]);
    const tD = performance.now();
    const read = await Promise.all(d.blocks.map((b) => pools.ocr.call('ocr', { input: b.ocr, source: cfg.source }, b.ocr.images.map((i) => i.data.buffer))));
    const tO = performance.now();
    const keep = [];
    read.forEach((r, i) => keepText(r.text, r.confidence, cfg.source) && keep.push(i));
    if (!keep.length) {
      det.call('discard', { id }).catch(() => {});
      return { ok: true, unchanged: true, blocks: [], engine: 'browser' };
    }
    const texts = keep.map((i) => read[i].text);
    const tr = await translateTexts(texts, cfg, host);
    const tT = performance.now();
    const items = keep.map((i, k) => ({ index: i, text: tr.translations[k], srcText: texts[k] }));
    const r = await det.call('render', { id, items, source: cfg.source, target: cfg.target, uppercase: cfg.uppercase });
    return {
      ok: true,
      bytes: r.bytes,
      mime: r.mime,
      engine: `browser · ${tr.engine}`,
      note: tr.note,
      blocks: keep.map((i, k) => ({ box: d.blocks[i].box, text: texts[k], confidence: read[i].confidence, translation: tr.translations[k] })),
      timings: { decode: d.timings.decode, detect: d.timings.detect, ocr: tO - tD, translate: tT - tO, render: performance.now() - tT, total: performance.now() - t0 },
    };
  } catch (e) {
    det.call('discard', { id }).catch(() => {});
    throw e;
  }
}

async function effective(sender) {
  const settings = await loadSettings();
  const site = hostOf(sender?.tab?.url || sender?.url || '');
  const { source, target } = langsFor(settings, site);
  const sig = [PIPELINE_VERSION, source, target, settings.engine, settings.engine === 'llm' ? settings.llm.model : '', settings.engine === 'libre' ? 'L' : '', settings.uppercase ? 'U' : 'u'].join('|');
  return { ...settings, source, target, sig, site };
}

// A page seen before is answered from the saved pages without reading it again.
async function lookup(url, sender) {
  const cfg = await effective(sender);
  if (cfg.source === cfg.target || !url || !/^https?:/.test(url)) return { hit: false };
  const hit = await cache.getByUrl(`${url}|${cfg.sig}`, cfg.cache.persist);
  return hit ? { hit: true, result: { ...hit, cached: true } } : { hit: false };
}

async function processImage(bytes, mime, url, sender) {
  const cfg = await effective(sender);
  if (cfg.source === cfg.target) return { ok: true, unchanged: true, blocks: [] };
  const key = (await sha256(bytes)) + '|' + cfg.sig;
  const urlKey = url && /^https?:/.test(url) ? `${url}|${cfg.sig}` : null;
  const hit = await cache.get(key, cfg.cache.persist);
  if (hit) {
    if (urlKey) cache.linkUrl(urlKey, key, cfg.cache.persist);
    return { ...hit, cached: true };
  }
  if (inflight.has(key)) {
    // same picture under another address: wait for the first one, remember this address too
    const r = await inflight.get(key);
    if (urlKey) cache.linkUrl(urlKey, key, cfg.cache.persist);
    return r;
  }

  stats.queued++;
  updateBadge();
  touch();
  const tabId = sender?.tab?.id;
  const p = (async () => {
    await slot();
    try {
      cfg.context = contexts.get(tabId) || [];
      let result;
      if (await appAvailable(cfg)) {
        try {
          result = await runViaApp(bytes.slice(0), cfg);
        } catch (e) {
          console.warn('[fukidashi] desktop app failed, translating in the browser instead:', e);
          appState.ok = false;
          appState.at = Date.now();
        }
      }
      if (!result) result = await runInBrowser(bytes, mime, cfg);
      if (result.blocks?.length && tabId != null) contexts.set(tabId, result.blocks.map((b) => b.translation).slice(-8));
      if (result.timings) stats.lastTimings = { ...result.timings, blocks: result.blocks.length };
      stats.engine = result.engine || '';
      stats.lastBlocks = (result.blocks || []).map((b) => ({ text: b.text, translation: b.translation }));
      stats.note = result.note || '';
      const saved = { ok: true, unchanged: !!result.unchanged, bytes: result.bytes, mime: result.mime, blocks: result.blocks, engine: result.engine };
      await cache.put(key, saved, { persist: cfg.cache.persist, maxBytes: cfg.cache.maxMB * 1048576 });
      if (urlKey) cache.linkUrl(urlKey, key, cfg.cache.persist);
      stats.done++;
      return saved;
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
browser.tabs.onRemoved.addListener((id) => contexts.delete(id));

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

async function tellHost(hostname, msg) {
  for (const t of await browser.tabs.query({})) if (hostOf(t.url || '') === hostname) tellTab(t.id, msg);
}

// What can translate source -> target right now, for the popup and options page.
async function capabilities(settings, site) {
  const { source, target } = langsFor(settings, site);
  const m = await getManifest();
  const app = await appAvailable(settings);
  const llm = settings.engine === 'builtin' || settings.engine === 'libre' ? null : await findLocalLLM(settings.llm, { source, target }).catch(() => null);
  const builtinHere = !!mtRoute(source, target, m.mtPairs);
  const builtinApp = app && !!mtRoute(source, target, appState.info?.mtPairs || []);
  const ocrHere = LANGS[source]?.ocr === 'manga-ocr' || m.ocr.includes(LANGS[source]?.ocr);
  let problem = '';
  if (source === target) problem = 'Source and target language are the same.';
  else if (!app && !ocrHere) problem = `This build cannot read ${LANGS[source].name}. Run "npm run fetch-models" and rebuild, or start the desktop app.`;
  else if (!llm && settings.engine !== 'libre' && !builtinHere && !builtinApp) problem = `No built-in model translates ${LANGS[source].name} → ${LANGS[target].name}. Start a local LLM (see Settings) for this pair.`;
  return { source, target, app, appInfo: appState.info, llm, probeNote, builtin: builtinHere || builtinApp, problem, manifest: m };
}

browser.runtime.onMessage.addListener((msg, sender) => {
  switch (msg?.type) {
    case 'hello':
      return loadSettings().then((s) => {
        const site = hostOf(sender.tab?.url || sender.url || '');
        return { settings: s, auto: !!s.autoSites[site], host: site };
      });
    case 'lookup':
      return lookup(msg.url, sender).catch(() => ({ hit: false }));
    case 'translate':
      return processImage(msg.bytes, msg.mime, msg.url, sender).catch((e) => ({ ok: false, error: String(e?.message || e) }));
    case 'status':
      return loadSettings().then(async (settings) => ({
        settings,
        stats,
        cache: { ...cache.stats, ...(msg.full ? await cache.usage() : {}) },
        caps: await capabilities(settings, msg.host || ''),
        workers: { detect: pools.detect.workers.length, ocr: pools.ocr.workers.length, mt: pools.mt.workers.length },
      }));
    case 'set-settings':
      forgetLocalLLM();
      appState.at = 0;
      return saveSettings(msg.patch);
    case 'set-langs':
      // remembered per site, and used as the default for sites not seen yet
      return loadSettings().then(async (s) => {
        const patch = { source: msg.source, target: msg.target };
        if (msg.host) patch.siteLangs = { ...s.siteLangs, [msg.host]: { source: msg.source, target: msg.target } };
        const next = await saveSettings(patch);
        if (msg.host) tellHost(msg.host, { type: 'reset' });
        return next;
      });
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
        tellHost(msg.host, { type: msg.on ? 'activate' : 'deactivate' });
        return true;
      });
    case 'llm-models':
      return listModels(msg.llm).then(
        (models) => ({ ok: true, models }),
        (e) => ({ ok: false, error: String(e?.message || e) }),
      );
    case 'llm-presets':
      return Promise.resolve(PRESETS);
    case 'check-url':
      try {
        assertLoopback(msg.url);
        return Promise.resolve({ ok: true });
      } catch (e) {
        return Promise.resolve({ ok: false, error: e.message });
      }
    case 'llm-off':
      // free the memory an LLM is holding; the desktop app does it if it is running
      return loadSettings()
        .then(async (s) => {
          if (await appAvailable(s)) {
            const r = await fetch(assertLoopback(s.app.url) + '/api/llm-off', { method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer' }).then((x) => x.json());
            return { ok: true, unloaded: r.unloaded || [] };
          }
          if (s.llm.api !== 'ollama') return { ok: false, error: 'Only Ollama can be switched off from here.' };
          return { ok: true, unloaded: await ollamaUnloadAll(s.llm.url) };
        })
        .catch((e) => ({ ok: false, error: String(e?.message || e) }));
    case 'clear-cache':
      return cache.clear().then(() => true);
    case 'warmup':
      return effective(sender).then((cfg) => {
        touch();
        return Promise.all([
          pools.detect.call('warmup', { what: ['detect'] }),
          pools.ocr.call('warmup', { what: ['ocr'], source: msg.source || cfg.source }),
          pools.mt.call('warmup', { what: ['mt'], source: msg.source || cfg.source, target: msg.target || cfg.target }),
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
