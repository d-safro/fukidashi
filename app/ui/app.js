// Fukidashi desktop app, browser side. Plain modules, nothing from the network.
const $ = (id) => document.getElementById(id);

function h(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k.startsWith('data-') || k.startsWith('aria-')) n.setAttribute(k, v);
    else n[k] = v;
  }
  n.append(...kids.flat().filter((x) => x != null && x !== false));
  return n;
}
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
// "hf.co/someone/Some-Model-GGUF:Q4_K_M" reads better as "Some-Model:Q4_K_M"
const shortModel = (m = '') => m.replace(/^hf\.co\/[^/]+\//, '').replace(/-GGUF(?=:|$)/i, '');

// --- token ------------------------------------------------------------------
// The link from the terminal carries the token once; it is kept for this tab
// only and taken out of the address bar.
const KEY = 'fukidashi-token';
const query = new URLSearchParams(location.search);
let token = query.get('token') || sessionStorage.getItem(KEY) || '';
if (query.has('token')) {
  sessionStorage.setItem(KEY, token);
  query.delete('token');
  history.replaceState(null, '', location.pathname + (query.size ? `?${query}` : '') + location.hash);
}

async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { 'X-Fukidashi-Token': token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw Object.assign(new Error('The app is not answering. It may have been closed.'), { offline: true });
  }
  const data = await res.json().catch(() => ({ ok: false, error: `The app answered with status ${res.status}.` }));
  if (res.status === 401) {
    sessionStorage.removeItem(KEY);
    show('locked');
  }
  if (!res.ok || data.ok === false) throw Object.assign(new Error(data.error || `The app answered with status ${res.status}.`), { status: res.status });
  return data;
}

// --- state ------------------------------------------------------------------
let app = null; // /api/app
let folder = null; // /api/fs of the folder that is open
let llm = { server: null, model: '', models: [] };
let outputEdited = false;
let job = null;
let pages = [];
let tiles = [];
let stream = null;
let skew = 0; // server clock minus this clock
let lastPageAt = 0;
let ticker = 0;
let offline = false; // the event stream dropped and is reconnecting
const details = new Map(); // page index -> text pairs

const VIEWS = ['locked', 'problem', 'models', 'setup', 'run'];
function show(name) {
  for (const v of VIEWS) $(v).hidden = v !== name;
  $('quit').hidden = name === 'locked' || name === 'problem';
}

// --- first run: model download ----------------------------------------------
let modelStream = null;
function renderModels(m) {
  $('models-dir').textContent = m.dir;
  const f = m.fetching;
  $('models-start').disabled = f.active;
  $('models-start').textContent = f.error ? 'Try again' : f.active ? 'Downloading…' : 'Download the models';
  $('models-bar').hidden = !f.active;
  if (f.active) {
    $('models-bar').value = f.total ? f.done / f.total : 0;
    $('models-status').textContent = f.total ? `${Math.round(f.done / 1048576)} of ${Math.round(f.total / 1048576)} MB · file ${f.filesDone} of ${f.files}` : 'Starting…';
  } else $('models-status').textContent = '';
  $('models-error').textContent = f.error ? `${f.error} Check the connection and try again; what was already downloaded is kept.` : '';
}
function showModels() {
  show('models');
  renderModels(app.models);
  $('models-start').onclick = async () => {
    try {
      renderModels((await api('/api/models', { method: 'POST' })).models);
    } catch (e) {
      $('models-error').textContent = e.message;
    }
  };
  if (modelStream) return;
  modelStream = new EventSource(`/api/models/events?token=${encodeURIComponent(token)}`);
  modelStream.onmessage = (ev) => {
    const { models } = JSON.parse(ev.data);
    app.models = models;
    if (models.ready && !models.fetching.active) {
      modelStream.close();
      modelStream = null;
      init(); // everything is there: continue to the folder picker
    } else renderModels(models);
  };
}
function showProblem(title, text) {
  $('problem-title').textContent = title;
  $('problem-text').textContent = text;
  show('problem');
}
const langName = (code) => app.langs.find((l) => l.code === code)?.name || code;

// --- set-up: folder picker --------------------------------------------------
async function navigate(path) {
  $('picker-error').textContent = '';
  try {
    folder = await api('/api/fs' + (path ? `?path=${encodeURIComponent(path)}` : ''));
  } catch (e) {
    $('picker-error').textContent = e.message;
    return;
  }
  outputEdited = false;
  $('path').value = folder.path;
  renderPicker();
  updateStart();
}

const pageCount = (n, more) => (n ? `${plural(n, 'page')}${more ? ' or more' : ''}` : more ? 'many folders' : 'no pages');

function renderPicker() {
  $('shortcuts').replaceChildren(...folder.shortcuts.map((s) => h('button', { type: 'button', class: 'chip', text: s.name, title: s.path, 'aria-pressed': String(s.path === folder.path), onclick: () => navigate(s.path) })));
  $('crumbs').replaceChildren(
    ...folder.crumbs.flatMap((c, i) => {
      const last = i === folder.crumbs.length - 1;
      const item = last ? h('span', { class: 'crumb here', text: c.name, 'aria-current': 'page' }) : h('button', { type: 'button', class: 'crumb', text: c.name, onclick: () => navigate(c.path) });
      return i ? [h('span', { class: 'slash', text: '/', 'aria-hidden': 'true' }), item] : [item];
    }),
  );
  const rows = [];
  if (folder.parent) rows.push(h('li', {}, h('button', { type: 'button', class: 'row up', onclick: () => navigate(folder.parent) }, h('span', { class: 'fname', text: 'Up one level' }))));
  for (const f of folder.folders) {
    const note = f.locked ? 'no access' : f.isOutput ? 'translated pages' : pageCount(f.total, f.more);
    rows.push(
      h(
        'li',
        {},
        h(
          'button',
          { type: 'button', class: `row${f.total || f.more ? '' : ' none'}${f.isOutput ? ' output' : ''}`, disabled: !!f.locked, title: f.path, onclick: () => navigate(f.path) },
          h('span', { class: 'fname', text: f.name }),
          h('span', { class: 'fcount', text: note }),
        ),
      ),
    );
  }
  if (!folder.folders.length) rows.push(h('li', { class: 'empty', text: folder.images ? 'No folders inside this one.' : 'Nothing to translate in here. Go up, or paste the path of the folder that holds your pages.' }));
  $('folders').replaceChildren(...rows);
  $('folders').scrollTop = 0;
}

// --- set-up: options ----------------------------------------------------------
function fillLanguages() {
  for (const id of ['source', 'target']) $(id).replaceChildren(...app.langs.map((l) => h('option', { value: l.code, text: l.name === l.native ? l.name : `${l.name} (${l.native})` })));
}

function fillTranslators(wanted) {
  const options = [h('option', { value: 'auto', text: llm.server ? `Automatic: ${shortModel(llm.model)} on ${llm.server.name}` : 'Automatic: built-in models' })];
  for (const m of llm.models) options.push(h('option', { value: `llm:${m}`, text: `${shortModel(m)} on ${llm.server.name}`, title: m }));
  options.push(h('option', { value: 'builtin', text: 'Built-in models, no setup needed' }));
  options.push(h('option', { value: 'libre', text: 'LibreTranslate on this computer' }));
  $('translator').replaceChildren(...options);
  $('translator').value = options.some((o) => o.value === wanted) ? wanted : 'auto';
}

function renderLlmStatus(error) {
  const again = h('button', { type: 'button', class: 'link', text: 'Look again', onclick: () => refreshLlm({ refresh: true }) });
  if (error) return $('llm-status').replaceChildren(error + ' ', again);
  if (llm.server) return $('llm-status').replaceChildren(`${llm.server.name} is running on this computer with ${plural(llm.models.length, 'model')}. `, again);
  $('llm-status').replaceChildren('No local LLM server is running, so Automatic uses the built-in models. They need no setup but translate more roughly. Better free models, and how to run them, are listed in ', h('code', { text: app.modelsDoc }), '. ', again);
}

// --- LLM memory: what is loaded, switching it off ------------------------------
const gb = (b) => (b / 1073741824).toFixed(1) + ' GB';
async function refreshLlmControl(state) {
  try {
    state ||= await api('/api/llm/state');
  } catch {
    return;
  }
  $('llm-control').hidden = !state.installed && !state.running;
  $('llm-off-exit').checked = state.llmOffOnExit !== false;
  $('llm-start').checked = state.llmStart !== false;
  const n = state.loaded.length;
  $('llm-off').disabled = !n;
  $('llm-loaded').textContent = !state.running
    ? 'Ollama is installed but not running.'
    : n
      ? `In memory now: ${state.loaded.map((m) => `${m.name.split('/').pop()} (${gb(m.bytes)})`).join(', ')}.`
      : 'No LLM is loaded in memory right now. One loads by itself when a page needs it.';
}

async function refreshLlm({ refresh = false, custom = false } = {}) {
  const wanted = $('translator').value || 'auto';
  const url = $('llm-url').value.trim();
  let qs = refresh ? '?refresh=1' : '';
  if (custom && url) qs = `?url=${encodeURIComponent(url)}&api=${$('llm-api').value}`;
  let error = '';
  try {
    const r = await api('/api/llm' + qs);
    llm = { server: r.server, model: r.model, models: r.models };
    if (custom && url && !r.answered) error = `Nothing answered at ${url}.${r.server ? ` ${r.server.name} is running, so that is used instead.` : ''}`;
  } catch (e) {
    error = e.message;
  }
  fillTranslators(wanted);
  renderLlmStatus(error);
  updateStart();
  refreshLlmControl();
}

function collectSettings() {
  const tr = $('translator').value;
  const s = { source: $('source').value, target: $('target').value, engine: tr.startsWith('llm:') ? 'llm' : tr, uppercase: $('uppercase').checked, format: $('format').value, force: $('force').checked };
  if (llm.server) s.llm = { api: llm.server.api, url: llm.server.url, model: tr.startsWith('llm:') ? tr.slice(4) : '' };
  else if ($('llm-url').value.trim()) s.llm = { api: $('llm-api').value, url: $('llm-url').value.trim() };
  s.libre = { url: $('libre-url').value.trim() || 'http://127.0.0.1:5000' };
  return s;
}

function applySettings(s) {
  $('source').value = s.source;
  $('target').value = s.target;
  $('uppercase').checked = s.uppercase !== false;
  $('force').checked = false; // never remembered: redoing everything should be a decision each time
  $('format').value = s.format || 'keep';
  if (s.llm?.url) $('llm-url').value = s.llm.url;
  if (s.llm?.api) $('llm-api').value = s.llm.api;
  if (s.libre?.url) $('libre-url').value = s.libre.url;
  fillTranslators(s.engine === 'llm' ? `llm:${s.llm?.model || ''}` : s.engine);
  $('translator').dataset.wanted = s.engine === 'llm' ? `llm:${s.llm?.model || ''}` : s.engine;
}

let saveTimer = 0;
function rememberSettings() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => api('/api/settings', { method: 'POST', body: { ...collectSettings(), force: false } }).catch(() => {}), 600);
}

function updateStart() {
  if (!app || !folder) return;
  const s = collectSettings();
  const n = folder.total;
  const inside = folder.folders.filter((f) => !f.isOutput && (f.total || f.more)).length;
  $('found-count').textContent = n ? `${n}${folder.more ? '+' : ''} ${n === 1 ? 'page' : 'pages'}` : 'No pages here';
  let where = n ? `in ${folder.path}${inside ? `, counting ${plural(inside, 'folder')} inside it` : ''}` : 'Open a folder on the left that has page images in it.';
  if (n && folder.isOutput) where += '. These are pages Fukidashi already translated.';
  $('found-text').textContent = where;
  $('found').dataset.empty = String(!n);
  if (!outputEdited) {
    const out = $('output');
    out.value = `${folder.path} [${s.target}]`;
    if (document.activeElement !== out) out.scrollLeft = out.scrollWidth; // the end of the path is the part that differs
  }

  let problem = '';
  const builtin = s.engine === 'builtin' || (s.engine === 'auto' && !llm.server);
  if (app.engineError) problem = `The translation engine could not start: ${app.engineError}`;
  else if (s.source === s.target) problem = 'Pick two different languages.';
  else if (builtin && !app.builtin[`${s.source}-${s.target}`]) problem = `The built-in models cannot translate ${langName(s.source)} into ${langName(s.target)}. Use a local LLM for this pair; ${app.modelsDoc} lists free ones.`;
  $('start-error').textContent = problem;
  $('start').disabled = !n || !!problem;
  $('start').textContent = n ? `Translate ${n}${folder.more ? '+' : ''} ${n === 1 ? 'page' : 'pages'}` : 'Translate';
}

async function start() {
  $('start').disabled = true;
  $('start-error').textContent = '';
  try {
    const body = { ...collectSettings(), input: folder.path };
    if (outputEdited && $('output').value.trim()) body.output = $('output').value.trim();
    const r = await api('/api/jobs', { method: 'POST', body });
    openJob(r.id);
  } catch (e) {
    $('start-error').textContent = e.message;
    $('start').disabled = false;
  }
}

// --- run ----------------------------------------------------------------------
const OFFLINE = 'The app is not answering; trying again. If you quit it, start it again and pick the folder: finished pages are kept.';
const LABEL = { pending: 'Waiting', working: 'Translating', translated: 'Translated', unchanged: 'No text', skipped: 'Already done', failed: 'Failed' };
const hasOutput = (p) => p.status === 'translated' || p.status === 'unchanged' || p.status === 'skipped';
const finished = () => job && ['done', 'stopped', 'failed'].includes(job.status);
const imageUrl = (side, file, w) => `/api/image?job=${job.id}&side=${side}&file=${encodeURIComponent(file)}${w ? `&w=${w}` : ''}&token=${encodeURIComponent(token)}`;

function closeStream() {
  if (stream) stream.close();
  stream = null;
  clearInterval(ticker);
}

function openJob(id, page) {
  closeStream();
  offline = false;
  job = null;
  pages = [];
  tiles = [];
  details.clear();
  $('grid').replaceChildren();
  $('run-error').textContent = '';
  $('run-name').textContent = '';
  $('run-sub').textContent = '';
  $('run-status').textContent = 'Starting.';
  show('run');
  history.replaceState(null, '', `#job=${id}`);
  let wantPage = page;
  stream = new EventSource(`/api/jobs/${id}/events?token=${encodeURIComponent(token)}`);
  stream.onmessage = (m) => {
    offline = false;
    onEvent(JSON.parse(m.data));
    if (wantPage != null && pages[wantPage]) {
      openViewer(wantPage);
      wantPage = null;
    }
  };
  stream.onerror = () => {
    if (finished()) return closeStream();
    if (stream && stream.readyState === EventSource.CLOSED) {
      // the server does not know this job: it was restarted, or the link is old
      closeStream();
      history.replaceState(null, '', location.pathname);
      showSetup().then(() => ($('picker-error').textContent = job ? 'The app stopped answering while that folder was being translated. Start the folder again to continue; finished pages are kept.' : 'That translation is no longer in the app. Pick the folder again to continue it; finished pages are kept.'));
    } else {
      offline = true;
      $('run-error').textContent = OFFLINE;
    }
  };
  ticker = setInterval(renderHead, 1000);
}

function onEvent(ev) {
  if (ev.type === 'snapshot') {
    const { pages: list, ...rest } = ev.job;
    job = rest;
    skew = rest.now - Date.now();
    if (!lastPageAt || lastPageAt < rest.startedAt) lastPageAt = rest.now;
    pages = list;
    details.clear();
    renderGrid();
  } else if (ev.type === 'status') {
    job = { ...job, ...ev.job };
  } else if (ev.type === 'working') {
    if (!pages[ev.index]) return;
    pages[ev.index].status = 'working';
    updateTile(ev.index);
  } else if (ev.type === 'page') {
    pages[ev.page.index] = ev.page;
    job.counts = ev.counts;
    lastPageAt = ev.now;
    details.delete(ev.page.index);
    updateTile(ev.page.index);
    if ($('viewer').open && viewer.index === ev.page.index) renderViewer();
  } else if (ev.type === 'done') {
    job = { ...job, ...ev.job };
    pages.forEach((p, i) => {
      if (p.status === 'working') {
        p.status = 'pending';
        updateTile(i);
      }
    });
    closeStream();
  }
  renderHead();
}

function duration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return plural(s, 'second');
  const m = Math.round(s / 60);
  if (m < 60) return plural(m, 'minute');
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

function translatorLabel(s) {
  if (s.engine === 'builtin') return 'the built-in models';
  if (s.engine === 'libre') return 'LibreTranslate';
  if (s.engine === 'llm') return shortModel(s.llm?.model) || 'a local LLM';
  return 'the best translator available';
}

function renderHead() {
  if (!job) return;
  const c = job.counts;
  const handled = c.translated + c.unchanged + c.skipped + c.failed;
  const total = job.total;
  const pct = job.status === 'done' ? 100 : total ? Math.floor((handled / total) * 100) : 0;
  $('run-name').textContent = job.name;
  $('run-sub').textContent = `${langName(job.settings.source)} to ${langName(job.settings.target)} with ${translatorLabel(job.settings)}`;
  $('bar').style.width = `${pct}%`;
  $('pct').textContent = `${pct}%`;
  $('progress').setAttribute('aria-valuenow', String(pct));
  $('progress').dataset.state = job.status;
  for (const k of ['translated', 'unchanged', 'skipped', 'failed']) $(`n-${k}`).textContent = c[k];
  $('counts').querySelector('[data-status=failed]').dataset.some = String(c.failed > 0);

  let text = '';
  if (job.status === 'queued') text = 'Waiting for the folder before this one to finish.';
  else if (job.status === 'running' || job.status === 'stopping') {
    if (!total) text = 'Getting ready.';
    else {
      text = `Page ${Math.min(handled + 1, total)} of ${total}.`;
      const worked = c.translated + c.unchanged + c.failed;
      const span = lastPageAt - job.startedAt;
      if (worked && span > 0) {
        const perMinute = worked / (span / 60000);
        const left = ((total - handled) / perMinute) * 60000 - (Date.now() + skew - lastPageAt);
        text += ` ${perMinute >= 10 ? Math.round(perMinute) : perMinute.toFixed(1)} pages a minute`;
        text += total - handled > 0 ? `, about ${duration(Math.max(left, 5000))} left.` : '.';
      } else if (!handled) text += ' The first page takes longest while the models load.';
    }
    if (job.status === 'stopping') text = 'Stopping after the page in progress.';
  } else if (job.status === 'done') {
    if (!total) text = 'There were no page images in that folder.';
    else if (c.skipped === total) text = `Nothing left to do: ${total === 1 ? 'the page was' : `all ${total} pages were`} already translated. To translate again, tick "Redo pages already translated". The pages are in ${job.output}`;
    else text = `Finished in ${duration(job.seconds * 1000)}. The pages are in ${job.output}`;
  }
  else if (job.status === 'stopped') text = `Stopped after ${handled} of ${plural(total, 'page')}. Translate the same folder again to continue; finished pages are kept.`;
  else if (job.status === 'failed') text = 'This folder could not be translated.';
  $('run-status').textContent = text;
  $('run-error').textContent = job.status === 'failed' ? job.error : offline ? OFFLINE : '';

  const over = finished();
  $('stop').hidden = over;
  $('stop').disabled = job.status === 'stopping';
  $('stop').textContent = job.status === 'stopping' ? 'Stopping' : 'Stop';
  $('open-output').hidden = !over || !handled;
  $('another').hidden = !over;
  document.title = over ? `${{ done: 'Done', stopped: 'Stopped', failed: 'Failed' }[job.status]}: ${job.name} - Fukidashi` : `${pct}% ${job.name} - Fukidashi`;
}

function renderGrid() {
  tiles = pages.map((p) => {
    const img = h('img', { alt: '', loading: 'lazy', decoding: 'async', draggable: false });
    const badge = h('span', { class: 'badge' });
    const why = h('span', { class: 'why' });
    const btn = h('button', { type: 'button', class: 'tile', onclick: () => openViewer(p.index) }, h('span', { class: 'thumb' }, img), badge, h('span', { class: 'name', text: p.file }), why);
    return { li: h('li', {}, btn), btn, img, badge, why };
  });
  $('grid').replaceChildren(...tiles.map((t) => t.li));
  pages.forEach((_, i) => updateTile(i));
}

function updateTile(i) {
  const p = pages[i];
  const t = tiles[i];
  if (!p || !t) return;
  t.btn.dataset.status = p.status;
  t.badge.textContent = LABEL[p.status] || p.status;
  t.why.textContent = p.status === 'failed' ? p.error || '' : '';
  t.btn.title = p.status === 'failed' ? `${p.file}: ${p.error}` : p.file;
  const src = hasOutput(p) ? imageUrl('out', p.output, 360) : imageUrl('in', p.file, 360);
  if (t.img.dataset.src !== src) {
    t.img.dataset.src = src;
    t.img.src = src;
  }
}

// --- before/after viewer ----------------------------------------------------------
const viewer = { index: -1, mode: 'compare', split: 50 };

function openViewer(i) {
  viewer.index = i;
  if (!$('viewer').open) $('viewer').showModal();
  renderViewer();
}

function setMode(mode) {
  viewer.mode = mode;
  applyMode();
}

function applyMode() {
  const p = pages[viewer.index];
  const mode = p && hasOutput(p) ? viewer.mode : 'in';
  $('compare').dataset.mode = mode;
  $('compare').style.setProperty('--split', `${viewer.split}%`);
  for (const b of $('viewer').querySelectorAll('.seg button')) {
    b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
    b.disabled = !(p && hasOutput(p)) && b.dataset.mode !== 'in';
  }
}

async function renderViewer() {
  const i = viewer.index;
  const p = pages[i];
  if (!p) return;
  $('v-name').textContent = p.file;
  $('v-pos').textContent = `Page ${i + 1} of ${pages.length}`;
  $('v-prev').disabled = i === 0;
  $('v-next').disabled = i === pages.length - 1;
  $('v-mark').hidden = true;
  const original = imageUrl('in', p.file);
  const base = hasOutput(p) ? imageUrl('out', p.output) : original;
  for (const [id, src] of [['v-base', base], ['v-over', original]]) {
    if ($(id).dataset.src !== src) {
      $(id).dataset.src = src;
      $(id).src = src;
    }
  }
  applyMode();

  const bits = [LABEL[p.status] || p.status];
  if (p.status === 'translated' || (p.status === 'skipped' && p.blocks)) bits.push(plural(p.blocks, 'bubble'));
  if (p.ms) bits.push(`${(p.ms / 1000).toFixed(1)} s`);
  if (p.engine) bits.push(p.engine === 'builtin' ? 'built-in models' : shortModel(p.engine.replace(/^llm:/, '')));
  $('v-meta').textContent = bits.join(', ');
  $('v-meta').dataset.status = p.status;
  $('v-note').textContent = p.status === 'failed' ? p.error || '' : p.note || '';

  const list = $('v-pairs');
  const say = (text) => list.replaceChildren(h('li', { class: 'empty', text }));
  if (p.status === 'pending') return say('This page is waiting for its turn.');
  if (p.status === 'working') return say('This page is being translated right now.');
  if (p.status === 'failed') return say('Nothing was written for this page. The original is untouched.');
  if (p.status === 'unchanged') return say('No text was found on this page, so it was copied as it is.');
  let blocks = details.get(i);
  if (!blocks) {
    try {
      blocks = (await api(`/api/jobs/${job.id}/page?index=${i}`)).blocks;
    } catch (e) {
      return say(e.message);
    }
    details.set(i, blocks);
    if (viewer.index !== i) return;
  }
  if (!blocks.length) return say('No text was found on this page.');
  list.replaceChildren(
    ...blocks.map((b) => {
      const mark = () => markBox(b.box);
      return h('li', { tabIndex: 0, onmouseenter: mark, onfocus: mark, onmouseleave: () => ($('v-mark').hidden = true), onblur: () => ($('v-mark').hidden = true) }, h('p', { class: 'src', lang: job.settings.source, text: b.text }), h('p', { class: 'dst', lang: job.settings.target, text: b.translation || '(no translation)' }));
    }),
  );
}

// outline the bubble a text pair belongs to
function markBox(box) {
  const img = $('v-base');
  if (!box || !img.naturalWidth) return;
  const m = $('v-mark');
  const pct = (v, of) => `${(v / of) * 100}%`;
  m.style.left = pct(box[0], img.naturalWidth);
  m.style.top = pct(box[1], img.naturalHeight);
  m.style.width = pct(box[2], img.naturalWidth);
  m.style.height = pct(box[3], img.naturalHeight);
  m.hidden = false;
}

function bindViewer() {
  const dlg = $('viewer');
  const step = (d) => {
    const next = viewer.index + d;
    if (next >= 0 && next < pages.length) openViewer(next);
  };
  $('v-prev').onclick = () => step(-1);
  $('v-next').onclick = () => step(1);
  $('v-close').onclick = () => dlg.close();
  for (const b of dlg.querySelectorAll('.seg button')) b.onclick = () => setMode(b.dataset.mode);
  dlg.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === 'ArrowRight') step(1);
    else if (e.key === 'o' || e.key === 'O') setMode(viewer.mode === 'in' ? 'out' : 'in');
    else return;
    e.preventDefault();
  });
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) dlg.close(); // the backdrop
  });
  // very tall strips (webtoons) are fitted to the width and scrolled instead
  $('v-base').addEventListener('load', (e) => ($('compare').dataset.tall = String(e.target.naturalHeight > e.target.naturalWidth * 2.2)));
  const compare = $('compare');
  const drag = (e) => {
    const r = compare.getBoundingClientRect();
    viewer.split = Math.min(100, Math.max(0, ((e.clientX - r.left) / r.width) * 100));
    compare.style.setProperty('--split', `${viewer.split}%`);
  };
  compare.addEventListener('dragstart', (e) => e.preventDefault());
  compare.addEventListener('pointerdown', (e) => {
    if (compare.dataset.mode !== 'compare' || e.button !== 0) return;
    e.preventDefault();
    compare.setPointerCapture(e.pointerId);
    drag(e);
  });
  compare.addEventListener('pointermove', (e) => {
    if (compare.hasPointerCapture(e.pointerId)) drag(e);
  });
}

// --- start-up ---------------------------------------------------------------------
async function showSetup() {
  show('setup');
  document.title = 'Fukidashi';
  await navigate(folder ? folder.path : '');
}

function bind() {
  $('path-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if ($('path').value.trim()) navigate($('path').value.trim());
  });
  for (const id of ['source', 'target', 'translator', 'uppercase', 'format', 'llm-api']) {
    $(id).addEventListener('change', () => {
      updateStart();
      rememberSettings();
    });
  }
  $('force').addEventListener('change', updateStart);
  $('libre-url').addEventListener('change', rememberSettings);
  $('swap').onclick = () => {
    [$('source').value, $('target').value] = [$('target').value, $('source').value];
    updateStart();
    rememberSettings();
  };
  $('llm-check').onclick = () => refreshLlm({ custom: true });
  $('output').addEventListener('input', () => (outputEdited = true));
  $('output-reset').onclick = () => {
    outputEdited = false;
    updateStart();
  };
  $('start').onclick = start;
  $('stop').onclick = () => api(`/api/jobs/${job.id}/stop`, { method: 'POST' }).catch((e) => ($('run-error').textContent = e.message));
  $('open-output').onclick = () => {
    $('run-error').textContent = '';
    api('/api/open', { method: 'POST', body: { job: job.id } }).catch((e) => ($('run-error').textContent = `${e.message}. The pages are in ${job.output}`));
  };
  $('another').onclick = () => {
    closeStream();
    history.replaceState(null, '', location.pathname);
    showSetup();
  };
  $('brand').onclick = (e) => {
    e.preventDefault();
    if (job && !finished()) return;
    $('another').onclick();
  };
  $('llm-off').onclick = async () => {
    $('llm-off').disabled = true;
    try {
      const r = await api('/api/llm/off', { method: 'POST' });
      refreshLlmControl(r);
      $('llm-loaded').textContent = r.unloaded.length ? `Turned off: ${r.unloaded.map((m) => m.split('/').pop()).join(', ')}. Memory is free again.` : 'Nothing was loaded.';
    } catch (e) {
      $('llm-loaded').textContent = e.message;
    }
  };
  for (const [id, key] of [['llm-off-exit', 'llmOffOnExit'], ['llm-start', 'llmStart']]) {
    $(id).addEventListener('change', async (e) => {
      await api('/api/settings', { method: 'POST', body: { ...collectSettings(), [key]: e.target.checked } });
      if (key === 'llmStart' && e.target.checked) refreshLlmControl(await api('/api/llm/start', { method: 'POST' })).then(() => refreshLlm({ refresh: true }));
    });
  }
  setInterval(() => !$('setup').hidden && refreshLlmControl(), 5000);
  $('quit').onclick = async () => {
    if (job && !finished() && !confirm('A folder is still being translated. Quit anyway? Finished pages are kept.')) return;
    closeStream();
    await api('/api/quit', { method: 'POST' }).catch(() => {});
    showProblem('Fukidashi has quit', 'You can close this tab. Start the app again from the desktop menu or with "npm run app".');
    $('problem-retry').hidden = true;
  };
  $('problem-retry').onclick = () => location.reload();
  bindViewer();
}

$('unlock').addEventListener('submit', (e) => {
  e.preventDefault();
  const value = $('unlock-value').value.trim();
  const found = value.match(/[?&]token=([\w-]+)/);
  token = found ? found[1] : value;
  if (!token) return;
  sessionStorage.setItem(KEY, token);
  $('unlock-error').textContent = '';
  init().then(() => {
    if (!$('locked').hidden) $('unlock-error').textContent = 'That token is not the one this app is using. Copy the whole address from the terminal.';
  });
});

let bound = false;
async function init() {
  if (!token) return show('locked');
  try {
    app = await api('/api/app');
  } catch (e) {
    if (e.status !== 401) showProblem('The app is not answering', `${e.message} Start Fukidashi again; it opens the right address by itself.`);
    return;
  }
  $('version').textContent = `Version ${app.version}`;
  if (app.models && !app.models.ready) return showModels();
  fillLanguages();
  applySettings(app.settings);
  if (!bound) bind();
  bound = true;
  const hash = new URLSearchParams(location.hash.slice(1));
  let id = hash.get('job');
  const { jobs } = await api('/api/jobs');
  if (!jobs.some((j) => j.id === id)) id = jobs.find((j) => ['queued', 'running', 'stopping'].includes(j.status))?.id;
  if (id) openJob(id, hash.has('page') ? Number(hash.get('page')) : null);
  else await showSetup();
  // the saved translator may be a model that only shows up once the server list is in
  await refreshLlm();
  const wanted = $('translator').dataset.wanted;
  if (wanted && [...$('translator').options].some((o) => o.value === wanted)) $('translator').value = wanted;
  updateStart();
}

init();
