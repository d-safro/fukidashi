// Times the pure-JS parts of detection and cleaning (network time excluded).
//   node test/quality/profile.mjs [image] [--runs 5]
import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { detectPage, preprocess } from '../../src/core/detector.js';
import { eraseBlock, findAreas } from '../../src/core/cleaner.js';
import { ROOT, decode, clonePage, cachedSession } from './lib.mjs';

const { values: v, positionals } = parseArgs({ allowPositionals: true, options: { runs: { type: 'string', default: '5' } } });
const file = positionals[0] || join(ROOT, 'test/samples/pepper/ja/E06P05.jpg');
const page = await decode(file);
const { ort, session } = await cachedSession();
const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
const T = { preprocess: [], detect: [], erase: [], areas: [] };
for (let r = 0; r < +v.runs + 1; r++) {
  let t = performance.now();
  preprocess(page);
  const tp = performance.now() - t;
  const n0 = session.ms;
  t = performance.now();
  const blocks = await detectPage(ort, session, page, {});
  const td = performance.now() - t - (session.ms - n0);
  const work = clonePage(page);
  t = performance.now();
  const er = blocks.map((b) => eraseBlock(work, b.mask, b));
  const te = performance.now() - t;
  t = performance.now();
  blocks.forEach((b, k) => findAreas(work, b, er[k], blocks.filter((o) => o !== b)));
  const ta = performance.now() - t;
  if (r === 0) continue; // warm-up
  T.preprocess.push(tp);
  T.detect.push(td);
  T.erase.push(te);
  T.areas.push(ta);
}
console.log(file.replace(ROOT + '/', ''), `${page.width}x${page.height}`);
for (const k of Object.keys(T)) console.log(`  ${k.padEnd(11)} median ${med(T[k]).toFixed(1)} ms   min ${Math.min(...T[k]).toFixed(1)} ms`);
console.log('  (detect includes preprocess; all figures exclude the network)');
