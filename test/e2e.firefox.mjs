// End-to-end test: loads the built extension into a real (headless) Firefox,
// opens a local reader page and waits for the pages to be translated.
//   node test/e2e.firefox.mjs [--headed] [--llm=<ollama model>]
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { start as startGeckodriver } from 'geckodriver';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, 'test/out');
const UUID = '5f9d6c1e-7a3b-4c2d-9e8f-0a1b2c3d4e5f';
const ADDON_ID = 'fukidashi@localhost.invalid';
const headed = process.argv.includes('--headed');
const llmModel = (process.argv.find((a) => a.startsWith('--llm=')) || '').slice(6);
const appUrl = (process.argv.find((a) => a.startsWith('--app=')) || '').slice(6);
const engineArg = (process.argv.find((a) => a.startsWith('--engine=')) || '').slice(9);
// --binary=<path> tests another Firefox-based browser (e.g. Tor Browser's firefox.real);
// --pref=name=value (repeatable) sets extra preferences in the throwaway test profile.
const binary = (process.argv.find((a) => a.startsWith('--binary=')) || '').slice(9);
// --memory-only: the browser keeps nothing on disk (Tor Browser, permanent private browsing)
const memoryOnly = process.argv.includes('--memory-only');
const extraPrefs = Object.fromEntries(
  process.argv
    .filter((a) => a.startsWith('--pref='))
    .map((a) => {
      const [k, ...rest] = a.slice(7).split('=');
      const v = rest.join('=');
      return [k, v === 'true' ? true : v === 'false' ? false : /^-?\d+$/.test(v) ? Number(v) : v];
    }),
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- static server for the fixture reader -----------------------------------
const MIME = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' };
const server = createServer(async (req, res) => {
  try {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    let body = await readFile(join(ROOT, 'test/fixtures', path));
    const lang = new URL(req.url, 'http://x').searchParams.get('lang') || 'ja';
    if (path.endsWith('.html')) body = body.toString().replaceAll('__ALT_ORIGIN__', `http://localhost:${server.address().port}`).replaceAll('__LANG__', lang);
    res.writeHead(200, { 'Content-Type': MIME[extname(path)] || 'application/octet-stream', 'Cache-Control': 'max-age=3600' });
    res.end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const SITE = `http://127.0.0.1:${server.address().port}`;

// --- minimal WebDriver client -------------------------------------------------
const GD_PORT = 4444 + Math.floor(Math.random() * 1000);
const gd = await startGeckodriver({ port: GD_PORT, host: '127.0.0.1', allowSystemAccess: true });
const WD = `http://127.0.0.1:${GD_PORT}`;
async function wd(method, path, body) {
  const res = await fetch(WD + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json();
  if (json.value && json.value.error) throw new Error(`${json.value.error}: ${json.value.message}`);
  return json.value;
}
for (let i = 0; i < 50; i++) {
  try {
    await wd('GET', '/status');
    break;
  } catch {
    await sleep(100);
  }
}

let sid = null;
let failed = false;
try {
  const session = await wd('POST', '/session', {
    capabilities: {
      alwaysMatch: {
        browserName: 'firefox',
        'moz:firefoxOptions': {
          ...(binary ? { binary } : {}),
          args: headed ? [] : ['-headless'],
          prefs: {
            'extensions.webextensions.uuids': JSON.stringify({ [ADDON_ID]: UUID }),
            'xpinstall.signatures.required': false,
            'datareporting.policy.dataSubmissionEnabled': false,
            'toolkit.telemetry.enabled': false,
            'app.update.auto': false,
            ...extraPrefs,
          },
        },
      },
    },
  });
  sid = session.sessionId;
  const S = `/session/${sid}`;
  await wd('POST', `${S}/window/rect`, { width: 1100, height: 1400 });
  await wd('POST', `${S}/moz/addon/install`, { path: DIST, temporary: true, allowPrivateBrowsing: true });
  await wd('POST', `${S}/timeouts`, { script: 240000, pageLoad: 60000 });
  const exec = (script, args = []) => wd('POST', `${S}/execute/async`, { script: `const done = arguments[arguments.length-1]; (async () => { ${script} })().then(done, e => done({__error: String(e)}));`, args });

  // Configure through an extension page (it has the browser.* APIs).
  const EXT = `moz-extension://${UUID}`;
  // WebDriver may not navigate to moz-extension:// itself, so the tab is
  // opened from the browser chrome and then driven like any other tab.
  const before = await wd('GET', `${S}/window/handles`);
  await wd('POST', `${S}/moz/context`, { context: 'chrome' });
  await wd('POST', `${S}/execute/sync`, {
    script: `const win = Services.wm.getMostRecentWindow('navigator:browser');
      const tab = win.gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });
      win.gBrowser.selectedTab = tab;`,
    args: [`${EXT}/options/options.html`],
  });
  await wd('POST', `${S}/moz/context`, { context: 'content' });
  let extTab = null;
  for (let i = 0; i < 50 && !extTab; i++) {
    const now = await wd('GET', `${S}/window/handles`);
    extTab = now.find((h) => !before.includes(h)) || null;
    if (!extTab) await sleep(100);
  }
  await wd('POST', `${S}/window`, { handle: extTab });
  for (let i = 0; i < 50; i++) {
    const ready = await wd('POST', `${S}/execute/sync`, { script: `return document.readyState === 'complete' && typeof browser !== 'undefined' && location.href;`, args: [] });
    if (ready) break;
    await sleep(100);
    if (i === 49) console.log('extension page not ready:', JSON.stringify(await wd('POST', `${S}/execute/sync`, { script: `return { href: location.href, title: document.title, text: (document.body && document.body.innerText || '').slice(0, 300) };`, args: [] })));
  }
  // --app=<url> exercises the desktop-app fast path; otherwise everything runs in the browser
  // --engine=auto lets the extension (or the app) pick the best local LLM by itself
  const patch = { engine: engineArg || (llmModel ? 'llm' : 'builtin'), app: appUrl ? { mode: 'auto', url: appUrl } : { mode: 'off' } };
  if (llmModel) patch.llm = { api: 'ollama', url: 'http://127.0.0.1:11434', model: llmModel };
  await exec(`await browser.runtime.sendMessage({type:'set-settings', patch: arguments[0]}); await browser.runtime.sendMessage({type:'set-auto', host:'127.0.0.1', on:true}); return true;`, [patch]);
  const t0 = Date.now();
  const warm = appUrl ? { skipped: true } : await exec(`const t=performance.now(); await browser.runtime.sendMessage({type:'warmup'}); return {ms: performance.now()-t};`);
  console.log('warmup', JSON.stringify(warm));
  if (warm.__error) throw new Error(warm.__error);

  // Open the reader in a new tab so the options tab stays usable for status.
  const optionsTab = await wd('GET', `${S}/window`);
  const tab = await wd('POST', `${S}/window/new`, { type: 'tab' });
  await wd('POST', `${S}/window`, { handle: tab.handle });
  await wd('POST', `${S}/url`, { url: `${SITE}/reader.html` });

  const WAIT = `
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const t0 = performance.now();
    const imgs = () => Array.from(document.images).map(i => ({ id: i.id, state: i.getAttribute('data-fukidashi'), err: i.getAttribute('data-fukidashi-error'), src: i.src.slice(0, 40), w: i.naturalWidth, h: i.naturalHeight }));
    while (performance.now() - t0 < 200000) {
      const s = imgs().filter(i => i.id);
      if (s.length && s.every(i => i.state === 'done' || i.state === 'failed' || i.state === 'none')) break;
      await wait(250);
    }
    return { ms: performance.now() - t0, imgs: imgs() };`;
  const res = await exec(WAIT);
  console.log('reader', JSON.stringify(res, null, 1));

  await mkdir(OUT, { recursive: true });
  const el = await wd('POST', `${S}/element`, { using: 'css selector', value: '#p1' });
  const elId = Object.values(el)[0];
  const shot = await wd('GET', `${S}/element/${elId}/screenshot`);
  await writeFile(join(OUT, 'e2e-page1.png'), Buffer.from(shot, 'base64'));
  // the translated image at full resolution
  const full = await exec(`const r = await fetch(document.getElementById('p1').src); const b = new Uint8Array(await r.arrayBuffer()); let s=''; for (let i=0;i<b.length;i+=0x8000) s+=String.fromCharCode.apply(null,b.subarray(i,i+0x8000)); return {type: r.headers.get('content-type'), b64: btoa(s)};`);
  if (full.b64) await writeFile(join(OUT, 'e2e-page1-translated.webp'), Buffer.from(full.b64, 'base64'));

  // original <-> translated toggle, driven the way the popup/shortcut does it
  await wd('POST', `${S}/window`, { handle: optionsTab });
  const toggle = `const t = (await browser.tabs.query({})).find((x) => (x.url || '').startsWith(arguments[0])); return await browser.tabs.sendMessage(t.id, { type: 'toggle-original' }, { frameId: 0 });`;
  const peek = `return Array.from(document.images).filter(i => i.id).map(i => ({ id: i.id, state: i.getAttribute('data-fukidashi'), blob: i.src.startsWith('blob:'), srcset: i.parentElement.tagName === 'PICTURE' ? i.parentElement.querySelector('source').getAttribute('srcset') : null }));`;
  const tg = await exec(toggle, [SITE]);
  if (tg && tg.__error) throw new Error('toggle: ' + tg.__error);
  await wd('POST', `${S}/window`, { handle: tab.handle });
  const asOriginal = await exec(peek);
  await wd('POST', `${S}/window`, { handle: optionsTab });
  await exec(toggle, [SITE]);
  await wd('POST', `${S}/window`, { handle: tab.handle });
  const asTranslated = await exec(peek);
  const toggleOk = asOriginal.every((i) => i.state === 'original' && !i.blob) && asOriginal.find((i) => i.id === 'p2').srcset && asTranslated.every((i) => i.state === 'done' && i.blob);
  console.log('toggle', toggleOk ? 'ok' : 'BROKEN', JSON.stringify({ asOriginal, asTranslated }));

  // saved pages: reloading must not translate anything again
  await wd('POST', `${S}/window`, { handle: optionsTab });
  const pre = await exec(`const s = await browser.runtime.sendMessage({type:'status'}); return { done: s.stats.done, urlHits: s.cache.urlHits };`);
  await wd('POST', `${S}/window`, { handle: tab.handle });
  await wd('POST', `${S}/refresh`, {});
  const again = await exec(WAIT);
  await wd('POST', `${S}/window`, { handle: optionsTab });
  const after = await exec(`const s = await browser.runtime.sendMessage({type:'status', full: true}); return { done: s.stats.done, urlHits: s.cache.urlHits, cache: s.cache };`);
  const cacheOk = after.done === pre.done && after.urlHits >= pre.urlHits + 3 && (after.cache.persistent || memoryOnly) && again.imgs.filter((i) => i.id).every((i) => i.state === 'done');
  console.log('saved pages', cacheOk ? 'ok' : 'BROKEN', JSON.stringify({ before: pre, after, reloadMs: Math.round(again.ms) }));

  // another language on the same site: Korean, remembered per site
  await exec(`await browser.runtime.sendMessage({type:'set-langs', host:'127.0.0.1', source:'ko', target:'en'}); return true;`);
  const koTab = await wd('POST', `${S}/window/new`, { type: 'tab' });
  await wd('POST', `${S}/window`, { handle: koTab.handle });
  await wd('POST', `${S}/url`, { url: `${SITE}/reader.html?lang=ko` });
  const ko = await exec(WAIT);
  await wd('POST', `${S}/window`, { handle: optionsTab });
  const koStatus = await exec(`const s = await browser.runtime.sendMessage({type:'status'}); return { blocks: s.stats.lastBlocks, engine: s.stats.engine, timings: s.stats.lastTimings };`);
  const koText = (koStatus.blocks || []).map((b) => b.text).join(' ');
  const koOk = ko.imgs.filter((i) => i.id).every((i) => i.state === 'done') && /개새끼/.test(koText) && (koStatus.blocks || []).length >= 8;
  console.log('korean', koOk ? 'ok' : 'BROKEN', JSON.stringify(koStatus));

  await wd('POST', `${S}/window`, { handle: optionsTab });
  const status = await exec(`const s = await browser.runtime.sendMessage({type:'status'}); return {stats: s.stats, caps: { app: s.caps.app, llm: s.caps.llm, problem: s.caps.problem }, workers: s.workers};`);
  console.log('status', JSON.stringify(status, null, 1));
  await writeFile(join(OUT, 'e2e-status.json'), JSON.stringify({ warm, res, status, totalMs: Date.now() - t0 }, null, 1));

  const pages = (res.imgs || []).filter((i) => i.id);
  const ok = toggleOk && cacheOk && koOk && pages.length === 3 && pages.every((i) => i.state === 'done' && i.src.startsWith('blob:')) && res.imgs.find((i) => !i.id)?.state == null;
  failed = !ok;
  console.log(ok ? 'E2E PASS' : 'E2E FAIL');
} catch (e) {
  failed = true;
  console.error('E2E ERROR', e);
} finally {
  if (sid) await wd('DELETE', `/session/${sid}`).catch(() => {});
  gd.kill();
  server.close();
}
process.exit(failed ? 1 : 0);
