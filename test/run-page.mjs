// Runs the whole pipeline natively on one image and writes the result plus a
// before/after comparison. The quickest way to look at a change.
//   node test/run-page.mjs <image> [--from ja] [--to en] [--engine builtin|auto|llm] [--model m] [--name label]
// Output: test/out/<label>.png, <label>.compare.jpg, <label>.json
// Translations are cached in test/out/tr-cache.json, so re-runs that only
// change detection, cleaning or typesetting are fast and deterministic.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { parseArgs } from 'node:util';
import sharp from 'sharp';
import { createEngine, ROOT } from '../app/engine.mjs';
import { translateTexts } from '../src/core/translate.js';

const { values: v, positionals } = parseArgs({
  allowPositionals: true,
  options: { from: { type: 'string', default: 'ja' }, to: { type: 'string', default: 'en' }, engine: { type: 'string', default: 'builtin' }, model: { type: 'string', default: '' }, name: { type: 'string' }, 'no-cache': { type: 'boolean', default: false } },
});
const file = positionals[0];
if (!file) throw new Error('usage: node test/run-page.mjs <image> [--from ja] [--to en]');
const OUT = join(ROOT, 'test/out');
await mkdir(OUT, { recursive: true });
const label = v.name || `${basename(dirname(file))}-${basename(file, extname(file))}-${v.from}-${v.to}`;
const cachePath = join(OUT, 'tr-cache.json');
let cache = {};
try {
  cache = JSON.parse(await readFile(cachePath, 'utf8'));
} catch {}

const engine = await createEngine();
const t0 = performance.now();
const page = await engine.decode(file);
const { blocks, timings } = await engine.analyze(page, v.from);
const key = (t) => `${v.from}>${v.to}|${v.engine}|${v.model}|${t}`;
const texts = blocks.map((b) => b.text);
let translations = texts.map((t) => (v['no-cache'] ? undefined : cache[key(t)]));
if (translations.some((t) => t === undefined)) {
  const r = await translateTexts(texts, { source: v.from, target: v.to, engine: v.engine, llm: { api: 'ollama', url: 'http://127.0.0.1:11434', model: v.model } }, engine.host);
  translations = r.translations;
  texts.forEach((t, i) => (cache[key(t)] = translations[i]));
  await writeFile(cachePath, JSON.stringify(cache, null, 1));
}
const original = { data: page.data.slice(), width: page.width, height: page.height };
const out = engine.render(page, blocks, translations, { source: v.from, target: v.to });
const png = await engine.encode(out, 'png');
await writeFile(join(OUT, `${label}.png`), png);
const before = await engine.encode(original, 'png');
await sharp({ create: { width: page.width * 2 + 16, height: page.height, channels: 3, background: '#ff00aa' } })
  .composite([
    { input: before, left: 0, top: 0 },
    { input: png, left: page.width + 16, top: 0 },
  ])
  .jpeg({ quality: 88 })
  .toFile(join(OUT, `${label}.compare.jpg`));
const report = {
  file,
  size: [page.width, page.height],
  ms: { detect: Math.round(timings.detect), ocr: Math.round(timings.ocr), total: Math.round(performance.now() - t0) },
  blocks: blocks.map((b, i) => ({ box: [b.x, b.y, b.w, b.h].map(Math.round), score: +b.score.toFixed(2), conf: +b.confidence.toFixed(2), text: b.text, translation: translations[i] })),
  items: out.items.map((it) => ({ text: it.text, flat: it.flat, bg: it.bg.map(Math.round), fg: it.fg.map(Math.round), glyph: Math.round(it.glyph), areas: it.areas.length })),
};
await writeFile(join(OUT, `${label}.json`), JSON.stringify(report, null, 1));
console.log(`${label}: ${blocks.length} blocks, detect ${report.ms.detect} ms, ocr ${report.ms.ocr} ms`);
for (const b of report.blocks) console.log(`  ${JSON.stringify(b.box)} ${b.conf}  ${b.text}  =>  ${b.translation}`);
console.log(`wrote test/out/${label}.png, .compare.jpg, .json`);
