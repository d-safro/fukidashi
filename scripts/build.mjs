// Bundles the extension into dist/. No network access; everything comes from
// src/, node_modules/ and models/ (see scripts/fetch-models.mjs).
import { build, context } from 'esbuild';
import { cp, mkdir, rm, link, copyFile, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');
const DIST = join(ROOT, 'dist');
const watch = process.argv.includes('--watch');

// Model files that ship in the extension (quantized set only).
const MODEL_FILES = [
  'detector/comic-text-detector.onnx',
  'manga-ocr/encoder_model_quantized.onnx',
  'manga-ocr/decoder_model_quantized.onnx',
  'manga-ocr/vocab.txt',
  ...['config.json', 'generation_config.json', 'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json', 'onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx'].map((f) => `fugumt-ja-en/${f}`),
];

async function place(from, to) {
  await mkdir(dirname(to), { recursive: true });
  await rm(to, { force: true });
  try {
    await link(from, to); // hard link: no extra disk space for the big files
  } catch {
    await copyFile(from, to);
  }
}

async function copyStatic() {
  for (const f of ['manifest.json', 'ui.css', 'content/content.css', 'background/background.html', 'popup/popup.html', 'options/options.html', 'icons/icon.svg']) {
    const to = f.startsWith('content/') || f.startsWith('background/') ? f.split('/')[1] : f;
    await mkdir(dirname(join(DIST, to)), { recursive: true });
    await cp(join(SRC, f), join(DIST, to));
  }
  const fonts = join(ROOT, 'node_modules/@fontsource/comic-neue/files');
  await place(join(fonts, 'comic-neue-latin-700-normal.woff2'), join(DIST, 'fonts/comic-neue-700.woff2'));
  await place(join(fonts, 'comic-neue-latin-700-italic.woff2'), join(DIST, 'fonts/comic-neue-700-italic.woff2'));
  await cp(join(ROOT, 'node_modules/@fontsource/comic-neue/LICENSE'), join(DIST, 'fonts/LICENSE-ComicNeue.txt')).catch(() => {});
  const ortDist = join(ROOT, 'node_modules/onnxruntime-web/dist');
  for (const f of ['ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']) await place(join(ortDist, f), join(DIST, 'ort', f));
  for (const f of MODEL_FILES) {
    const from = join(ROOT, 'models', f);
    try {
      await stat(from);
    } catch {
      throw new Error(`Missing model file models/${f}. Run: npm run fetch-models`);
    }
    await place(from, join(DIST, 'models', f));
  }
}

const common = { bundle: true, minify: false, sourcemap: false, target: ['firefox115'], logLevel: 'info', legalComments: 'none' };
const targets = [
  { ...common, entryPoints: [join(SRC, 'background/background.js')], outfile: join(DIST, 'background.js'), format: 'iife' },
  { ...common, entryPoints: [join(SRC, 'content/content.js')], outfile: join(DIST, 'content.js'), format: 'iife' },
  { ...common, entryPoints: [join(SRC, 'popup/popup.js')], outfile: join(DIST, 'popup/popup.js'), format: 'iife' },
  { ...common, entryPoints: [join(SRC, 'options/options.js')], outfile: join(DIST, 'options/options.js'), format: 'iife' },
  // The worker is an ES module: onnxruntime-web loads its wasm glue with import().
  { ...common, entryPoints: [join(SRC, 'worker/worker.js')], outfile: join(DIST, 'worker.js'), format: 'esm', platform: 'browser',
    // CPU-only runtime: transformers.js asks for the WebGPU build, which Firefox extensions cannot use and which is slower on plain WASM.
    alias: { 'onnxruntime-web/webgpu': 'onnxruntime-web/wasm' },
    external: ['node:*', 'fs', 'path', 'url', 'sharp', 'onnxruntime-node'] },
];

await rm(DIST, { recursive: true, force: true });
await mkdir(DIST, { recursive: true });
await copyStatic();
if (watch) {
  for (const t of targets) await (await context(t)).watch();
  console.log('watching…');
} else {
  await Promise.all(targets.map((t) => build(t)));
  const sizes = {};
  for (const d of await readdir(DIST)) sizes[d] = (await stat(join(DIST, d))).size;
  console.log('built dist/');
}
