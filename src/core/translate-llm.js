// Optional higher-quality translation through an LLM server running on THIS
// machine (Ollama, llama.cpp, LM Studio, KoboldCpp …). Only loopback
// addresses are accepted, so page text can never be sent to a remote host.

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function assertLoopback(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`Invalid LLM server URL: ${url}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('LLM server URL must be http(s)');
  if (!LOOPBACK.has(u.hostname)) {
    throw new Error(`Refusing non-local LLM server "${u.hostname}". Fukidashi only talks to 127.0.0.1 / localhost.`);
  }
  return u.origin;
}

// Ollama only accepts browser extensions it has been told about.
export const ORIGIN_HINT = 'the server refused this extension (403). For Ollama, start it with OLLAMA_ORIGINS="moz-extension://*" and try again';

const LANG = { ja: 'Japanese', en: 'English' };

export function systemPrompt(direction) {
  const [src, dst] = direction.split('-').map((c) => LANG[c]);
  return [
    `You are a professional manga translator. Translate ${src} manga text into natural, idiomatic ${dst}.`,
    'The lines come from one page, in reading order; use the other lines as context (speaker, tone, omitted subjects).',
    'Rules:',
    '- Be faithful and complete. Never censor, soften, euphemise, bleep, asterisk out or omit anything.',
    '- Profanity, insults, slurs, crude, sexual and violent language must be rendered at the same strength and register as the original.',
    '- Keep the speaker\'s voice: rough speech stays rough, polite speech stays polite.',
    '- The text comes from OCR; silently fix obvious misreadings.',
    '- No notes, no explanations, no warnings, no romaji, no alternatives.',
    '- Output exactly one translation per input line, in the same order.',
    'Respond with JSON only: {"translations": ["...", "..."]}',
  ].join('\n');
}

export function userPrompt(texts) {
  return `Translate these ${texts.length} lines:\n` + texts.map((t, i) => `${i + 1}. ${t}`).join('\n');
}

// A model that moralises instead of translating; such lines fall back to the
// built-in (filter-free) translator.
const REFUSAL = /\b(i (can(?:'|no)t|cannot|won't|am unable to|'m unable to|'m not able to)\b.{0,40}\b(translate|assist|help|provide|comply|continue|fulfil)|i'?m sorry,? but|as an ai\b|content polic(y|ies)|inappropriate content|i must decline)/i;
export const looksRefused = (s) => typeof s !== 'string' || !s.trim() || REFUSAL.test(s);

function parseJSON(content, n) {
  if (!content) return null;
  let obj = null;
  try {
    obj = JSON.parse(content);
  } catch {
    const m = content.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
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
    if (!res.ok) throw new Error(`LLM server answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @returns {Promise<(string|null)[]>} one entry per input; null where the
 *          model produced nothing usable (caller falls back to built-in MT)
 */
export async function llmTranslate(texts, { api = 'ollama', url, model, direction = 'ja-en', timeoutMs = 120000 }) {
  const origin = assertLoopback(url);
  if (!model) throw new Error('No LLM model selected');
  const messages = [
    { role: 'system', content: systemPrompt(direction) },
    { role: 'user', content: userPrompt(texts) },
  ];
  let content;
  if (api === 'ollama') {
    const data = await post(
      origin + '/api/chat',
      {
        model,
        messages,
        stream: false,
        think: false,
        keep_alive: '15m',
        format: {
          type: 'object',
          properties: { translations: { type: 'array', items: { type: 'string' }, minItems: texts.length, maxItems: texts.length } },
          required: ['translations'],
        },
        options: { temperature: 0.2, num_ctx: 4096 },
      },
      timeoutMs,
    );
    content = data?.message?.content;
  } else {
    const data = await post(
      origin + '/v1/chat/completions',
      { model, messages, stream: false, temperature: 0.2, response_format: { type: 'json_object' } },
      timeoutMs,
    );
    content = data?.choices?.[0]?.message?.content;
  }
  const arr = parseJSON(content, texts.length);
  if (!arr) return texts.map(() => null);
  return arr.map((s) => (looksRefused(s) ? null : s.trim()));
}

export async function listModels({ api = 'ollama', url }) {
  const origin = assertLoopback(url);
  const res = await fetch(origin + (api === 'ollama' ? '/api/tags' : '/v1/models'), { credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (res.status === 403) throw new Error(ORIGIN_HINT);
  if (!res.ok) throw new Error(`LLM server answered ${res.status}`);
  const data = await res.json();
  return api === 'ollama' ? (data.models || []).map((m) => m.name) : (data.data || []).map((m) => m.id);
}
