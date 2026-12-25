// Detection / cleaning inspector (no OCR, no translation, no typesetting).
//   node test/quality/inspect.mjs [images...] [--set pepper|fixture|all] [--lang ja,ko,...] [--out dir] [--tag name]
// For every page it writes into <out> (default test/out/quality):
//   <label>.det.jpg    page with the text mask tinted and every block boxed
//                      (colour = block.kind, label = order / kind / score)
//   <label>.erase.jpg  original | every block erased | bubble geometry
//   <label>.json       blocks + erase results + JS timings
// and prints one summary line per page. Detector outputs are cached (lib.mjs).
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { parseArgs } from 'node:util';
import sharp from 'sharp';
import { createCanvas, ImageData } from '@napi-rs/canvas';
import { detectPage } from '../../src/core/detector.js';
import { eraseBlock, findAreas } from '../../src/core/cleaner.js';
import { ROOT, decode, clonePage, cachedSession, SAMPLE_SETS, LANGS5 } from './lib.mjs';

const { values: v, positionals } = parseArgs({
  allowPositionals: true,
  options: { set: { type: 'string', default: '' }, lang: { type: 'string', default: LANGS5.join(',') }, out: { type: 'string', default: join(ROOT, 'test/out/quality') }, tag: { type: 'string', default: '' }, only: { type: 'string', default: '' }, kinds: { type: 'string', default: 'all' }, quiet: { type: 'boolean', default: false } },
});
let files = [...positionals];
const langs = v.lang.split(',');
if (v.set) for (const s of v.set === 'all' ? Object.keys(SAMPLE_SETS) : v.set.split(',')) for (const l of langs) files.push(...SAMPLE_SETS[s](l));
if (v.only) files = files.filter((f) => f.includes(v.only));
if (!files.length) throw new Error('usage: node test/quality/inspect.mjs <images...> | --set pepper|fixture|all [--lang ja,ko]');
await mkdir(v.out, { recursive: true });

const KIND_COLOR = { bubble: '#00c040', caption: '#0080ff', free: '#ff8000', sfx: '#ff00c0', sign: '#a000ff', noise: '#808080', undefined: '#ff0000' };
const { ort, session } = await cachedSession();
const langOf = (f) => (/\/(ja|ko|zh|es|en)\//.exec(f) || /page-(ja|ko|zh|es|en)\./.exec(f) || [, 'ja'])[1];
const summary = [];

for (const file of files) {
  const lang = langOf(file);
  const label = `${basename(dirname(file))}-${basename(file, extname(file))}${v.tag ? '.' + v.tag : ''}`;
  const page = await decode(file);
  const W = page.width;
  const H = page.height;
  const t0 = performance.now();
  const h0 = session.hits + session.misses;
  const n0 = session.ms;
  const blocks = await detectPage(ort, session, page, { rtl: lang === 'ja' || lang === 'zh', kinds: v.kinds === 'all' ? 'all' : v.kinds ? v.kinds.split(',') : undefined });
  const tDet = performance.now() - t0 - (session.ms - n0);

  // --- detection overlay
  const cv = createCanvas(W, H);
  const ctx = cv.getContext('2d');
  const tint = clonePage(page);
  const seen = new Set();
  for (const b of blocks) {
    const m = b.mask;
    if (!m || seen.has(m)) continue;
    seen.add(m);
    const ox = m.ox || 0;
    const oy = m.oy || 0;
    for (let my = 0; my < m.height; my++) {
      for (let mx = 0; mx < m.width; mx++) {
        const d = m.data[my * m.width + mx];
        const r = m.raw ? m.raw[my * m.width + mx] : 0;
        if (!d && !r) continue;
        const x0 = Math.floor(mx / m.scale) + ox;
        const y0 = Math.floor(my / m.scale) + oy;
        const x1 = Math.min(W, Math.ceil((mx + 1) / m.scale) + ox);
        const y1 = Math.min(H, Math.ceil((my + 1) / m.scale) + oy);
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const i = (y * W + x) * 4;
            if (r) {
              tint.data[i] = tint.data[i] * 0.35 + 255 * 0.65;
              tint.data[i + 1] *= 0.35;
              tint.data[i + 2] *= 0.35;
            } else {
              tint.data[i] *= 0.6;
              tint.data[i + 1] *= 0.6;
              tint.data[i + 2] = tint.data[i + 2] * 0.6 + 255 * 0.4;
            }
          }
        }
      }
    }
  }
  ctx.putImageData(new ImageData(tint.data, W, H), 0, 0);
  ctx.font = 'bold 20px sans-serif';
  ctx.textBaseline = 'top';
  blocks.forEach((b, k) => {
    const col = KIND_COLOR[b.kind] || '#ff0000';
    ctx.strokeStyle = col;
    ctx.lineWidth = 3;
    ctx.setLineDash(b.translate === false ? [8, 6] : []);
    ctx.strokeRect(b.x, b.y, b.w, b.h);
    ctx.setLineDash([]);
    for (const l of b.lines || []) {
      ctx.lineWidth = 1;
      ctx.strokeStyle = '#00ffff';
      ctx.strokeRect(l.x, l.y, l.w, l.h);
    }
    const txt = `${k + 1} ${b.kind || '?'} ${b.score.toFixed(2)}${b.vertical ? ' V' : ''}`;
    const tw = ctx.measureText(txt).width + 6;
    const ty = b.y >= 24 ? b.y - 24 : b.y + b.h;
    ctx.fillStyle = col;
    ctx.fillRect(b.x, ty, tw, 24);
    ctx.fillStyle = '#fff';
    ctx.fillText(txt, b.x + 3, ty + 2);
  });
  (blocks.panels || []).forEach((p, k) => {
    ctx.strokeStyle = '#ffe000';
    ctx.lineWidth = 2;
    ctx.setLineDash([12, 8]);
    ctx.strokeRect(p.x + 2, p.y + 2, p.w - 4, p.h - 4);
    ctx.setLineDash([]);
    ctx.fillStyle = '#ffe000';
    ctx.fillRect(p.x + p.w - 34, p.y + 4, 30, 24);
    ctx.fillStyle = '#000';
    ctx.fillText('P' + (k + 1), p.x + p.w - 32, p.y + 6);
  });
  await sharp(cv.toBuffer('image/png')).jpeg({ quality: 88 }).toFile(join(v.out, `${label}.det.jpg`));

  // --- erase everything (as prepareItems does), then geometry
  const work = clonePage(page);
  const t1 = performance.now();
  const erased = blocks.map((b) => eraseBlock(work, b.mask, b));
  const tErase = performance.now() - t1;
  const t2 = performance.now();
  const areas = blocks.map((b, k) => findAreas(work, b, erased[k], blocks.filter((o) => o !== b)));
  const tAreas = performance.now() - t2;

  const gv = createCanvas(W, H);
  const g = gv.getContext('2d');
  g.putImageData(new ImageData(work.data.slice(), W, H), 0, 0);
  blocks.forEach((b, k) => {
    const e = erased[k];
    g.lineWidth = 2;
    g.strokeStyle = e.flat ? '#00c040' : '#ff8000';
    g.strokeRect(b.x, b.y, b.w, b.h);
    if (e.bubble) {
      g.strokeStyle = '#0060ff';
      g.setLineDash([6, 4]);
      g.strokeRect(e.bubble.x, e.bubble.y, e.bubble.w, e.bubble.h);
      g.setLineDash([]);
    }
    if (e.rows) {
      g.fillStyle = 'rgba(0,96,255,0.25)';
      const r = e.rows;
      for (let i = 0; i < r.x0.length; i++) if (r.x1[i] > r.x0[i]) g.fillRect(r.x0[i], r.y + i * r.step, r.x1[i] - r.x0[i], r.step);
    }
    if (e.ellipse) {
      g.strokeStyle = '#ff00c0';
      g.beginPath();
      g.ellipse(e.ellipse.cx, e.ellipse.cy, e.ellipse.rx, e.ellipse.ry, 0, 0, Math.PI * 2);
      g.stroke();
    }
    if (e.inner) {
      g.strokeStyle = '#ff0000';
      g.strokeRect(e.inner.x, e.inner.y, e.inner.w, e.inner.h);
    }
    g.fillStyle = '#000';
    g.font = 'bold 15px sans-serif';
    const info = `${k + 1} ${e.flat ? 'flat' : e.fill || 'inpaint'} a${areas[k].length}${e.vertical ? ' V' : ''}${e.fontSize ? ' f' + Math.round(e.fontSize) : ''}${e.lineCount ? ' l' + e.lineCount : ''}`;
    g.fillText(info, b.x + 2, b.y + 2);
  });
  const gap = 12;
  await sharp({ create: { width: W * 3 + gap * 2, height: H, channels: 3, background: '#ff00aa' } })
    .composite([
      { input: await sharp(Buffer.from(page.data.buffer), { raw: { width: W, height: H, channels: 4 } }).png().toBuffer(), left: 0, top: 0 },
      { input: await sharp(Buffer.from(work.data.buffer), { raw: { width: W, height: H, channels: 4 } }).png().toBuffer(), left: W + gap, top: 0 },
      { input: gv.toBuffer('image/png'), left: 2 * (W + gap), top: 0 },
    ])
    .jpeg({ quality: 90 })
    .toFile(join(v.out, `${label}.erase.jpg`));
  await sharp(Buffer.from(work.data.buffer), { raw: { width: W, height: H, channels: 4 } }).png().toFile(join(v.out, `${label}.erased.png`));

  // --- contact sheet: every block, original above erased, enlarged
  {
    const cells = blocks.map((b) => {
      const m = Math.round(Math.max(24, Math.min(b.w, b.h) * 0.5));
      const x = Math.max(0, Math.round(b.x - m));
      const y = Math.max(0, Math.round(b.y - m));
      const w = Math.min(W - x, Math.round(b.w + 2 * m));
      const h = Math.min(H - y, Math.round(b.h + 2 * m));
      const z = Math.max(1, Math.min(3, Math.floor(360 / Math.max(w, h * 0.8)) || 1));
      return { x, y, w, h, z };
    });
    const colW = 760;
    let cx = 0, cy = 0, rowH = 0;
    const place = [];
    for (const c of cells) {
      const cw = c.w * c.z, ch = c.h * c.z * 2 + 6;
      if (cx + cw > colW * 2 && cx > 0) { cx = 0; cy += rowH + 10; rowH = 0; }
      place.push({ ...c, px: cx, py: cy });
      cx += cw + 10;
      rowH = Math.max(rowH, ch);
    }
    const sheetW = Math.max(200, ...place.map((c) => c.px + c.w * c.z));
    const sheetH = Math.max(50, cy + rowH);
    const sv = createCanvas(sheetW, sheetH);
    const s2 = sv.getContext('2d');
    s2.fillStyle = '#ff00aa';
    s2.fillRect(0, 0, sheetW, sheetH);
    s2.imageSmoothingEnabled = false;
    const oc = createCanvas(W, H);
    oc.getContext('2d').putImageData(new ImageData(page.data.slice(), W, H), 0, 0);
    const ec = createCanvas(W, H);
    ec.getContext('2d').putImageData(new ImageData(work.data.slice(), W, H), 0, 0);
    place.forEach((c, k) => {
      s2.drawImage(oc, c.x, c.y, c.w, c.h, c.px, c.py, c.w * c.z, c.h * c.z);
      s2.drawImage(ec, c.x, c.y, c.w, c.h, c.px, c.py + c.h * c.z + 6, c.w * c.z, c.h * c.z);
      s2.fillStyle = '#ff00aa';
      s2.font = 'bold 16px sans-serif';
      s2.fillText(String(k + 1), c.px + 3, c.py + 3);
    });
    await sharp(sv.toBuffer('image/png')).jpeg({ quality: 92 }).toFile(join(v.out, `${label}.crops.jpg`));
  }

  const strip = (o) => JSON.parse(JSON.stringify(o, (key, val) => (key === 'mask' || ArrayBuffer.isView(val) ? undefined : typeof val === 'number' ? +val.toFixed(2) : val)));
  const rep = {
    file,
    lang,
    size: [W, H],
    ms: { detect: +tDet.toFixed(1), cachedNet: session.hits + session.misses - h0, erase: +tErase.toFixed(1), areas: +tAreas.toFixed(1) },
    blocks: blocks.map((b, k) => ({ ...strip(b), erase: strip(erased[k]), areas: areas[k].length })),
  };
  await writeFile(join(v.out, `${label}.json`), JSON.stringify(rep, null, 1));
  const kinds = {};
  for (const b of blocks) kinds[b.kind || '?'] = (kinds[b.kind || '?'] || 0) + 1;
  summary.push({ label, n: blocks.length, kinds, ms: rep.ms });
  if (!v.quiet) {
    console.log(`${label}: ${blocks.length} blocks ${JSON.stringify(kinds)}  detect(js) ${rep.ms.detect} ms, erase ${rep.ms.erase} ms, areas ${rep.ms.areas} ms`);
    blocks.forEach((b, k) =>
      console.log(
        `   ${k + 1}. [${[b.x, b.y, b.w, b.h].map(Math.round)}] ${b.score.toFixed(2)} ${b.lang} ${(b.kind || '').padEnd(7)} p${b.panel ?? ''} ${b.yolo ? 'Y' : '-'} lines=${b.lineCount ?? '?'}${b.vertical ? 'V' : ''} ls=${(b.lineScore ?? 0).toFixed(2)} font=${Math.round(b.fontSize ?? 0)} ang=${(b.angle ?? 0).toFixed(0)} ink=${(b.inkRatio ?? 0).toFixed(2)} ctr=${b.contrast ?? ''} flatBg=${b.flatBg ? 1 : 0} | ${erased[k].flat ? 'flat' : erased[k].fill || 'inpaint'} bg=${erased[k].bg.map(Math.round)}`,
      ),
    );
  }
}
await writeFile(join(v.out, `summary${v.tag ? '.' + v.tag : ''}.json`), JSON.stringify(summary, null, 1));
console.log(`net cache: ${session.hits} hits, ${session.misses} misses -> ${v.out}`);
