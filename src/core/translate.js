// Chooses and chains translators for one page of text.
//   engine 'auto'    best local LLM that is running, else the built-in models
//          'llm'     the configured local LLM server
//          'libre'   a self-hosted LibreTranslate
//          'builtin' bundled FuguMT / OPUS-MT
// Whatever the engine, a line it fails on (error, refusal, bleeped output)
// is translated by the built-in models, so nothing is dropped or censored.
import { llmTranslate, libreTranslate, listModels, PRESETS } from './translate-llm.js';
import { builtinTranslate } from './translate-mt.js';

// Preference order for auto-picking a model, best first, from the benchmark
// in docs/MODELS.md (profanity-heavy dialogue in all five languages).
const PLAMO = /plamo-?\d*-?translate/i; // by far the best on Japanese; tiny and fast
const GEMMA_ABL = /gemma.*(ablit|heretic|uncensored)/i; // best all-rounder, strongest on Korean
const REST = [
  /^(?!.*hunyuan).*(ablit|heretic|uncensored)/i, // other abliterated general models
  /^(?!.*translategemma).*gemma-?[34]/i, // stock Gemma (did not refuse in the benchmark)
  /hunyuan-?mt/i, // good on Japanese/Chinese/Spanish, weak on Korean slang
  /qwen|llama|mistral|phi|glm|deepseek/i,
  /translategemma/i, // accurate but softens swearing: last resort
];
const NOT_A_TRANSLATOR = /embed|whisper|rerank|clip|bge-|nomic/i;

export function pickModel(models, { source, target } = {}) {
  const usable = models.filter((m) => !NOT_A_TRANSLATOR.test(m));
  const japanese = source === 'ja' || target === 'ja' || (!source && !target);
  for (const re of [...(japanese ? [PLAMO, GEMMA_ABL] : [GEMMA_ABL, PLAMO]), ...REST]) {
    const m = usable.find((x) => re.test(x));
    if (m) return m;
  }
  return usable[0] || '';
}

let probe = { at: 0, value: null };
export let probeNote = '';
// Look for a running local LLM server (cached for a minute) and choose the
// model for this language pair.
export async function findLocalLLM(preferred, pair = {}) {
  if (Date.now() - probe.at > 60000) {
    const candidates = preferred?.url ? [{ api: preferred.api, url: preferred.url }, ...PRESETS] : PRESETS;
    let value = null;
    probeNote = '';
    for (const c of candidates) {
      try {
        const models = await Promise.race([listModels(c), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 1500))]);
        if (models.length) {
          value = { api: c.api, url: c.url, models };
          break;
        }
      } catch (e) {
        if (/403/.test(String(e?.message))) probeNote = `${c.url}: ${e.message}`;
      }
    }
    probe = { at: Date.now(), value };
  }
  const v = probe.value;
  if (!v) return null;
  const model = preferred?.model && v.models.includes(preferred.model) ? preferred.model : pickModel(v.models, pair);
  return model ? { api: v.api, url: v.url, model } : null;
}
export const forgetLocalLLM = () => (probe = { at: 0, value: null });

/**
 * @param cfg  { source, target, engine, llm:{api,url,model,style}, libre:{url}, context }
 * @param host { getTranslator(pair), mtPairs } or { builtin(texts, source, target) }: the built-in models of this host
 * @returns {{translations:string[], engine:string, note:string}}
 */
export async function translateTexts(texts, cfg, host) {
  const { source, target } = cfg;
  if (source === target) return { translations: [...texts], engine: 'none', note: '' };
  let out = texts.map(() => null);
  let engine = cfg.engine || 'auto';
  let note = '';
  let used = 'builtin';

  let llm = cfg.llm;
  if (engine === 'auto') {
    const found = await findLocalLLM(cfg.llm, { source, target });
    if (found) {
      llm = { ...cfg.llm, ...found };
      engine = 'llm';
    } else engine = 'builtin';
  }
  if (engine === 'llm' && !llm?.model) {
    const found = await findLocalLLM(cfg.llm, { source, target });
    if (found) llm = { ...cfg.llm, ...found };
  }
  try {
    if (engine === 'llm') {
      out = await llmTranslate(texts, { ...llm, source, target, context: cfg.context || [] });
      used = `llm:${llm.model}`;
    } else if (engine === 'libre') {
      out = await libreTranslate(texts, { url: cfg.libre?.url, source, target });
      used = 'libretranslate';
    }
  } catch (e) {
    note = `${engine === 'libre' ? 'LibreTranslate' : 'Local LLM'} unavailable (${e.message}); built-in translator used.`;
    forgetLocalLLM();
  }
  const todo = out.map((s, i) => (s ? -1 : i)).filter((i) => i >= 0);
  if (todo.length) {
    if (used !== 'builtin' && !note) note = `${todo.length} line(s) refused or skipped by ${used}; built-in translator used for those.`;
    try {
      const lines = todo.map((i) => texts[i]);
      const mt = host.builtin ? await host.builtin(lines, source, target) : await builtinTranslate(lines, source, target, host.getTranslator, host.mtPairs);
      todo.forEach((i, k) => (out[i] = mt[k]));
    } catch (e) {
      if (todo.length === texts.length) throw e;
      todo.forEach((i) => (out[i] = ''));
      note += ` ${e.message}`;
    }
    if (todo.length === texts.length) used = 'builtin';
  }
  return { translations: out.map((s) => s || ''), engine: used, note: note.trim() };
}
