// Per-stage JS time of the detector (best of N runs, which is the least
// sensitive to other load on the machine; network served from cache).
import { join } from 'node:path';
import { detectPage } from '../../src/core/detector.js';
import { ROOT, decode, cachedSession } from './lib.mjs';
const page = await decode(process.argv[2] || join(ROOT, 'test/samples/pepper/ja/E06P05.jpg'));
const { ort, session } = await cachedSession();
const runs = [];
for (let i = 0; i < 13; i++) { const profile = {}; await detectPage(ort, session, page, { profile, kinds: 'all' }); if (i) runs.push(profile); }
let tot = 0;
for (const k of Object.keys(runs[0])) { const v = Math.min(...runs.map((r) => r[k])); if (k !== 'network') tot += v; console.log(k.padEnd(12), v.toFixed(1)); }
console.log('total js'.padEnd(12), tot.toFixed(1));
