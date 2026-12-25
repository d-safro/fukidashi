// Languages the pipeline knows about.
export const LANGS = {
  ja: { name: 'Japanese', native: '日本語', cjk: true, spaces: false, ocr: 'manga-ocr' },
  ko: { name: 'Korean', native: '한국어', cjk: true, spaces: true, ocr: 'ocr-ko' },
  zh: { name: 'Chinese', native: '中文', cjk: true, spaces: false, ocr: 'ocr-multi' },
  en: { name: 'English', native: 'English', cjk: false, spaces: true, ocr: 'ocr-multi' },
  es: { name: 'Spanish', native: 'Español', cjk: false, spaces: true, ocr: 'ocr-multi' },
};
export const LANG_CODES = Object.keys(LANGS);

const RE = {
  kana: /[\u3040-\u30ff]/,
  han: /[\u3400-\u9fff]/,
  hangul: /[\uac00-\ud7a3\u1100-\u11ff\u3130-\u318f]/,
  latin: /[A-Za-zÀ-ÿ]/,
};

// Does this text plausibly belong to the given source language? Used to leave
// sound effects in other scripts, page numbers and scribbles untouched.
export function looksLike(text, lang) {
  if (!text) return false;
  switch (lang) {
    case 'ja':
      return RE.kana.test(text) || RE.han.test(text);
    case 'zh':
      return RE.han.test(text) && !RE.kana.test(text);
    case 'ko':
      return RE.hangul.test(text);
    default:
      return (text.match(/[A-Za-zÀ-ÿ]/g) || []).length >= 2;
  }
}

// Built-in translation models that exist as direct pairs; everything else
// goes through English.
export const MT_PAIRS = ['ja-en', 'ko-en', 'zh-en', 'es-en', 'en-es', 'en-zh', 'en-ja'];

export function mtRoute(source, target, available = MT_PAIRS) {
  if (source === target) return [];
  const direct = `${source}-${target}`;
  if (available.includes(direct)) return [direct];
  const a = `${source}-en`;
  const b = `en-${target}`;
  if (source !== 'en' && target !== 'en' && available.includes(a) && available.includes(b)) return [a, b];
  return null;
}
