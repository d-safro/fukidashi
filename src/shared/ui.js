// Small helpers shared by the popup and the settings page.
import { LANGS, LANG_CODES } from '../core/langs.js';

export const $ = (id) => document.getElementById(id);
export const send = (msg) => browser.runtime.sendMessage(msg);

export function fillLangs(select) {
  select.textContent = '';
  for (const code of LANG_CODES) {
    const o = document.createElement('option');
    o.value = code;
    o.textContent = `${LANGS[code].name} · ${LANGS[code].native}`;
    select.appendChild(o);
  }
}

export const fmtMs = (ms) => (ms >= 1000 ? (ms / 1000).toFixed(1) + ' s' : Math.round(ms) + ' ms');
export const fmtBytes = (b) => (b >= 1073741824 ? (b / 1073741824).toFixed(2) + ' GB' : (b / 1048576).toFixed(b >= 10485760 ? 0 : 1) + ' MB');

// One line describing who will translate, from the background's capability report.
export function describeTranslator(settings, caps) {
  if (caps.problem) return caps.problem;
  if (settings.engine === 'libre') return `LibreTranslate at ${settings.libre.url}`;
  if (settings.engine === 'builtin') return 'Built-in models (fast, literal)';
  if (caps.llm) return `${caps.llm.model} (local LLM)`;
  if (settings.engine === 'llm') return 'Local LLM not reachable, falling back to built-in models';
  return 'Built-in models (no local LLM found)';
}
