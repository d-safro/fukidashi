// Native engine: the same pipeline as the browser extension, run with
// onnxruntime-node (multi-threaded) and a Skia canvas. Used by the folder
// translator, the local web app and the extension's optional fast path.
import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ort from 'onnxruntime-node';
import sharp from 'sharp';
import { createCanvas, GlobalFonts, ImageData } from '@napi-rs/canvas';
import { pipeline, env } from '@huggingface/transformers';
import { detectPage } from '../src/core/detector.js';
import { parseVocab } from '../src/core/ocr.js';
import { ocrInput, ocrRun, keepText, prepareItems } from '../src/core/pipeline.js';
import { drawBlocks } from '../src/core/render.js';
import { FONTS } from '../src/core/fonts.js';
import { translateTexts } from '../src/core/translate.js';
import { LANGS } from '../src/core/langs.js';
import { modelsDir as defaultModelsDir } from './models.mjs';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const lazy = (fn) => {
  let p;
  return () => (p ||= fn().catch((e) => {
    p = null;
    throw e;
  }));
};

async function isFile(p) {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

export async function createEngine({ modelsDir, device = 'cpu', log = () => {} } = {}) {
  modelsDir ||= await defaultModelsDir();
  const M = (p) => join(modelsDir, p);
  if (!(await isFile(M('detector/comic-text-detector.onnx')))) throw Object.assign(new Error(`The AI models are not installed yet (looked in ${modelsDir}). Run "fukidashi fetch-models", or "npm run fetch-models" in a source checkout.`), { code: 'MODELS_MISSING' });
  const sessionOpts = { executionProviders: device === 'cuda' ? ['cuda', 'cpu'] : ['cpu'], graphOptimizationLevel: 'all', logSeverityLevel: 3 };
  const session = async (file) => {
    try {
      return await ort.InferenceSession.create(M(file), sessionOpts);
    } catch (e) {
      if (device !== 'cuda') throw e;
      log(`CUDA not usable for ${file} (${e.message.split('\n')[0]}); using CPU`);
      return ort.InferenceSession.create(M(file), { ...sessionOpts, executionProviders: ['cpu'] });
    }
  };

  const getDetector = lazy(() => session('detector/comic-text-detector.onnx'));
  const getMangaOcr = lazy(async () => {
    const [encoder, decoder, vocab] = await Promise.all([session('manga-ocr/encoder_model_quantized.onnx'), session('manga-ocr/decoder_model_quantized.onnx'), readFile(M('manga-ocr/vocab.txt'), 'utf8')]);
    return { ort, encoder, decoder, vocab: parseVocab(vocab) };
  });
  const lineOcr = new Map();
  const getLineOcr = (name) => {
    if (!lineOcr.has(name)) {
      lineOcr.set(
        name,
        (async () => {
          if (!(await isFile(M(`${name}/model.onnx`)))) throw new Error(`OCR model "${name}" is not installed. Run: fukidashi fetch-models`);
          return { ort, session: await session(`${name}/model.onnx`), dict: JSON.parse(await readFile(M(`${name}/dict.json`), 'utf8')) };
        })(),
      );
    }
    return lineOcr.get(name);
  };

  // built-in translation models that are actually on disk
  let mtPairs = [];
  try {
    for (const d of await readdir(M('mt'))) if (await isFile(M(`mt/${d}/onnx/encoder_model_quantized.onnx`))) mtPairs.push(d);
  } catch {}
  env.allowRemoteModels = false; // never fall back to huggingface.co
  env.allowLocalModels = true;
  env.localModelPath = M('mt') + '/';
  const translators = new Map();
  const getTranslator = (pair) => {
    if (!translators.has(pair)) translators.set(pair, pipeline('translation', pair, { dtype: 'q8' }));
    return translators.get(pair);
  };
  const host = { getTranslator, mtPairs };

  for (const f of FONTS) {
    const file = join(ROOT, 'node_modules', f.npm);
    if (await isFile(file)) GlobalFonts.registerFromPath(file, f.family);
  }

  async function decode(input) {
    const { data, info } = await sharp(input, { failOn: 'none' }).rotate().ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return { data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.length), width: info.width, height: info.height };
  }

  async function encode(page, format, quality = 92) {
    const img = sharp(Buffer.from(page.data.buffer, page.data.byteOffset, page.data.length), { raw: { width: page.width, height: page.height, channels: 4 } });
    if (format === 'png') return img.png().toBuffer();
    if (format === 'webp') return img.webp({ quality }).toBuffer();
    return img.flatten({ background: '#ffffff' }).jpeg({ quality, chromaSubsampling: '4:4:4' }).toBuffer();
  }

  /** Detect and read the text on a decoded page. */
  async function analyze(page, source) {
    const t0 = performance.now();
    const found = await detectPage(ort, await getDetector(), page, { rtl: source === 'ja' || source === 'zh' });
    const t1 = performance.now();
    const blocks = [];
    for (const b of found) {
      const r = await ocrRun({ getMangaOcr, getLineOcr }, ocrInput(page, b, source), source);
      if (!keepText(r.text, r.confidence, source)) continue;
      b.text = r.text;
      b.confidence = r.confidence;
      blocks.push(b);
    }
    return { blocks, timings: { detect: t1 - t0, ocr: performance.now() - t1 } };
  }

  /** Erase the originals and typeset the translations onto the page (in place). */
  function render(page, blocks, translations, { source, target, uppercase = true } = {}) {
    const items = prepareItems(page, blocks.map((b, i) => ({ block: b, text: translations[i], srcText: b.text })), source);
    const canvas = createCanvas(page.width, page.height);
    const ctx = canvas.getContext('2d');
    ctx.putImageData(new ImageData(page.data, page.width, page.height), 0, 0);
    drawBlocks(ctx, page.width, page.height, items, { uppercase: uppercase && !LANGS[target]?.cjk, target });
    const out = ctx.getImageData(0, 0, page.width, page.height);
    return { data: out.data, width: page.width, height: page.height, items };
  }

  /**
   * Translate one image.
   * @param input    Buffer or file path
   * @param settings { source, target, engine, llm, libre, uppercase, format, context }
   */
  async function translateImage(input, settings = {}) {
    const s = { source: 'ja', target: 'en', engine: 'auto', uppercase: true, format: 'png', ...settings };
    const t0 = performance.now();
    const page = await decode(input);
    const { blocks, timings } = await analyze(page, s.source);
    if (!blocks.length) return { unchanged: true, blocks: [], width: page.width, height: page.height, timings };
    const t1 = performance.now();
    const tr = await translateTexts(blocks.map((b) => b.text), s, host);
    const t2 = performance.now();
    const out = render(page, blocks, tr.translations, s);
    const image = await encode(out, s.format, s.quality);
    const items = s.debug ? out.items.map(({ text, areas, bg, fg, flat, glyph }) => ({ text, areas, bg, fg, flat, glyph })) : undefined;
    return {
      image,
      width: page.width,
      height: page.height,
      engine: tr.engine,
      note: tr.note,
      items,
      blocks: blocks.map((b, i) => ({ box: [b.x, b.y, b.w, b.h].map(Math.round), text: b.text, confidence: +b.confidence.toFixed(3), translation: tr.translations[i] })),
      timings: { ...timings, translate: t2 - t1, render: performance.now() - t2, total: performance.now() - t0 },
    };
  }

  return { ort, modelsDir, mtPairs, host, decode, encode, analyze, render, translateImage, warmup: (source = 'ja') => Promise.all([getDetector(), LANGS[source]?.ocr === 'manga-ocr' ? getMangaOcr() : getLineOcr(LANGS[source].ocr)]) };
}
