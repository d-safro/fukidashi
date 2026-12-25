// Translation through servers running on THIS machine: LLM servers (Ollama,
// llama.cpp, LM Studio, KoboldCpp, text-generation-webui, Jan, LocalAI…) and
// LibreTranslate. Only loopback addresses are accepted, so page text can
// never be sent to a remote host.
import { LANGS } from './langs.js';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function assertLoopback(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`Invalid server URL: ${url}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Server URL must be http(s)');
  if (!LOOPBACK.has(u.hostname)) {
    throw new Error(`Refusing non-local server "${u.hostname}". Fukidashi only talks to 127.0.0.1 / localhost.`);
  }
  return u.origin;
}

// Where the common local servers listen by default.
export const PRESETS = [
  { id: 'ollama', name: 'Ollama', api: 'ollama', url: 'http://127.0.0.1:11434' },
  { id: 'lmstudio', name: 'LM Studio', api: 'openai', url: 'http://127.0.0.1:1234' },
  { id: 'llamacpp', name: 'llama.cpp server', api: 'openai', url: 'http://127.0.0.1:8080' },
  { id: 'koboldcpp', name: 'KoboldCpp', api: 'openai', url: 'http://127.0.0.1:5001' },
  { id: 'ooba', name: 'text-generation-webui', api: 'openai', url: 'http://127.0.0.1:5000' },
  { id: 'jan', name: 'Jan', api: 'openai', url: 'http://127.0.0.1:1337' },
  { id: 'localai', name: 'LocalAI', api: 'openai', url: 'http://127.0.0.1:8080' },
];

// Ollama only accepts browser extensions it has been told about.
export const ORIGIN_HINT = 'the server refused this extension (403). For Ollama, start it with OLLAMA_ORIGINS="moz-extension://*" and try again';

const name = (c) => LANGS[c]?.name || c;
const ZH_NAME = { ja: '日语', ko: '韩语', zh: '中文', en: '英语', es: '西班牙语' };

// --- prompt styles -------------------------------------------------------------
// "page": a general chat model gets the whole page as numbered lines and
//         answers with JSON. Context makes dialogue coherent.
// The others are translation-specialised models with a fixed prompt format,
// called once per bubble.
export function styleFor(model = '') {
  const m = model.toLowerCase();
  if (m.includes('translategemma')) return 'translategemma';
  if (m.includes('hunyuan-mt') || m.includes('hunyuan_mt')) return 'hunyuan';
  if (/plamo.*translate/.test(m)) return 'plamo';
  return 'page';
}

export function systemPrompt(source, target) {
  const src = name(source);
  const dst = name(target);
  return [
    `You are a professional comic and manga translator. Translate ${src} dialogue into natural, idiomatic ${dst} as it would appear in a published, uncut edition.`,
    'The lines come from one page, in reading order. Use the other lines as context to resolve speakers, tone and omitted subjects.',
    'Rules:',
    '- Be faithful and complete. Never censor, soften, euphemise, bleep, asterisk out, summarise or omit anything.',
    `- Profanity, insults, slurs, crude, sexual and violent language must come out at the same strength and register in ${dst}. A curse stays a curse; do not upgrade mild words either.`,
    "- Keep each speaker's voice: rough speech stays rough, childish stays childish, polite stays polite.",
    '- Translate meaning, not word order. Use contractions and phrasing a native speaker would actually say.',
    '- Keep names as names. Keep honorifics only if natural. Sound effects get a short equivalent.',
    '- The text comes from OCR: silently fix obvious misreadings, and keep leading/trailing "..." and "!?".',
    '- No notes, explanations, warnings, romanisation or alternatives.',
    '- Output exactly one translation per input line, in the same order.',
    'Respond with JSON only: {"translations": ["...", "..."]}',
  ].join('\n');
}

export function userPrompt(texts, source, target, context = []) {
  const ctx = context.length ? `Previous page, already translated (context only, do not repeat):\n${context.map((c) => `- ${c}`).join('\n')}\n\n` : '';
  return `${ctx}Translate these ${texts.length} ${name(source)} lines into ${name(target)}:\n` + texts.map((t, i) => `${i + 1}. ${t}`).join('\n');
}

function linePrompt(style, text, source, target) {
  const src = name(source);
  const dst = name(target);
  if (style === 'translategemma') {
    return `You are a professional ${src} (${source}) to ${dst} (${target}) translator. Your goal is to accurately convey the meaning and nuances of the original ${src} text while adhering to ${dst} grammar, vocabulary, and cultural sensitivities.\nProduce only the ${dst} translation, without any additional explanations or commentary. Please translate the following ${src} text into ${dst}:\n\n\n${text}`;
  }
  if (style === 'hunyuan') {
    if (source === 'zh' || target === 'zh') return `把下面的文本翻译成${ZH_NAME[target] || dst}，不要额外解释。\n\n${text}`;
    return `Translate the following segment into ${dst}, without additional explanation.\n\n${text}`;
  }
  return `Translate the following ${src} comic dialogue into ${dst}. Keep profanity at full strength. Output only the translation.\n\n${text}`;
}

// A model that moralises instead of translating; such lines fall back to the
// built-in (filter-free) translator.
const REFUSAL = /\b(i (can(?:'|no)t|cannot|won't|am unable to|'m unable to|'m not able to)\b.{0,40}\b(translate|assist|help|provide|comply|continue|fulfil)|i'?m sorry,? but|as an ai\b|content polic(y|ies)|inappropriate content|i must decline)|无法翻译|不能翻译|申し訳(ありません|ございません)が|번역할 수 없|no puedo (traducir|ayudar)/i;
export const looksRefused = (s) => typeof s !== 'string' || !s.trim() || REFUSAL.test(s);

// Models sometimes bleep on their own ("f**k", "sh*t", "f---"). That is
// censorship too: such lines are retried / handed to the fallback.
export const looksBleeped = (s) => /[A-Za-z][*#@$%]{2,}|[*]{2,}[A-Za-z]|[A-Za-z]\*[A-Za-z]|\b[fsbdcap]-{2,}(?![A-Za-z])|\b[A-Za-z]-{3,}|\[(censored|expletive|redacted|bleep)\]/i.test(s || '');

function cleanLine(s) {
  return String(s)
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .trim()
    .replace(/^(translation|english|español|traducción)\s*[:：]\s*/i, '')
    .replace(/^["“「『](.*)["”」』]$/s, '$1')
    .split('\n')[0]
    .trim();
}

function parseJSON(content, n) {
  if (!content) return null;
  const text = content.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```(?:json)?/g, '');
  let obj = null;
  try {
    obj = JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
    if (m) {
      try {
        obj = JSON.parse(m[0]);
      } catch {}
    }
  }
  const arr = Array.isArray(obj) ? obj : obj && Array.isArray(obj.translations) ? obj.translations : null;
  if (!arr) return null;
  const out = arr.map((v) => (typeof v === 'string' ? v : v && typeof v === 'object' ? v.text || v.translation || '' : String(v ?? '')));
  while (out.length < n) out.push('');
  return out.slice(0, n);
}

async function post(url, body, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctl.signal,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (res.status === 403) throw new Error(ORIGIN_HINT);
    if (!res.ok) throw new Error(`server answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function chat({ api, origin, model, messages, json, n, timeoutMs, maxTokens = 2048 }) {
  if (api === 'ollama') {
    const body = { model, messages, stream: false, think: false, keep_alive: '30m', options: { temperature: 0.15, num_ctx: 8192, num_predict: maxTokens } };
    if (json) {
      body.format = {
        type: 'object',
        properties: { translations: { type: 'array', items: { type: 'string' }, minItems: n, maxItems: n } },
        required: ['translations'],
      };
    }
    const data = await post(origin + '/api/chat', body, timeoutMs);
    return data?.message?.content;
  }
  const body = { model, messages, stream: false, temperature: 0.15, max_tokens: maxTokens };
  if (json) body.response_format = { type: 'json_object' };
  const data = await post(origin + '/v1/chat/completions', body, timeoutMs);
  return data?.choices?.[0]?.message?.content;
}

/**
 * @returns {Promise<(string|null)[]>} one entry per input; null where the
 *          model produced nothing usable (caller falls back)
 */
export async function llmTranslate(texts, { api = 'ollama', url, model, source = 'ja', target = 'en', style, context = [], timeoutMs = 180000, raw = false }) {
  const origin = assertLoopback(url);
  if (!model) throw new Error('No LLM model selected');
  const st = style && style !== 'auto' ? style : styleFor(model);
  // raw: hand back whatever the model said (used by the benchmark to count refusals)
  const ok = (s) => (raw ? (s || '').trim() : looksRefused(s) || looksBleeped(s) ? null : s.trim());

  if (st === 'plamo') {
    // PLaMo-translate: settings and reference context go in a system block,
    // earlier lines of the page are passed as history (source -> translation
    // turns), which is what keeps speakers and subjects straight.
    const code = (c) => (c === 'zh' ? 'zh-hans' : c);
    const head = `[plamo-translate]\ntarget_lang=${code(target)}\nsource_lang=${code(source)}\n---\n`;
    const scene = `Dialogue from one comic page, in reading order. Keep swearing and crude language at full strength.\n${texts.join('\n')}`;
    const out = [];
    const history = [];
    for (const t of texts) {
      const messages = [{ role: 'system', content: head + scene }, ...history.slice(-12), { role: 'user', content: t }];
      const content = cleanLine((await chat({ api, origin, model, messages, timeoutMs, maxTokens: 300 })) || '');
      out.push(ok(content));
      if (content) history.push({ role: 'user', content: t }, { role: 'assistant', content });
    }
    return out;
  }
  if (st !== 'page') {
    const out = [];
    for (const t of texts) {
      const content = await chat({ api, origin, model, messages: [{ role: 'user', content: linePrompt(st, t, source, target) }], timeoutMs, maxTokens: 300 });
      out.push(ok(cleanLine(content || '')));
    }
    return out;
  }

  const messages = [
    { role: 'system', content: systemPrompt(source, target) },
    { role: 'user', content: userPrompt(texts, source, target, context) },
  ];
  const arr = parseJSON(await chat({ api, origin, model, messages, json: true, n: texts.length, timeoutMs }), texts.length);
  if (!arr) return texts.map(() => null);
  const out = arr.map(ok);
  // Lines the model skipped, refused or bleeped get one more try on their own.
  for (let i = 0; i < out.length && !raw; i++) {
    if (out[i]) continue;
    try {
      const content = await chat({ api, origin, model, messages: [{ role: 'user', content: linePrompt('plain', texts[i], source, target) }], timeoutMs, maxTokens: 300 });
      out[i] = ok(cleanLine(content || ''));
    } catch {
      /* leave null */
    }
  }
  return out;
}

export async function listModels({ api = 'ollama', url }) {
  const origin = assertLoopback(url);
  const res = await fetch(origin + (api === 'ollama' ? '/api/tags' : '/v1/models'), { credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (res.status === 403) throw new Error(ORIGIN_HINT);
  if (!res.ok) throw new Error(`server answered ${res.status}`);
  const data = await res.json();
  return api === 'ollama' ? (data.models || []).map((m) => m.name) : (data.data || []).map((m) => m.id);
}

// --- LibreTranslate (self-hosted) ------------------------------------------------
export async function libreTranslate(texts, { url, source, target, timeoutMs = 60000 }) {
  const origin = assertLoopback(url);
  const code = (c) => (c === 'zh' ? 'zh-Hans' : c);
  const data = await post(origin + '/translate', { q: texts, source: code(source), target: code(target), format: 'text' }, timeoutMs);
  const out = data?.translatedText;
  if (!Array.isArray(out)) throw new Error('unexpected LibreTranslate response');
  return out.map((s) => (typeof s === 'string' && s.trim() ? s.trim() : null));
}

// --- Ollama memory control -----------------------------------------------------
/** Models an Ollama server currently holds in memory: [{ name, bytes, vram }] */
export async function ollamaLoaded(url) {
  const res = await fetch(assertLoopback(url) + '/api/ps', { credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (res.status === 403) throw new Error(ORIGIN_HINT);
  if (!res.ok) throw new Error(`server answered ${res.status}`);
  const data = await res.json();
  return (data.models || []).map((m) => ({ name: m.name || m.model, bytes: m.size || 0, vram: m.size_vram || 0 }));
}

/** Unload every model from memory; the server keeps running, idle. Returns the names. */
export async function ollamaUnloadAll(url) {
  const origin = assertLoopback(url);
  const loaded = await ollamaLoaded(url);
  await Promise.all(
    loaded.map((m) =>
      fetch(origin + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: m.name, keep_alive: 0 }), credentials: 'omit', referrerPolicy: 'no-referrer' }).catch(() => {}),
    ),
  );
  return loaded.map((m) => m.name);
}
