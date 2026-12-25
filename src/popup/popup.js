import { hostOf } from '../shared/settings.js';
import { $, send, fillLangs, fmtMs, describeTranslator } from '../shared/ui.js';

let host = '';

async function refresh() {
  const { settings, stats, caps, cache } = await send({ type: 'status', host });
  $('engine').value = settings.engine;
  $('auto').checked = !!settings.autoSites[host];
  if (document.activeElement !== $('source')) $('source').value = caps.source;
  if (document.activeElement !== $('target')) $('target').value = caps.target;
  $('who').textContent = describeTranslator(settings, caps);
  $('who').classList.toggle('warn', !!caps.problem);
  $('app').textContent = caps.app ? 'Desktop app connected (fast)' : settings.app.mode === 'off' ? 'In the browser (desktop app turned off)' : 'In the browser (start the desktop app to go faster)';
  $('saved').textContent = `${cache.hits} reused this session` + (settings.cache.persist ? '' : ' · not kept after restart');
  const parts = [];
  if (stats.queued) parts.push(`${stats.queued} page(s) in queue`);
  if (stats.done) parts.push(`${stats.done} translated`);
  if (stats.lastTimings) parts.push(`last page ${fmtMs(stats.lastTimings.total)} (${stats.lastTimings.blocks} bubbles)`);
  if (stats.note) parts.push(stats.note);
  if (stats.failed) parts.push(`${stats.failed} failed: ${stats.lastError}`);
  if (caps.probeNote && settings.engine !== 'builtin') parts.push(caps.probeNote);
  $('status').textContent = parts.join(' · ') || 'Idle. The first page takes a few seconds while the models load.';
}

async function setLangs() {
  await send({ type: 'set-langs', host, source: $('source').value, target: $('target').value });
  refresh();
}

async function main() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  host = hostOf(tab?.url || '');
  $('host').textContent = host || 'this site';
  $('auto').disabled = !host;
  fillLangs($('source'));
  fillLangs($('target'));
  await refresh();
  setInterval(refresh, 1000);

  $('translate').addEventListener('click', async () => {
    await send({ type: 'translate-tab' });
    refresh();
  });
  $('toggle').addEventListener('click', () => send({ type: 'toggle-original' }));
  $('auto').addEventListener('change', (e) => send({ type: 'set-auto', host, on: e.target.checked }));
  $('source').addEventListener('change', setLangs);
  $('target').addEventListener('change', setLangs);
  $('swap').addEventListener('click', () => {
    const s = $('source').value;
    $('source').value = $('target').value;
    $('target').value = s;
    setLangs();
  });
  $('engine').addEventListener('change', async (e) => {
    await send({ type: 'set-settings', patch: { engine: e.target.value } });
    refresh();
  });
  $('llmoff').addEventListener('click', async () => {
    const r = await send({ type: 'llm-off' });
    $('llmoff').textContent = !r.ok ? r.error : r.unloaded.length ? `Turned off ${r.unloaded.length} model(s)` : 'No LLM was loaded';
    setTimeout(() => ($('llmoff').textContent = 'Turn off LLMs'), 2500);
  });
  $('options').addEventListener('click', (e) => {
    e.preventDefault();
    browser.runtime.openOptionsPage();
    window.close();
  });
}
main();
