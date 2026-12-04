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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- static server for the fixture reader -----------------------------------
const MIME = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' };
const server = createServer(async (req, res) => {
  try {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    let body = await readFile(join(ROOT, 'test/fixtures', path));
    if (path.endsWith('.html')) body = body.toString().replaceAll('__ALT_ORIGIN__', `http://localhost:${server.address().port}`);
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
          args: headed ? [] : ['-headless'],
          prefs: {
            'extensions.webextensions.uuids': JSON.stringify({ [ADDON_ID]: UUID }),
            'xpinstall.signatures.required': false,
            'datareporting.policy.dataSubmissionEnabled': false,
            'toolkit.telemetry.enabled': false,
            'app.update.auto': false,
          },
        },
      },
    },
  });
  sid = session.sessionId;
  const S = `/session/${sid}`;
  await wd('POST', `${S}/window/rect`, { width: 1100, height: 1400 });
  await wd('POST', `${S}/moz/addon/install`, { path: DIST, temporary: true });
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
  }
  const patch = llmModel ? { engine: 'llm', llm: { api: 'ollama', url: 'http://127.0.0.1:11434', model: llmModel } } : { engine: 'builtin' };
  await exec(`await browser.runtime.sendMessage({type:'set-settings', patch: arguments[0]}); await browser.runtime.sendMessage({type:'set-auto', host:'127.0.0.1', on:true}); return true;`, [patch]);
  const t0 = Date.now();
  const warm = await exec(`const t=performance.now(); await browser.runtime.sendMessage({type:'warmup'}); const s = await browser.runtime.sendMessage({type:'status'}); return {ms: performance.now()-t, info: s.info};`);
  console.log('warmup', JSON.stringify(warm));
  if (warm.__error) throw new Error(warm.__error);

  // Open the reader in a new tab so the options tab stays usable for status.
  const optionsTab = await wd('GET', `${S}/window`);
  const tab = await wd('POST', `${S}/window/new`, { type: 'tab' });
  await wd('POST', `${S}/window`, { handle: tab.handle });
  await wd('POST', `${S}/url`, { url: `${SITE}/reader.html` });

  const res = await exec(`
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const t0 = performance.now();
    const imgs = () => Array.from(document.images).map(i => ({ id: i.id, state: i.getAttribute('data-fukidashi'), err: i.getAttribute('data-fukidashi-error'), src: i.src.slice(0, 40), w: i.naturalWidth, h: i.naturalHeight }));
    while (performance.now() - t0 < 200000) {
      const s = imgs().filter(i => i.id);
      if (s.length && s.every(i => i.state === 'done' || i.state === 'failed' || i.state === 'none')) break;
      await wait(250);
    }
    return { ms: performance.now() - t0, imgs: imgs() };`);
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

  await wd('POST', `${S}/window`, { handle: optionsTab });
  const status = await exec(`const s = await browser.runtime.sendMessage({type:'status'}); return {stats: s.stats, info: s.info, cache: s.cacheSize, workers: s.workers};`);
  console.log('status', JSON.stringify(status, null, 1));
  await writeFile(join(OUT, 'e2e-status.json'), JSON.stringify({ warm, res, status, totalMs: Date.now() - t0 }, null, 1));

  const pages = (res.imgs || []).filter((i) => i.id);
  const ok = toggleOk && pages.length === 3 && pages.every((i) => i.state === 'done' && i.src.startsWith('blob:')) && res.imgs.find((i) => !i.id)?.state == null;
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
