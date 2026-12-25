// Tests for the desktop app server (app/server.mjs): the security rules, the
// two endpoints for the browser extension, and a whole folder job.
//
//   node test/app/server.test.mjs            real engine, built-in translator
//   node test/app/server.test.mjs --fake     stub engine (seconds; no models needed)
//   PORT=7591 node test/app/server.test.mjs
//
// Translation always uses engine "builtin"; no LLM server is asked to translate.
import http from 'node:http';
import { mkdtemp, mkdir, copyFile, writeFile, readFile, symlink, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { startServer } from '../../app/server.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const FAKE = process.argv.includes('--fake');
const PORT = Number(process.env.PORT) || 7591;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) passed++;
  else failures.push(name);
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${!ok && detail !== '' ? `\n         got: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
}
const section = (title) => console.log(`\n${title}`);

// --- fixture: a small "manga" folder, plus files that must stay out of reach ---
const tmp = await mkdtemp(join(process.env.FUKIDASHI_TEST_TMP || tmpdir(), 'fukidashi-app-'));
const manga = join(tmp, 'manga');
await mkdir(join(manga, 'ch1'), { recursive: true });
await mkdir(join(manga, 'ch2'), { recursive: true });
await copyFile(join(ROOT, 'test/fixtures/page-ja.png'), join(manga, 'ch1', '001.png'));
await copyFile(join(ROOT, 'test/fixtures/page-ko.png'), join(manga, 'ch2', '001.png'));
const blank = await sharp({ create: { width: 600, height: 850, channels: 3, background: '#ffffff' } }).png().toBuffer();
await writeFile(join(manga, 'ch2', '002-blank.png'), blank);
await writeFile(join(manga, 'notes.txt'), 'not a page');
await writeFile(join(tmp, 'secret.png'), blank); // outside every job folder
await writeFile(join(tmp, 'secret.txt'), 'top secret');
await symlink(join(tmp, 'secret.png'), join(manga, 'ch1', 'link.png')); // a symlink that leaves the folder
const pageJa = await readFile(join(ROOT, 'test/fixtures/page-ja.png'));

// --- stub engine for --fake ---------------------------------------------------
const fakeEngine = async () => ({
  mtPairs: ['ja-en', 'ko-en', 'en-es'],
  decode: async (input) => input,
  encode: async () => blank,
  async translateImage(input, s) {
    await sleep(400);
    const meta = await sharp(input).stats();
    if (meta.channels.every((c) => c.min === 255)) return { unchanged: true, blocks: [], timings: { detect: 1, ocr: 1 } };
    const image = await sharp(input).toFormat(s.format === 'jpg' ? 'jpeg' : s.format).toBuffer();
    return { image, width: 1, height: 1, engine: 'builtin', note: '', blocks: [{ box: [10, 10, 50, 50], text: 'こんにちは', confidence: 0.9, translation: 'HELLO' }], timings: { detect: 1, ocr: 1, translate: 1, render: 1, total: 4 } };
  },
});

// --- start ----------------------------------------------------------------------
const opened = [];
const logs = [];
const options = { port: PORT, open: false, configDir: join(tmp, 'config'), openPath: async (p) => void opened.push(p), log: (m) => logs.push(String(m)), onQuit: () => {} };
if (FAKE) options.createEngine = fakeEngine;
const app = await startServer(options);
const { token } = app;
const HOST = `127.0.0.1:${PORT}`;

/** Raw request, so that Host and Origin can be anything. */
function request(path, { method = 'GET', headers = {}, body, host = HOST, auth = false } = {}) {
  return new Promise((resolve, reject) => {
    const h = { Host: host, ...headers };
    if (auth) h['X-Fukidashi-Token'] = token;
    if (body && typeof body === 'object' && !Buffer.isBuffer(body)) {
      body = JSON.stringify(body);
      h['Content-Type'] = 'application/json';
    }
    const req = http.request({ host: '127.0.0.1', port: PORT, path, method, headers: h, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try {
          json = JSON.parse(buf.toString('utf8'));
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}
const get = (path, opts) => request(path, { auth: true, ...opts });
const post = (path, body, opts) => request(path, { method: 'POST', auth: true, body, ...opts });
const settingsHeader = (s) => ({ 'X-Fukidashi-Settings': encodeURIComponent(JSON.stringify(s)) });
const BUILTIN = { source: 'ja', target: 'en', engine: 'builtin' };

/** Follow a job's event stream until `until(event)` is true. */
function events(id, until, { timeout = 900000 } = {}) {
  return new Promise((resolve, reject) => {
    const seen = [];
    const req = http.get({ host: '127.0.0.1', port: PORT, path: `/api/jobs/${id}/events?token=${token}`, headers: { Host: HOST }, agent: false }, (res) => {
      if (res.statusCode !== 200) return reject(new Error(`event stream answered ${res.statusCode}`));
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        buf += c;
        let at;
        while ((at = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, at);
          buf = buf.slice(at + 2);
          const line = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (!line) continue;
          const ev = JSON.parse(line.slice(6));
          seen.push(ev);
          if (until(ev, seen)) {
            clearTimeout(timer);
            req.destroy();
            return resolve(seen);
          }
        }
      });
      res.on('end', () => resolve(seen));
    });
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error(`timed out waiting for job events; last: ${JSON.stringify(seen.at(-1))}`));
    }, timeout);
    req.on('error', (e) => (seen.length ? resolve(seen) : reject(e)));
  });
}

let exitCode = 1;
try {
  section('Listening');
  check('listens on 127.0.0.1 only', app.server.address().address === '127.0.0.1', app.server.address());
  check('prints the address with the token', logs.join('\n').includes(`http://127.0.0.1:${PORT}/?token=${token}`));
  check('token is long and random', token.length >= 32);

  section('Rule: Host header must be 127.0.0.1:<port> or localhost:<port>');
  for (const [host, want] of [[HOST, 200], [`localhost:${PORT}`, 200], ['evil.example', 403], [`evil.example:${PORT}`, 403], ['127.0.0.1', 403], [`127.0.0.1:${PORT + 1}`, 403], [`127.0.0.1.evil.example:${PORT}`, 403]]) {
    const r = await request('/', { host });
    check(`GET / with Host "${host}" -> ${want}`, r.status === want, r.status);
  }
  check('bad Host is refused on the extension endpoint too', (await request('/api/health', { host: 'attacker.example' })).status === 403);
  check('bad Host is refused even with the right token', (await get('/api/fs', { host: `rebind.example:${PORT}` })).status === 403);

  section('Static files');
  const index = await request('/');
  check('index.html is served with a strict CSP', index.status === 200 && /default-src 'none'/.test(index.headers['content-security-policy'] || '') && index.body.includes('Fukidashi'));
  check('app.js and app.css are served', (await request('/app.js')).status === 200 && (await request('/app.css')).status === 200);
  check('the lettering font is served', (await request('/font/display.woff2')).headers['content-type'] === 'font/woff2');
  for (const p of ['/../server.mjs', '/..%2Fserver.mjs', '/%2e%2e/cli.mjs', '/ui/../../package.json', '/font/../../package.json', '/font/..%2F..%2Fpackage.json', '/index.html/../../jobs.mjs']) {
    const r = await request(p);
    check(`static traversal ${p} -> 404`, r.status === 404 && !r.body.includes('fukidashi translate'), r.status);
  }
  check('the page has nothing loaded from the network', !/(src|href)="https?:/.test(index.body.toString()) && !/https?:\/\/(?!127\.0\.0\.1)/.test((await request('/app.css')).body.toString()));

  section('Rule: the app endpoints need the token');
  check('no token -> 401', (await request('/api/fs')).status === 401);
  check('wrong token -> 401', (await request('/api/fs', { headers: { 'X-Fukidashi-Token': 'x'.repeat(token.length) } })).status === 401);
  check('token in the query is not accepted for /api/fs', (await request(`/api/fs?token=${token}`)).status === 401);
  check('token in the header -> 200', (await get('/api/fs')).status === 200);
  for (const p of ['/api/app', '/api/settings', '/api/llm', '/api/jobs', '/api/image?job=x&side=in&file=a.png']) check(`${p} without token -> 401`, (await request(p)).status === 401);
  for (const p of ['/api/jobs', '/api/open', '/api/quit', '/api/settings']) check(`POST ${p} without token -> 401`, (await request(p, { method: 'POST', body: {} })).status === 401);

  section('Rule: the app endpoints refuse foreign origins');
  check('Origin of a web page -> 403', (await get('/api/fs', { headers: { Origin: 'https://evil.example' } })).status === 403);
  check('Origin "null" -> 403', (await get('/api/fs', { headers: { Origin: 'null' } })).status === 403);
  check('Origin of an extension -> 403 (extensions only get their two endpoints)', (await get('/api/fs', { headers: { Origin: 'moz-extension://abc' } })).status === 403);
  check('Origin on another port -> 403', (await get('/api/fs', { headers: { Origin: `http://127.0.0.1:${PORT + 1}` } })).status === 403);
  check('own origin -> 200', (await get('/api/fs', { headers: { Origin: `http://127.0.0.1:${PORT}` } })).status === 200);
  check('POST /api/jobs from a web page -> 403', (await post('/api/jobs', { input: manga, ...BUILTIN }, { headers: { Origin: 'https://evil.example' } })).status === 403);
  check('no CORS header is ever given to the app endpoints', !('access-control-allow-origin' in (await get('/api/fs', { headers: { Origin: `http://127.0.0.1:${PORT}` } })).headers));

  section('Rule: extension endpoints are open to extensions and local tools, closed to web pages');
  const health = await request('/api/health');
  check('GET /api/health without Origin', health.status === 200 && health.json.ok === true && health.json.app === 'fukidashi' && typeof health.json.version === 'string' && Array.isArray(health.json.mtPairs) && typeof health.json.busy === 'boolean' && ['ja', 'ko', 'zh', 'en', 'es'].every((l) => health.json.langs.includes(l)), health.json);
  const extHealth = await request('/api/health', { headers: { Origin: 'moz-extension://1b2c3d4e-0000-4000-8000-123456789abc' } });
  check('GET /api/health from an extension echoes its origin', extHealth.status === 200 && extHealth.headers['access-control-allow-origin'] === 'moz-extension://1b2c3d4e-0000-4000-8000-123456789abc');
  const webHealth = await request('/api/health', { headers: { Origin: 'https://evil.example' } });
  check('GET /api/health from a web page -> 403, no CORS header', webHealth.status === 403 && !('access-control-allow-origin' in webHealth.headers), webHealth.status);
  const pre = await request('/api/translate', { method: 'OPTIONS', headers: { Origin: 'moz-extension://abc', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,x-fukidashi-settings' } });
  check('preflight from an extension', pre.status === 204 && pre.headers['access-control-allow-origin'] === 'moz-extension://abc' && /X-Fukidashi-Settings/i.test(pre.headers['access-control-allow-headers']) && /Content-Type/i.test(pre.headers['access-control-allow-headers']) && /POST/.test(pre.headers['access-control-allow-methods']), pre.headers);
  check('preflight from a web page -> 403', (await request('/api/translate', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } })).status === 403);
  const webTr = await request('/api/translate', { method: 'POST', body: pageJa, headers: { Origin: 'https://evil.example', ...settingsHeader(BUILTIN) } });
  check('POST /api/translate from a web page -> 403', webTr.status === 403 && webTr.json.ok === false && !('access-control-allow-origin' in webTr.headers), webTr.status);
  check('POST /api/translate from "null" origin -> 403', (await request('/api/translate', { method: 'POST', body: pageJa, headers: { Origin: 'null' } })).status === 403);

  section('POST /api/translate: input checks');
  const tr = (body, s, headers = {}) => request('/api/translate', { method: 'POST', body, headers: { 'Content-Type': 'application/octet-stream', ...(s ? settingsHeader(s) : {}), ...headers } });
  let r = await tr(pageJa, { ...BUILTIN, source: 'xx' });
  check('unknown language -> 400', r.status === 400 && r.json.ok === false, r.json);
  r = await tr(pageJa, { ...BUILTIN, engine: 'llm', llm: { api: 'ollama', url: 'http://example.com:11434', model: 'm' } });
  check('LLM server that is not on this computer -> 400', r.status === 400 && /non-local|127\.0\.0\.1/.test(r.json.error), r.json);
  r = await tr(pageJa, { ...BUILTIN, engine: 'libre', libre: { url: 'https://libretranslate.com' } });
  check('LibreTranslate server that is not on this computer -> 400', r.status === 400, r.json);
  r = await request('/api/translate', { method: 'POST', body: pageJa, headers: { 'X-Fukidashi-Settings': '%7Bnot json' } });
  check('broken settings header -> 400', r.status === 400, r.json);
  r = await tr(Buffer.alloc(0), BUILTIN);
  check('empty body -> 400', r.status === 400, r.json);
  r = await tr(Buffer.from('this is not an image'), BUILTIN);
  check('body that is not an image -> 400', r.status === 400, r.json);
  check('GET /api/translate -> 405', (await request('/api/translate')).status === 405);
  r = await tr(Buffer.alloc(65 * 1024 * 1024, 1), BUILTIN);
  check('65 MB body -> 413', r.status === 413 && r.json.ok === false, r.status);
  r = await post('/api/settings', Buffer.from(JSON.stringify({ pad: 'x'.repeat(1100000) })), { headers: { 'Content-Type': 'application/json' } });
  check('JSON body over 1 MB -> 413', r.status === 413, r.status);

  section('POST /api/translate: one page for the extension');
  let t0 = Date.now();
  r = await tr(pageJa, BUILTIN, { Origin: 'moz-extension://abc' });
  check('page translated', r.status === 200 && r.json.ok === true && r.json.mime === 'image/webp' && r.headers['access-control-allow-origin'] === 'moz-extension://abc', r.json && { ...r.json, image: undefined });
  if (r.json?.image) {
    const img = Buffer.from(r.json.image, 'base64');
    check('image is WebP by default (base64)', img.subarray(0, 4).toString() === 'RIFF' && img.subarray(8, 12).toString() === 'WEBP');
    check('blocks carry box, text, confidence, translation', r.json.blocks.length > 0 && r.json.blocks.every((b) => Array.isArray(b.box) && b.box.length === 4 && typeof b.text === 'string' && typeof b.confidence === 'number' && typeof b.translation === 'string' && b.translation.length > 0), r.json.blocks[0]);
    check('engine is the built-in translator', r.json.engine === 'builtin' && typeof r.json.timings.total === 'number', r.json.engine);
    console.log(`         ${r.json.blocks.length} bubbles in ${((Date.now() - t0) / 1000).toFixed(1)} s, e.g. "${r.json.blocks[0].text}" -> "${r.json.blocks[0].translation}"`);
  }
  r = await tr(pageJa, { ...BUILTIN, format: 'png' });
  check('format "png" is honoured', r.status === 200 && r.json.mime === 'image/png' && Buffer.from(r.json.image, 'base64').subarray(1, 4).toString() === 'PNG', r.json?.mime);
  r = await tr(blank, BUILTIN);
  check('page without text -> { ok, unchanged, blocks: [] }', r.status === 200 && r.json.ok === true && r.json.unchanged === true && Array.isArray(r.json.blocks) && r.json.blocks.length === 0 && !('image' in r.json), r.json);

  section('Folder browser');
  r = await get(`/api/fs?path=${encodeURIComponent(tmp)}`);
  const m = r.json.folders?.find((f) => f.name === 'manga');
  check('lists sub-folders with page counts', r.status === 200 && m && m.images === 0 && m.total === 3 && r.json.parent === dirname(tmp) && r.json.crumbs.at(-1).path === tmp, r.json.folders);
  check('shortcuts include Home', r.json.shortcuts[0].name === 'Home');
  check('the symlink and the text file are not counted', (await get(`/api/fs?path=${encodeURIComponent(join(manga, 'ch1'))}`)).json.images === 1);
  r = await get(`/api/fs?path=${encodeURIComponent(join(manga, 'ch1', '..', 'ch2'))}`);
  check('"..": the path is resolved', r.json.path === join(manga, 'ch2') && r.json.images === 2, r.json.path);
  check('relative path -> 400', (await get('/api/fs?path=manga')).status === 400);
  check('missing folder -> 404', (await get(`/api/fs?path=${encodeURIComponent(join(tmp, 'nope'))}`)).status === 404);
  check('POST /api/fs -> 405', (await post('/api/fs', {})).status === 405);

  section('Local LLM detection');
  r = await get('/api/llm?url=' + encodeURIComponent('http://example.com:11434'));
  check('a server that is not on this computer -> 400', r.status === 400, r.json);
  r = await get('/api/llm?url=' + encodeURIComponent('http://127.0.0.1:9') + '&api=openai');
  check('nothing listening at the address asked for -> answered: false', r.status === 200 && r.json.answered === false && Array.isArray(r.json.models) && (r.json.server === null || /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(r.json.server.url)), r.json);

  section('Settings');
  r = await post('/api/settings', { target: 'es', uppercase: false, libre: { url: 'http://evil.example:5000' } });
  check('non-local server in settings -> 400', r.status === 400, r.json);
  r = await post('/api/settings', { source: 'ko', target: 'es', engine: 'builtin', uppercase: false, format: 'webp', junk: 'dropped' });
  const onDisk = JSON.parse(await readFile(join(tmp, 'config', 'app.json'), 'utf8'));
  check('settings are saved to app.json', r.status === 200 && onDisk.source === 'ko' && onDisk.target === 'es' && onDisk.uppercase === false && onDisk.format === 'webp' && !('junk' in onDisk), onDisk);
  check('app.json is private (0600)', ((await stat(join(tmp, 'config', 'app.json'))).mode & 0o777) === 0o600);
  check('GET /api/settings returns them', (await get('/api/settings')).json.settings.target === 'es');
  r = await get('/api/app');
  check('GET /api/app', r.status === 200 && r.json.langs.length === 5 && r.json.settings.source === 'ko' && typeof r.json.builtin['ja-en'] === 'boolean' && r.json.modelsDoc.endsWith('MODELS.md'), r.json);

  section('Starting a folder job: input checks');
  check('relative input -> 400', (await post('/api/jobs', { ...BUILTIN, input: 'manga' })).status === 400);
  check('missing folder -> 404', (await post('/api/jobs', { ...BUILTIN, input: join(tmp, 'nope') })).status === 404);
  check('a file instead of a folder -> 400', (await post('/api/jobs', { ...BUILTIN, input: join(tmp, 'secret.png') })).status === 400);
  check('output inside the input -> 400', (await post('/api/jobs', { ...BUILTIN, input: manga, output: join(manga, 'out') })).status === 400);
  check('output equal to the input -> 400', (await post('/api/jobs', { ...BUILTIN, input: manga, output: manga })).status === 400);
  check('input inside the output -> 400', (await post('/api/jobs', { ...BUILTIN, input: manga, output: tmp })).status === 400);
  check('same language twice -> 400', (await post('/api/jobs', { ...BUILTIN, target: 'ja', input: manga })).status === 400);
  check('non-local LLM server -> 400', (await post('/api/jobs', { ...BUILTIN, input: manga, llm: { url: 'http://10.0.0.5:11434' } })).status === 400);
  check('no job was created by the refused requests', (await get('/api/jobs')).json.jobs.length === 0);

  section('A whole folder, start to finish');
  t0 = Date.now();
  r = await post('/api/jobs', { ...BUILTIN, input: manga });
  check('POST /api/jobs -> { id }', r.status === 200 && /^[0-9a-f]{16}$/.test(r.json.id) && r.json.output === join(tmp, 'manga [en]'), r.json);
  const id = r.json.id;
  check('event stream without token -> 401', (await request(`/api/jobs/${id}/events`)).status === 401);
  // While the first page is being translated, a page arrives from the extension:
  // it must be done before the folder job goes on to its remaining pages.
  let slotted = null;
  let fired = false;
  let busyDuring = null;
  const seen = await events(id, (ev) => {
    if (ev.type === 'working' && !fired) {
      fired = true;
      request('/api/health').then((res) => (busyDuring = res.json.busy));
      tr(blank, BUILTIN, { Origin: 'moz-extension://abc' }).then(async (res) => {
        const state = (await get(`/api/jobs/${id}`)).json.job;
        slotted = { status: res.status, ok: res.json?.ok, handled: Object.values(state.counts).reduce((a, b) => a + b, 0), total: state.total, jobStatus: state.status };
      });
    }
    return ev.type === 'done';
  });
  const done = seen.at(-1).job;
  console.log(`         job took ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  check('stream starts with a snapshot', seen[0].type === 'snapshot' && seen[0].job.id === id);
  check('a snapshot lists every page', seen.some((e) => e.type === 'snapshot' && e.job.pages.length === 3 && e.job.pages.slice(1).every((p) => p.status === 'pending')));
  const working = seen.filter((e) => e.type === 'working').map((e) => e.index);
  check('a "working" event announces each page before its result', working.length >= 2 && working.every((i) => seen.findIndex((e) => e.type === 'working' && e.index === i) < seen.findIndex((e) => e.type === 'page' && e.page.index === i)), working);
  const pageEvents = seen.filter((e) => e.type === 'page').map((e) => e.page);
  check('one page event per page, in order', pageEvents.length === 3 && pageEvents.map((p) => p.file).join() === ['ch1/001.png', 'ch2/001.png', 'ch2/002-blank.png'].join(), pageEvents.map((p) => p.file));
  check('job finished: 2 translated, 1 without text, 0 failed', done.status === 'done' && done.counts.translated === 2 && done.counts.unchanged === 1 && done.counts.failed === 0 && done.total === 3, done);
  check('the extension page was slotted in between folder pages', slotted && slotted.status === 200 && slotted.ok === true && slotted.handled < slotted.total && slotted.jobStatus === 'running', slotted);
  check('health says busy during the job and idle after it', busyDuring === true && (await request('/api/health')).json.busy === false, busyDuring);
  for (const f of ['ch1/001.png', 'ch2/001.png', 'ch2/002-blank.png', 'fukidashi.json']) check(`output has ${f}`, await stat(join(tmp, 'manga [en]', f)).then((s) => s.size > 0, () => false));
  check('originals are untouched', (await readFile(join(manga, 'ch1', '001.png'))).equals(pageJa));
  r = await get(`/api/jobs/${id}`);
  check('GET /api/jobs/:id has per-page results', r.json.job.pages.length === 3 && r.json.job.pages[0].status === 'translated' && r.json.job.pages[0].blocks > 0 && r.json.job.pages[2].status === 'unchanged', r.json.job.pages);
  r = await get(`/api/jobs/${id}/page?index=0`);
  check('GET /api/jobs/:id/page has the text pairs', r.status === 200 && r.json.blocks.length === r.json.page.blocks && r.json.blocks.every((b) => b.text && typeof b.translation === 'string' && b.box.length === 4), r.json.blocks?.[0]);
  check('unknown page -> 404', (await get(`/api/jobs/${id}/page?index=99`)).status === 404 && (await get(`/api/jobs/${id}/page`)).status === 404);
  check('GET /api/jobs lists the job', (await get('/api/jobs')).json.jobs.some((j) => j.id === id && j.status === 'done'));
  check('unknown job -> 404', (await get('/api/jobs/0123456789abcdef')).status === 404);
  check('the last folder is remembered', JSON.parse(await readFile(join(tmp, 'config', 'app.json'), 'utf8')).lastFolder === tmp);

  section('Rule: images only from the folders of a known job');
  const image = (q, opts) => request(`/api/image?${q}`, opts);
  const q = (side, file, extra = '') => `job=${id}&side=${side}&file=${encodeURIComponent(file)}${extra}`;
  r = await image(q('in', 'ch1/001.png', `&token=${token}`));
  check('original page, token in the query', r.status === 200 && r.headers['content-type'] === 'image/png' && r.body.equals(pageJa), r.status);
  r = await image(q('out', 'ch1/001.png'), { auth: true });
  check('translated page, token in the header', r.status === 200 && r.headers['content-type'] === 'image/png' && !r.body.equals(pageJa), r.status);
  r = await image(q('out', 'ch1/001.png', '&w=200'), { auth: true });
  check('thumbnail is a 200 px wide WebP', r.status === 200 && r.headers['content-type'] === 'image/webp' && (await sharp(r.body).metadata()).width === 200, r.status);
  check('no token -> 401', (await image(q('in', 'ch1/001.png'))).status === 401);
  check('from a web page -> 403', (await image(q('in', 'ch1/001.png', `&token=${token}`), { headers: { Origin: 'https://evil.example' } })).status === 403);
  for (const [side, file, why] of [
    ['in', '../secret.png', '"../" out of the input folder'],
    ['out', '../secret.png', '"../" out of the output folder'],
    ['in', 'ch1/../../secret.png', 'nested "../"'],
    ['in', join(tmp, 'secret.png'), 'absolute path'],
    ['in', 'ch1/link.png', 'symlink that leaves the folder'],
    ['in', 'notes.txt', 'a file that is not an image'],
    ['out', 'fukidashi.json', 'the job log'],
    ['in', '../secret.txt', 'traversal to a text file'],
    ['in', '/etc/passwd', '/etc/passwd'],
    ['in', '../../../../../../etc/passwd', 'deep traversal'],
    ['in', '.', 'the folder itself'],
  ]) {
    r = await image(q(side, file), { auth: true });
    check(`${why} -> 403`, r.status === 403 && !r.body.includes('top secret') && !r.body.equals(blank), `${r.status} ${r.body.subarray(0, 80)}`);
  }
  check('unknown job -> 404', (await image(`job=ffffffffffffffff&side=in&file=${encodeURIComponent('ch1/001.png')}`, { auth: true })).status === 404);
  check('missing page -> 404', (await image(q('in', 'ch1/999.png'), { auth: true })).status === 404);
  check('side must be in or out', (await image(q('sideways', 'ch1/001.png'), { auth: true })).status === 400);

  section('Open the output folder');
  r = await post('/api/open', { job: id, path: '/etc' });
  check('opens the output folder of the job, nothing else', r.status === 200 && opened.length === 1 && opened[0] === join(tmp, 'manga [en]'), opened);
  check('unknown job -> 404, nothing opened', (await post('/api/open', { job: 'nope', path: '/etc' })).status === 404 && (await post('/api/open', { path: tmp })).status === 404 && opened.length === 1);

  section('Running the same folder again');
  r = await post('/api/jobs', { ...BUILTIN, input: manga });
  const again = await events(r.json.id, (ev) => ev.type === 'done');
  const againJob = again.at(-1).job;
  check('every page is skipped as already done', againJob.status === 'done' && againJob.counts.skipped === 3 && againJob.counts.translated === 0, againJob.counts);
  r = await get(`/api/jobs/${r.json.id}/page?index=0`);
  check('skipped pages still have their text pairs', r.json.page.status === 'skipped' && r.json.blocks.length > 0 && r.json.blocks[0].translation.length > 0, r.json);
  r = await get(`/api/fs?path=${encodeURIComponent(tmp)}`);
  check('the output folder is marked and not counted as input', r.json.folders.find((f) => f.name === 'manga [en]')?.isOutput === true && r.json.total === 3 + 1, r.json);

  section('Stop');
  r = await post('/api/jobs', { ...BUILTIN, input: manga, force: true, output: join(tmp, 'second run') });
  const stopId = r.json.id;
  let stopReply = null;
  const stopSeen = await events(stopId, (ev) => {
    if (ev.type === 'working' && !stopReply) stopReply = post(`/api/jobs/${stopId}/stop`);
    return ev.type === 'done';
  });
  const stopped = stopSeen.at(-1).job;
  check('POST /api/jobs/:id/stop -> stopping', (await stopReply).json.status === 'stopping', (await stopReply).json);
  check('the job stops after the page in progress', stopped.status === 'stopped' && stopped.counts.translated === 1 && stopSeen.filter((e) => e.type === 'page').length === 1, stopped);
  check('a "status" event announced it', stopSeen.some((e) => e.type === 'status' && e.job.status === 'stopping'));
  check('the finished page was kept', await stat(join(tmp, 'second run', 'ch1', '001.png')).then(() => true, () => false));

  section('Starting the app twice');
  const second = await startServer({ ...options, open: true });
  check('a second start finds the running app and opens it', second.alreadyRunning === true && second.url === app.url && opened.at(-1) === app.url, second);
  const blocker = http.createServer((_, res) => res.end('hi'));
  await new Promise((res) => blocker.listen(PORT + 1, '127.0.0.1', res));
  const clash = await startServer({ ...options, port: PORT + 1 }).catch((e) => e);
  check('a port used by another program gives a clear error', clash instanceof Error && /already used/.test(clash.message), String(clash?.message || clash));
  blocker.close();

  section('When the engine cannot start (models not downloaded)');
  const broken = await startServer({ ...options, port: PORT + 2, configDir: join(tmp, 'config2'), createEngine: async () => Promise.reject(new Error('Models not found. Run: npm run fetch-models')) });
  const viaBroken = (path, opts = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: PORT + 2, path, method: opts.method || 'GET', agent: false, headers: { Host: `127.0.0.1:${PORT + 2}`, 'X-Fukidashi-Token': broken.token, 'Content-Type': 'application/json' } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
      });
      req.on('error', reject);
      req.end(opts.body ? JSON.stringify(opts.body) : undefined);
    });
  r = await viaBroken('/api/health');
  check('health -> 503 with the reason', r.status === 503 && r.json.ok === false && r.json.app === 'fukidashi' && /fetch-models/.test(r.json.error), r.json);
  check('the app page is told why', /fetch-models/.test((await viaBroken('/api/app')).json.engineError));
  check('the token of one server does not open another', (await request('/api/fs', { headers: { 'X-Fukidashi-Token': broken.token } })).status === 401);
  r = await viaBroken('/api/jobs', { method: 'POST', body: { ...BUILTIN, input: manga, output: join(tmp, 'never') } });
  await sleep(300);
  r = await viaBroken(`/api/jobs/${r.json.id}`);
  check('a folder job fails with the reason instead of hanging', r.json.job.status === 'failed' && /fetch-models/.test(r.json.job.error), r.json.job);
  await broken.close();

  section('Quit');
  check('POST /api/quit needs the token', (await request('/api/quit', { method: 'POST' })).status === 401);
  check('POST /api/quit answers', (await post('/api/quit', {})).status === 200);
  await sleep(500);
  check('the server is gone', await request('/').then(() => false, () => true));
  check('server.json was removed', await stat(join(tmp, 'config', 'server.json')).then(() => false, () => true));

  exitCode = failures.length ? 1 : 0;
} catch (e) {
  console.error('\nThe test run broke off:', e);
} finally {
  await app.close();
  await rm(tmp, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? ':\n  - ' + failures.join('\n  - ') : ''}`);
process.exit(exitCode);
