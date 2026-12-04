const $ = (id) => document.getElementById(id);
const send = (msg) => browser.runtime.sendMessage(msg);
let settings;

async function save(patch) {
  settings = await send({ type: 'set-settings', patch });
  render();
}

function render() {
  $('engine').value = settings.engine;
  $('api').value = settings.llm.api;
  $('url').value = settings.llm.url;
  $('model').value = settings.llm.model;
  $('uppercase').checked = settings.uppercase;
  $('minWidth').value = settings.minWidth;
  $('minHeight').value = settings.minHeight;
  $('llmbox').disabled = settings.engine !== 'llm';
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
    name.textContent = h;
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

async function detect() {
  const st = $('llmstatus');
  st.textContent = 'Looking…';
  const llm = { api: $('api').value, url: $('url').value.trim() };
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
  if (!settings.llm.model && res.models.length) save({ llm: { model: res.models[0] } });
}

async function main() {
  settings = (await send({ type: 'status' })).settings;
  render();
  $('engine').addEventListener('change', (e) => save({ engine: e.target.value }));
  $('api').addEventListener('change', (e) => save({ llm: { api: e.target.value } }));
  $('url').addEventListener('change', async (e) => {
    const url = e.target.value.trim();
    const ok = await send({ type: 'llm-check', url });
    if (!ok.ok) {
      $('llmstatus').textContent = ok.error;
      e.target.value = settings.llm.url;
      return;
    }
    $('llmstatus').textContent = '';
    save({ llm: { url } });
  });
  $('model').addEventListener('change', (e) => save({ llm: { model: e.target.value.trim() } }));
  $('uppercase').addEventListener('change', (e) => save({ uppercase: e.target.checked }));
  $('minWidth').addEventListener('change', (e) => save({ minWidth: Math.max(50, +e.target.value || 300) }));
  $('minHeight').addEventListener('change', (e) => save({ minHeight: Math.max(50, +e.target.value || 300) }));
  $('detect').addEventListener('click', detect);
  $('clear').addEventListener('click', async () => {
    await send({ type: 'clear-cache' });
    $('cleared').textContent = 'Cleared.';
  });
}
main();
