import { $, send, fillLangs, fmtBytes, describeTranslator } from '../shared/ui.js';
import { RECOMMENDED } from '../shared/recommended.js';

let settings;
let presets = [];

async function save(patch) {
  settings = await send({ type: 'set-settings', patch });
  render();
  status();
}

function render() {
  $('source').value = settings.source;
  $('target').value = settings.target;
  $('engine').value = settings.engine;
  $('url').value = settings.llm.url;
  $('model').value = settings.llm.model;
  $('preset').value = presets.find((p) => p.url === settings.llm.url && p.api === settings.llm.api)?.id || 'custom';
  $('libreurl').value = settings.libre.url;
  $('appmode').value = settings.app.mode;
  $('appurl').value = settings.app.url;
  $('ahead').value = settings.ahead;
  $('persist').checked = settings.cache.persist;
  $('maxmb').value = settings.cache.maxMB;
  $('uppercase').checked = settings.uppercase;
  $('minWidth').value = settings.minWidth;
  $('minHeight').value = settings.minHeight;
  $('llmbox').disabled = settings.engine === 'builtin' || settings.engine === 'libre';
  $('librebox').disabled = settings.engine !== 'libre';
  const ul = $('sites');
  ul.textContent = '';
  const hosts = Object.keys(settings.autoSites).sort();
  if (!hosts.length) {
    const li = document.createElement('li');
    li.className = 'hint';
    li.textContent = 'None yet. Turn a site on from the toolbar popup.';
    ul.appendChild(li);
  }
  for (const h of hosts) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    const langs = settings.siteLangs[h];
    name.textContent = langs ? `${h}  (${langs.source} → ${langs.target})` : h;
    const btn = document.createElement('button');
    btn.textContent = 'Remove';
    btn.addEventListener('click', async () => {
      await send({ type: 'set-auto', host: h, on: false });
      settings = (await send({ type: 'status' })).settings;
      render();
    });
    li.append(name, btn);
    ul.appendChild(li);
  }
}

async function status() {
  const st = await send({ type: 'status', full: true });
  $('who').textContent = describeTranslator(st.settings, st.caps);
  $('appstatus').textContent = st.caps.app ? `connected (version ${st.caps.appInfo?.version || '?'})` : st.settings.app.mode === 'off' ? 'turned off' : 'not running';
  $('usage').textContent = st.cache.persistent ? `${st.cache.count} pages, ${fmtBytes(st.cache.bytes)}` : `${st.cache.count} pages in memory (this browser cannot keep them on disk)`;
  const note = $('langnote');
  note.hidden = !st.caps.problem;
  note.textContent = st.caps.problem || '';
}

function renderRecommended() {
  const box = $('recommended');
  box.textContent = '';
  const h = document.createElement('h3');
  h.textContent = 'Recommended uncensored models (Ollama)';
  box.appendChild(h);
  for (const m of RECOMMENDED) {
    const p = document.createElement('p');
    p.className = 'model';
    const name = document.createElement('b');
    name.textContent = m.name;
    const why = document.createElement('span');
    why.textContent = ` · ${m.size} · ${m.why}`;
    const cmd = document.createElement('code');
    cmd.textContent = `ollama pull ${m.pull}`;
    p.append(name, why, document.createElement('br'), cmd);
    box.appendChild(p);
  }
  const more = document.createElement('p');
  more.className = 'hint';
  more.textContent = 'Benchmark results, download sources and more models: docs/MODELS.md in the project folder.';
  box.appendChild(more);
}

async function detect() {
  const st = $('llmstatus');
  st.textContent = 'Looking…';
  const llm = { api: settings.llm.api, url: $('url').value.trim() };
  const res = await send({ type: 'llm-models', llm });
  if (!res.ok) {
    st.textContent = `Not reachable: ${res.error}`;
    return;
  }
  const dl = $('models');
  dl.textContent = '';
  for (const m of res.models) {
    const o = document.createElement('option');
    o.value = m;
    dl.appendChild(o);
  }
  st.textContent = res.models.length ? `Found ${res.models.length}: ${res.models.join(', ')}` : 'Server is running but has no models.';
}

async function checkedUrl(input, fallback, statusEl) {
  const url = input.value.trim();
  const ok = await send({ type: 'check-url', url });
  if (!ok.ok) {
    if (statusEl) statusEl.textContent = ok.error;
    input.value = fallback;
    return null;
  }
  if (statusEl) statusEl.textContent = '';
  return url;
}

async function main() {
  fillLangs($('source'));
  fillLangs($('target'));
  presets = await send({ type: 'llm-presets' });
  for (const p of [...presets, { id: 'custom', name: 'Other (OpenAI-compatible)' }]) {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = p.url ? `${p.name} (${p.url.replace('http://', '')})` : p.name;
    $('preset').appendChild(o);
  }
  settings = (await send({ type: 'status' })).settings;
  render();
  renderRecommended();
  status();
  setInterval(status, 3000);

  $('source').addEventListener('change', (e) => save({ source: e.target.value }));
  $('target').addEventListener('change', (e) => save({ target: e.target.value }));
  $('engine').addEventListener('change', (e) => save({ engine: e.target.value }));
  $('preset').addEventListener('change', (e) => {
    const p = presets.find((x) => x.id === e.target.value);
    if (p) save({ llm: { api: p.api, url: p.url, model: '' } });
    else save({ llm: { api: 'openai' } });
  });
  $('url').addEventListener('change', async (e) => {
    const url = await checkedUrl(e.target, settings.llm.url, $('llmstatus'));
    if (url) save({ llm: { url } });
  });
  $('model').addEventListener('change', (e) => save({ llm: { model: e.target.value.trim() } }));
  $('libreurl').addEventListener('change', async (e) => {
    const url = await checkedUrl(e.target, settings.libre.url);
    if (url) save({ libre: { url } });
  });
  $('appmode').addEventListener('change', (e) => save({ app: { mode: e.target.value } }));
  $('appurl').addEventListener('change', async (e) => {
    const url = await checkedUrl(e.target, settings.app.url);
    if (url) save({ app: { url } });
  });
  $('ahead').addEventListener('change', (e) => save({ ahead: e.target.value }));
  $('persist').addEventListener('change', (e) => save({ cache: { persist: e.target.checked } }));
  $('maxmb').addEventListener('change', (e) => save({ cache: { maxMB: Math.max(50, +e.target.value || 800) } }));
  $('uppercase').addEventListener('change', (e) => save({ uppercase: e.target.checked }));
  $('minWidth').addEventListener('change', (e) => save({ minWidth: Math.max(50, +e.target.value || 300) }));
  $('minHeight').addEventListener('change', (e) => save({ minHeight: Math.max(50, +e.target.value || 300) }));
  $('detect').addEventListener('click', detect);
  $('clear').addEventListener('click', async () => {
    await send({ type: 'clear-cache' });
    $('cleared').textContent = 'Deleted.';
    status();
  });
}
main();
