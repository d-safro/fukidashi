// Runs the platform-neutral core (detector -> OCR -> erase -> MT) in Node
// against the synthetic test page. Usage:
//   node test/pipeline.node.mjs [image] [--fp32]
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ort from 'onnxruntime-node';
import sharp from 'sharp';
import { pipeline, env } from '@huggingface/transformers';
import { detect } from '../src/core/detector.js';
import { parseVocab, recognizeBlock } from '../src/core/ocr.js';
import { eraseBlock, findAreas } from '../src/core/cleaner.js';
import { translateMT } from '../src/core/translate-mt.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const fp32 = args.includes('--fp32');
const file = args.find((a) => !a.startsWith('--')) || join(ROOT, 'test/fixtures/page-ja.png');
const M = (p) => join(ROOT, 'models', p);
const sfx = fp32 ? '' : '_quantized';

const t0 = performance.now();
const [det, encoder, decoder] = await Promise.all([
  ort.InferenceSession.create(M('detector/comic-text-detector.onnx')),
  ort.InferenceSession.create(M(`manga-ocr/encoder_model${sfx}.onnx`)),
  ort.InferenceSession.create(M(`manga-ocr/decoder_model${sfx}.onnx`)),
]);
const vocab = parseVocab(await readFile(M('manga-ocr/vocab.txt'), 'utf8'));
env.allowRemoteModels = false;
env.localModelPath = join(ROOT, 'models') + '/';
const translator = await pipeline('translation', 'fugumt-ja-en', { dtype: 'q8' });
console.log(`models loaded in ${(performance.now() - t0).toFixed(0)} ms (ocr ${fp32 ? 'fp32' : 'q8'})`);

const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const page = { data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.length), width: info.width, height: info.height };

let t = performance.now();
const { blocks, mask } = await detect(ort, det, page);
console.log(`detect: ${blocks.length} blocks in ${(performance.now() - t).toFixed(0)} ms`);

const m = { ort, encoder, decoder, vocab };
const results = [];
for (const b of blocks) {
  t = performance.now();
  const { text, confidence } = await recognizeBlock(m, page, b);
  const tOcr = performance.now() - t;
  t = performance.now();
  const en = await translateMT(translator, text);
  const tMt = performance.now() - t;
  results.push({ box: [b.x, b.y, b.w, b.h].map(Math.round), lang: b.lang, score: +b.score.toFixed(2), ja: text, conf: +confidence.toFixed(2), en, ms: [Math.round(tOcr), Math.round(tMt)] });
}
for (const r of results) console.log(JSON.stringify(r));

// erase text and dump a debug image
for (const b of blocks) b.erase = eraseBlock(page, mask, b);
for (const b of blocks) b.areas = findAreas(page, b, b.erase, blocks.filter((o) => o !== b));
const out = join(ROOT, 'test/out');
await mkdir(out, { recursive: true });
await sharp(Buffer.from(page.data.buffer), { raw: { width: page.width, height: page.height, channels: 4 } }).png().toFile(join(out, 'erased.png'));
await writeFile(join(out, 'blocks.json'), JSON.stringify(blocks.map((b, i) => ({ ...results[i], areas: b.areas.length, widest: b.areas.reduce((a, c) => (c.w > a.w ? c : a)), bg: b.erase.bg, fg: b.erase.fg, flat: b.erase.flat })), null, 1));
console.log('wrote test/out/erased.png, blocks.json');
