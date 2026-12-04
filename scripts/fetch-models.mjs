// Downloads the model files that get bundled into the extension.
// This is the ONLY step that touches the network. At runtime the extension
// loads everything from its own package and never contacts a model host.
//
//   node scripts/fetch-models.mjs            # default set (quantized, ~500 MB)
//   node scripts/fetch-models.mjs --full     # also full-precision OCR weights
import { createWriteStream } from 'node:fs';
import { mkdir, stat, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'models');
const HF = 'https://huggingface.co';
const full = process.argv.includes('--full');

const marian = (repo, dir) =>
  [
    'config.json',
    'generation_config.json',
    'tokenizer.json',
    'tokenizer_config.json',
    'special_tokens_map.json',
    'onnx/encoder_model_quantized.onnx',
    'onnx/decoder_model_merged_quantized.onnx',
  ].map((f) => ({ repo, file: f, to: `${dir}/${f}` }));

const FILES = [
  // Text block + text mask detection (dmMaze comic-text-detector), Apache-2.0
  { repo: 'mayocream/comic-text-detector-onnx', file: 'comic-text-detector.onnx', to: 'detector/comic-text-detector.onnx' },

  // Japanese OCR (kha-white manga-ocr), Apache-2.0
  { repo: 'onnx-community/manga-ocr-base-ONNX', file: 'onnx/encoder_model_quantized.onnx', to: 'manga-ocr/encoder_model_quantized.onnx' },
  { repo: 'onnx-community/manga-ocr-base-ONNX', file: 'onnx/decoder_model_quantized.onnx', to: 'manga-ocr/decoder_model_quantized.onnx' },
  { repo: 'kha-white/manga-ocr-base', file: 'vocab.txt', to: 'manga-ocr/vocab.txt' },
  ...(full
    ? [
        { repo: 'onnx-community/manga-ocr-base-ONNX', file: 'onnx/encoder_model.onnx', to: 'manga-ocr/encoder_model.onnx' },
        { repo: 'onnx-community/manga-ocr-base-ONNX', file: 'onnx/decoder_model.onnx', to: 'manga-ocr/decoder_model.onnx' },
      ]
    : []),

  // Machine translation (FuguMT, Marian), CC-BY-SA 4.0
  ...marian('Kadonox/fugumt-ja-en-onnx', 'fugumt-ja-en'),
  ...marian('Kadonox/fugumt-en-ja-onnx', 'fugumt-en-ja'),
];

async function exists(p) {
  try {
    return (await stat(p)).size > 0;
  } catch {
    return false;
  }
}

async function download({ repo, file, to }) {
  const dest = join(OUT, to);
  if (await exists(dest)) {
    console.log(`  have   ${to}`);
    return;
  }
  await mkdir(dirname(dest), { recursive: true });
  const url = `${HF}/${repo}/resolve/main/${file}`;
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  const tmp = dest + '.part';
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
  const expected = Number(res.headers.get('content-length') || 0);
  const got = (await stat(tmp)).size;
  if (expected && got !== expected) {
    await rm(tmp, { force: true });
    throw new Error(`size mismatch for ${to}: got ${got}, expected ${expected}`);
  }
  await rename(tmp, dest);
  console.log(`  fetched ${to} (${(got / 1e6).toFixed(1)} MB)`);
}

console.log(`Fetching ${FILES.length} model files into ${OUT}`);
const queue = [...FILES];
const errors = [];
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      try {
        await download(job);
      } catch (e) {
        errors.push(e);
        console.error(`  FAILED ${job.to}: ${e.message}`);
      }
    }
  }),
);
if (errors.length) process.exit(1);
console.log('Done.');
