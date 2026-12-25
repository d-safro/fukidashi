// Bundles the extension into dist/. No network access; everything comes from
// src/, node_modules/ and models/ (see scripts/fetch-models.mjs).
import { build, context } from 'esbuild';
import { cp, mkdir, rm, link, copyFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');
const DIST = join(ROOT, 'dist');
const watch = process.argv.includes('--watch');

// What ships inside the extension. The in-browser translator covers
// "anything -> English" plus English -> Spanish (so Spanish works as a target
// through English); every other pair needs a local LLM or the desktop app.
// Override with --mt=ja-en,ko-en,... ; pairs whose files are missing are skipped.
const MARIAN = ['config.json', 'generation_config.json', 'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json', 'onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx'];
const mtArg = process.argv.find((a) => a.startsWith('--mt='));
const MT_PAIRS = mtArg ? mtArg.slice(5).split(',').filter(Boolean) : ['ja-en', 'ko-en', 'zh-en', 'es-en', 'en-es'];
const OCR_PACKS = ['ocr-multi', 'ocr-ko'];
const REQUIRED = ['detector/comic-text-detector.onnx', 'manga-ocr/encoder_model_quantized.onnx', 'manga-ocr/decoder_model_quantized.onnx', 'manga-ocr/vocab.txt'];

const exists = (p) => stat(p).then(() => true, () => false);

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
  const { FONTS, FONT_LICENSES = [] } = await import(pathToFileURL(join(SRC, 'core/fonts.js')).href);
  for (const f of FONTS) await place(join(ROOT, 'node_modules', f.npm), join(DIST, 'fonts', f.file));
  for (const l of FONT_LICENSES) await place(join(ROOT, 'node_modules', l.npm), join(DIST, 'fonts', l.file));
  const ortDist = join(ROOT, 'node_modules/onnxruntime-web/dist');
  for (const f of ['ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']) await place(join(ortDist, f), join(DIST, 'ort', f));
  for (const f of REQUIRED) {
    if (!(await exists(join(ROOT, 'models', f)))) throw new Error(`Missing model file models/${f}. Run: npm run fetch-models`);
    await place(join(ROOT, 'models', f), join(DIST, 'models', f));
  }
  const manifest = { mtPairs: [], ocr: [] };
  for (const pair of MT_PAIRS) {
    if (!(await exists(join(ROOT, 'models/mt', pair, 'onnx/encoder_model_quantized.onnx')))) continue;
    for (const f of MARIAN) await place(join(ROOT, 'models/mt', pair, f), join(DIST, 'models/mt', pair, f));
    manifest.mtPairs.push(pair);
  }
  for (const pack of OCR_PACKS) {
    if (!(await exists(join(ROOT, 'models', pack, 'model.onnx')))) continue;
    for (const f of ['model.onnx', 'dict.json']) await place(join(ROOT, 'models', pack, f), join(DIST, 'models', pack, f));
    manifest.ocr.push(pack);
  }
  await writeFile(join(DIST, 'models/manifest.json'), JSON.stringify(manifest));
  console.log(`bundled translation pairs: ${manifest.mtPairs.join(', ') || 'none'}; OCR packs: manga-ocr${manifest.ocr.length ? ', ' + manifest.ocr.join(', ') : ''}`);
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
  console.log('built dist/');
}
