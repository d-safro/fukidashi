// Built-in machine translation (FuguMT / OPUS-MT, Marian via transformers.js).
// Plain NMT models: no content filter, no refusal behaviour, and this module
// deliberately applies no word list, masking or softening. They are the
// offline fallback; a local LLM translates far better (see translate.js).
import { LANGS, mtRoute } from './langs.js';

const CJK_END = /[^。！？!?…]+[。！？!?…]*[」』）)"']*|[。！？!?…]+/g;
const LAT_END = /[^.!?…]+[.!?…]*["')\]»]*|[.!?…]+/g;

// Split into sentences so the Marian model does not drop clauses, keeping
// the closing punctuation/brackets attached.
export function splitSentences(text, lang = 'ja') {
  const t = text.trim();
  if (!t) return [];
  const parts = (t.match(LANGS[lang]?.spaces ? LAT_END : CJK_END) || [t]).map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const p of parts) {
    if (out.length && /^[\s。！？!?.…・ー~〜]+$/.test(p)) out[out.length - 1] += p;
    else out.push(p);
  }
  return out;
}

const PUNCT_ONLY = /^[\s。、，！？!?¡¿.,…・ー~〜―—\-「」『』（）()]+$/;

// Text with nothing to translate (pure punctuation like "……！？").
export function passthrough(text, target = 'en') {
  if (!PUNCT_ONLY.test(text)) return null;
  if (LANGS[target]?.cjk && target !== 'ko') return text;
  return text
    .replace(/[。.]/g, '.')
    .replace(/…/g, '...')
    .replace(/！/g, '!')
    .replace(/？/g, '?')
    .replace(/[、，「」『』（）\s]/g, '')
    .replace(/[・]/g, '.')
    .replace(/[ー〜―—]/g, '~');
}

export function tidy(s) {
  return s
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.!?])/g, '$1')
    .trim()
    .replace(/(^|[.!?]\s+)([a-zà-ÿ])/g, (m, a, b) => a + b.toUpperCase())
    .replace(/\bi\b/g, 'I');
}

// Collapse degenerate repetition ("no no no no no ...") left by greedy decoding.
export function dedupeRuns(s) {
  return s.replace(/(\S+)(?:\s+\1){3,}/gi, '$1 $1').replace(/(.{1,3}?)\1{5,}/g, '$1$1');
}

/** One text, one model. `translator` is a transformers.js translation pipeline. */
export async function translateMT(translator, text, { source = 'ja', target = 'en', maxNewTokens = 160 } = {}) {
  const pt = passthrough(text, target);
  if (pt !== null) return pt;
  const out = [];
  for (const s of splitSentences(text, source)) {
    const p = passthrough(s, target);
    if (p !== null) {
      out.push(p);
      continue;
    }
    const res = await translator(s, {
      max_new_tokens: maxNewTokens,
      do_sample: false,
      // greedy decoding of Marian loops on emphatic insults without these
      repetition_penalty: 1.3,
      no_repeat_ngram_size: 3,
    });
    out.push(dedupeRuns(res[0].translation_text));
  }
  if (LANGS[target]?.spaces) return target === 'en' ? tidy(out.join(' ')) : out.join(' ').replace(/\s+/g, ' ').trim();
  return out.join('').trim();
}

/**
 * Translate with the built-in models, going through English when there is no
 * direct model for the pair.
 * @param getTranslator async (pair) => transformers.js pipeline
 * @param available     list of installed pairs, e.g. ['ja-en', 'en-es']
 */
export async function builtinTranslate(texts, source, target, getTranslator, available) {
  const route = mtRoute(source, target, available);
  if (!route) throw new Error(`No built-in translation model for ${source} → ${target}. Use a local LLM for this pair.`);
  let cur = texts;
  for (const pair of route) {
    const [s, t] = pair.split('-');
    const translator = await getTranslator(pair);
    const next = [];
    for (const text of cur) next.push(await translateMT(translator, text, { source: s, target: t }));
    cur = next;
  }
  return cur;
}
