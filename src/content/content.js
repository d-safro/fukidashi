// Content script: finds manga-sized images, hands their bytes to the
// background page and swaps in the translated rendering.
//
// The image bytes are read here, in the page that is already displaying the
// image (normally straight from the browser cache). They are passed to the
// extension's own background page and nowhere else.

const ATTR = 'data-fukidashi';
const state = new WeakMap(); // img -> { status, key, orig, url, showingOriginal }
const byKey = new Map(); // source url -> { url (blob), blocks } translated results in this document
const tracked = new Set();

let settings = null;
let active = false;
let showOriginals = false;
let io = null;
let mo = null;
const counters = { working: 0, done: 0, failed: 0, total: 0, cached: 0 };

// --- status toast -----------------------------------------------------------
let toastEl = null;
let toastTimer = 0;
function toast(text, { sticky = false } = {}) {
  if (window.top !== window) return; // only the top frame shows status
  if (!toastEl) {
    const host = document.createElement('div');
    host.setAttribute(ATTR + '-ui', '');
    host.style.cssText = 'all:initial;position:fixed;right:14px;bottom:14px;z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'closed' });
    toastEl = document.createElement('div');
    toastEl.style.cssText =
      'font:600 12px/1.3 system-ui,sans-serif;color:#fff;background:rgba(24,24,28,.92);padding:7px 11px;border-radius:8px;' +
      'box-shadow:0 2px 10px rgba(0,0,0,.35);transition:opacity .25s;opacity:0;max-width:320px;';
    root.appendChild(toastEl);
    (document.body || document.documentElement).appendChild(host);
  }
  toastEl.textContent = text;
  toastEl.style.opacity = '1';
  clearTimeout(toastTimer);
  if (!sticky) toastTimer = setTimeout(() => (toastEl.style.opacity = '0'), 2600);
}

function reportProgress() {
  if (counters.working > 0) toast(`Fukidashi · translating… ${counters.done}/${counters.total}`, { sticky: true });
  else if (counters.total) toast(`Fukidashi · ${counters.done} page${counters.done === 1 ? '' : 's'} translated` + (counters.cached ? ` (${counters.cached} from saved pages)` : '') + (counters.failed ? `, ${counters.failed} failed` : ''));
}

// --- image selection --------------------------------------------------------
function sourceOf(img) {
  return img.currentSrc || img.src || '';
}

function eligible(img) {
  if (!img.isConnected || !img.complete || !img.naturalWidth) return false;
  if (img.naturalWidth < settings.minWidth || img.naturalHeight < settings.minHeight) return false;
  const r = img.getBoundingClientRect();
  if (r.width < 120 || r.height < 120) return false;
  return /^(https?:|blob:|data:image\/)/.test(sourceOf(img));
}

// --- reading the pixels -----------------------------------------------------
async function readBytes(img) {
  const src = sourceOf(img);
  try {
    // Same request the page made: served from the HTTP cache in practice.
    const res = await fetch(src, { credentials: 'include', cache: 'force-cache', referrer: location.href });
    if (res.ok) {
      const blob = await res.blob();
      if (blob.size > 0 && (!blob.type || blob.type.startsWith('image/') || blob.type === 'application/octet-stream')) {
        return { bytes: await blob.arrayBuffer(), mime: blob.type && blob.type.startsWith('image/') ? blob.type : '' };
      }
    }
  } catch {
    /* fall through to canvas */
  }
  // Fallback: copy the already-decoded pixels (works for same-origin / CORS-enabled images).
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  canvas.getContext('2d').drawImage(img, 0, 0);
  const blob = await new Promise((res, rej) => {
    try {
      canvas.toBlob((b) => (b ? res(b) : rej(new Error('toBlob failed'))), 'image/png');
    } catch (e) {
      rej(e);
    }
  });
  return { bytes: await blob.arrayBuffer(), mime: 'image/png' };
}

// --- swapping ---------------------------------------------------------------
function applyTranslated(img, st) {
  if (!st.url) return;
  if (!st.orig) {
    st.orig = { src: img.getAttribute('src'), srcset: img.getAttribute('srcset'), sizes: img.getAttribute('sizes'), sources: [] };
    const pic = img.parentElement && img.parentElement.tagName === 'PICTURE' ? img.parentElement : null;
    if (pic) for (const s of pic.querySelectorAll('source')) st.orig.sources.push([s, s.getAttribute('srcset')]);
  }
  st.selfChange = true;
  for (const [s] of st.orig.sources) s.removeAttribute('srcset');
  img.removeAttribute('srcset');
  img.removeAttribute('sizes');
  img.src = st.url;
  img.setAttribute(ATTR, 'done');
  st.showingOriginal = false;
  queueMicrotask(() => (st.selfChange = false));
}

function applyOriginal(img, st) {
  if (!st.orig) return;
  st.selfChange = true;
  for (const [s, v] of st.orig.sources) if (v != null) s.setAttribute('srcset', v);
  if (st.orig.srcset != null) img.setAttribute('srcset', st.orig.srcset);
  if (st.orig.sizes != null) img.setAttribute('sizes', st.orig.sizes);
  if (st.orig.src != null) img.setAttribute('src', st.orig.src);
  img.setAttribute(ATTR, 'original');
  st.showingOriginal = true;
  queueMicrotask(() => (st.selfChange = false));
}

async function translateImage(img, { force = false } = {}) {
  let st = state.get(img);
  if (st && (st.status === 'working' || (st.status === 'done' && !force))) return;
  if (!settings) await init();
  if (!force && !eligible(img)) return;
  const key = sourceOf(img);
  if (!key || key.startsWith('blob:moz-extension')) return;
  st = { status: 'working', key };
  state.set(img, st);
  tracked.add(img);

  const known = byKey.get(key);
  if (known) {
    Object.assign(st, { status: 'done', url: known.url, blocks: known.blocks });
    if (known.url && !showOriginals) applyTranslated(img, st);
    return;
  }

  img.setAttribute(ATTR, 'working');
  counters.working++;
  counters.total++;
  reportProgress();
  try {
    // Seen this page before? Then it comes straight from the saved pages.
    let res = null;
    if (/^https?:/.test(key)) {
      const found = await browser.runtime.sendMessage({ type: 'lookup', url: key });
      if (found?.hit) res = found.result;
    }
    if (!res) {
      const { bytes, mime } = await readBytes(img);
      res = await browser.runtime.sendMessage({ type: 'translate', bytes, mime, url: key });
    }
    if (!res || !res.ok) throw new Error(res?.error || 'no response');
    if (res.cached) counters.cached++;
    st.status = 'done';
    st.blocks = res.blocks || [];
    if (res.unchanged) {
      byKey.set(key, { url: null, blocks: [] });
      img.setAttribute(ATTR, 'none');
    } else {
      st.url = URL.createObjectURL(new Blob([res.bytes], { type: res.mime }));
      byKey.set(key, { url: st.url, blocks: st.blocks });
      // the site may have swapped the image while we were working
      if (sourceOf(img) === key && !showOriginals) applyTranslated(img, st);
      else if (sourceOf(img) !== key) state.delete(img);
    }
    counters.done++;
  } catch (e) {
    st.status = 'failed';
    st.error = String(e?.message || e);
    img.setAttribute(ATTR, 'failed');
    img.setAttribute(ATTR + '-error', st.error);
    counters.failed++;
    console.warn('[fukidashi] could not translate image', key, e);
  } finally {
    counters.working--;
    reportProgress();
  }
}

// --- discovery --------------------------------------------------------------
function watch(img) {
  if (img.hasAttribute(ATTR + '-ui')) return;
  if (!img.complete) img.addEventListener('load', () => active && io && io.observe(img), { once: true });
  io.observe(img);
}

function onSrcMutation(img) {
  const st = state.get(img);
  if (st?.selfChange) return;
  if (st && (sourceOf(img) === st.url || st.showingOriginal)) return;
  if (st && st.status === 'working') return;
  // The site replaced the picture (lazy loading, page turn): start over.
  state.delete(img);
  img.removeAttribute(ATTR);
  if (active) {
    const again = () => {
      if (!active || !io) return;
      io.unobserve(img); // re-observing re-delivers the intersection state
      io.observe(img);
    };
    if (img.complete) again();
    else img.addEventListener('load', again, { once: true });
  }
}

function activate() {
  if (active) {
    document.querySelectorAll('img').forEach(watch);
    return;
  }
  active = true;
  io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const img = e.target;
        if (!eligible(img)) continue;
        translateImage(img);
      }
    },
    // 'all': do not wait for scrolling, queue every page image right away
    { rootMargin: settings.ahead === 'all' ? '100000px 0px 100000px 0px' : '200% 0px 200% 0px' },
  );
  mo = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === 'attributes') {
        if (m.target.tagName === 'IMG') onSrcMutation(m.target);
      } else {
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue;
          if (n.tagName === 'IMG') watch(n);
          else if (n.querySelectorAll) n.querySelectorAll('img').forEach(watch);
        }
      }
    }
  });
  mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'srcset'] });
  document.querySelectorAll('img').forEach(watch);
}

function deactivate() {
  active = false;
  io?.disconnect();
  mo?.disconnect();
  io = mo = null;
  setOriginals(true);
}

function setOriginals(on) {
  showOriginals = on;
  for (const img of tracked) {
    if (!img.isConnected) {
      tracked.delete(img);
      continue;
    }
    const st = state.get(img);
    if (!st || !st.url) continue;
    on ? applyOriginal(img, st) : applyTranslated(img, st);
  }
}

// --- wiring -----------------------------------------------------------------
async function init() {
  const hello = await browser.runtime.sendMessage({ type: 'hello' });
  settings = hello.settings;
  return hello;
}

browser.runtime.onMessage.addListener((msg) => {
  switch (msg?.type) {
    case 'activate':
      return (settings ? Promise.resolve() : init()).then(() => {
        showOriginals = false;
        setOriginals(false);
        activate();
        if (window.top === window && !document.querySelector('img')) toast('Fukidashi · no images found on this page');
        return true;
      });
    case 'deactivate':
      deactivate();
      return Promise.resolve(true);
    case 'reset': {
      // languages or translator changed: put the originals back and start over
      const was = active;
      deactivate();
      for (const img of tracked) {
        state.delete(img);
        img.removeAttribute(ATTR);
      }
      tracked.clear();
      for (const v of byKey.values()) if (v.url) URL.revokeObjectURL(v.url);
      byKey.clear();
      Object.assign(counters, { working: 0, done: 0, failed: 0, total: 0, cached: 0 });
      showOriginals = false;
      return init().then(() => {
        if (was) activate();
        return true;
      });
    }
    case 'toggle-original':
      setOriginals(!showOriginals);
      toast(showOriginals ? 'Fukidashi · showing originals' : 'Fukidashi · showing translations');
      return Promise.resolve(showOriginals);
    case 'translate-image': {
      let img = null;
      try {
        img = browser.menus?.getTargetElement?.(msg.targetElementId) || null;
      } catch {}
      if (!img || img.tagName !== 'IMG') img = Array.from(document.images).find((i) => sourceOf(i) === msg.srcUrl || i.src === msg.srcUrl);
      if (img) translateImage(img, { force: true });
      return Promise.resolve(!!img);
    }
    case 'page-state':
      return Promise.resolve({ active, showOriginals, counters });
  }
});

browser.storage.onChanged.addListener((changes) => {
  if (changes.settings?.newValue && settings) settings = { ...settings, ...changes.settings.newValue };
});

init()
  .then((hello) => {
    if (hello.auto) activate();
  })
  .catch((e) => console.debug('[fukidashi] init failed', e));
