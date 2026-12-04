// Inference worker. Runs inside the extension's background page and holds
// all models. Everything is loaded from the extension package itself
// (moz-extension://…/models, /ort) – this worker never talks to a server.
import * as ort from 'onnxruntime-web/webgpu'; // aliased to the CPU (wasm) build in scripts/build.mjs
import { env, pipeline } from '@huggingface/transformers';
import { detect, sortReadingOrder } from '../core/detector.js';
import { parseVocab, recognize } from '../core/ocr.js';
import { crop } from '../core/image.js';
import { eraseBlock, findAreas } from '../core/cleaner.js';
import { translateMT } from '../core/translate-mt.js';
import { drawBlocks, loadFonts } from './render.js';

const BASE = new URL('./', self.location.href).href;

// --- runtime configuration: local files only -------------------------------
const threads = self.crossOriginIsolated ? Math.min(8, Math.max(1, (navigator.hardwareConcurrency || 2) >> 1)) : 1;
ort.env.wasm.wasmPaths = {
  mjs: BASE + 'ort/ort-wasm-simd-threaded.mjs',
  wasm: BASE + 'ort/ort-wasm-simd-threaded.wasm',
};
ort.env.wasm.numThreads = threads;
ort.env.wasm.proxy = false;
env.allowRemoteModels = false; // never fall back to huggingface.co
env.allowLocalModels = true;
env.localModelPath = BASE + 'models/';
env.useBrowserCache = false;
env.useWasmCache = false;

const SESSION_OPTS = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
const MT_MODELS = { 'ja-en': 'fugumt-ja-en', 'en-ja': 'fugumt-en-ja' };

const lazy = (fn) => {
  let p;
  return () => (p ||= fn().catch((e) => {
    p = null;
    throw e;
  }));
};

const getDetector = lazy(() => ort.InferenceSession.create(BASE + 'models/detector/comic-text-detector.onnx', SESSION_OPTS));
const getOCR = lazy(async () => {
  const [encoder, decoder, vocabText] = await Promise.all([
    ort.InferenceSession.create(BASE + 'models/manga-ocr/encoder_model_quantized.onnx', SESSION_OPTS),
    ort.InferenceSession.create(BASE + 'models/manga-ocr/decoder_model_quantized.onnx', SESSION_OPTS),
    fetch(BASE + 'models/manga-ocr/vocab.txt').then((r) => r.text()),
  ]);
  return { ort, encoder, decoder, vocab: parseVocab(vocabText) };
});
const mtCache = new Map();
function getMT(direction) {
  const id = MT_MODELS[direction];
  if (!id) throw new Error(`unsupported direction ${direction}`);
  if (!mtCache.has(id)) {
    mtCache.set(
      id,
      pipeline('translation', id, { dtype: 'q8', device: 'wasm' }).catch((e) => {
        mtCache.delete(id);
        throw e;
      }),
    );
  }
  return mtCache.get(id);
}
const fontsReady = loadFonts(BASE);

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

// Long strips (webtoons) and double-page spreads are cut into overlapping
// tiles so text does not become too small for the 1024px detector.
function tiles(W, H) {
  const out = [];
  if (H > W * 2.2) {
    const th = Math.round(W * 1.5);
    const step = Math.round(th * 0.85);
    for (let y = 0; y < H; y += step) {
      const h = Math.min(th, H - y);
      out.push({ x: 0, y, w: W, h });
      if (y + h >= H) break;
    }
  } else if (W > H * 1.6) {
    const tw = Math.round(H * 0.85);
    const step = Math.round(tw * 0.85);
    for (let x = 0; x < W; x += step) {
      const w = Math.min(tw, W - x);
      out.push({ x, y: 0, w, h: H });
      if (x + w >= W) break;
    }
  } else out.push({ x: 0, y: 0, w: W, h: H });
  return out;
}

function cropTile(page, t) {
  if (t.x === 0 && t.y === 0 && t.w === page.width && t.h === page.height) return page;
  const out = new Uint8ClampedArray(t.w * t.h * 4);
  for (let r = 0; r < t.h; r++) {
    const s = ((t.y + r) * page.width + t.x) * 4;
    out.set(page.data.subarray(s, s + t.w * 4), r * t.w * 4);
  }
  return { data: out, width: t.w, height: t.h };
}

function overlapMin(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  return (Math.max(0, x2 - x1) * Math.max(0, y2 - y1)) / (Math.min(a.w * a.h, b.w * b.h) + 1e-9);
}

async function detectPage(page) {
  const session = await getDetector();
  const all = [];
  for (const t of tiles(page.width, page.height)) {
    const { blocks, mask } = await detect(ort, session, cropTile(page, t));
    mask.ox = t.x;
    mask.oy = t.y;
    for (const b of blocks) {
      // drop blocks cut by an inner tile edge; the neighbouring tile has them whole
      const cutTop = t.y > 0 && b.y < 3;
      const cutBottom = t.y + t.h < page.height && b.y + b.h > t.h - 3;
      const cutLeft = t.x > 0 && b.x < 3;
      const cutRight = t.x + t.w < page.width && b.x + b.w > t.w - 3;
      if (cutTop || cutBottom || cutLeft || cutRight) continue;
      b.x += t.x;
      b.y += t.y;
      b.mask = mask;
      all.push(b);
    }
  }
  all.sort((a, b) => b.score - a.score);
  const keep = [];
  for (const b of all) if (!keep.some((k) => overlapMin(k, b) > 0.5)) keep.push(b);
  return sortReadingOrder(keep);
}

// Rough size of the original characters, used to keep the translated
// lettering in proportion. A single column/line is as wide as one glyph.
function glyphSize(b, srcLen) {
  const est = Math.sqrt((b.w * b.h) / (Math.max(1, srcLen || 8) * 1.3));
  const short = Math.min(b.w, b.h);
  return short < est * 1.8 ? Math.max(est, short) : est;
}

// --- RPC methods ------------------------------------------------------------
// The background page runs several of these workers side by side (Firefox
// gives extensions no WASM threads), so each method only loads what it needs:
// a "detect" worker never loads the OCR or translation models, and so on.
const api = {
  async info() {
    return { threads, crossOriginIsolated: !!self.crossOriginIsolated, webgpu: !!navigator.gpu, ort: ort.env.versions };
  },

  async warmup({ what = [], direction = 'ja-en' }) {
    await Promise.all([what.includes('detect') && getDetector(), what.includes('detect') && fontsReady, what.includes('ocr') && getOCR(), what.includes('mt') && getMT(direction)]);
    return true;
  },

  // Decode the image and find the text blocks. The page stays in this worker
  // for render(); the block crops go back for (parallel) OCR.
  async detect({ id, bytes, mime }) {
    const t0 = performance.now();
    const page = await decode(bytes, mime);
    const tDecode = performance.now();
    const blocks = (await detectPage(page)).filter((b) => b.w >= 8 && b.h >= 8);
    pages.set(id, { page, blocks });
    for (const k of pages.keys()) {
      if (pages.size <= 6) break;
      pages.delete(k); // undelivered leftovers
    }
    const crops = blocks.map((b) => {
      const px = Math.max(2, b.w * 0.04);
      const py = Math.max(2, b.h * 0.04);
      return crop(page, b.x - px, b.y - py, b.w + 2 * px, b.h + 2 * py);
    });
    return {
      width: page.width,
      height: page.height,
      blocks: blocks.map((b, i) => ({ box: [b.x, b.y, b.w, b.h].map(Math.round), score: +b.score.toFixed(3), lang: b.lang, crop: crops[i] })),
      timings: { decode: tDecode - t0, detect: performance.now() - tDecode },
      transfer: crops.map((c) => c.data.buffer),
    };
  },

  async ocr({ crop: c }) {
    const m = await getOCR();
    const { text, confidence } = await recognize(m, c);
    return { text, confidence: +confidence.toFixed(3) };
  },

  async mt({ texts, direction = 'ja-en' }) {
    const translator = await getMT(direction);
    const lang = direction.split('-')[0];
    const out = [];
    for (const t of texts) out.push(await translateMT(translator, t, { lang }));
    return out;
  },

  // Erase the original lettering and typeset the translations.
  // items: [{ index, text, srcLen }] (index into the blocks from detect()).
  async render({ id, items, style = {}, format = 'image/webp', quality = 0.92 }) {
    const entry = pages.get(id);
    if (!entry) throw new Error('page expired');
    pages.delete(id);
    await fontsReady;
    const { page, blocks } = entry;
    const todo = items.filter((it) => blocks[it.index] && (it.text || '').trim());
    const erased = todo.map((it) => eraseBlock(page, blocks[it.index].mask, blocks[it.index]));
    const used = todo.map((it) => blocks[it.index]);
    const draw = todo.map((it, k) => {
      const b = used[k];
      const e = erased[k];
      return {
        text: it.text,
        areas: findAreas(page, b, e, used.filter((o) => o !== b)),
        bg: e.bg,
        fg: e.fg,
        flat: e.flat,
        glyph: glyphSize(b, it.srcLen),
      };
    });
    const canvas = new OffscreenCanvas(page.width, page.height);
    const ctx = canvas.getContext('2d');
    ctx.putImageData(new ImageData(page.data, page.width, page.height), 0, 0);
    drawBlocks(ctx, page.width, page.height, draw, style);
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
