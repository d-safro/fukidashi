// Runs the typesetter the way the extension does: in a module Worker of a
// real (headless) Firefox, fonts loaded with FontFace, drawing on an
// OffscreenCanvas. Uses the pages cached by type-prep.mjs.
//   node test/quality/type-firefox.mjs [label ...]
// Writes test/out/type/firefox-<label>.png
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { start as startGeckodriver } from 'geckodriver';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = join(ROOT, 'test/out/type');
const labels = process.argv.slice(2).filter((a) => !a.startsWith('--'));
if (!labels.length) labels.push('fx-ja-en', 'fx-en-ja');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PAGE = `<!doctype html><meta charset="utf-8"><title>type</title><script>
window.run = (label) => new Promise((resolve, reject) => {
  const w = new Worker('/__worker.js', { type: 'module' });
  w.onmessage = (e) => { if (e.data.error) return reject(new Error(e.data.error)); const r = new FileReader(); r.onload = () => resolve({ png: r.result, info: e.data.info }); r.readAsDataURL(e.data.blob); };
  w.onerror = (e) => reject(new Error(e.message || 'worker error'));
  w.postMessage(label);
});
</script>`;
const WORKER = `
import { drawBlocks } from '/src/core/render.js';
import { FONTS } from '/src/core/fonts.js';
self.onmessage = async (e) => {
  try {
    const loaded = [];
    // exactly what src/worker/worker.js does
    for (const f of FONTS) { self.fonts.add(await new FontFace(f.family, 'url(/node_modules/' + f.npm + ')', { weight: f.weight, style: f.style }).load()); loaded.push(f.family); }
    const meta = await (await fetch('/test/out/type-cache/' + e.data + '/items.json')).json();
    const bmp = await createImageBitmap(await (await fetch('/test/out/type-cache/' + e.data + '/cleaned.png')).blob());
    const canvas = new OffscreenCanvas(meta.width, meta.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bmp, 0, 0);
    const cjk = ['ja', 'ko', 'zh'].includes(meta.to);
    const t0 = performance.now();
    const plans = drawBlocks(ctx, meta.width, meta.height, meta.items, { uppercase: !cjk, target: meta.to });
    const ms = performance.now() - t0;
    // is each bundled face really in use? (width differs from the fallback's)
    const probe = FONTS.map((f) => { ctx.font = f.style + ' ' + f.weight + ' 100px ' + f.family + ', monospace'; const a = ctx.measureText('WAITING ¡¿ñ').width; ctx.font = f.style + ' ' + f.weight + ' 100px monospace'; return f.family + ':' + (Math.abs(a - ctx.measureText('WAITING ¡¿ñ').width) > 1 ? 'ok' : 'FALLBACK'); });
    self.postMessage({ blob: await canvas.convertToBlob({ type: 'image/png' }), info: { ms, probe, segmenter: typeof Intl.Segmenter, plans: plans.map((p) => p.role + ' ' + p.size + (p.vertical ? ' v' : '') + ' ' + p.lines.map((l) => l.text).join(p.vertical ? '' : ' / ')) } });
  } catch (err) { self.postMessage({ error: String(err && err.stack || err) }); }
};`;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.woff2': 'font/woff2' };
const server = createServer(async (req, res) => {
  try {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname));
    if (path === '/') return res.writeHead(200, { 'Content-Type': MIME['.html'] }).end(PAGE);
    if (path === '/__worker.js') return res.writeHead(200, { 'Content-Type': MIME['.js'] }).end(WORKER);
    if (path.includes('..') || !/^\/(src\/core|node_modules\/@fontsource|test\/out\/type-cache)\//.test(path)) throw new Error('no');
    res.writeHead(200, { 'Content-Type': MIME[extname(path)] || 'application/octet-stream' }).end(await readFile(join(ROOT, path)));
  } catch {
    res.writeHead(404).end('not found');
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const SITE = `http://127.0.0.1:${server.address().port}`;
const GD_PORT = 4444 + Math.floor(Math.random() * 1000);
const gd = await startGeckodriver({ port: GD_PORT, host: '127.0.0.1' });
const WD = `http://127.0.0.1:${GD_PORT}`;
async function wd(method, path, body) {
  const res = await fetch(WD + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json();
  if (json.value && json.value.error) throw new Error(`${json.value.error}: ${json.value.message}`);
  return json.value;
}
for (let i = 0; i < 80; i++) {
  try {
    await wd('GET', '/status');
    break;
  } catch {
    await sleep(150);
  }
}
let sid = null;
let failed = false;
try {
  const session = await wd('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'firefox', 'moz:firefoxOptions': { args: ['-headless'] } } } });
  sid = session.sessionId;
  await wd('POST', `/session/${sid}/timeouts`, { script: 120000 });
  await wd('POST', `/session/${sid}/url`, { url: SITE + '/' });
  await mkdir(OUT, { recursive: true });
  for (const label of labels) {
    const r = await wd('POST', `/session/${sid}/execute/async`, { script: 'const done = arguments[arguments.length - 1]; window.run(arguments[0]).then(done, (e) => done({ error: String(e) }));', args: [label] });
    if (r.error) throw new Error(r.error);
    await writeFile(join(OUT, `firefox-${label}.png`), Buffer.from(r.png.split(',')[1], 'base64'));
    console.log(`${label}: ${r.info.ms.toFixed(1)} ms in Firefox, Intl.Segmenter ${r.info.segmenter}, fonts ${r.info.probe.join(' ')}`);
    for (const p of r.info.plans) console.log('  ' + p);
    if (r.info.probe.some((p) => p.endsWith('FALLBACK'))) failed = true;
  }
} catch (e) {
  console.error(e);
  failed = true;
} finally {
  if (sid) await wd('DELETE', `/session/${sid}`).catch(() => {});
  gd.kill();
  server.close();
}
process.exit(failed ? 1 : 0);
