// Fukidashi desktop app: a local web UI and a JSON API on 127.0.0.1.
//
//   node app/cli.mjs serve [--port 7575] [--no-open]
//
// The server can read folders, so it is strict about who may talk to it:
//   - it listens on 127.0.0.1 only and rejects any other Host header
//     (DNS rebinding);
//   - the app's own endpoints need the random token made at start-up and
//     refuse every foreign Origin;
//   - the two endpoints for the browser extension (/api/health and
//     /api/translate) take no path at all, only image bytes, and are closed
//     to web pages;
//   - images are served only from the input/output folder of a job that was
//     started in this run, after resolving symlinks.
import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, unlinkSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { translateFolder, defaultOutDir, IMAGE_EXTENSIONS, LOG_NAME } from './jobs.mjs';
import { LANGS, LANG_CODES, mtRoute } from '../src/core/langs.js';
import { FONTS } from '../src/core/fonts.js';
import { listModels, PRESETS, assertLoopback } from '../src/core/translate-llm.js';
import { findLocalLLM, forgetLocalLLM } from '../src/core/translate.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const UI_DIR = join(ROOT, 'app', 'ui');
const MAX_BODY = 64 * 1024 * 1024; // one page image
const MAX_JSON = 1024 * 1024;
const MAX_WAITING = 200; // extension pages waiting for the engine
const ENGINES = ['auto', 'llm', 'builtin', 'libre'];
const FORMATS = ['png', 'webp', 'jpg'];
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
};
const IMAGE_MIME = { png: 'image/png', webp: 'image/webp', jpg: 'image/jpeg' };
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (message) => new HttpError(400, message);

/** Is `child` the same as, or inside, `parent`? Both must be absolute and normalised. */
const inside = (child, parent) => {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
};

/** One engine task at a time. Pages for the extension go before folder pages. */
function createQueue() {
  const urgent = [];
  const normal = [];
  let running = false;
  const pump = async () => {
    if (running) return;
    const task = urgent.shift() || normal.shift();
    if (!task) return;
    running = true;
    try {
      task.resolve(await task.fn());
    } catch (e) {
      task.reject(e);
    }
    running = false;
    pump();
  };
  return {
    run(fn, isUrgent = false) {
      return new Promise((res, rej) => {
        (isUrgent ? urgent : normal).push({ fn, resolve: res, reject: rej });
        pump();
      });
    },
    get waiting() {
      return urgent.length;
    },
    get busy() {
      return running || urgent.length + normal.length > 0;
    },
  };
}

function loopbackUrl(value, what) {
  if (typeof value !== 'string' || value.length > 300) throw bad(`${what}: invalid address`);
  try {
    assertLoopback(value);
  } catch (e) {
    throw bad(e.message);
  }
  return value;
}

/** Keep the known settings, with checked values. Anything else is dropped. */
function cleanSettings(raw, { formats = FORMATS, format = 'png' } = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw bad('Settings must be a JSON object');
  const s = { source: raw.source ?? 'ja', target: raw.target ?? 'en', engine: raw.engine ?? 'auto', uppercase: raw.uppercase !== false, format: raw.format ?? format };
  if (!LANG_CODES.includes(s.source)) throw bad(`Unknown source language "${s.source}". Use one of: ${LANG_CODES.join(', ')}`);
  if (!LANG_CODES.includes(s.target)) throw bad(`Unknown target language "${s.target}". Use one of: ${LANG_CODES.join(', ')}`);
  if (!ENGINES.includes(s.engine)) throw bad(`Unknown translator "${s.engine}". Use one of: ${ENGINES.join(', ')}`);
  if (!formats.includes(s.format)) throw bad(`Unknown format "${s.format}". Use one of: ${formats.join(', ')}`);
  if (raw.llm != null) {
    if (typeof raw.llm !== 'object') throw bad('llm must be an object');
    const llm = {};
    if (raw.llm.api != null) {
      if (raw.llm.api !== 'ollama' && raw.llm.api !== 'openai') throw bad('llm.api must be "ollama" or "openai"');
      llm.api = raw.llm.api;
    }
    if (raw.llm.url) llm.url = loopbackUrl(raw.llm.url, 'LLM server');
    if (raw.llm.model != null) llm.model = String(raw.llm.model).slice(0, 200);
    if (typeof raw.llm.style === 'string') llm.style = raw.llm.style.slice(0, 40);
    s.llm = llm;
  }
  if (raw.libre != null) {
    if (typeof raw.libre !== 'object') throw bad('libre must be an object');
    s.libre = raw.libre.url ? { url: loopbackUrl(raw.libre.url, 'LibreTranslate server') } : {};
  }
  if (Array.isArray(raw.context)) s.context = raw.context.filter((c) => typeof c === 'string').slice(-16).map((c) => c.slice(0, 500));
  if (Number.isFinite(raw.quality)) s.quality = Math.min(100, Math.max(1, Math.round(raw.quality)));
  return s;
}

function configHome() {
  if (process.platform === 'win32' && process.env.APPDATA) return join(process.env.APPDATA, 'fukidashi');
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'fukidashi');
}

/** Open a folder or an address with the desktop's default program. Never through a shell. */
function systemOpen(target) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  return new Promise((res, rej) => {
    const child = spawn(cmd, [target], { stdio: 'ignore', detached: true, shell: false });
    child.once('error', (e) => rej(new Error(`Could not run ${cmd}: ${e.message}`)));
    child.once('spawn', () => {
      child.unref();
      res();
    });
  });
}

/**
 * Start the app.
 * @param port          TCP port on 127.0.0.1 (0 = any free port)
 * @param open          open the app in the default browser
 * @param device        'cpu' | 'cuda', handed to the engine
 * @param configDir     where app.json lives (default ~/.config/fukidashi)
 * @param createEngine  engine factory, replaceable in tests
 * @param openPath      opener for folders and the browser, replaceable in tests
 * @param log           where the terminal messages go
 * @param onQuit        called after "Quit" in the app closed the server
 * @returns {{ url, origin, port, token, server, close }} or { alreadyRunning: true, url }
 */
export async function startServer({ port = 7575, open = true, device = 'cpu', configDir = configHome(), createEngine, openPath = systemOpen, log = console.log, onQuit = () => process.exit(0) } = {}) {
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
  const version = pkg.version;
  const token = randomBytes(24).toString('base64url');
  const tokenBytes = Buffer.from(token);
  const settingsPath = join(configDir, 'app.json');
  const runtimePath = join(configDir, 'server.json');
  const queue = createQueue();
  const jobs = new Map();
  const streams = new Set(); // open event streams
  let jobChain = Promise.resolve();
  let origin = '';
  let hosts = new Set();
  let origins = new Set();

  // --- models (first-run download) ------------------------------------------
  const modelsApi = createEngine ? null : await import('./models.mjs'); // tests inject their own engine
  const modelListeners = new Set();
  const fetching = { active: false, done: 0, total: 0, filesDone: 0, files: 0, error: '' };
  async function modelState() {
    if (!modelsApi) return { ready: true, dir: '', missing: 0, fetching };
    const dir = await modelsApi.modelsDir();
    const missing = (await modelsApi.missingModels(dir)).length;
    // usable as soon as the Japanese -> English set is complete
    const ready = (await modelsApi.missingModels(dir, { minimal: true })).length === 0;
    return { ready, dir, missing, fetching };
  }
  function startModelFetch() {
    if (fetching.active || !modelsApi) return;
    Object.assign(fetching, { active: true, done: 0, total: 0, filesDone: 0, files: 0, error: '' });
    let last = 0;
    const tell = async (force) => {
      if (!force && Date.now() - last < 400) return;
      last = Date.now();
      const data = `data: ${JSON.stringify({ type: 'models', models: await modelState() })}\n\n`;
      for (const r of modelListeners) r.write(data);
    };
    modelsApi
      .fetchModels({ onProgress: (p) => (Object.assign(fetching, { done: p.done, total: p.total, filesDone: p.filesDone, files: p.files }), tell(false)) })
      .then(
        () => log('AI models downloaded.'),
        (e) => (fetching.error = String(e?.message || e)),
      )
      .finally(() => {
        fetching.active = false;
        enginePromise = null; // start the engine with the new files
        engineError = '';
        tell(true);
      });
  }

  // --- local LLM control ------------------------------------------------------
  // Tests inject their own engine and must not touch a real Ollama.
  const ollama = createEngine ? null : await import('./ollama.mjs');
  let ollamaChild = null; // set when this app started the server
  const ollamaUrl = () => (saved.llm?.api !== 'openai' && saved.llm?.url) || 'http://127.0.0.1:11434';
  async function llmState() {
    if (!ollama) return { running: false, startedByApp: false, installed: false, loaded: [] };
    const running = await ollama.isRunning(ollamaUrl());
    return { running, startedByApp: !!ollamaChild, installed: !!(await ollama.findBinary()), loaded: running ? await ollama.loadedModels(ollamaUrl()).catch(() => []) : [] };
  }
  let llmStarting = null; // pending start: LLM look-ups wait for it instead of reporting "nothing running"
  function startLlm() {
    if (!ollama || ollamaChild) return Promise.resolve();
    return (llmStarting ||= (async () => {
      const r = await ollama.ensureServer({ url: ollamaUrl(), log }).catch(() => null);
      if (r?.started) ollamaChild = r.child;
      if (r?.running) forgetLocalLLM();
    })().finally(() => (llmStarting = null)));
  }
  /** Unload every model; with stop=true also end the server if this app started it. */
  async function llmOff({ stop = false } = {}) {
    if (!ollama) return [];
    const names = await ollama.unloadAll(ollamaUrl()).catch(() => []);
    if (stop && ollamaChild) {
      ollama.stopServer(ollamaChild);
      ollamaChild = null;
      forgetLocalLLM();
    }
    return names;
  }

  // --- engine -------------------------------------------------------------
  let enginePromise = null;
  let engineError = '';
  const getEngine = () =>
    (enginePromise ||= (async () => {
      try {
        const make = createEngine || (await import('./engine.mjs')).createEngine;
        const engine = await make({ device, log: (m) => log(m) });
        engineError = '';
        return engine;
      } catch (e) {
        engineError = String(e?.message || e);
        enginePromise = null; // try again next time, e.g. after `npm run fetch-models`
        throw new HttpError(503, engineError);
      }
    })());

  // --- saved settings -------------------------------------------------------
  let saved = { ...cleanSettings({}, { formats: ['keep', ...FORMATS], format: 'keep' }), force: false, lastFolder: '' };
  try {
    saved = { ...saved, ...cleanSaved(JSON.parse(await readFile(settingsPath, 'utf8'))) };
  } catch {
    /* first run or unreadable file: defaults */
  }
  function cleanSaved(raw) {
    const s = cleanSettings(raw, { formats: ['keep', ...FORMATS], format: 'keep' });
    delete s.context;
    delete s.quality;
    s.force = raw.force === true;
    s.lastFolder = typeof raw.lastFolder === 'string' && isAbsolute(raw.lastFolder) ? raw.lastFolder.slice(0, 4096) : '';
    s.llmStart = raw.llmStart !== false; // start Ollama together with the app when it is installed
    s.llmOffOnExit = raw.llmOffOnExit !== false; // unload every LLM when the app closes
    return s;
  }
  async function writePrivate(path, data) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, data, { mode: 0o600 });
    await rename(tmp, path);
  }
  async function saveSettings(patch) {
    saved = { ...saved, ...cleanSaved({ ...saved, ...patch }) };
    try {
      await writePrivate(settingsPath, JSON.stringify(saved, null, 1));
    } catch (e) {
      log(`Could not save settings: ${e.message}`);
    }
    return saved;
  }

  // --- responses ------------------------------------------------------------
  const BASE = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };
  function send(res, status, body, headers = {}) {
    if (res.headersSent) return res.end();
    res.writeHead(status, { ...BASE, ...headers, 'Content-Length': Buffer.byteLength(body) });
    res.end(res.req.method === 'HEAD' ? undefined : body);
  }
  const json = (res, status, obj, headers) => send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', ...headers });

  function readBody(req, limit) {
    // An oversized body is read to its end and thrown away (so the client gets
    // a proper 413 instead of a reset connection), but never kept in memory.
    return new Promise((res, rej) => {
      const tooLarge = new HttpError(413, `Request body too large (limit ${Math.round(limit / 1048576)} MB)`);
      let over = Number(req.headers['content-length']) > limit;
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) {
          over = true;
          chunks.length = 0;
          if (size > limit * 4) req.destroy();
        } else if (!over) chunks.push(c);
      });
      req.on('end', () => (over ? rej(tooLarge) : res(Buffer.concat(chunks))));
      req.on('error', rej);
      req.on('close', () => rej(over ? tooLarge : bad('The request was cut off')));
    });
  }
  async function readJson(req) {
    const body = await readBody(req, MAX_JSON);
    try {
      const obj = JSON.parse(body.toString('utf8') || '{}');
      if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('not an object');
      return obj;
    } catch {
      throw bad('The request body must be a JSON object');
    }
  }
  const tokenOk = (t) => {
    if (typeof t !== 'string') return false;
    const b = Buffer.from(t);
    return b.length === tokenBytes.length && timingSafeEqual(b, tokenBytes);
  };

  // --- folders ------------------------------------------------------------
  const isImage = (name) => IMAGE_EXTENSIONS.has(extname(name).toLowerCase());

  /** What one folder holds directly. */
  async function scan(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    const folders = [];
    let images = 0;
    let isOutput = false;
    for (const e of entries) {
      if (e.name === LOG_NAME && e.isFile()) isOutput = true;
      if (e.name.startsWith('.')) continue;
      if (e.isDirectory()) folders.push(e.name);
      else if (e.isFile() && isImage(e.name)) images++;
    }
    return { folders: folders.sort(natural.compare), images, isOutput };
  }

  /** Pages a job would find below `dir` (same rules as listImages), within a budget of folders to visit. */
  async function countPages(dir, budget, first) {
    let here;
    try {
      here = first || (await scan(dir));
    } catch {
      return 0;
    }
    let n = here.images;
    for (const name of here.folders) {
      if (budget.left-- <= 0 || Date.now() > budget.deadline) {
        budget.more = true;
        break;
      }
      const child = join(dir, name);
      let sub;
      try {
        sub = await scan(child);
      } catch {
        continue;
      }
      if (!sub.isOutput) n += await countPages(child, budget, sub);
    }
    return n;
  }

  async function shortcuts() {
    const home = homedir();
    const named = { Downloads: join(home, 'Downloads'), Pictures: join(home, 'Pictures'), Documents: join(home, 'Documents'), Desktop: join(home, 'Desktop') };
    try {
      // desktops with translated folder names keep the real paths here
      const text = await readFile(join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'user-dirs.dirs'), 'utf8');
      for (const [key, label] of [['DOWNLOAD', 'Downloads'], ['PICTURES', 'Pictures'], ['DOCUMENTS', 'Documents'], ['DESKTOP', 'Desktop']]) {
        const m = text.match(new RegExp(`^XDG_${key}_DIR="(.+)"$`, 'm'));
        if (m) named[label] = m[1].replace(/^\$HOME/, home);
      }
    } catch {}
    const out = [{ name: 'Home', path: home }];
    const seen = new Set([home]);
    for (const [name, path] of Object.entries(named)) {
      if (seen.has(path)) continue;
      seen.add(path);
      if (await stat(path).then((s) => s.isDirectory(), () => false)) out.push({ name, path });
    }
    if (saved.lastFolder && !seen.has(saved.lastFolder) && (await stat(saved.lastFolder).then((s) => s.isDirectory(), () => false))) out.push({ name: 'Last used', path: saved.lastFolder });
    return out;
  }

  async function browse(pathArg) {
    let wanted = pathArg || saved.lastFolder || homedir();
    if (typeof wanted !== 'string' || wanted.includes('\0')) throw bad('Invalid path');
    wanted = wanted.replace(/^~(?=$|[\\/])/, homedir());
    if (!isAbsolute(wanted)) throw bad('Give the full path of a folder, for example ' + join(homedir(), 'Manga'));
    let real;
    let info;
    try {
      real = await realpath(resolve(wanted));
      info = await stat(real);
    } catch {
      if (!pathArg) return browse(homedir());
      throw new HttpError(404, `Folder not found: ${wanted}`);
    }
    if (!info.isDirectory()) real = dirname(real);
    let here;
    try {
      here = await scan(real);
    } catch (e) {
      throw new HttpError(e.code === 'EACCES' ? 403 : 500, e.code === 'EACCES' ? `No permission to read ${real}` : `Could not read ${real}: ${e.message}`);
    }
    // counting stops early in huge trees so the list always comes back quickly;
    // the count is then shown as "or more" and the job itself counts exactly
    const budget = { left: 2000, deadline: Date.now() + 600, more: false };
    const folders = [];
    let total = here.images;
    for (const name of here.folders.slice(0, 2000)) {
      const path = join(real, name);
      let sub;
      try {
        sub = await scan(path);
      } catch {
        folders.push({ name, path, images: 0, total: 0, locked: true });
        continue;
      }
      const share = Math.min(400, Math.max(0, budget.left));
      const own = { left: share, deadline: budget.deadline, more: false };
      const pages = await countPages(path, own, sub);
      budget.left -= share - Math.max(0, own.left);
      if (own.more) budget.more = true;
      if (!sub.isOutput) total += pages;
      folders.push({ name, path, images: sub.images, total: pages, more: own.more, isOutput: sub.isOutput, folders: sub.folders.length });
    }
    const root = parsePath(real).root;
    const crumbs = [{ name: root, path: root }];
    let acc = root;
    for (const part of real.slice(root.length).split(sep).filter(Boolean)) {
      acc = join(acc, part);
      crumbs.push({ name: part, path: acc });
    }
    return {
      ok: true,
      path: real,
      name: basename(real) || root,
      parent: real === root ? null : dirname(real),
      crumbs,
      shortcuts: await shortcuts(),
      images: here.images,
      total,
      more: budget.more || here.folders.length > 2000,
      isOutput: here.isOutput,
      folders,
    };
  }

  // --- jobs ---------------------------------------------------------------
  const summary = (job) => ({
    id: job.id,
    status: job.status,
    name: basename(job.input),
    input: job.input,
    output: job.output,
    settings: job.settings,
    total: job.total,
    counts: job.counts,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    seconds: job.seconds,
    error: job.error,
    now: Date.now(),
  });
  function emit(job, event) {
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of job.listeners) res.write(line);
  }

  /** The longest existing part of a path with symlinks resolved, plus the rest. */
  async function realResolve(path) {
    let head = resolve(path);
    const tail = [];
    for (;;) {
      try {
        return join(await realpath(head), ...tail);
      } catch {
        const up = dirname(head);
        if (up === head) return resolve(path);
        tail.unshift(basename(head));
        head = up;
      }
    }
  }

  async function createJob(body) {
    const settings = { ...cleanSettings(body, { formats: ['keep', ...FORMATS], format: 'keep' }), force: body.force === true };
    delete settings.context;
    if (typeof body.input !== 'string' || !body.input || body.input.includes('\0') || !isAbsolute(body.input)) throw bad('Give the full path of the folder to translate');
    let input;
    try {
      input = await realpath(resolve(body.input));
    } catch {
      throw new HttpError(404, `Folder not found: ${body.input}`);
    }
    if (!(await stat(input)).isDirectory()) throw bad(`Not a folder: ${input}`);
    if (settings.source === settings.target) throw bad('Pick two different languages');
    let output = defaultOutDir(input, settings.target);
    if (body.output != null && body.output !== '') {
      if (typeof body.output !== 'string' || body.output.includes('\0') || !isAbsolute(body.output)) throw bad('Give the full path of the output folder');
      output = body.output;
    }
    output = await realResolve(output);
    if (output === input) throw bad('The output folder must be different from the folder being translated');
    if (inside(output, input)) throw bad('The output folder cannot be inside the folder being translated');
    if (inside(input, output)) throw bad('The folder being translated cannot be inside the output folder');
    const job = {
      id: randomBytes(8).toString('hex'),
      status: 'queued',
      input,
      output,
      settings,
      total: 0,
      counts: { translated: 0, unchanged: 0, skipped: 0, failed: 0 },
      pages: [],
      details: [],
      createdAt: Date.now(),
      startedAt: 0,
      finishedAt: 0,
      seconds: 0,
      error: '',
      signal: { aborted: false },
      listeners: new Set(),
    };
    jobs.set(job.id, job);
    jobChain = jobChain.then(() => runJob(job));
    saveSettings({ ...settings, lastFolder: dirname(input) });
    return job;
  }

  async function runJob(job) {
    const finish = (status, error = '') => {
      job.status = status;
      job.error = error;
      job.finishedAt = Date.now();
      emit(job, { type: 'done', job: summary(job) });
    };
    try {
      if (job.signal.aborted) return finish('stopped');
      const engine = await getEngine();
      if (job.signal.aborted) return finish('stopped');
      job.status = 'running';
      job.startedAt = Date.now();
      emit(job, { type: 'status', job: summary(job) });
      const indexOf = new Map();
      // folder pages wait their turn behind pages sent by the extension
      const queued = {
        ...engine,
        translateImage: (file, s) =>
          queue.run(() => {
            const i = indexOf.get(file);
            if (i !== undefined) {
              job.pages[i].status = 'working';
              emit(job, { type: 'working', index: i });
            }
            return engine.translateImage(file, s);
          }),
      };
      const done = await translateFolder(
        queued,
        { ...job.settings, input: job.input, output: job.output },
        (ev) => {
          if (ev.type === 'start') {
            job.total = ev.total;
            job.pages = ev.files.map((file, index) => ({ index, file, status: 'pending' }));
            ev.files.forEach((file, i) => indexOf.set(join(ev.input, file), i));
            emit(job, { type: 'snapshot', job: { ...summary(job), pages: job.pages } });
          } else if (ev.type === 'page') {
            const page = { index: ev.index, file: ev.file, output: ev.output, status: ev.status, blocks: ev.blocks || 0 };
            for (const k of ['engine', 'note', 'ms', 'error']) if (ev[k]) page[k] = ev[k];
            job.pages[ev.index] = page;
            job.details[ev.index] = ev.detail || [];
            job.counts[ev.status]++;
            emit(job, { type: 'page', page, counts: job.counts, now: Date.now() });
          }
        },
        job.signal,
      );
      job.seconds = done.seconds;
      for (const p of job.pages) if (p.status === 'working') p.status = 'pending';
      const handled = job.counts.translated + job.counts.unchanged + job.counts.skipped + job.counts.failed;
      finish(job.signal.aborted && handled < job.total ? 'stopped' : 'done');
    } catch (e) {
      finish('failed', String(e?.message || e));
    }
  }

  // --- images ---------------------------------------------------------------
  const thumbs = new Map(); // key -> Buffer, oldest first
  let thumbBytes = 0;
  async function thumbnail(file, mtimeMs, width) {
    const key = `${file}|${mtimeMs}|${width}`;
    const hit = thumbs.get(key);
    if (hit) {
      thumbs.delete(key);
      thumbs.set(key, hit);
      return hit;
    }
    const buf = await sharp(file, { failOn: 'none' }).rotate().resize({ width, withoutEnlargement: true }).webp({ quality: 78 }).toBuffer();
    thumbs.set(key, buf);
    thumbBytes += buf.length;
    for (const [k, v] of thumbs) {
      if (thumbBytes <= 96 * 1024 * 1024) break;
      thumbs.delete(k);
      thumbBytes -= v.length;
    }
    return buf;
  }

  async function serveImage(res, q) {
    const job = jobs.get(q.get('job') || '');
    if (!job) throw new HttpError(404, 'Unknown job');
    const side = q.get('side');
    if (side !== 'in' && side !== 'out') throw bad('side must be "in" or "out"');
    const rel = q.get('file');
    if (!rel || rel.includes('\0')) throw bad('file is missing');
    if (!isImage(rel)) throw new HttpError(403, 'Only page images are served');
    let root;
    try {
      root = await realpath(side === 'in' ? job.input : job.output);
    } catch {
      throw new HttpError(404, 'The folder does not exist (yet)');
    }
    // refuse "../" and absolute paths before touching the disk, then again
    // after resolving symlinks
    const wanted = resolve(root, rel);
    if (isAbsolute(rel) || wanted === root || !inside(wanted, root)) throw new HttpError(403, 'That file is outside the folder of this job');
    let file;
    let info;
    try {
      file = await realpath(wanted);
      info = await stat(file);
    } catch {
      throw new HttpError(404, 'Page not found');
    }
    if (file === root || !inside(file, root) || !isImage(file)) throw new HttpError(403, 'That file is outside the folder of this job');
    if (!info.isFile()) throw new HttpError(404, 'Page not found');
    const cache = { 'Cache-Control': 'private, max-age=600', 'Cross-Origin-Resource-Policy': 'same-origin' };
    const w = Number(q.get('w'));
    if (w) {
      const width = Math.min(2000, Math.max(48, Math.round(w) || 0));
      return send(res, 200, await thumbnail(file, info.mtimeMs, width), { ...cache, 'Content-Type': 'image/webp' });
    }
    const type = MIME[extname(file).toLowerCase()];
    if (!type) return send(res, 200, await sharp(file, { failOn: 'none' }).rotate().png().toBuffer(), { ...cache, 'Content-Type': 'image/png' }); // TIFF: browsers cannot show it
    res.writeHead(200, { ...BASE, ...cache, 'Content-Type': type, 'Content-Length': info.size });
    if (res.req.method === 'HEAD') return res.end();
    createReadStream(file).on('error', () => res.destroy()).pipe(res);
  }

  // --- the two endpoints for the browser extension -----------------------------
  async function extensionApi(req, res, path) {
    const from = req.headers.origin;
    const isExtension = typeof from === 'string' && from.startsWith('moz-extension://');
    if (from !== undefined && !isExtension && !origins.has(from)) throw new HttpError(403, 'Web pages may not use this server');
    const cors = isExtension ? { 'Access-Control-Allow-Origin': from, Vary: 'Origin' } : {};
    try {
      if (req.method === 'OPTIONS') {
        const headers = { ...BASE, ...cors, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-Fukidashi-Settings', 'Access-Control-Max-Age': '600', 'Content-Length': 0 };
        if (isExtension && req.headers['access-control-request-private-network']) headers['Access-Control-Allow-Private-Network'] = 'true';
        res.writeHead(204, headers);
        return res.end();
      }
      if (path === '/api/health') {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Use GET');
        const engine = await getEngine().catch((e) => e);
        if (engine instanceof Error) return json(res, 503, { ok: false, app: 'fukidashi', version, error: engine.message }, cors);
        return json(res, 200, { ok: true, app: 'fukidashi', version, langs: LANG_CODES, mtPairs: engine.mtPairs, busy: queue.busy }, cors);
      }
      if (req.method !== 'POST') throw new HttpError(405, 'Use POST');
      if (path === '/api/llm-off') return json(res, 200, { ok: true, unloaded: await llmOff() }, cors);
      let settings = {};
      const header = req.headers['x-fukidashi-settings'];
      if (header) {
        try {
          settings = JSON.parse(decodeURIComponent(header));
        } catch {
          throw bad('X-Fukidashi-Settings must be encodeURIComponent(JSON.stringify(settings))');
        }
      }
      settings = cleanSettings(settings, { format: 'webp' });
      const image = await readBody(req, MAX_BODY);
      if (!image.length) throw bad('The request body must be the image');
      try {
        await sharp(image, { failOn: 'none' }).metadata();
      } catch {
        throw bad('The request body is not an image this app can read');
      }
      if (queue.waiting >= MAX_WAITING) throw new HttpError(429, 'Too many pages are waiting; try again in a moment');
      const engine = await getEngine();
      if (llmStarting) await llmStarting;
      const r = await queue.run(() => engine.translateImage(image, settings), true);
      if (r.unchanged) return json(res, 200, { ok: true, unchanged: true, blocks: [] }, cors);
      return json(res, 200, { ok: true, mime: IMAGE_MIME[settings.format], image: r.image.toString('base64'), blocks: r.blocks, engine: r.engine, note: r.note || '', timings: r.timings }, cors);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) log(`translate failed: ${e?.stack || e}`);
      return json(res, status, { ok: false, error: String(e?.message || e) }, cors);
    }
  }

  // --- the app's own endpoints -------------------------------------------------
  async function appApi(req, res, url) {
    const path = url.pathname;
    const q = url.searchParams;
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const from = req.headers.origin;
    if (from !== undefined && !origins.has(from)) throw new HttpError(403, 'Requests from other sites are refused');
    const jobPath = path.match(/^\/api\/jobs\/([0-9a-f]{16})(?:\/(events|stop|page))?$/);
    const queryToken = method === 'GET' && (path === '/api/image' || path === '/api/models/events' || jobPath?.[2] === 'events');
    if (!tokenOk(req.headers['x-fukidashi-token']) && !(queryToken && tokenOk(q.get('token')))) throw new HttpError(401, 'Missing or wrong token. Open the address printed in the terminal.');
    const allow = (...methods) => {
      if (!methods.includes(method)) throw new HttpError(405, `Use ${methods.join(' or ')}`);
    };

    if (path === '/api/app') {
      allow('GET');
      const engine = await getEngine().catch(() => null);
      const pairs = engine ? engine.mtPairs : [];
      const builtin = {};
      for (const a of LANG_CODES) for (const b of LANG_CODES) if (a !== b) builtin[`${a}-${b}`] = !!mtRoute(a, b, pairs);
      return json(res, 200, {
        ok: true,
        version,
        langs: LANG_CODES.map((code) => ({ code, name: LANGS[code].name, native: LANGS[code].native })),
        mtPairs: pairs,
        builtin,
        engineError,
        models: await modelState(),
        device,
        home: homedir(),
        modelsDoc: join(ROOT, 'docs', 'MODELS.md'),
        settings: saved,
      });
    }
    if (path === '/api/models') {
      // first run of an installed package: the AI models are not there yet
      allow('GET', 'POST');
      if (method === 'POST') startModelFetch();
      return json(res, 200, { ok: true, models: await modelState() });
    }
    if (path === '/api/models/events') {
      allow('GET');
      res.writeHead(200, { ...BASE, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(`retry: 2000\n\ndata: ${JSON.stringify({ type: 'models', models: await modelState() })}\n\n`);
      modelListeners.add(res);
      streams.add(res);
      const beat = setInterval(() => res.write(': keep-alive\n\n'), 15000);
      res.on('close', () => {
        clearInterval(beat);
        modelListeners.delete(res);
        streams.delete(res);
      });
      return;
    }
    if (path === '/api/settings') {
      allow('GET', 'POST');
      if (method === 'POST') await saveSettings(await readJson(req));
      return json(res, 200, { ok: true, settings: saved });
    }
    if (path === '/api/fs') {
      allow('GET');
      return json(res, 200, await browse(q.get('path')));
    }
    if (path === '/api/llm') {
      allow('GET');
      const custom = q.get('url');
      const preferred = custom ? { api: q.get('api') === 'openai' ? 'openai' : 'ollama', url: loopbackUrl(custom, 'LLM server'), model: q.get('model') || '' } : saved.llm;
      if (llmStarting) await llmStarting; // Ollama is being started right now
      if (custom || q.get('refresh')) forgetLocalLLM();
      const found = await findLocalLLM(preferred);
      let models = [];
      if (found) models = await listModels(found).catch(() => [found.model]);
      const preset = found && PRESETS.find((p) => p.api === found.api && p.url === found.url);
      return json(res, 200, {
        ok: true,
        answered: custom ? !!found && found.url === custom : !!found, // did the address that was asked for answer?
        server: found ? { api: found.api, url: found.url, name: preset ? preset.name : found.url } : null,
        model: found ? found.model : '',
        models: models.filter((m) => !/embed/i.test(m)),
      });
    }
    if (path === '/api/llm/state') {
      allow('GET');
      if (llmStarting) await llmStarting;
      return json(res, 200, { ok: true, ...(await llmState()), llmStart: saved.llmStart, llmOffOnExit: saved.llmOffOnExit });
    }
    if (path === '/api/llm/off') {
      allow('POST');
      const unloaded = await llmOff();
      return json(res, 200, { ok: true, unloaded, ...(await llmState()) });
    }
    if (path === '/api/llm/start') {
      allow('POST');
      await startLlm();
      return json(res, 200, { ok: true, ...(await llmState()) });
    }
    if (path === '/api/jobs') {
      allow('GET', 'POST');
      if (method === 'GET') return json(res, 200, { ok: true, jobs: [...jobs.values()].map(summary) });
      const job = await createJob(await readJson(req));
      return json(res, 200, { ok: true, id: job.id, input: job.input, output: job.output });
    }
    if (jobPath) {
      const job = jobs.get(jobPath[1]);
      if (!job) throw new HttpError(404, 'Unknown job');
      const what = jobPath[2];
      if (!what) {
        allow('GET');
        return json(res, 200, { ok: true, job: { ...summary(job), pages: job.pages } });
      }
      if (what === 'page') {
        allow('GET');
        const page = job.pages[Number.parseInt(q.get('index') ?? '', 10)];
        if (!page) throw new HttpError(404, 'Unknown page');
        return json(res, 200, { ok: true, page, blocks: job.details[page.index] || [] });
      }
      if (what === 'stop') {
        allow('POST');
        job.signal.aborted = true;
        if (job.status === 'running') {
          job.status = 'stopping';
          emit(job, { type: 'status', job: summary(job) });
        }
        return json(res, 200, { ok: true, status: job.status });
      }
      allow('GET');
      res.writeHead(200, { ...BASE, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(`retry: 2000\n\ndata: ${JSON.stringify({ type: 'snapshot', job: { ...summary(job), pages: job.pages } })}\n\n`);
      job.listeners.add(res);
      streams.add(res);
      const beat = setInterval(() => res.write(': keep-alive\n\n'), 15000);
      res.on('close', () => {
        clearInterval(beat);
        job.listeners.delete(res);
        streams.delete(res);
      });
      return;
    }
    if (path === '/api/image') {
      allow('GET');
      return serveImage(res, q);
    }
    if (path === '/api/open') {
      allow('POST');
      const job = jobs.get(String((await readJson(req)).job || ''));
      if (!job) throw new HttpError(404, 'Unknown job');
      // only ever the output folder of a job started in this run
      if (!(await stat(job.output).then((s) => s.isDirectory(), () => false))) throw new HttpError(404, 'The output folder does not exist yet');
      await openPath(job.output).catch((e) => {
        throw new HttpError(500, e.message);
      });
      return json(res, 200, { ok: true, path: job.output });
    }
    if (path === '/api/quit') {
      allow('POST');
      json(res, 200, { ok: true });
      setTimeout(() => close().then(onQuit), 50);
      return;
    }
    throw new HttpError(404, 'No such endpoint');
  }

  // --- static files -------------------------------------------------------------
  async function staticFile(req, res, path) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Use GET');
    let file;
    if (path === '/') file = join(UI_DIR, 'index.html');
    else if (/^\/[\w-]+\.(js|css|svg|png)$/.test(path)) file = join(UI_DIR, path.slice(1));
    else if (path === '/font/display.woff2') {
      // the app is lettered with the same font as the translated pages
      const font = FONTS.find((f) => f.role === 'dialogue') || FONTS[0];
      if (font && font.npm.endsWith('.woff2')) file = join(ROOT, 'node_modules', font.npm);
    }
    let body;
    try {
      body = await readFile(file);
    } catch {
      throw new HttpError(404, 'Not found');
    }
    send(res, 200, body, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Content-Security-Policy': CSP, 'X-Frame-Options': 'DENY', 'Cross-Origin-Resource-Policy': 'same-origin' });
  }

  async function handle(req, res) {
    try {
      // DNS rebinding: a page on evil.example that resolves to 127.0.0.1 still sends its own name here
      if (!hosts.has(req.headers.host)) throw new HttpError(403, 'Unexpected Host header');
      let url;
      try {
        url = new URL(req.url, origin);
      } catch {
        throw bad('Bad request');
      }
      const path = url.pathname;
      if (path === '/api/health' || path === '/api/translate' || path === '/api/llm-off') return await extensionApi(req, res, path);
      if (path.startsWith('/api/')) return await appApi(req, res, url);
      return await staticFile(req, res, path);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) log(`${req.method} ${req.url} failed: ${e?.stack || e}`);
      if (res.headersSent) return res.destroy();
      json(res, status, { ok: false, error: status === 500 ? 'Internal error: ' + String(e?.message || e) : e.message });
    }
  }

  // --- start --------------------------------------------------------------
  const server = http.createServer(handle);
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    for (const job of jobs.values()) job.signal.aborted = true;
    for (const res of streams) res.end();
    if (saved.llmOffOnExit !== false) {
      const names = await Promise.race([llmOff({ stop: true }), new Promise((r) => setTimeout(() => r([]), 6000))]);
      if (names.length) log(`Unloaded ${names.length} LLM model(s) from memory.`);
    } else if (ollamaChild) ollamaChild.unref?.();
    try {
      unlinkSync(runtimePath);
    } catch {}
    await new Promise((r) => {
      server.close(() => r());
      server.closeAllConnections();
    });
  }

  try {
    await new Promise((res, rej) => {
      server.once('error', rej);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', rej);
        res();
      });
    });
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    // Started twice (for example from the desktop menu): show the app that is already there.
    let running = null;
    try {
      running = JSON.parse(await readFile(runtimePath, 'utf8'));
      const health = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json());
      if (running.port !== port || health.app !== 'fukidashi') running = null;
    } catch {
      running = null;
    }
    if (!running) throw new Error(`Port ${port} is already used by another program. Try: fukidashi serve --port ${port + 1}`);
    log(`Fukidashi is already running:\n\n  ${running.url}\n`);
    if (open) await openPath(running.url).catch((err) => log(err.message));
    return { alreadyRunning: true, url: running.url };
  }

  port = server.address().port;
  origin = `http://127.0.0.1:${port}`;
  hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  origins = new Set([origin, `http://localhost:${port}`]);
  const url = `${origin}/?token=${token}`;
  // lets a second launch find this one; readable by this user only
  await writePrivate(runtimePath, JSON.stringify({ pid: process.pid, port, url })).catch(() => {});
  process.once('exit', () => {
    if (closed) return;
    try {
      unlinkSync(runtimePath);
    } catch {}
  });
  // Ctrl+C, logout, "kill": close properly first (this is what turns the LLMs off)
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(sig, () => {
      const hard = setTimeout(() => process.exit(0), 8000);
      close().finally(() => {
        clearTimeout(hard);
        process.exit(0);
      });
    });
  }

  log(`Fukidashi ${version} is running. Everything stays on this computer.\n\n  Open the app:  ${url}\n\nThe browser extension finds it by itself at ${origin}.\nPress Ctrl+C to quit.\n`);
  getEngine().catch((e) => log(`The translation engine could not start: ${e.message}`));
  if (saved.llmStart !== false) startLlm();
  if (open) await openPath(url).catch((e) => log(`${e.message}\nOpen the address above in your browser.`));
  return { url, origin, port, token, server, close };
}
