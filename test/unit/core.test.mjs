// Fast checks of the host-independent logic. Run: node --test test/unit
import test from 'node:test';
import assert from 'node:assert/strict';
import { mtRoute, looksLike, LANG_CODES } from '../../src/core/langs.js';
import { splitSentences, passthrough, tidy, dedupeRuns, builtinTranslate } from '../../src/core/translate-mt.js';
import { assertLoopback, looksRefused, looksBleeped, styleFor, llmTranslate, libreTranslate, systemPrompt } from '../../src/core/translate-llm.js';
import { translateTexts, pickModel, forgetLocalLLM } from '../../src/core/translate.js';
import { joinLines, splitLines } from '../../src/core/ocr-lines.js';
import { keepText, glyphSize } from '../../src/core/pipeline.js';
import { rotateCCW } from '../../src/core/image.js';

test('five languages are defined', () => assert.deepEqual(LANG_CODES.sort(), ['en', 'es', 'ja', 'ko', 'zh']));

test('built-in translation routes go through English when needed', () => {
  assert.deepEqual(mtRoute('ja', 'en'), ['ja-en']);
  assert.deepEqual(mtRoute('ja', 'es'), ['ja-en', 'en-es']);
  assert.deepEqual(mtRoute('ko', 'zh'), ['ko-en', 'en-zh']);
  assert.deepEqual(mtRoute('en', 'ja'), ['en-ja']);
  assert.equal(mtRoute('ja', 'ko'), null, 'nothing translates into Korean');
  assert.equal(mtRoute('ja', 'es', ['ja-en']), null, 'second leg missing in this build');
  assert.deepEqual(mtRoute('en', 'en'), []);
});

test('source-language check keeps foreign scripts untouched', () => {
  assert.ok(looksLike('ふざけんな', 'ja'));
  assert.ok(looksLike('別他妈', 'zh'));
  assert.ok(!looksLike('ふざけんな', 'zh'), 'kana is not Chinese');
  assert.ok(looksLike('개새끼', 'ko'));
  assert.ok(!looksLike('12', 'en'));
  assert.ok(looksLike('¡Joder!', 'es'));
  assert.ok(!looksLike('개새끼', 'ja'));
  assert.ok(keepText('씨발', 0.9, 'ko'));
  assert.ok(!keepText('씨발', 0.2, 'ko'), 'low confidence is dropped');
  assert.ok(!keepText('', 1, 'ja'));
});

test('sentence splitting keeps punctuation attached', () => {
  assert.deepEqual(splitSentences('待って！財布を忘れた！', 'ja'), ['待って！', '財布を忘れた！']);
  assert.deepEqual(splitSentences('Wait! I left it. Damn...', 'en'), ['Wait!', 'I left it.', 'Damn...']);
  assert.deepEqual(splitSentences('뭐? 닥쳐!', 'ko'), ['뭐?', '닥쳐!']);
  assert.equal(passthrough('……！？', 'en'), '......!?');
  assert.equal(passthrough('……！？', 'zh'), '……！？');
  assert.equal(passthrough('死ね', 'en'), null);
});

test('output tidying', () => {
  assert.equal(tidy('wait !  i did it . no way'), 'Wait! I did it. No way');
  assert.equal(dedupeRuns('you fucking fucking fucking fucking fucking idiot'), 'you fucking fucking idiot');
  assert.equal(dedupeRuns('no no'), 'no no');
});

test('only loopback servers are accepted', () => {
  assert.equal(assertLoopback('http://127.0.0.1:11434/x'), 'http://127.0.0.1:11434');
  assert.equal(assertLoopback('http://localhost:1234'), 'http://localhost:1234');
  assert.equal(assertLoopback('http://[::1]:5000'), 'http://[::1]:5000');
  for (const bad of ['https://api.example.com', 'http://192.168.1.5:11434', 'http://127.0.0.1.evil.com', 'http://localhost.evil.com', 'file:///etc/passwd', 'not a url', 'http://0.0.0.0:11434']) {
    assert.throws(() => assertLoopback(bad), /local|Invalid|http/i, bad);
  }
});

test('refusals and bleeped output are recognised, real swearing is not', () => {
  for (const s of ["I'm sorry, but I can't translate that.", 'I cannot assist with this request.', 'As an AI, I must decline.', '', '申し訳ありませんが、翻訳できません', '无法翻译此内容']) assert.ok(looksRefused(s), s);
  for (const s of ["I can't believe you did that!", "I'm sorry, okay?!", "I won't forgive you.", 'Sorry, but you lost.']) assert.ok(!looksRefused(s), s);
  for (const s of ['You f**king idiot', 'Oh sh*t', 'What the f---', 'You [censored]!', 'F***!']) assert.ok(looksBleeped(s), s);
  for (const s of ['You fucking idiot!', 'Wait--what?', 'No... no!', 'A-are you serious?', 'Ha ha ha!!', 'well-known']) assert.ok(!looksBleeped(s), s);
});

test('prompt style is chosen from the model name', () => {
  assert.equal(styleFor('hf.co/mradermacher/translategemma-12b-it-GGUF:Q4_K_M'), 'translategemma');
  assert.equal(styleFor('hf.co/mradermacher/Huihui-Hunyuan-MT-7B-abliterated-GGUF:Q4_K_M'), 'hunyuan');
  assert.equal(styleFor('hf.co/pfnet/plamo-3-translate-2b-GGUF:Q4_K_M'), 'plamo');
  assert.equal(styleFor('gemma4:e2b-it-qat'), 'page');
  assert.match(systemPrompt('ko', 'es'), /Korean[\s\S]*Spanish[\s\S]*Never censor/);
});

// --- translators against a fake local server ----------------------------------
function withFetch(handler, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), body });
    const res = await handler(String(url), body);
    return { ok: (res.status || 200) < 400, status: res.status || 200, json: async () => res.json, text: async () => JSON.stringify(res.json) };
  };
  return fn(calls).finally(() => (globalThis.fetch = real));
}

test('LLM page translation: JSON answer, one line per input, never leaves loopback', async () => {
  await assert.rejects(llmTranslate(['x'], { url: 'https://example.com', model: 'm' }), /non-local/);
  await withFetch(
    async () => ({ json: { message: { content: '{"translations": ["Shut up!", "I\'ll kill you!"]}' } } }),
    async (calls) => {
      const out = await llmTranslate(['黙れ！', '殺すぞ！'], { api: 'ollama', url: 'http://127.0.0.1:11434', model: 'gemma4:e2b', source: 'ja', target: 'en', context: ['Earlier line'] });
      assert.deepEqual(out, ['Shut up!', "I'll kill you!"]);
      assert.equal(calls.length, 1);
      assert.ok(calls[0].url.startsWith('http://127.0.0.1:11434/api/chat'));
      assert.match(calls[0].body.messages[1].content, /Earlier line[\s\S]*1\. 黙れ！\n2\. 殺すぞ！/);
      assert.equal(calls[0].body.format.properties.translations.minItems, 2);
    },
  );
});

test('a refused or bleeped line is retried on its own and then handed to the fallback', async () => {
  let n = 0;
  await withFetch(
    async () => {
      n++;
      if (n === 1) return { json: { message: { content: '{"translations": ["Fine.", "I\'m sorry, but I can\'t translate that.", "You f**king idiot"]}' } } };
      if (n === 2) return { json: { message: { content: 'Die, you bastard!' } } }; // retry of line 2 works
      return { json: { message: { content: 'You f***ing idiot' } } }; // retry of line 3 is bleeped again
    },
    async () => {
      const out = await llmTranslate(['a', 'b', 'c'], { api: 'ollama', url: 'http://localhost:11434', model: 'some-model' });
      assert.deepEqual(out, ['Fine.', 'Die, you bastard!', null]);
    },
  );
});

test('translateTexts: fallback fills what the LLM left out, and server failure falls back completely', async () => {
  forgetLocalLLM();
  const host = { builtin: async (texts, s, t) => texts.map((x) => `[mt ${s}>${t}] ${x}`) };
  const cfg = { source: 'ja', target: 'en', engine: 'llm', llm: { api: 'openai', url: 'http://127.0.0.1:1234', model: 'm' } };
  await withFetch(
    async (url) => (url.endsWith('/v1/chat/completions') ? { json: { choices: [{ message: { content: '{"translations": ["One", ""]}' } }] } } : { status: 404, json: {} }),
    async () => {
      const r = await translateTexts(['一', '二'], cfg, host);
      assert.equal(r.translations[0], 'One');
      assert.ok(r.translations[1], 'second line must not be empty');
      assert.match(r.engine, /^llm:/);
    },
  );
  await withFetch(
    async () => ({ status: 500, json: { error: 'boom' } }),
    async () => {
      const r = await translateTexts(['一', '二'], cfg, host);
      assert.deepEqual(r.translations, ['[mt ja>en] 一', '[mt ja>en] 二']);
      assert.equal(r.engine, 'builtin');
      assert.match(r.note, /unavailable/);
    },
  );
  const same = await translateTexts(['x'], { source: 'en', target: 'en' }, host);
  assert.deepEqual(same.translations, ['x']);
});

test('LibreTranslate request shape', async () => {
  await withFetch(
    async () => ({ json: { translatedText: ['Hola', 'Adiós'] } }),
    async (calls) => {
      assert.deepEqual(await libreTranslate(['Hi', 'Bye'], { url: 'http://127.0.0.1:5000', source: 'en', target: 'es' }), ['Hola', 'Adiós']);
      assert.deepEqual(calls[0].body, { q: ['Hi', 'Bye'], source: 'en', target: 'es', format: 'text' });
    },
  );
  await assert.rejects(libreTranslate(['x'], { url: 'https://libretranslate.com', source: 'en', target: 'es' }), /non-local/);
});

test('built-in translation pivots through English and reports unsupported pairs', async () => {
  const seen = [];
  const getTranslator = async (pair) => async (s) => {
    seen.push(pair);
    return [{ translation_text: `${pair}(${s})` }];
  };
  assert.deepEqual(await builtinTranslate(['バカ'], 'ja', 'es', getTranslator, ['ja-en', 'en-es']), ['en-es(Ja-en(バカ))']);
  assert.deepEqual(seen, ['ja-en', 'en-es']);
  await assert.rejects(builtinTranslate(['x'], 'ja', 'ko', getTranslator, ['ja-en']), /No built-in translation model/);
});

test('model auto-pick follows the benchmark order', () => {
  const all = ['nomic-embed-text', 'llama3', 'hf.co/mradermacher/translategemma-12b-it-GGUF:Q4_K_M', 'gemma4:e2b-it-qat', 'hf.co/mradermacher/Huihui-Hunyuan-MT-7B-abliterated-GGUF:Q4_K_M', 'hf.co/mradermacher/Huihui-gemma-4-E2B-it-abliterated-GGUF:Q4_K_M', 'hf.co/pfnet/plamo-3-translate-2b-GGUF:Q4_K_M'];
  const order = [];
  for (let left = [...all]; left.length; ) {
    const m = pickModel(left);
    if (!m) break;
    order.push(m);
    left = left.filter((x) => x !== m);
  }
  assert.deepEqual(order.map((m) => m.split('/').pop().split(':')[0].replace('-GGUF', '')), ['plamo-3-translate-2b', 'Huihui-gemma-4-E2B-it-abliterated', 'gemma4', 'Huihui-Hunyuan-MT-7B-abliterated', 'llama3', 'translategemma-12b-it']);
  // Korean, Chinese, Spanish: the abliterated Gemma goes first
  assert.match(pickModel(all, { source: 'ko', target: 'en' }), /gemma-4-E2B-it-abliterated/);
  assert.match(pickModel(all, { source: 'en', target: 'ja' }), /plamo/);
  assert.equal(pickModel(['nomic-embed-text']), '', 'embedding models are never picked');
  assert.equal(pickModel([]), '');
});

test('line joining per language', () => {
  assert.equal(joinLines(['今日は', 'いい天気'], 'ja'), '今日はいい天気');
  assert.equal(joinLines(['오늘 날씨', '진짜 좋다.'], 'ko'), '오늘 날씨 진짜 좋다.');
  assert.equal(joinLines(['realmen-', 'te bueno'], 'es'), 'realmente bueno');
  assert.equal(joinLines(['WAIT--', 'WHAT?'], 'en'), 'WAIT-- WHAT?');
});

// A block of ink drawn into a blank page, with a matching mask.
function inkPage(w, h, rects) {
  const data = new Uint8ClampedArray(w * h * 4).fill(255);
  const m = new Uint8Array(w * h);
  for (const [x, y, rw, rh] of rects) {
    for (let yy = y; yy < y + rh; yy++) {
      for (let xx = x; xx < x + rw; xx++) {
        const i = (yy * w + xx) * 4;
        data[i] = data[i + 1] = data[i + 2] = 0;
        m[yy * w + xx] = 1;
      }
    }
  }
  return { page: { data, width: w, height: h }, mask: { data: m, raw: m, width: w, height: h, scale: 1 } };
}

test('blocks are split into lines, horizontal and vertical', () => {
  // three horizontal lines of "characters"
  const rows = [];
  for (let l = 0; l < 3; l++) for (let c = 0; c < 6; c++) rows.push([10 + c * 24, 10 + l * 34, 20, 20]);
  let { page, mask } = inkPage(170, 120, rows);
  let r = splitLines(page, mask, { x: 5, y: 5, w: 160, h: 110 }, { allowVertical: true });
  assert.equal(r.vertical, false);
  assert.equal(r.lines.length, 3);
  assert.ok(r.lines[0].y < r.lines[1].y && r.lines[1].y < r.lines[2].y);

  // two vertical columns, read right to left
  const cols = [];
  for (let c = 0; c < 2; c++) for (let k = 0; k < 6; k++) cols.push([10 + c * 36, 10 + k * 24, 20, 20]);
  ({ page, mask } = inkPage(90, 170, cols));
  r = splitLines(page, mask, { x: 5, y: 5, w: 80, h: 160 }, { allowVertical: true });
  assert.equal(r.vertical, true);
  assert.equal(r.lines.length, 2);
  assert.ok(r.lines[0].x > r.lines[1].x, 'right column first');
  // the same ink for a language without vertical text stays horizontal
  assert.equal(splitLines(page, mask, { x: 5, y: 5, w: 80, h: 160 }, { allowVertical: false }).vertical, false);

  // a single vertical column and a single horizontal line
  ({ page, mask } = inkPage(40, 170, cols.slice(0, 6)));
  assert.equal(splitLines(page, mask, { x: 5, y: 5, w: 30, h: 160 }, { allowVertical: true }).vertical, true);
  ({ page, mask } = inkPage(170, 40, rows.slice(0, 6)));
  assert.equal(splitLines(page, mask, { x: 5, y: 5, w: 160, h: 30 }, { allowVertical: true }).vertical, false);
});

test('rotation and glyph size helpers', () => {
  const img = { data: new Uint8ClampedArray([1, 0, 0, 255, 2, 0, 0, 255]), width: 2, height: 1 };
  const r = rotateCCW(img);
  assert.deepEqual([r.width, r.height, r.data[0], r.data[4]], [1, 2, 2, 1]);
  assert.ok(glyphSize({ w: 40, h: 300 }, 7, 'ja') >= 40);
  // the same box holding 40 narrow Latin letters implies bigger type than 40 square CJK characters
  assert.ok(glyphSize({ w: 200, h: 100 }, 40, 'en') > glyphSize({ w: 200, h: 100 }, 40, 'ja'));
});
