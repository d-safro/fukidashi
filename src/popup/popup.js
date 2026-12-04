import { hostOf } from '../shared/settings.js';

const $ = (id) => document.getElementById(id);
const send = (msg) => browser.runtime.sendMessage(msg);
let host = '';

function fmt(ms) {
  return ms >= 1000 ? (ms / 1000).toFixed(1) + ' s' : Math.round(ms) + ' ms';
}

async function refresh() {
  const { settings, stats } = await send({ type: 'status' });
  $('engine').value = settings.engine;
  $('auto').checked = !!settings.autoSites[host];
  const hint = $('llmhint');
  hint.hidden = settings.engine !== 'llm';
  if (settings.engine === 'llm') {
    hint.textContent = settings.llm.model ? `Using ${settings.llm.model} at ${settings.llm.url}` : 'No model selected yet. Open Settings to pick one.';
  }
  const parts = [];
  if (stats.queued) parts.push(`${stats.queued} page(s) in queue`);
  if (stats.done) parts.push(`${stats.done} translated`);
  if (stats.lastTimings) parts.push(`last page ${fmt(stats.lastTimings.total)} (${stats.lastTimings.blocks} bubbles)`);
  if (stats.engineNote) parts.push(stats.engineNote);
  if (stats.failed) parts.push(`${stats.failed} failed: ${stats.lastError}`);
  $('status').textContent = parts.join(' · ') || 'Idle. The first page takes a few seconds while the models load.';
}

async function main() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  host = hostOf(tab?.url || '');
  $('host').textContent = host || 'this site';
  $('auto').disabled = !host;
  await refresh();
  setInterval(refresh, 1000);

  $('translate').addEventListener('click', async () => {
    await send({ type: 'translate-tab' });
    refresh();
  });
  $('toggle').addEventListener('click', () => send({ type: 'toggle-original' }));
  $('auto').addEventListener('change', (e) => send({ type: 'set-auto', host, on: e.target.checked }));
  $('engine').addEventListener('change', async (e) => {
    await send({ type: 'set-settings', patch: { engine: e.target.value } });
    refresh();
  });
  $('options').addEventListener('click', (e) => {
    e.preventDefault();
    browser.runtime.openOptionsPage();
    window.close();
  });
}
main();
