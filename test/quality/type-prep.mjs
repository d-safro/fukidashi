// Typesetting test bench, step 1: run detection, OCR, translation and
// cleaning ONCE for a page and store what render.drawBlocks() receives
// (cleaned page + items), so lettering changes can be re-rendered in
// milliseconds with type-render.mjs.
//   node test/quality/type-prep.mjs <image> [--from ja] [--to en] [--name label] [--dir cacheDir]
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { createEngine, ROOT } from '../../app/engine.mjs';
import { translateTexts } from '../../src/core/translate.js';
import { prepareItems } from '../../src/core/pipeline.js';

const { values: v, positionals } = parseArgs({
  allowPositionals: true,
  options: { from: { type: 'string', default: 'ja' }, to: { type: 'string', default: 'en' }, name: { type: 'string' }, dir: { type: 'string', default: join(ROOT, 'test/out/type-cache') } },
});
const file = positionals[0];
if (!file) throw new Error('usage: node test/quality/type-prep.mjs <image> [--from ja] [--to en] [--name label]');
const label = v.name || `${basename(dirname(file))}-${basename(file, extname(file))}-${v.from}-${v.to}`;
const cachePath = join(ROOT, 'test/out/tr-cache.json');
let cache = {};
try {
  cache = JSON.parse(await readFile(cachePath, 'utf8'));
} catch {}

const engine = await createEngine();
const page = await engine.decode(file);
const { blocks } = await engine.analyze(page, v.from);
const key = (t) => `${v.from}>${v.to}|builtin||${t}`;
const texts = blocks.map((b) => b.text);
let translations = texts.map((t) => cache[key(t)]);
if (translations.some((t) => t === undefined)) {
  const r = await translateTexts(texts, { source: v.from, target: v.to, engine: 'builtin' }, engine.host);
  translations = r.translations;
  // re-read: other test runs may have written the cache meanwhile
  try {
    cache = JSON.parse(await readFile(cachePath, 'utf8'));
  } catch {}
  texts.forEach((t, i) => (cache[key(t)] = translations[i]));
  await writeFile(cachePath, JSON.stringify(cache, null, 1));
}
const original = await engine.encode({ data: page.data.slice(), width: page.width, height: page.height }, 'png');
const items = prepareItems(page, blocks.map((b, i) => ({ block: b, text: translations[i], srcText: b.text })), v.from);
const out = join(v.dir, label);
await mkdir(out, { recursive: true });
await writeFile(join(out, 'original.png'), original);
await writeFile(join(out, 'cleaned.png'), await engine.encode(page, 'png'));
const plain = (k, val) => (ArrayBuffer.isView(val) ? (val.length > 4096 ? undefined : Array.from(val)) : val);
await writeFile(join(out, 'items.json'), JSON.stringify({ label, file, from: v.from, to: v.to, width: page.width, height: page.height, items }, plain, 1));
console.log(`${label}: ${items.length} items -> ${out}`);
process.exit(0);
