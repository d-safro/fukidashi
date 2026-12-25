// Inference worker. Runs inside the extension's background page and holds
// the models. Everything is loaded from the extension package itself
// (moz-extension://…/models, /ort) – this worker never talks to a server.
// The background page runs several of these side by side (Firefox gives
// extensions no WASM threads); each one only loads what it is asked to do.
import * as ort from 'onnxruntime-web/webgpu'; // aliased to the CPU (wasm) build in scripts/build.mjs
import { env, pipeline } from '@huggingface/transformers';
import { detectPage } from '../core/detector.js';
import { parseVocab } from '../core/ocr.js';
import { ocrInput, ocrRun, prepareItems } from '../core/pipeline.js';
import { builtinTranslate } from '../core/translate-mt.js';
import { drawBlocks } from '../core/render.js';
import { FONTS } from '../core/fonts.js';
import { LANGS } from '../core/langs.js';

const BASE = new URL('./', self.location.href).href;

// --- runtime configuration: local files only -------------------------------
ort.env.wasm.wasmPaths = {
  mjs: BASE + 'ort/ort-wasm-simd-threaded.mjs',
  wasm: BASE + 'ort/ort-wasm-simd-threaded.wasm',
};
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
env.allowRemoteModels = false; // never fall back to huggingface.co
env.allowLocalModels = true;
env.localModelPath = BASE + 'models/mt/';
env.useBrowserCache = false;
env.useWasmCache = false;

const SESSION_OPTS = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };

const lazy = (fn) => {
  let p;
  return () => (p ||= fn().catch((e) => {
    p = null;
    throw e;
  }));
};
const keyed = (fn) => {
  const m = new Map();
  return (k) => {
    if (!m.has(k)) {
      m.set(
        k,
        fn(k).catch((e) => {
          m.delete(k);
          throw e;
        }),
      );
    }
    return m.get(k);
  };
};

// What the build put into this package (translation pairs, OCR engines).
const getManifest = lazy(() => fetch(BASE + 'models/manifest.json').then((r) => r.json()));
const getDetector = lazy(() => ort.InferenceSession.create(BASE + 'models/detector/comic-text-detector.onnx', SESSION_OPTS));
const getMangaOcr = lazy(async () => {
  const [encoder, decoder, vocabText] = await Promise.all([
    ort.InferenceSession.create(BASE + 'models/manga-ocr/encoder_model_quantized.onnx', SESSION_OPTS),
    ort.InferenceSession.create(BASE + 'models/manga-ocr/decoder_model_quantized.onnx', SESSION_OPTS),
    fetch(BASE + 'models/manga-ocr/vocab.txt').then((r) => r.text()),
  ]);
  return { ort, encoder, decoder, vocab: parseVocab(vocabText) };
});
const getLineOcr = keyed(async (name) => {
  const manifest = await getManifest();
  if (!manifest.ocr.includes(name)) throw new Error(`OCR model "${name}" is not in this build. Run "npm run fetch-models" and rebuild.`);
  const [session, dict] = await Promise.all([ort.InferenceSession.create(`${BASE}models/${name}/model.onnx`, SESSION_OPTS), fetch(`${BASE}models/${name}/dict.json`).then((r) => r.json())]);
  return { ort, session, dict };
});
const getTranslator = keyed((pair) => pipeline('translation', pair, { dtype: 'q8', device: 'wasm' }));
const models = { getMangaOcr, getLineOcr };

const fontsReady = (async () => {
  if (typeof FontFace === 'undefined' || !self.fonts) return false;
  for (const f of FONTS) {
    try {
      self.fonts.add(await new FontFace(f.family, `url(${BASE}fonts/${f.file})`, { weight: f.weight, style: f.style }).load());
    } catch (e) {
      console.warn('[fukidashi] font failed to load', f.file, e);
    }
  }
  return true;
})();

// --- helpers ------------------------------------------------------------------
const pages = new Map(); // id -> { page, blocks }

async function decode(bytes, mime) {
  const bmp = await createImageBitmap(new Blob([bytes], { type: mime || 'image/png' }));
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  const id = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return { data: id.data, width: id.width, height: id.height };
}

// --- RPC methods ------------------------------------------------------------
const api = {
  async info() {
    return { manifest: await getManifest(), webgpu: !!navigator.gpu, ort: ort.env.versions };
  },

  async warmup({ what = [], source = 'ja', target = 'en' }) {
    const ocr = LANGS[source]?.ocr;
    await Promise.all([
      what.includes('detect') && getDetector(),
      what.includes('detect') && fontsReady,
      what.includes('ocr') && (ocr === 'manga-ocr' ? getMangaOcr() : getLineOcr(ocr)),
      what.includes('mt') && builtinTranslate([], source, target, getTranslator, (await getManifest()).mtPairs).catch(() => null),
    ]);
    return true;
  },

  // Decode the image and find the text blocks. The page stays in this worker
  // for render(); what OCR needs goes back to be read in parallel.
  async detect({ id, bytes, mime, source = 'ja' }) {
    const t0 = performance.now();
    const page = await decode(bytes, mime);
    const tDecode = performance.now();
    const blocks = await detectPage(ort, await getDetector(), page, { rtl: source === 'ja' || source === 'zh' });
    pages.set(id, { page, blocks });
    for (const k of pages.keys()) {
      if (pages.size <= 6) break;
      pages.delete(k); // undelivered leftovers
    }
    const transfer = [];
    const out = blocks.map((b) => {
      const input = ocrInput(page, b, source);
      for (const img of input.images) transfer.push(img.data.buffer);
      return { box: [b.x, b.y, b.w, b.h].map(Math.round), score: +b.score.toFixed(3), kind: b.kind, ocr: input };
    });
    return { width: page.width, height: page.height, blocks: out, timings: { decode: tDecode - t0, detect: performance.now() - tDecode }, transfer };
  },

  async ocr({ input, source = 'ja' }) {
    const { text, confidence } = await ocrRun(models, input, source);
    return { text, confidence: +confidence.toFixed(3) };
  },

  // Built-in translation (goes through English when there is no direct model).
  async mt({ texts, source, target }) {
    return builtinTranslate(texts, source, target, getTranslator, (await getManifest()).mtPairs);
  },

  // Erase the original lettering and typeset the translations.
  // items: [{ index, text, srcText }] (index into the blocks from detect()).
  async render({ id, items, source = 'ja', target = 'en', uppercase = true, format = 'image/webp', quality = 0.92 }) {
    const entry = pages.get(id);
    if (!entry) throw new Error('page expired');
    pages.delete(id);
    await fontsReady;
    const { page, blocks } = entry;
    const draw = prepareItems(page, items.map((it) => ({ block: blocks[it.index], text: it.text, srcText: it.srcText })), source);
    const canvas = new OffscreenCanvas(page.width, page.height);
    const ctx = canvas.getContext('2d');
    ctx.putImageData(new ImageData(page.data, page.width, page.height), 0, 0);
    drawBlocks(ctx, page.width, page.height, draw, { uppercase: uppercase && !LANGS[target]?.cjk, target });
    const blob = await canvas.convertToBlob({ type: format, quality });
    const bytes = await blob.arrayBuffer();
    return { bytes, mime: blob.type, transfer: [bytes] };
  },

  discard({ id }) {
    pages.delete(id);
    return true;
  },
};

self.onmessage = async (ev) => {
  const { rid, method, params } = ev.data;
  try {
    const result = await api[method](params || {});
    const transfer = (result && result.transfer) || [];
    if (result && result.transfer) delete result.transfer;
    self.postMessage({ rid, ok: true, result }, transfer);
  } catch (e) {
    console.error('[fukidashi worker]', method, e);
    self.postMessage({ rid, ok: false, error: String(e?.message || e) });
  }
};
self.postMessage({ ready: true });
