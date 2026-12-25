// Best-of-N erase time: current cleaner vs. the committed one (test/out/baseline/cleaner.js,
// made with `git show HEAD:src/core/cleaner.js`), on the same detected blocks.
import { join } from 'node:path';
import { detectPage } from '../../src/core/detector.js';
import * as NEW from '../../src/core/cleaner.js';
import { ROOT, decode, clonePage, cachedSession } from './lib.mjs';
const OLD = await import('../out/baseline/cleaner.js').catch(() => null);
const { ort, session } = await cachedSession();
for (const f of process.argv.slice(2)) {
  const page = await decode(f);
  const blocks = await detectPage(ort, session, page, { kinds: process.env.KINDS || undefined });
  const best = (C) => {
    let e = Infinity, a = Infinity;
    for (let i = 0; i < 9; i++) {
      const work = clonePage(page);
      let t = performance.now();
      const er = blocks.map((b) => C.eraseBlock(work, b.mask, b));
      e = Math.min(e, performance.now() - t);
      t = performance.now();
      blocks.forEach((b, k) => C.findAreas(work, b, er[k], blocks.filter((o) => o !== b)));
      a = Math.min(a, performance.now() - t);
    }
    return `erase ${e.toFixed(1)} ms, areas ${a.toFixed(1)} ms`;
  };
  console.log(f.replace(ROOT + '/', ''), `${blocks.length} blocks`, '| new:', best(NEW), OLD ? '| old: ' + best(OLD) : '');
}
