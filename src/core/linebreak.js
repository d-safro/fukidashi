// Line breaking for comic lettering.
//
//  segment()      cuts a text into "units" (the smallest pieces a line can be
//                 built from) and says how bad it is to start a line at each.
//  breakLines()   chooses the breaks for a given number of lines so that every
//                 line is as close as possible to its target width (optimal,
//                 not greedy): balanced blocks, no orphans, no line starting
//                 with punctuation.
//  greedyFits()   quick feasibility test used while searching for a font size.
//
// A unit is { t, glue, pen, hyphen }:
//   t       the text
//   glue    what goes between the previous unit and this one when both are on
//           the same line ('' or ' ')
//   pen     cost of starting a line here; Infinity = never
//   hyphen  starting a line here puts a hyphen at the end of the previous one

const CJK_CHAR = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef\u3000-\u303f]|[\ud840-\ud87f][\udc00-\udfff]/;
export const hasCJK = (s) => CJK_CHAR.test(s);
const HANGUL = /[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/;
const KANA_H = /[\u3041-\u3096\u309d\u309e]/;
const KANA_K = /[\u30a1-\u30fa\u30fc-\u30fe\uff66-\uff9f]/;
const HAN = /[\u3400-\u9fff\uf900-\ufaff\u3005\u3007]|[\ud840-\ud87f][\udc00-\udfff]/;

// kinsoku shori: characters that must not start / end a line
const NO_START = new Set(Array.from('、。，．,.・:;：；！？!?‼⁇⁈⁉)]}）］｝〕〉》」』】〙〗〟’”»›ゝゞ々ー〜～‥…–—―─%％‰°′″℃ぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶㇰㇱㇲㇳㇴㇵㇶㇷㇸㇹㇺㇻㇼㇽㇾㇿ♪♥♡★☆'));
const NO_END = new Set(Array.from('([{（［｛〔〈《「『【〘〖〝‘“«‹¿¡$¥￥£＄#＃'));
// pairs that must stay together
const NO_SPLIT = new Set(Array.from('…‥—―─〜～ー'));
const SENTENCE_END = new Set(Array.from('。！？!?…‥.,、，,;；:：」』）)♪♥♡~〜～—―'));
const FULL_STOP = new Set(Array.from('。！？!?'));
const JA_PARTICLE = new Set(Array.from('をはがにでともへのやかねよ'));

const OPENERS = /^[¿¡([{«“‘"'\-–—]+$/;
const LETTER = /[\p{L}\p{N}]/u;
// words a line should not end with (they belong to what follows)
const BIND_NEXT = {
  en: new Set('a an the of to in on at by for and or'.split(' ')),
  es: new Set('a al de del el la los las un una y e o u en con por para que no ni'.split(' ')),
};

function charClass(c) {
  if (KANA_H.test(c)) return 'H';
  if (KANA_K.test(c)) return 'T';
  if (HAN.test(c)) return 'K';
  if (HANGUL.test(c)) return 'G';
  return 'O';
}

// Cost of a break between two Japanese characters.
//
// The changes of script are the reliable clue to where a phrase (bunsetsu)
// ends: a phrase runs kanji/katakana -> hiragana, so hiragana followed by
// anything else is a good place to break, and kanji followed by hiragana (an
// ending or a particle) a bad one. Inside a run of hiragana there is no such
// clue; the engine's dictionary helps a little there, but it is not the same
// in every engine (Firefox and Node cut hiragana differently), so it only
// nudges. For kanji and katakana compounds the dictionary is dependable.
// @param same  true: a and b are in the same dictionary word, false: they
//              are not, undefined: no dictionary
// @param B     the dictionary word that starts at b (when same === false)
function jaBreakCost(a, b, same, B) {
  const ca = charClass(a);
  const cb = charClass(b);
  if (a === 'っ' || a === 'ッ' || b === 'ん' || b === 'ン') return 4.5; // the sound continues
  if (ca === 'H' && cb === 'H') {
    if (a === 'を') return 0.3;
    if (same === true) return 1.9;
    // (a short "word" that starts with a particle is usually the particle plus a mis-cut)
    if (same === false) return B.length === 1 || JA_ATTACH.has(B) || (B.length <= 2 && JA_PARTICLE.has(b)) ? 2.2 : JA_PARTICLE.has(a) ? 0.9 : 1.2;
    return JA_PARTICLE.has(a) ? 1.0 : 1.5;
  }
  if (ca === 'H') return same === true ? 4.5 : JA_PARTICLE.has(a) ? 0.15 : 0.3; // a phrase ended (but: お|前)
  if (cb === 'H') return 2.4; // endings and particles belong to the word before them
  if (same === true) return 4.5;
  if (same === false) return ca === cb ? 1.1 : 0.8; // between the parts of a compound: 魔法|薬
  return ca === cb ? (ca === 'T' ? 3.5 : 2.2) : 0.7;
}

// Word boundaries from the JavaScript engine's dictionary (ICU), where it has
// one. Returns for every character the index of the word it belongs to.
let segmenters;
function wordIds(chars, lang) {
  if (typeof Intl === 'undefined' || !Intl.Segmenter) return null;
  try {
    segmenters ||= {};
    const seg = (segmenters[lang] ||= new Intl.Segmenter(lang, { granularity: 'word' }));
    const ids = new Int32Array(chars.length);
    const words = [];
    let ci = 0;
    for (const s of seg.segment(chars.join(''))) {
      const n = Array.from(s.segment).length;
      for (let k = 0; k < n && ci < chars.length; k++) ids[ci++] = words.length;
      words.push(s.segment);
    }
    return { ids, words };
  } catch {
    return null;
  }
}

const JA_ATTACH = new Set('です ます ない から まで けど って ので のに よう たい だけ しか など こう ろう なら たら たり ても でも より ほど かも じゃ ちゃ てる でる せる れる ませ まし でし だろ だっ たく なく られ させ そう さん たち'.split(' '));
const ZH_ATTACH = new Set(Array.from('的了吗呢吧啊着过们地得呀嘛么'));

/** Japanese and Chinese: one unit per character, runs of Latin/digits kept whole. */
function segmentCJ(text, lang) {
  const units = [];
  // spaces between CJK characters carry no meaning for the layout
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  const dict = wordIds(chars, lang);
  let prev = '';
  let prevIdx = -1;
  let spaceBefore = false;
  let seenText = false;
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (c === ' ') {
      spaceBefore = true;
      continue;
    }
    const latin = !CJK_CHAR.test(c);
    const last = units[units.length - 1];
    if (latin && last && last.latin && !spaceBefore && !/^[\p{P}\p{S}]$/u.test(c) === !/[\p{P}\p{S}]$/u.test(last.t)) {
      last.t += c; // extend a run of Latin letters / digits (or of ASCII punctuation)
      if (LETTER.test(c)) seenText = true;
      prev = c;
      prevIdx = i;
      continue;
    }
    let pen;
    if (!last) pen = 0;
    else if (!seenText) pen = Infinity; // nothing but punctuation so far ("…え？"): it leads into the text
    else if (NO_START.has(c) || NO_END.has(prev) || (NO_SPLIT.has(c) && c === prev)) pen = Infinity;
    else if (latin && last.latin && !spaceBefore) pen = Infinity; // letters followed by ASCII punctuation: "OK!"
    else if (c === prev && (KANA_H.test(c) || KANA_K.test(c))) pen = 4.5; // a drawn-out sound: おおお
    else if (SENTENCE_END.has(prev)) pen = FULL_STOP.has(prev) ? -1.4 : -0.6;
    else if (spaceBefore) pen = 0;
    else {
      const same = dict ? dict.ids[i] === dict.ids[prevIdx] : undefined;
      const B = dict ? dict.words[dict.ids[i]] : '';
      if (lang === 'ja') pen = jaBreakCost(prev, c, same, B);
      else pen = same === true ? 4.5 : same === false && ZH_ATTACH.has(B) ? 2.4 : 0.45; // Chinese
    }
    units.push({ t: c, glue: spaceBefore && latin && last && last.latin ? ' ' : '', pen, hyphen: false, latin });
    if (LETTER.test(c)) seenText = true;
    prev = c;
    prevIdx = i;
    spaceBefore = false;
  }
  return units;
}

const VOWEL = /[aeiouyáéíóúüàèìòùâêîôûäëïöœæ]/i;
// letter pairs that are one sound and stay together (ll and rr only in Spanish:
// English divides a doubled consonant, "ful-ly")
const KEEP = {
  en: new Set(['ch', 'sh', 'th', 'ph', 'wh', 'ck', 'gh', 'qu', 'ng']),
  es: new Set(['ch', 'll', 'rr', 'qu', 'gu']),
};
/**
 * Places where a long word may be hyphenated (index i: "abc-def" -> 3).
 * A small syllable heuristic (V-CV, VC-CV, never inside a digraph or before a
 * consonant+l/r cluster) that does well for English and is the rule for Spanish.
 */
export function hyphenPoints(word, lang = 'en') {
  const keep = KEEP[lang] || KEEP.en;
  const m = /^([^\p{L}]*)([\p{L}]+)([^\p{L}]*)$/u.exec(word);
  if (!m) return [];
  const off = m[1].length;
  const w = m[2].toLowerCase();
  const out = [];
  const V = (i) => VOWEL.test(w[i] || '');
  for (let i = 2; i <= w.length - 3; i++) {
    const a = w[i - 1];
    const b = w[i];
    if (!V(i - 1) && !V(i) && V(i + 1) && V(i - 2)) {
      // VC|CV unless the two consonants belong together
      if (keep.has(a + b) || ((b === 'l' || b === 'r') && 'bcdfgkpt'.includes(a))) continue;
      out.push(off + i);
    } else if (V(i - 1) && !V(i) && V(i + 1)) {
      // V|CV
      if (w[i] === 'x') continue;
      out.push(off + i);
    } else if (V(i - 1) && !V(i) && !V(i + 1) && V(i + 2) && (keep.has(b + w[i + 1]) || ((w[i + 1] === 'l' || w[i + 1] === 'r') && 'bcdfgkpt'.includes(b)))) {
      // V|CCV when the cluster is inseparable
      out.push(off + i);
    }
  }
  return out;
}

/** Latin scripts and Korean: break at spaces; inside a word only where it is natural. */
function segmentSpaced(text, lang, hyphenate) {
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const bind = BIND_NEXT[lang];
  const units = [];
  let prevWord = '';
  for (const word of words) {
    let pen = 0;
    if (units.length) {
      // punctuation standing alone ("quoi ?", "wait ...") stays with the word before it,
      // an opening mark with the word after it
      if (!LETTER.test(word) && !OPENERS.test(word)) pen = Infinity;
      else if (OPENERS.test(prevWord) || (units.length === 1 && !LETTER.test(prevWord))) pen = Infinity;
      else if (/[.!?…,;:—–]["'”’»)]*$/.test(prevWord)) pen = /[,;:]["'”’»)]*$/.test(prevWord) ? -0.5 : -1.5; // a phrase ended
      else if (bind && bind.has(prevWord.toLowerCase().replace(/^[^\p{L}]+/u, ''))) pen = 2;
    }
    // inside the word
    const parts = [];
    if (lang === 'ko' && HANGUL.test(word) && hyphenate) {
      // Korean may break between syllables, but word boundaries read better
      const chars = Array.from(word);
      let cur = '';
      for (let i = 0; i < chars.length; i++) {
        cur += chars[i];
        const next = chars[i + 1];
        const left = chars.slice(i + 1).filter((c) => HANGUL.test(c)).length; // syllables still to come
        if (next === undefined || (HANGUL.test(chars[i]) && HANGUL.test(next) && i >= 1 && left >= 2)) {
          parts.push({ t: cur, pen: 3.2, hyphen: false });
          cur = '';
        }
      }
    } else {
      // existing hyphens, dashes and ellipses inside a token
      const re = /[^-–—…]+(?:-|–|—|…|\.{2,})?|[-–—…]+/g;
      const bits = (word.includes('...') ? word.replace(/\.{3,}(?=\p{L})/gu, (s) => s + '\u0000') : word).split('\u0000').flatMap((s) => s.match(re) || [s]);
      const merged = [];
      for (const b of bits) {
        const last = merged[merged.length - 1];
        // "A-B" may break after the hyphen only with something worth a line on both sides
        if (last && /[-–—…]$|\.{2,}$/.test(last) && last.replace(/[^\p{L}\p{N}]/gu, '').length >= 2 && b.replace(/[^\p{L}\p{N}]/gu, '').length >= 2) merged.push(b);
        else if (last) merged[merged.length - 1] += b;
        else merged.push(b);
      }
      for (const b of merged) {
        const pts = hyphenate && b.replace(/[^\p{L}]/gu, '').length >= 6 ? hyphenPoints(b, lang) : [];
        let at = 0;
        let first = true;
        for (const p of [...pts, b.length]) {
          if (p - at < 2 && p !== b.length) continue;
          parts.push({ t: b.slice(at, p), pen: first ? 0.7 : 5, hyphen: !first });
          at = p;
          first = false;
        }
      }
    }
    const weak = !!bind && bind.has(word.toLowerCase().replace(/[^\p{L}]+/gu, '')); // must not stand alone on a line
    parts.forEach((p, i) => units.push({ t: p.t, glue: i === 0 && units.length ? ' ' : '', pen: i === 0 ? pen : p.pen, hyphen: i === 0 ? false : p.hyphen, weak }));
    prevWord = word;
  }
  return units;
}

/**
 * @param text  the text to set
 * @param lang  language of the text ('en', 'es', 'ja', 'ko', 'zh')
 * @param opts  { hyphenate: allow breaking long words with a hyphen }
 */
export function segment(text, lang, { hyphenate = false } = {}) {
  const t = (text || '').replace(/[\u0000-\u001f\u200b\ufeff]/g, ' ').trim();
  if (!t) return [];
  const cj = lang === 'ja' || lang === 'zh' || (lang !== 'ko' && hasCJK(t) && !HANGUL.test(t));
  const units = cj ? segmentCJ(t, lang === 'zh' ? 'zh' : 'ja') : segmentSpaced(t, lang, hyphenate);
  if (units.length) units[0].pen = 0;
  // characters are much finer units than words: the same shape error is
  // spread over more possible breaks, so the break quality has to weigh more
  units.lambda = cj ? 0.26 : LAMBDA;
  return units;
}

/** Text of the line made of units[i..j-1]. */
export function lineText(units, i, j) {
  let s = units[i].t;
  for (let k = i + 1; k < j; k++) s += units[k].glue + units[k].t;
  if (j < units.length && units[j].hyphen) s += '-';
  return s;
}

/**
 * Prepare units for layout at a font size.
 * @param w      width of each unit
 * @param space  width of a space
 * @param hy     width of a hyphen
 * @returns prefix sums and the unbreakable chunks used by greedyFits()
 */
export function measureUnits(units, w, space, hy) {
  const n = units.length;
  const pre = new Float64Array(n + 1); // pre[j] = width of units 0..j-1 set on one line
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + w[i] + (i > 0 && units[i].glue ? space : 0);
  const chunks = []; // { w, gap, hy }
  for (let i = 0; i < n; ) {
    let j = i + 1;
    while (j < n && units[j].pen === Infinity) j++;
    chunks.push({ w: pre[j] - pre[i] - (i > 0 && units[i].glue ? space : 0), gap: i > 0 && units[i].glue ? space : 0, hy: units[i].hyphen ? hy : 0 });
    i = j;
  }
  let widest = 0;
  for (const c of chunks) widest = Math.max(widest, c.w);
  return { pre, chunks, widest, total: pre[n], space, hy };
}

/**
 * Can the text be set in lines no wider than max[0..n-1] (scaled by `k`)?
 * Filling each line as far as it goes is optimal for this question.
 */
export function greedyFits(m, max, k = 1) {
  const { chunks } = m;
  let line = 0;
  let cur = -1; // width of the current line, -1 = empty
  for (let c = 0; c < chunks.length; c++) {
    const ch = chunks[c];
    const cw = ch.w * k;
    for (;;) {
      if (line >= max.length) return false;
      const endHy = c + 1 < chunks.length ? chunks[c + 1].hy * k : 0; // room for a hyphen if the line ends here
      if (cur < 0) {
        if (cw + endHy <= max[line]) {
          cur = cw;
          break;
        }
        // this chunk fits nowhere on an empty line of this width: try the next line
        line++;
        continue;
      }
      if (cur + ch.gap * k + cw + endHy <= max[line]) {
        cur += ch.gap * k + cw;
        break;
      }
      line++;
      cur = -1;
    }
  }
  return true;
}

const LAMBDA = 0.045; // weight of one unit of break penalty against line-shape error (units.lambda overrides)

/**
 * Optimal breaks for exactly max.length lines.
 * @param m       measureUnits() result
 * @param k       scale applied to the measured widths (font size / measuring size)
 * @param target  ideal width of each line
 * @param max     hard limit of each line
 * @returns { cost, breaks:[start index of each line], widths:[] } or null
 */
export function breakLines(units, m, k, target, max) {
  const N = units.length;
  const L = max.length;
  if (L > N) return null;
  const { pre, space, hy } = m;
  const lambda = units.lambda || LAMBDA;
  let ref = 0;
  for (const t of target) ref = Math.max(ref, t);
  ref = Math.max(ref, 1);
  const width = (i, j) => (pre[j] - pre[i] - (i > 0 && units[i].glue ? space : 0) + (j < N && units[j].hyphen ? hy : 0)) * k;
  const INF = Infinity;
  const dp = new Float64Array((L + 1) * (N + 1)).fill(INF);
  const from = new Int32Array((L + 1) * (N + 1)).fill(-1);
  dp[0] = 0;
  for (let l = 1; l <= L; l++) {
    const tgt = target[l - 1];
    const lim = max[l - 1] + 0.01;
    const last = l === L;
    for (let j = l; j <= N - (L - l); j++) {
      if (last && j !== N) continue;
      if (j < N && units[j].pen === INF) continue;
      let best = INF;
      let arg = -1;
      for (let i = j - 1; i >= l - 1; i--) {
        const prev = dp[(l - 1) * (N + 1) + i];
        const w = width(i, j);
        if (w > lim) break; // only gets wider
        if (prev === INF) continue;
        const dev = (w - tgt) / ref;
        let c = prev + dev * dev * (w > tgt ? 1.3 : 1);
        // orphans: a lone short word at the end (or the start) of a block
        if (L > 1 && j - i === 1 && w < 0.42 * tgt) c += last ? 0.3 : l === 1 ? 0.12 : 0.2;
        if (L > 1 && j - i === 1 && units[i].weak) c += 0.45; // "THE" alone on a line
        if (j < N) c += lambda * units[j].pen;
        if (c < best) {
          best = c;
          arg = i;
        }
      }
      dp[l * (N + 1) + j] = best;
      from[l * (N + 1) + j] = arg;
    }
  }
  if (dp[L * (N + 1) + N] === INF) return null;
  const breaks = new Array(L);
  const widths = new Array(L);
  let j = N;
  for (let l = L; l >= 1; l--) {
    const i = from[l * (N + 1) + j];
    breaks[l - 1] = i;
    widths[l - 1] = width(i, j);
    j = i;
  }
  return { cost: dp[L * (N + 1) + N], breaks, widths };
}
