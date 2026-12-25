// Typesetting test bench, step 2: letter the cached pages (see type-prep.mjs).
//   node test/quality/type-render.mjs [label ...] [--out dir] [--lower] [--to xx] [--boxes]
// Writes <out>/<label>.png and <label>.compare.jpg (original | lettered).
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import sharp from 'sharp';
import { createCanvas, GlobalFonts, loadImage } from '@napi-rs/canvas';
import { drawBlocks } from '../../src/core/render.js';
import { FONTS } from '../../src/core/fonts.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const { values: v, positionals } = parseArgs({
  allowPositionals: true,
  options: { dir: { type: 'string', default: join(ROOT, 'test/out/type-cache') }, out: { type: 'string', default: join(ROOT, 'test/out/type') }, lower: { type: 'boolean', default: false }, boxes: { type: 'boolean', default: false }, quiet: { type: 'boolean', default: false } },
});
// exactly what app/engine.mjs does
for (const f of FONTS) GlobalFonts.registerFromPath(join(ROOT, 'node_modules', f.npm), f.family);
await mkdir(v.out, { recursive: true });
const labels = positionals.length ? positionals : (await readdir(v.dir)).sort();
for (const label of labels) {
  const meta = JSON.parse(await readFile(join(v.dir, label, 'items.json'), 'utf8'));
  const img = await loadImage(join(v.dir, label, 'cleaned.png'));
  const canvas = createCanvas(meta.width, meta.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const t0 = performance.now();
  const cjk = ['ja', 'ko', 'zh'].includes(meta.to);
  const plans = drawBlocks(ctx, meta.width, meta.height, meta.items, { uppercase: !v.lower && !cjk, target: meta.to });
  const ms = performance.now() - t0;
  if (v.boxes) {
    ctx.lineWidth = 1;
    for (const it of meta.items) {
      ctx.strokeStyle = 'rgba(255,0,0,0.8)';
      ctx.strokeRect(it.areas[0].x, it.areas[0].y, it.areas[0].w, it.areas[0].h);
      ctx.strokeStyle = 'rgba(0,120,255,0.35)';
      for (const a of it.areas.slice(1)) ctx.strokeRect(a.x, a.y, a.w, a.h);
    }
  }
  const png = canvas.toBuffer('image/png');
  await writeFile(join(v.out, `${label}.png`), png);
  await sharp({ create: { width: meta.width * 2 + 16, height: meta.height, channels: 3, background: '#ff00aa' } })
    .composite([
      { input: join(v.dir, label, 'original.png'), left: 0, top: 0 },
      { input: png, left: meta.width + 16, top: 0 },
    ])
    .jpeg({ quality: 88 })
    .toFile(join(v.out, `${label}.compare.jpg`));
  console.log(`${label}: ${plans.length}/${meta.items.length} blocks in ${ms.toFixed(1)} ms`);
  if (!v.quiet) for (const p of plans) console.log(`  ${p.role.padEnd(8)} ${String(p.size).padStart(5)}px want ${p.want.toFixed(1)} goal ${p.goal} glyph ${(p.item.glyph || 0).toFixed(0)}${p.overflow ? ' OVERFLOW' : ''}${p.vertical ? ' vertical' : ''} | ${p.lines.map((l) => l.text).join(p.vertical ? "" : " / ")}`);
}
