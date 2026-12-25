// Translated pages, kept so that going back to a page (or reopening a
// chapter tomorrow) costs nothing. Two layers:
//   memory     the last pages of this browser session
//   IndexedDB  survives restarts; size-capped, least recently used go first
// Everything stays inside the browser profile on this computer.
const DB_NAME = 'fukidashi';
const MEM_MAX = 80;
const mem = new Map(); // key -> result
const urlMem = new Map(); // url|sig -> key

let dbp = null;
function db() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      const pages = d.createObjectStore('pages', { keyPath: 'key' });
      pages.createIndex('ts', 'ts');
      d.createObjectStore('urls', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch((e) => {
    console.warn('[fukidashi] persistent cache unavailable, using memory only:', e?.message || e);
    dbp = Promise.resolve(null);
    return null;
  });
  return dbp;
}

const done = (req) => new Promise((resolve, reject) => ((req.onsuccess = () => resolve(req.result)), (req.onerror = () => reject(req.error))));

function memSet(key, value) {
  mem.delete(key);
  mem.set(key, value);
  while (mem.size > MEM_MAX) mem.delete(mem.keys().next().value);
}

export const stats = { hits: 0, urlHits: 0, stored: 0 };

export async function get(key, persist = true) {
  const m = mem.get(key);
  if (m) {
    memSet(key, m);
    stats.hits++;
    return m;
  }
  if (!persist) return null;
  try {
    const d = await db();
    if (!d) return null;
    const store = d.transaction('pages', 'readwrite').objectStore('pages');
    const rec = await done(store.get(key));
    if (!rec) return null;
    rec.ts = Date.now();
    store.put(rec); // refresh "last used"
    const value = { ok: true, unchanged: rec.unchanged, bytes: rec.bytes, mime: rec.mime, blocks: rec.blocks, engine: rec.engine };
    memSet(key, value);
    stats.hits++;
    return value;
  } catch (e) {
    console.warn('[fukidashi] cache read failed', e);
    return null;
  }
}

export async function put(key, value, { persist = true, maxBytes = 800 * 1048576 } = {}) {
  memSet(key, value);
  stats.stored++;
  if (!persist) return;
  try {
    const d = await db();
    if (!d) return;
    const size = (value.bytes?.byteLength || 0) + 2048;
    await done(d.transaction('pages', 'readwrite').objectStore('pages').put({ key, ts: Date.now(), size, unchanged: !!value.unchanged, bytes: value.bytes || null, mime: value.mime || '', blocks: value.blocks || [], engine: value.engine || '' }));
    if (stats.stored % 10 === 1) await trim(maxBytes);
  } catch (e) {
    console.warn('[fukidashi] cache write failed', e);
  }
}

// URL -> page key, so a page seen before is answered without even reading the image again.
export async function getByUrl(urlKey, persist = true) {
  let key = urlMem.get(urlKey);
  if (!key && persist) {
    try {
      const d = await db();
      const rec = d && (await done(d.transaction('urls').objectStore('urls').get(urlKey)));
      key = rec?.page;
    } catch {}
  }
  if (!key) return null;
  const value = await get(key, persist);
  if (value) stats.urlHits++;
  return value;
}

export async function linkUrl(urlKey, key, persist = true) {
  urlMem.set(urlKey, key);
  if (urlMem.size > 2000) urlMem.delete(urlMem.keys().next().value);
  if (!persist) return;
  try {
    const d = await db();
    if (d) d.transaction('urls', 'readwrite').objectStore('urls').put({ key: urlKey, page: key, ts: Date.now() });
  } catch {}
}

export async function usage() {
  try {
    const d = await db();
    if (!d) return { count: mem.size, bytes: 0, persistent: false };
    let count = 0;
    let bytes = 0;
    await new Promise((resolve, reject) => {
      const req = d.transaction('pages').objectStore('pages').openCursor();
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return resolve();
        count++;
        bytes += c.value.size || 0;
        c.continue();
      };
      req.onerror = () => reject(req.error);
    });
    return { count, bytes, persistent: true };
  } catch {
    return { count: mem.size, bytes: 0, persistent: false };
  }
}

async function trim(maxBytes) {
  const d = await db();
  if (!d) return;
  const { bytes } = await usage();
  if (bytes <= maxBytes) return;
  let over = bytes - maxBytes * 0.9;
  await new Promise((resolve, reject) => {
    const req = d.transaction('pages', 'readwrite').objectStore('pages').index('ts').openCursor(); // oldest first
    req.onsuccess = () => {
      const c = req.result;
      if (!c || over <= 0) return resolve();
      over -= c.value.size || 0;
      mem.delete(c.value.key);
      c.delete();
      c.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

export async function clear() {
  mem.clear();
  urlMem.clear();
  try {
    const d = await db();
    if (!d) return;
    const tx = d.transaction(['pages', 'urls'], 'readwrite');
    tx.objectStore('pages').clear();
    tx.objectStore('urls').clear();
    await new Promise((resolve, reject) => ((tx.oncomplete = resolve), (tx.onerror = () => reject(tx.error))));
  } catch (e) {
    console.warn('[fukidashi] cache clear failed', e);
  }
}
