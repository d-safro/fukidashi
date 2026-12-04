// Built-in machine translation (FuguMT / Marian via transformers.js).
// A plain NMT model: it has no content filter and no refusal behaviour, and
// this module deliberately applies no word list, masking or softening.

// Split into sentences so the Marian model does not drop clauses, keeping
// the closing punctuation/brackets attached.
export function splitSentences(text, lang = 'ja') {
  const t = text.trim();
  if (!t) return [];
  const re = lang === 'ja' ? /[^。！？!?]+[。！？!?]*[」』）)]*|[。！？!?]+/g : /[^.!?]+[.!?]*["')\]]*|[.!?]+/g;
  const parts = (t.match(re) || [t]).map((s) => s.trim()).filter(Boolean);
  // glue fragments that are punctuation-only onto the previous sentence
  const out = [];
  for (const p of parts) {
    if (out.length && /^[\s。！？!?.…・ー~〜]+$/.test(p)) out[out.length - 1] += p;
    else out.push(p);
  }
  return out;
}

const PUNCT_ONLY = /^[\s。、！？!?.,…・ー~〜―—\-「」『』（）()]+$/;

// Text with nothing to translate (pure punctuation like "……！？").
export function passthrough(text) {
  if (!PUNCT_ONLY.test(text)) return null;
  return text
    .replace(/[。.]/g, '.')
    .replace(/…/g, '...')
    .replace(/！/g, '!')
    .replace(/？/g, '?')
    .replace(/[、「」『』（）\s]/g, '')
    .replace(/[・]/g, '.')
    .replace(/[ー〜―—]/g, '~');
}

export function tidy(s) {
  return s
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.!?])/g, '$1')
    .trim()
    .replace(/(^|[.!?]\s+)([a-z])/g, (m, a, b) => a + b.toUpperCase())
    .replace(/\bi\b/g, 'I');
}

// Collapse degenerate repetition ("no no no no no ...") left by greedy decoding.
export function dedupeRuns(s) {
  return s.replace(/\b(\w+)(?:\s+\1\b){3,}/gi, '$1 $1');
}

/**
 * @param translator transformers.js translation pipeline
 * @param text       source text of one bubble
 */
export async function translateMT(translator, text, { lang = 'ja', maxNewTokens = 160 } = {}) {
  const pt = passthrough(text);
  if (pt !== null) return pt;
  const sentences = splitSentences(text, lang);
  const out = [];
  for (const s of sentences) {
    const p = passthrough(s);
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
  const joined = lang === 'ja' ? out.join(' ') : out.join('');
  return lang === 'ja' ? tidy(joined) : joined.trim();
}
