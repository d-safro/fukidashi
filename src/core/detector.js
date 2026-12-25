// Text detection with comic-text-detector (dmMaze), ONNX export.
//   input  images [1,3,1024,1024] float32 RGB 0..1, letterboxed top-left
//   output blk    [1,N,7]  YOLO rows: cx, cy, w, h, objectness, p(eng), p(ja)
//          seg    [1,1,1024,1024] text-pixel probability mask
//          det    [1,2,1024,1024] DBNet maps; channel 0 = shrunk text-line kernels
//
// How the three outputs are combined
// ----------------------------------
//  1. `det` gives one thin kernel per line of regular lettering (dialogue,
//     captions). Sound effects and art barely respond, so the kernels are the
//     best evidence of "text that is meant to be read".
//  2. YOLO boxes say which lines belong together. Lines are attached to the
//     box they sit in; a box whose lines form two clearly separate groups
//     (two joined bubbles) is split; lines no box claimed are grouped by
//     proximity into blocks of their own (bubbles YOLO missed, a line the box
//     cut off).
//  3. `seg` gives the pixels. Every connected component of the mask is given
//     to the block whose lines it belongs to, so that each block owns exactly
//     its own glyphs (and not the sound effect next to it), and the block box
//     is the tight box of what it owns.
//  4. Boxes without lines survive only if the mask confirms there is lettering
//     in them (large shouts, sound effects); sparkles and art do not.
//
// Block fields (all coordinates in page pixels)
// --------------------------------------------
//   x, y, w, h   tight box of the lettering
//   score        confidence 0..1 (YOLO score, or line score for line-only blocks)
//   lang         'ja' | 'en': the detector's script guess (CJK-like vs Latin-like)
//   mask         shared per-tile mask, see below
//   maskId       this block's id in mask.owner
//   kind         'bubble'  lettering on a plain enclosed area (speech/thought balloon)
//                'caption' lettering on a plain rectangular box or on open plain
//                          background (narration)
//                'free'    regular lines of lettering straight on the artwork
//                'sign'    lettering that is part of the artwork (banners, shop
//                          signs, credits): regular lines, but painted in a
//                          colour close to their background
//                'sfx'     sound effect / decorative lettering (no regular lines)
//   translate    recommendation: false for 'sfx' and 'sign', true otherwise
//   lines        [{x, y, w, h, vertical, score}] detected lines in reading order
//                (may be empty for 'sfx' and very large lettering)
//   lineCount    lines.length
//   vertical     true when the lines are vertical columns
//   fontSize     estimated glyph size of the original lettering (median line
//                thickness), 0 when there are no lines
//   angle        text slant in degrees (0 = upright; median over the lines)
//   lineScore    mean line-kernel confidence (0 when there are no lines)
//   inkRatio     share of the box covered by this block's own mask pixels
//   contrast     luma difference between lettering and background (0..255)
//   bg           [r,g,b] background colour around the lettering (approximate)
//   flatBg       true when that background is uniform
//   panel        index of the panel the block is in (reading order), -1 if unknown
//   panelBox     {x,y,w,h} of that panel, or null (set by detectPage)
//   yolo         true when a YOLO box backs the block
//
// Mask fields: { data (dilated, 0/1), raw (0/1), width, height, scale, ox, oy,
//   owner (Uint16Array, maskId of the block that owns each mask pixel, 0 = none) }
// Mask pixel (mx, my) covers page pixel ((mx / scale) + ox, (my / scale) + oy).
import { resize, luma, median } from './image.js';
import { growRegion } from './bubble.js';

export const DET_SIZE = 1024;

/** Kinds that are translated unless the caller asks otherwise. */
export const TRANSLATED_KINDS = ['bubble', 'caption', 'free'];

export function preprocess(img) {
  const scale = Math.min(DET_SIZE / img.width, DET_SIZE / img.height);
  const nw = Math.max(1, Math.round(img.width * scale));
  const nh = Math.max(1, Math.round(img.height * scale));
  const small = resize(img, nw, nh);
  const plane = DET_SIZE * DET_SIZE;
  const data = new Float32Array(3 * plane); // zero padded (black), like the original
  const src = small.data;
  for (let y = 0; y < nh; y++) {
    let s = y * nw * 4;
    let d = y * DET_SIZE;
    for (let x = 0; x < nw; x++, s += 4, d++) {
      data[d] = src[s] / 255;
      data[d + plane] = src[s + 1] / 255;
      data[d + 2 * plane] = src[s + 2] / 255;
    }
  }
  return { data, scale, nw, nh, small };
}

function iou(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return inter / (a.w * a.h + b.w * b.h - inter + 1e-9);
}

// Fraction of the smaller box covered by the intersection.
function overlapMin(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return inter / (Math.min(a.w * a.h, b.w * b.h) + 1e-9);
}

export function postprocessBlocks(blk, rows, { scale, width, height }, { conf = 0.4, nms = 0.35 } = {}) {
  const cand = [];
  for (let i = 0; i < rows; i++) {
    const o = i * 7;
    const obj = blk[o + 4];
    if (obj < conf) continue;
    const pe = blk[o + 5];
    const pj = blk[o + 6];
    const score = obj * Math.max(pe, pj);
    if (score < conf) continue;
    const w = blk[o + 2] / scale;
    const h = blk[o + 3] / scale;
    cand.push({ x: blk[o] / scale - w / 2, y: blk[o + 1] / scale - h / 2, w, h, score, lang: pj >= pe ? 'ja' : 'en' });
  }
  cand.sort((a, b) => b.score - a.score);
  const keep = [];
  for (const c of cand) {
    if (keep.some((k) => iou(k, c) > nms || overlapMin(k, c) > 0.8)) continue;
    keep.push(c);
  }
  for (const b of keep) {
    const x1 = Math.max(0, b.x);
    const y1 = Math.max(0, b.y);
    const x2 = Math.min(width, b.x + b.w);
    const y2 = Math.min(height, b.y + b.h);
    b.x = x1;
    b.y = y1;
    b.w = Math.max(1, x2 - x1);
    b.h = Math.max(1, y2 - y1);
  }
  return keep;
}

// Binary text mask at detector resolution (nw x nh), dilated so that glyph
// edges and anti-aliasing halos are covered when the text is erased.
export function buildMask(seg, nw, nh, { threshold = 0.3, dilate = 2 } = {}) {
  const raw = new Uint8Array(nw * nh);
  for (let y = 0; y < nh; y++) {
    const s = y * DET_SIZE;
    const d = y * nw;
    for (let x = 0; x < nw; x++) raw[d + x] = seg[s + x] > threshold ? 1 : 0;
  }
  if (!dilate) return { raw, mask: raw };
  // square dilation, one axis at a time; only rows / pixels with ink do any work
  const tmp = new Uint8Array(nw * nh);
  const mask = new Uint8Array(nw * nh);
  for (let y = 0; y < nh; y++) {
    const row = y * nw;
    for (let x = 0; x < nw; x++) {
      if (!raw[row + x]) continue;
      const a = Math.max(0, x - dilate);
      const b = Math.min(nw - 1, x + dilate);
      for (let k = a; k <= b; k++) tmp[row + k] = 1;
    }
  }
  for (let y = 0; y < nh; y++) {
    const row = y * nw;
    const a = Math.max(0, y - dilate);
    const b = Math.min(nh - 1, y + dilate);
    for (let x = 0; x < nw; x++) {
      if (!tmp[row + x]) continue;
      for (let k = a; k <= b; k++) mask[k * nw + x] = 1;
    }
  }
  return { raw, mask };
}

// --- connected components ------------------------------------------------------
// 8-connected labelling with the statistics the callers need.
function components(bin, w, h) {
  const labels = new Int32Array(w * h);
  const stack = new Int32Array(w * h);
  const comps = [null]; // 1-based
  for (let i0 = 0; i0 < w * h; i0++) {
    if (!bin[i0] || labels[i0]) continue;
    const id = comps.length;
    let sp = 0;
    stack[sp++] = i0;
    labels[i0] = id;
    let area = 0;
    let x0 = w;
    let y0 = h;
    let x1 = -1;
    let y1 = -1;
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    while (sp) {
      const i = stack[--sp];
      const x = i % w;
      const y = (i - x) / w;
      area++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      sx += x;
      sy += y;
      sxx += x * x;
      syy += y * y;
      sxy += x * y;
      const ya = y > 0 ? -1 : 0;
      const yb = y < h - 1 ? 1 : 0;
      const xa = x > 0 ? -1 : 0;
      const xb = x < w - 1 ? 1 : 0;
      for (let dy = ya; dy <= yb; dy++) {
        for (let dx = xa; dx <= xb; dx++) {
          const j = i + dy * w + dx;
          if (bin[j] && !labels[j]) {
            labels[j] = id;
            stack[sp++] = j;
          }
        }
      }
    }
    comps.push({ id, area, x0, y0, x1, y1, sx, sy, sxx, syy, sxy });
  }
  return { labels, comps };
}

// --- text lines from the DBNet kernels -------------------------------------------
// Coordinates here are detector pixels. A line has a kernel box (kx0..ky1,
// inclusive), a nominal box x0..y1 (exclusive ends; kernel grown back by the
// unclip distance d) and a direction: 1 horizontal, 2 vertical, 0 unknown
// (a blob too short to tell).
export function extractLines(det, nw, nh, { lineThresh = 0.3, lineScore = 0.5, unclip = 1.5 } = {}) {
  const bin = new Uint8Array(nw * nh);
  for (let y = 0; y < nh; y++) {
    const s = y * DET_SIZE;
    const d = y * nw;
    for (let x = 0; x < nw; x++) bin[d + x] = det[s + x] > lineThresh ? 1 : 0;
  }
  const { labels, comps } = components(bin, nw, nh);
  const sum = new Float32Array(comps.length);
  for (let y = 0; y < nh; y++) {
    const s = y * DET_SIZE;
    const d = y * nw;
    for (let x = 0; x < nw; x++) if (labels[d + x]) sum[labels[d + x]] += det[s + x];
  }
  const lines = [];
  for (let k = 1; k < comps.length; k++) {
    const c = comps[k];
    if (c.area < 4) continue;
    const score = sum[k] / c.area;
    if (score < lineScore) continue;
    const mx = c.sx / c.area;
    const my = c.sy / c.area;
    const cxx = c.sxx / c.area - mx * mx;
    const cyy = c.syy / c.area - my * my;
    const cxy = c.sxy / c.area - mx * my;
    const tr = cxx + cyy;
    const disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - (cxx * cyy - cxy * cxy)));
    // a uniform bar of length L has variance L^2/12 (+1/12 for the pixel itself)
    const len = Math.sqrt(12 * (tr / 2 + disc) + 1);
    const thick = Math.sqrt(12 * Math.max(0, tr / 2 - disc) + 1);
    const deg = (0.5 * Math.atan2(2 * cxy, cxx - cyy) * 180) / Math.PI; // -90..90, 0 = horizontal
    const d = Math.max(1, (unclip * len * thick) / (2 * (len + thick)));
    const dir = len / thick >= 1.6 ? (Math.abs(deg) <= 45 ? 1 : 2) : 0;
    lines.push({
      kx0: c.x0,
      ky0: c.y0,
      kx1: c.x1,
      ky1: c.y1,
      x0: Math.max(0, c.x0 - d),
      y0: Math.max(0, c.y0 - d),
      x1: Math.min(nw, c.x1 + 1 + d),
      y1: Math.min(nh, c.y1 + 1 + d),
      cx: mx,
      cy: my,
      len,
      thick,
      d,
      font: thick + 2 * d,
      dir,
      angle: dir === 2 ? (deg > 0 ? deg - 90 : deg + 90) : deg, // slant relative to the line's own axis
      score,
      yolo: -1,
    });
  }
  return lines;
}

// Would two lines be read as parts of the same paragraph?
//   stacked:   next to each other across the reading direction, overlapping along it
//   collinear: one after the other along the reading direction
function linked(a, b, k) {
  if (a.dir && b.dir && a.dir !== b.dir) return false;
  const vertical = (a.dir || b.dir) === 2;
  const big = Math.max(a.font, b.font);
  const small = Math.min(a.font, b.font);
  if (big > small * k.font) return false;
  // u runs along the line, v across it
  const [au0, au1, av0, av1] = vertical ? [a.y0, a.y1, a.x0, a.x1] : [a.x0, a.x1, a.y0, a.y1];
  const [bu0, bu1, bv0, bv1] = vertical ? [b.y0, b.y1, b.x0, b.x1] : [b.x0, b.x1, b.y0, b.y1];
  const gapV = Math.max(av0, bv0) - Math.min(av1, bv1);
  const ovU = Math.min(au1, bu1) - Math.max(au0, bu0);
  if (gapV > -0.5 * small) {
    // stacked
    if (gapV > k.gap * big || ovU < k.overlap * Math.min(au1 - au0, bu1 - bu0)) return false;
    // Lines of one paragraph line up somewhere: at the start, the middle or
    // the end. Two joined bubbles overlap but line up nowhere.
    const tol = k.align * big;
    return Math.abs(au0 - bu0) <= tol || Math.abs(au1 - bu1) <= tol || Math.abs(au0 + au1 - bu0 - bu1) <= 2 * tol;
  }
  return -ovU <= k.along * big; // collinear
}

// Does line c sit between lines a and b (so that a and b are not neighbours)?
function between(a, b, c) {
  const vertical = (a.dir || b.dir || c.dir) === 2;
  const [av0, av1, au0, au1] = vertical ? [a.x0, a.x1, a.y0, a.y1] : [a.y0, a.y1, a.x0, a.x1];
  const [bv0, bv1, bu0, bu1] = vertical ? [b.x0, b.x1, b.y0, b.y1] : [b.y0, b.y1, b.x0, b.x1];
  const [cv0, cv1, cu0, cu1] = vertical ? [c.x0, c.x1, c.y0, c.y1] : [c.y0, c.y1, c.x0, c.x1];
  const cm = (cv0 + cv1) / 2;
  if (!(cm > Math.min(av1, bv1) && cm < Math.max(av0, bv0))) return false;
  return Math.min(cu1, au1) > Math.max(cu0, au0) && Math.min(cu1, bu1) > Math.max(cu0, bu0);
}

const LOOSE = { font: 3, gap: 2.8, overlap: 0.3, along: 1.8, align: 1.6 }; // lines that share a YOLO box
const STRICT = { font: 2.2, gap: 0.9, overlap: 0.5, along: 1.0, align: 1.6 }; // lines nobody grouped for us

function bboxOf(lines) {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const l of lines) {
    if (l.x0 < x0) x0 = l.x0;
    if (l.y0 < y0) y0 = l.y0;
    if (l.x1 > x1) x1 = l.x1;
    if (l.y1 > y1) y1 = l.y1;
  }
  return { x0, y0, x1, y1 };
}

// Tighten a line to the ink the segmentation mask shows around its kernel.
function refineLine(l, vertical, raw, w, h) {
  const U = vertical ? h : w;
  const V = vertical ? w : h;
  const at = vertical ? (u, v) => raw[u * w + v] : (u, v) => raw[v * w + u];
  const ku0 = vertical ? l.ky0 : l.kx0;
  const ku1 = vertical ? l.ky1 : l.kx1;
  const kv0 = vertical ? l.kx0 : l.ky0;
  const kv1 = vertical ? l.kx1 : l.ky1;
  const d = l.d;
  const ua = Math.max(0, Math.floor(ku0 - d * 0.5));
  const ub = Math.min(U - 1, Math.ceil(ku1 + d * 0.5));
  const across = (v) => {
    let c = 0;
    for (let u = ua; u <= ub; u++) c += at(u, v);
    return c;
  };
  // grow across the line until a row without ink (the gap to the next line)
  const cap = Math.ceil(d * 2.2 + 2);
  const nominal = Math.round(d * 1.1);
  const minGrow = Math.floor(d * 0.5);
  const grow = (from, step) => {
    let last = from;
    for (let k = 1; k <= cap; k++) {
      const v = from + step * k;
      if (v < 0 || v >= V) return last;
      if (across(v) === 0) {
        if (k <= minGrow) continue; // a hole inside the glyphs, not the line gap
        return last;
      }
      last = v;
    }
    return Math.max(0, Math.min(V - 1, from + step * nominal)); // lines touch: fall back to the nominal size
  };
  let v0 = grow(kv0, -1);
  let v1 = grow(kv1, 1);
  if (kv0 - v0 < minGrow) v0 = Math.max(0, kv0 - minGrow);
  if (v1 - kv1 < minGrow) v1 = Math.min(V - 1, kv1 + minGrow);
  const size = v1 - v0 + 1;
  // grow along the line over gaps smaller than a glyph (spaces, punctuation)
  const along = (u) => {
    for (let v = v0; v <= v1; v++) if (at(u, v)) return 1;
    return 0;
  };
  // The kernel stops about d short of the text; allow one more glyph for
  // punctuation set apart ("…", "!?"), but do not jump to neighbouring ink.
  const maxGap = Math.max(2, Math.round(size * 0.45));
  const reach = Math.round(size + d);
  const growU = (from, step) => {
    let last = from;
    let gap = 0;
    for (let k = 1; k <= reach; k++) {
      const u = from + step * k;
      if (u < 0 || u >= U) break;
      if (along(u)) {
        last = u;
        gap = 0;
      } else if (++gap > maxGap) break;
    }
    return last;
  };
  let u0 = growU(ku0, -1);
  let u1 = growU(ku1, 1);
  const minU = Math.floor(d * 0.6);
  if (ku0 - u0 < minU) u0 = Math.max(0, ku0 - minU);
  if (u1 - ku1 < minU) u1 = Math.min(U - 1, ku1 + minU);
  if (vertical) {
    l.x0 = v0;
    l.x1 = v1 + 1;
    l.y0 = u0;
    l.y1 = u1 + 1;
  } else {
    l.x0 = u0;
    l.x1 = u1 + 1;
    l.y0 = v0;
    l.y1 = v1 + 1;
  }
  l.font = size;
  l.vertical = vertical;
}

/**
 * Lines + YOLO boxes -> groups of lines. Works in detector pixels.
 * @returns [{ lines: [...], yolo: box|null }]
 */
function groupLines(lines, boxes) {
  // attach each line to the best box that contains its centre
  for (const l of lines) {
    let best = -1;
    for (let k = 0; k < boxes.length; k++) {
      const b = boxes[k];
      if (l.cx < b.x0 || l.cx >= b.x1 || l.cy < b.y0 || l.cy >= b.y1) continue;
      if (best < 0 || b.score > boxes[best].score) best = k;
    }
    l.yolo = best;
  }
  const n = lines.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const boxOf = lines.map((l) => l.yolo); // per root: the YOLO box of the cluster, -1 = none
  const find = (i) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  const union = (i, j) => {
    const a = find(i);
    const b = find(j);
    if (a === b) return;
    if (boxOf[a] >= 0 && boxOf[b] >= 0 && boxOf[a] !== boxOf[b]) return; // YOLO says these are different blocks
    parent[b] = a;
    if (boxOf[a] < 0) boxOf[a] = boxOf[b];
  };
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = lines[i];
      const b = lines[j];
      if (a.yolo >= 0 && a.yolo === b.yolo) {
        if (linked(a, b, LOOSE) && !lines.some((c) => c !== a && c !== b && c.yolo === a.yolo && between(a, b, c))) union(i, j);
      }
    }
  }
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = lines[i];
      const b = lines[j];
      if (a.yolo >= 0 && a.yolo === b.yolo) continue;
      if (a.yolo >= 0 && b.yolo >= 0) continue;
      if (linked(a, b, STRICT)) union(i, j);
    }
  }
  const clusters = new Map();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    if (!clusters.has(r)) clusters.set(r, { lines: [], yolo: boxOf[r], weight: 0 });
    const c = clusters.get(r);
    c.lines.push(lines[i]);
    c.weight += lines[i].len * lines[i].font;
  }
  // Inside one YOLO box only substantial clusters become blocks of their own;
  // crumbs (furigana, a stray "…", a page number) stay with the main cluster.
  const byBox = new Map();
  const out = [];
  for (const c of clusters.values()) {
    if (c.yolo < 0) out.push(c);
    else if (!byBox.has(c.yolo)) byBox.set(c.yolo, [c]);
    else byBox.get(c.yolo).push(c);
  }
  for (const list of byBox.values()) {
    list.sort((a, b) => b.weight - a.weight);
    const main = list[0];
    out.push(main);
    const mainFont = median(main.lines.map((l) => l.font));
    const mb = bboxOf(main.lines);
    for (const c of list.slice(1)) {
      if (c.weight >= main.weight * 0.2 && c.lines.some((l) => l.len >= l.font * 1.5)) {
        out.push(c);
        continue;
      }
      // small lettering right beside the main lines (furigana, a note) stays
      // with them; anything else has to stand on its own like an unboxed line
      const cb = bboxOf(c.lines);
      const gap = Math.max(cb.x0 - mb.x1, mb.x0 - cb.x1, cb.y0 - mb.y1, mb.y0 - cb.y1);
      if (gap <= mainFont * 0.6 && median(c.lines.map((l) => l.font)) <= mainFont * 0.75) {
        for (const l of c.lines) l.minor = true;
        main.lines.push(...c.lines);
      } else out.push({ lines: c.lines, yolo: -1, weight: c.weight });
    }
  }
  return out.map((c) => ({ lines: c.lines, yolo: c.yolo >= 0 ? boxes[c.yolo] : null }));
}

// --- panels and reading order ---------------------------------------------------
/** Colour of the page margin / gutters: the median of the outermost pixels. */
export function pageBackground(img) {
  const { width: iw, height: ih, data } = img;
  const frame = [[], [], []];
  const fs = Math.max(1, Math.floor((iw + ih) / 200));
  const sample = (x, y) => {
    const i = (y * iw + x) * 4;
    frame[0].push(data[i]);
    frame[1].push(data[i + 1]);
    frame[2].push(data[i + 2]);
  };
  for (let x = 0; x < iw; x += fs) {
    sample(x, Math.min(1, ih - 1));
    sample(x, Math.max(0, ih - 2));
  }
  for (let y = 0; y < ih; y += fs) {
    sample(Math.min(1, iw - 1), y);
    sample(Math.max(0, iw - 2), y);
  }
  return frame.map(median);
}

/**
 * Panels by recursive XY-cuts along gutters (bands in the page background
 * colour that cross the whole region). Works on the small detector image;
 * `pass` marks pixels to ignore (text that pokes into a gutter).
 * @returns [{x, y, w, h}] in reading order, detector pixels
 */
export function findPanels(img, pass, rtl = true, bg = pageBackground(img)) {
  const { width: iw, height: ih, data } = img;
  // every other pixel is plenty for finding gutters
  const st = iw * ih > 200000 ? 2 : 1;
  const w = Math.floor(iw / st);
  const h = Math.floor(ih / st);
  const lo0 = bg[0] - 24;
  const hi0 = bg[0] + 24;
  const lo1 = bg[1] - 24;
  const hi1 = bg[1] + 24;
  const lo2 = bg[2] - 24;
  const hi2 = bg[2] + 24;
  // integral image of "not background" pixels
  const W1 = w + 1;
  const I = new Int32Array(W1 * (h + 1));
  for (let y = 0; y < h; y++) {
    let run = 0;
    const srow = y * st * iw;
    const up = y * W1;
    const cur = up + W1;
    for (let x = 0; x < w; x++) {
      const m = srow + x * st;
      const i = m * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      if ((r < lo0 || r > hi0 || g < lo1 || g > hi1 || b < lo2 || b > hi2) && !pass[m]) run++;
      I[cur + x + 1] = I[up + x + 1] + run;
    }
  }
  const cnt = (x0, y0, x1, y1) => I[y1 * W1 + x1] - I[y0 * W1 + x1] - I[y1 * W1 + x0] + I[y0 * W1 + x0];
  const minSize = Math.max(8, Math.round(Math.min(w, h) * 0.05));
  const minGutter = Math.max(2, Math.round(Math.min(w, h) * 0.004));
  // content bands along one axis of a region, separated by gutters
  const bands = (x0, y0, x1, y1, rows) => {
    const n = rows ? y1 - y0 : x1 - x0;
    const span = rows ? x1 - x0 : y1 - y0;
    const tol = Math.max(1, span * 0.012);
    const out = [];
    let start = -1;
    let gut = 0;
    for (let k = 0; k <= n; k++) {
      const empty = k === n || (rows ? cnt(x0, y0 + k, x1, y0 + k + 1) : cnt(x0 + k, y0, x0 + k + 1, y1)) <= tol;
      if (!empty) {
        if (start < 0) start = k;
        gut = 0;
      } else if (start >= 0) {
        gut++;
        if (gut >= minGutter || k === n) {
          out.push([start, k - gut + 1]);
          start = -1;
        }
      }
    }
    // merge slivers (a caption strip, a line of art in the gutter) into their neighbour
    const merged = [];
    for (const b of out) {
      const last = merged[merged.length - 1];
      if (last && (b[1] - b[0] < minSize || last[1] - last[0] < minSize)) last[1] = b[1];
      else merged.push([b[0], b[1]]);
    }
    return merged;
  };
  const panels = [];
  const split = (x0, y0, x1, y1, rows, depth, tried) => {
    const bs = depth < 5 ? bands(x0, y0, x1, y1, rows) : [];
    if (bs.length < 2) {
      if (bs.length === 1) {
        // trim to the content, then try the other axis
        if (rows) (y1 = y0 + bs[0][1]), (y0 += bs[0][0]);
        else (x1 = x0 + bs[0][1]), (x0 += bs[0][0]);
      }
      if (!tried && depth < 5) return split(x0, y0, x1, y1, !rows, depth, true);
      if (x1 - x0 >= minSize && y1 - y0 >= minSize) panels.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
      return;
    }
    const order = !rows && rtl ? [...bs].reverse() : bs;
    for (const [a, b] of order) {
      if (rows) split(x0, y0 + a, x1, y0 + b, false, depth + 1, false);
      else split(x0 + a, y0, x0 + b, y1, true, depth + 1, false);
    }
  };
  split(0, 0, w, h, true, 0, false);
  return panels.map((p) => ({ x: p.x * st, y: p.y * st, w: p.w * st, h: p.h * st }));
}

// Manga reading order: top to bottom in rows, right to left within a row.
export function sortReadingOrder(blocks, rtl = true) {
  const sorted = [...blocks].sort((a, b) => a.y - b.y);
  const rows = [];
  for (const b of sorted) {
    const cy = b.y + b.h / 2;
    const row = rows.find((r) => cy >= r.top && cy <= r.bottom);
    if (row) {
      row.items.push(b);
      row.top = Math.min(row.top, b.y);
      row.bottom = Math.max(row.bottom, b.y + b.h);
    } else rows.push({ top: b.y, bottom: b.y + b.h, items: [b] });
  }
  rows.sort((a, b) => a.top - b.top);
  return rows.flatMap((r) => {
    const it = r.items.sort((a, b) => (rtl ? b.x - a.x : a.x - b.x));
    // blocks stacked above each other inside a row read top to bottom
    for (let pass = 0; pass < it.length; pass++) {
      let swapped = false;
      for (let k = 0; k + 1 < it.length; k++) {
        const a = it[k];
        const b = it[k + 1];
        const ov = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        if (ov > Math.min(a.w, b.w) * 0.5 && b.y + b.h / 2 < a.y + a.h / 2) {
          it[k] = b;
          it[k + 1] = a;
          swapped = true;
        }
      }
      if (!swapped) break;
    }
    return it;
  });
}

/**
 * Reading order that finishes one panel before starting the next.
 * `panels` are in page pixels and already in reading order; every block gets
 * a `panel` index (-1 when it is in none).
 */
export function orderBlocks(blocks, panels, rtl = true) {
  if (!panels || panels.length < 2) {
    for (const b of blocks) b.panel = panels && panels.length ? 0 : -1;
    return sortReadingOrder(blocks, rtl);
  }
  for (const b of blocks) {
    let best = -1;
    let bestA = 0;
    for (let k = 0; k < panels.length; k++) {
      const p = panels[k];
      const iw = Math.min(b.x + b.w, p.x + p.w) - Math.max(b.x, p.x);
      const ih = Math.min(b.y + b.h, p.y + p.h) - Math.max(b.y, p.y);
      const a = iw > 0 && ih > 0 ? iw * ih : 0;
      if (a > bestA) (bestA = a), (best = k);
    }
    if (best < 0) {
      // in a gutter: the nearest panel
      let bd = Infinity;
      const cx = b.x + b.w / 2;
      const cy = b.y + b.h / 2;
      for (let k = 0; k < panels.length; k++) {
        const p = panels[k];
        const dx = Math.max(p.x - cx, 0, cx - p.x - p.w);
        const dy = Math.max(p.y - cy, 0, cy - p.y - p.h);
        if (dx + dy < bd) (bd = dx + dy), (best = k);
      }
    }
    b.panel = best;
  }
  const out = [];
  for (let k = 0; k < panels.length; k++) out.push(...sortReadingOrder(blocks.filter((b) => b.panel === k), rtl));
  return out;
}

// --- what kind of lettering is it? ------------------------------------------------
// Looks at the small detector image around a block: the colour of the
// lettering, the colour and uniformity of what is around it, and (on a
// uniform background) the shape of the area it sits in.
function describeBlock(b, small, mask, raw, owner, id, pageBg, haveLines) {
  const { width: w, height: h, data } = small;
  const pad = Math.max(3, Math.round((b.font || Math.min(b.x1 - b.x0, b.y1 - b.y0) * 0.5) * 0.6));
  const x0 = Math.max(0, b.x0 - pad);
  const y0 = Math.max(0, b.y0 - pad);
  const x1 = Math.min(w, b.x1 + pad);
  const y1 = Math.min(h, b.y1 + pad);
  const r2 = 2; // the mask is already dilated, so this is the bubble right around the glyphs
  const r1 = 1;
  const bgS = [[], [], []];
  const inkS = [[], [], []];
  let own = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const m = y * w + x;
      if (raw[m] && owner[m] === id) {
        own++;
        // glyph cores only: pixels whose 4 neighbours are ink too
        if (x > 0 && y > 0 && x < w - 1 && y < h - 1 && raw[m - 1] && raw[m + 1] && raw[m - w] && raw[m + w]) {
          inkS[0].push(data[m * 4]);
          inkS[1].push(data[m * 4 + 1]);
          inkS[2].push(data[m * 4 + 2]);
        }
      } else if (!mask[m]) {
        // background right next to this block's lettering
        const near =
          (x >= r1 && owner[m - r1] === id) || (x + r1 < w && owner[m + r1] === id) || (y >= r1 && owner[m - r1 * w] === id) || (y + r1 < h && owner[m + r1 * w] === id) ||
          (x >= r2 && owner[m - r2] === id) || (x + r2 < w && owner[m + r2] === id) || (y >= r2 && owner[m - r2 * w] === id) || (y + r2 < h && owner[m + r2 * w] === id);
        if (!near) continue;
        bgS[0].push(data[m * 4]);
        bgS[1].push(data[m * 4 + 1]);
        bgS[2].push(data[m * 4 + 2]);
      }
    }
  }
  const bg = bgS[0].length ? bgS.map(median) : [255, 255, 255];
  const n = bgS[0].length;
  let dev = 0;
  const lum = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    dev += Math.abs(bgS[0][k] - bg[0]) + Math.abs(bgS[1][k] - bg[1]) + Math.abs(bgS[2][k] - bg[2]);
    lum[k] = luma(bgS[0][k], bgS[1][k], bgS[2][k]);
  }
  dev /= Math.max(1, n) * 3;
  lum.sort();
  const spread = n ? lum[Math.floor(n * 0.9)] - lum[Math.floor(n * 0.1)] : 0;
  const bgL = luma(bg[0], bg[1], bg[2]);
  // ink colour: the core pixels furthest from the background (cores still
  // contain some anti-aliased edge at this resolution)
  let contrast = 0;
  if (inkS[0].length) {
    const dl = [];
    for (let k = 0; k < inkS[0].length; k++) dl.push(Math.abs(luma(inkS[0][k], inkS[1][k], inkS[2][k]) - bgL));
    dl.sort((p, q) => p - q);
    contrast = dl[Math.floor(dl.length * 0.75)];
  }
  b.bg = bg.map(Math.round);
  b.flatBg = dev < 12 && spread < 22;
  b.contrast = Math.round(contrast);
  b.inkRatio = own / Math.max(1, (b.x1 - b.x0) * (b.y1 - b.y0));

  // lettering painted in nearly the colour of what is behind it belongs to the art
  if (b.lines.length && contrast < (b.flatBg ? 32 : 45)) return 'sign';
  if (b.flatBg) {
    const box = { x: b.x0, y: b.y0, w: b.x1 - b.x0, h: b.y1 - b.y0 };
    const reach = Math.max(box.w, box.h) * 2 + 12;
    const region = growRegion(small, box, bg, { tol: 30, reachX: reach, reachY: reach, maxCells: 110, pass: (x, y) => mask[y * w + x] });
    if (!region) return 'bubble';
    // A bubble fits its text. A plain area many times the size of the text is
    // open background: a flat panel background the text is set on ('free'),
    // unless it has the colour of the gutters, in which case it is most likely
    // a bubble that touches the gutter and leaked into it.
    const e = region.edges;
    const open = (e.left > 0.25 ? 1 : 0) + (e.right > 0.25 ? 1 : 0) + (e.top > 0.25 ? 1 : 0) + (e.bottom > 0.25 ? 1 : 0);
    const ratio = (region.cells * region.f * region.f) / Math.max(1, box.w * box.h);
    if (ratio > 12 || open >= 2 || region.leak > 0.3) {
      const gutter = Math.abs(bg[0] - pageBg[0]) < 24 && Math.abs(bg[1] - pageBg[1]) < 24 && Math.abs(bg[2] - pageBg[2]) < 24;
      return gutter ? 'bubble' : 'free';
    }
    // A bubble ends at an edge: just outside it the picture is clearly
    // different. Where the plain area merely fades out (a gradient, a soft
    // panel background) the text is not in a bubble at all.
    {
      const { f, gw, gh, grid } = region;
      let hard = 0;
      let all = 0;
      // look up to three cells beyond the boundary (a thin outline counts)
      const probe = (gx, gy, dx, dy) => {
        let seen = false;
        for (let k = 1; k <= 3; k++) {
          const cx = gx + dx * k;
          const cy = gy + dy * k;
          if (cx < 0 || cy < 0 || cx >= gw || cy >= gh) break;
          const px = Math.min(w - 1, region.x0 + cx * f);
          const py = Math.min(h - 1, region.y0 + cy * f);
          if (mask[py * w + px]) continue;
          seen = true;
          const i = (py * w + px) * 4;
          if (Math.abs(data[i] - bg[0]) > 60 || Math.abs(data[i + 1] - bg[1]) > 60 || Math.abs(data[i + 2] - bg[2]) > 60) {
            hard++;
            break;
          }
        }
        if (seen) all++;
      };
      for (let gy = 0; gy < gh; gy++) {
        for (let gx = 0; gx < gw; gx++) {
          if (grid[gy * gw + gx] !== 2) continue;
          if (gx + 1 < gw && grid[gy * gw + gx + 1] !== 2) probe(gx, gy, 1, 0);
          if (gx > 0 && grid[gy * gw + gx - 1] !== 2) probe(gx, gy, -1, 0);
          if (gy + 1 < gh && grid[(gy + 1) * gw + gx] !== 2) probe(gx, gy, 0, 1);
          if (gy > 0 && grid[(gy - 1) * gw + gx] !== 2) probe(gx, gy, 0, -1);
        }
      }
      b.edge = all ? hard / all : 1;
      if (all >= 12 && b.edge < 0.4) return 'free';
    }
    if (region.fill > 0.97 && region.cells > 12) {
      // a box: all four corners belong to the region
      const { f, gw, grid, bbox } = region;
      const gx0 = (bbox.x - region.x0) / f;
      const gy0 = (bbox.y - region.y0) / f;
      const gx1 = gx0 + bbox.w / f - 1;
      const gy1 = gy0 + bbox.h / f - 1;
      const at = (gx, gy) => grid[gy * gw + gx] === 2;
      if (gx1 - gx0 >= 4 && gy1 - gy0 >= 4 && at(gx0 + 1, gy0 + 1) && at(gx1 - 1, gy0 + 1) && at(gx0 + 1, gy1 - 1) && at(gx1 - 1, gy1 - 1)) return 'caption';
    }
    return 'bubble';
  }
  if (!haveLines) return 'free'; // a model without line maps cannot tell
  if (!b.lines.length || b.lineScore < 0.68) return 'sfx';
  return 'free';
}

// Gives every mask pixel to a block: components go to the block whose claim
// covers most of them, the dilated rim follows the nearest owned pixel.
function assignOwnership(raw, mask, claim, seg, protos, nw, nh, dilate) {
  const labels = seg.labels;
  const nc = seg.comps.length;
  // per component: the two most frequent claimants (more than two is rare,
  // and then the component is not anyone's anyway)
  const idA = new Uint16Array(nc);
  const idB = new Uint16Array(nc);
  const cntA = new Int32Array(nc);
  const cntB = new Int32Array(nc);
  for (let i = 0, n = nw * nh; i < n; i++) {
    const c = claim[i];
    if (!c) continue;
    const l = labels[i];
    if (!l) continue;
    if (idA[l] === c) cntA[l]++;
    else if (idB[l] === c) cntB[l]++;
    else if (!idA[l]) (idA[l] = c), (cntA[l] = 1);
    else if (!idB[l]) (idB[l] = c), (cntB[l] = 1);
  }
  const compOwner = new Uint16Array(nc);
  for (let l = 1; l < nc; l++) {
    if (!cntA[l]) continue;
    const best = cntB[l] > cntA[l] ? idB[l] : idA[l];
    const bestN = Math.max(cntA[l], cntB[l]);
    const c = seg.comps[l];
    const p = protos[best - 1];
    if (p.font === undefined) p.font = p.lines.length ? median(p.lines.map((q) => q.font)) : Math.min(p.yolo.x1 - p.yolo.x0, p.yolo.y1 - p.yolo.y0);
    const font = p.font;
    const smallComp = Math.max(c.x1 - c.x0, c.y1 - c.y0) + 1 <= font * 2.5;
    if (p.lines.length) {
      // a component that reaches far beyond the lines is something else that
      // touches them (a sound effect, line art); only the part on the lines is taken
      const lb = p.box || (p.box = bboxOf(p.lines));
      const m = font * 1.2;
      if (c.x0 < lb.x0 - m || c.y0 < lb.y0 - m || c.x1 >= lb.x1 + m || c.y1 >= lb.y1 + m) continue;
    }
    if (bestN >= c.area * 0.5 || (smallComp && bestN >= c.area * 0.25)) compOwner[l] = best;
  }
  // Ink no line claimed (a short word or "…" the line detector skipped) still
  // belongs to a block when it lies inside the box of that block's lines, or
  // is a glyph-sized bit right next to it inside the same YOLO box.
  for (let l = 1; l < nc; l++) {
    if (compOwner[l] || cntA[l]) continue;
    const c = seg.comps[l];
    const size = Math.max(c.x1 - c.x0, c.y1 - c.y0) + 1;
    for (let k = 0; k < protos.length; k++) {
      const p = protos[k];
      if (!p.lines.length) continue;
      if (p.font === undefined) p.font = median(p.lines.map((q) => q.font));
      const lb = p.box || (p.box = bboxOf(p.lines));
      const m = p.font * 0.3;
      const inside = c.x0 >= lb.x0 - m && c.y0 >= lb.y0 - m && c.x1 < lb.x1 + m && c.y1 < lb.y1 + m;
      let beside = false;
      if (!inside && p.yolo && size <= p.font * 1.3) {
        const n = p.font * 0.8;
        const y = p.yolo;
        beside = c.x0 >= lb.x0 - n && c.y0 >= lb.y0 - n && c.x1 < lb.x1 + n && c.y1 < lb.y1 + n && c.x0 >= y.x0 && c.y0 >= y.y0 && c.x1 < y.x1 && c.y1 < y.y1;
      }
      if (inside || beside) {
        compOwner[l] = k + 1;
        break;
      }
    }
  }
  const own0 = new Uint16Array(nw * nh);
  const np = protos.length;
  const sX0 = new Int32Array(np).fill(nw);
  const sY0 = new Int32Array(np).fill(nh);
  const sX1 = new Int32Array(np).fill(-1);
  const sY1 = new Int32Array(np).fill(-1);
  const sN = new Int32Array(np);
  for (let y = 0; y < nh; y++) {
    const row = y * nw;
    for (let x = 0; x < nw; x++) {
      const i = row + x;
      if (!raw[i]) continue;
      const id = compOwner[labels[i]] || claim[i];
      if (!id) continue;
      own0[i] = id;
      const k = id - 1;
      sN[k]++;
      if (x < sX0[k]) sX0[k] = x;
      if (x > sX1[k]) sX1[k] = x;
      if (y < sY0[k]) sY0[k] = y;
      if (y > sY1[k]) sY1[k] = y;
    }
  }
  const stats = protos.map((_, k) => ({ x0: sX0[k], y0: sY0[k], x1: sX1[k], y1: sY1[k], n: sN[k] }));
  // spread ownership over the dilated mask (nearest owner along the row, then the column)
  let owner = own0;
  if (dilate) {
    const tmp = new Uint16Array(nw * nh);
    owner = new Uint16Array(nw * nh);
    for (let y = 0; y < nh; y++) {
      const row = y * nw;
      for (let x = 0; x < nw; x++) {
        const i = row + x;
        if (!mask[i]) continue;
        let v = own0[i];
        for (let k = 1; k <= dilate && v === 0; k++) {
          if (x - k >= 0 && own0[i - k] !== 0) v = own0[i - k];
          else if (x + k < nw && own0[i + k] !== 0) v = own0[i + k];
        }
        tmp[i] = v;
      }
    }
    for (let y = 0; y < nh; y++) {
      const row = y * nw;
      for (let x = 0; x < nw; x++) {
        const i = row + x;
        if (!mask[i]) continue;
        let v = tmp[i];
        for (let k = 1; k <= dilate && v === 0; k++) {
          if (y - k >= 0 && tmp[i - k * nw] !== 0) v = tmp[i - k * nw];
          else if (y + k < nh && tmp[i + k * nw] !== 0) v = tmp[i + k * nw];
        }
        owner[i] = v;
      }
    }
  }
  return { owner, stats };
}

/**
 * @param ort     onnxruntime module (web or node)
 * @param session InferenceSession for comic-text-detector.onnx
 * @param img     RGBA image
 * @param opts    conf (0.4)      YOLO score a box needs on its own
 *                weak (0.2)      YOLO score that is enough to group lines
 *                nms, threshold, dilate, rtl   as before
 * @returns { blocks, mask, lines, panels }
 */
export async function detect(ort, session, img, opts = {}) {
  // opts.profile (an object) collects milliseconds per stage
  const prof = opts.profile;
  let tPrev = prof ? performance.now() : 0;
  const lap = (name) => {
    if (!prof) return;
    const t = performance.now();
    prof[name] = (prof[name] || 0) + t - tPrev;
    tPrev = t;
  };
  const pre = preprocess(img);
  lap('preprocess');
  const { nw, nh, scale, small } = pre;
  const input = new ort.Tensor('float32', pre.data, [1, 3, DET_SIZE, DET_SIZE]);
  const out = await session.run({ images: input });
  lap('network');
  const conf = opts.conf ?? 0.4;
  const yolo = postprocessBlocks(out.blk.data, out.blk.dims[1], { scale, width: img.width, height: img.height }, { conf: Math.min(conf, opts.weak ?? 0.2), nms: opts.nms ?? 0.35 });
  const { raw, mask } = buildMask(out.seg.data, nw, nh, opts);
  const dilate = opts.dilate ?? 2;
  lap('yolo+mask');

  // boxes in detector pixels
  const boxes = yolo.map((b) => ({ x0: b.x * scale, y0: b.y * scale, x1: (b.x + b.w) * scale, y1: (b.y + b.h) * scale, score: b.score, lang: b.lang }));
  const lines = out.det ? extractLines(out.det.data, nw, nh, opts) : [];
  // lines whose direction is clear are tightened to their ink right away, so
  // that grouping compares real extents; short blobs wait for their group
  for (const l of lines) if (l.dir) refineLine(l, l.dir === 2, raw, nw, nh);
  lap('lines');
  const groups = groupLines(lines, boxes);
  const used = new Set(groups.map((g) => g.yolo).filter(Boolean));
  for (const b of boxes) if (!used.has(b) && b.score >= conf) groups.push({ lines: [], yolo: b });

  // proto-blocks: direction, refined lines, claimed area
  const protos = [];
  for (const g of groups) {
    const main = g.lines.filter((l) => !l.minor);
    let nv = 0;
    let nh2 = 0;
    for (const l of main) {
      if (l.dir === 2) nv += l.len;
      else if (l.dir === 1) nh2 += l.len;
    }
    let vertical = nv > nh2;
    if (!nv && !nh2 && main.length) {
      // only short blobs: a single one decides by its shape, several by how they are arranged
      const xs = main.map((l) => l.cx);
      const ys = main.map((l) => l.cy);
      const sx = Math.max(...xs) - Math.min(...xs);
      const sy = Math.max(...ys) - Math.min(...ys);
      vertical = main.length > 1 ? sx > sy : main[0].ky1 - main[0].ky0 > (main[0].kx1 - main[0].kx0) * 1.3;
    }
    for (const l of g.lines) if (!l.dir) refineLine(l, vertical, raw, nw, nh);
    const score = g.yolo ? g.yolo.score : Math.min(0.9, (main.reduce((s, l) => s + l.score, 0) / Math.max(1, main.length)) * 0.9);
    protos.push({ lines: g.lines, yolo: g.yolo, vertical, score });
  }
  protos.sort((a, b) => b.score - a.score);
  if (protos.length > 65000) protos.length = 65000;

  // claim map: who may own mask pixels where
  const claim = new Uint16Array(nw * nh);
  const fillBox = (id, x0, y0, x1, y1) => {
    x0 = Math.max(0, Math.floor(x0));
    y0 = Math.max(0, Math.floor(y0));
    x1 = Math.min(nw, Math.ceil(x1));
    y1 = Math.min(nh, Math.ceil(y1));
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (!claim[y * nw + x]) claim[y * nw + x] = id;
  };
  protos.forEach((p, k) => {
    for (const l of p.lines) {
      const across = l.font * 0.25;
      const along = l.font * 0.3;
      if (l.vertical) fillBox(k + 1, l.x0 - across, l.y0 - along, l.x1 + across, l.y1 + along);
      else fillBox(k + 1, l.x0 - along, l.y0 - across, l.x1 + along, l.y1 + across);
    }
  });
  // boxes without lines claim what is left of their area
  protos.forEach((p, k) => {
    if (!p.lines.length) fillBox(k + 1, p.yolo.x0, p.yolo.y0, p.yolo.x1, p.yolo.y1);
  });

  lap('group');
  // every mask component goes to the block that claims most of it
  const seg = components(raw, nw, nh);
  lap('components');
  const { owner, stats } = assignOwnership(raw, mask, claim, seg, protos, nw, nh, dilate);

  lap('ownership');
  const maskObj = { data: mask, raw, owner, width: nw, height: nh, scale };
  const pageBg = pageBackground(small);
  const blocks = [];
  protos.forEach((p, k) => {
    const s = stats[k];
    const main = p.lines.filter((l) => !l.minor);
    // tight box: owned ink plus the lines (a line can be found where the mask is weak)
    let x0 = s.n ? s.x0 : nw;
    let y0 = s.n ? s.y0 : nh;
    let x1 = s.n ? s.x1 + 1 : -1;
    let y1 = s.n ? s.y1 + 1 : -1;
    for (const l of p.lines) {
      if (l.x0 < x0) x0 = l.x0;
      if (l.y0 < y0) y0 = l.y0;
      if (l.x1 > x1) x1 = l.x1;
      if (l.y1 > y1) y1 = l.y1;
    }
    const boxArea = p.yolo ? (p.yolo.x1 - p.yolo.x0) * (p.yolo.y1 - p.yolo.y0) : 0;
    if (!p.lines.length) {
      // nothing but a YOLO box: the mask has to confirm it
      if (s.n < Math.max(12, boxArea * 0.03)) return;
      // the box is only as good as the mask inside it
      if ((x1 - x0) * (y1 - y0) < boxArea * 0.2) return;
    } else if (!p.yolo) {
      // nothing but lines: they need to be confident and backed by ink
      const best = Math.max(...main.map((l) => l.score), 0);
      const lineArea = main.reduce((a, l) => a + (l.x1 - l.x0) * (l.y1 - l.y0), 0);
      if (best < 0.6 || s.n < lineArea * 0.12) return;
      if (main.length === 1 && main[0].len < main[0].font * 1.2 && main[0].score < 0.75) return;
    }
    if (p.lines.length) {
      // lines the mask does not back at all cannot be erased (and are mostly art)
      const lineArea = main.reduce((a, l) => a + (l.x1 - l.x0) * (l.y1 - l.y0), 0);
      if (s.n < lineArea * 0.08) return;
    }
    if (x1 - x0 < 2 || y1 - y0 < 2) return;
    const order = [...p.lines].sort((a, b) => (p.vertical ? b.cx - a.cx : a.cy - b.cy));
    const fonts = main.map((l) => l.font);
    const b = {
      x0,
      y0,
      x1,
      y1,
      font: fonts.length ? median(fonts) : 0,
      lines: order,
      lineScore: main.length ? main.reduce((a, l) => a + l.score, 0) / main.length : 0,
    };
    const kind = describeBlock(b, small, mask, raw, owner, k + 1, pageBg, !!out.det);
    // Off a plain background the evidence has to be good: sparkles, hatching
    // and glows give weak boxes with a faint line and hardly any mask.
    if (!b.flatBg) {
      if (p.score < conf && b.lineScore < 0.7) return;
      if (b.inkRatio < 0.15 && b.lineScore < 0.7) return;
    }
    // only long lines have a trustworthy direction
    const angles = main.filter((l) => l.dir && l.len >= l.thick * 4).map((l) => l.angle);
    blocks.push({
      x: x0 / scale,
      y: y0 / scale,
      w: (x1 - x0) / scale,
      h: (y1 - y0) / scale,
      score: p.score,
      lang: p.yolo ? p.yolo.lang : opts.lang || 'ja',
      kind,
      translate: TRANSLATED_KINDS.includes(kind),
      vertical: !!p.lines.length && p.vertical,
      lineCount: main.length,
      fontSize: b.font / scale,
      angle: angles.length ? median(angles) : 0,
      lineScore: b.lineScore,
      inkRatio: b.inkRatio,
      contrast: b.contrast,
      bg: b.bg,
      flatBg: b.flatBg,
      yolo: !!p.yolo,
      panel: -1,
      maskId: k + 1,
      lines: order.map((l) => ({ x: l.x0 / scale, y: l.y0 / scale, w: (l.x1 - l.x0) / scale, h: (l.y1 - l.y0) / scale, vertical: !!l.vertical, score: l.score, ...(l.minor ? { minor: true } : {}) })),
    });
  });

  // Sound effects that are regular enough to pass for lines give themselves
  // away by their size: several times the page's dialogue lettering.
  const dialogue = blocks.filter((b) => b.flatBg && b.lineCount && b.kind !== 'sign').map((b) => b.fontSize);
  const ref = dialogue.length >= 2 ? median(dialogue) : Math.min(img.width, img.height) * 0.025;
  for (const b of blocks) {
    if (b.kind === 'free' && !b.flatBg && b.lineCount <= 2 && b.fontSize > ref * 2.4) (b.kind = 'sfx'), (b.translate = false);
  }
  lap('describe');
  const rtl = opts.rtl !== false;
  const panels = findPanels(small, mask, rtl, pageBg).map((p) => ({ x: p.x / scale, y: p.y / scale, w: p.w / scale, h: p.h / scale }));
  lap('panels');
  return { blocks: orderBlocks(blocks, panels, rtl), mask: maskObj, lines, panels };
}

// --- large pages ---------------------------------------------------------------
// Long strips (webtoons) and double-page spreads are cut into overlapping
// tiles so text does not become too small for the 1024px detector.
export function tiles(W, H) {
  const out = [];
  if (H > W * 2.2) {
    const th = Math.round(W * 1.5);
    const step = Math.round(th * 0.85);
    for (let y = 0; y < H; y += step) {
      const h = Math.min(th, H - y);
      out.push({ x: 0, y, w: W, h });
      if (y + h >= H) break;
    }
  } else if (W > H * 1.6) {
    const tw = Math.round(H * 0.85);
    const step = Math.round(tw * 0.85);
    for (let x = 0; x < W; x += step) {
      const w = Math.min(tw, W - x);
      out.push({ x, y: 0, w, h: H });
      if (x + w >= W) break;
    }
  } else out.push({ x: 0, y: 0, w: W, h: H });
  return out;
}

function cropTile(page, t) {
  if (t.x === 0 && t.y === 0 && t.w === page.width && t.h === page.height) return page;
  const out = new Uint8ClampedArray(t.w * t.h * 4);
  for (let r = 0; r < t.h; r++) {
    const s = ((t.y + r) * page.width + t.x) * 4;
    out.set(page.data.subarray(s, s + t.w * 4), r * t.w * 4);
  }
  return { data: out, width: t.w, height: t.h };
}

/**
 * Detect text on a page of any shape. Every returned block carries the mask
 * of the tile it was found in as `block.mask` (with `ox`/`oy` page offsets).
 *
 * opts.kinds  which kinds of block to return: an array of kinds, or 'all'.
 *             Default TRANSLATED_KINDS (bubble, caption, free): sound effects
 *             and lettering that is part of the artwork are left alone.
 * The returned array also has a `panels` property ([{x,y,w,h}] in reading
 * order; empty for tiled pages).
 */
export async function detectPage(ort, session, page, opts = {}) {
  const all = [];
  const ts = tiles(page.width, page.height);
  let panels = [];
  for (const t of ts) {
    const r = await detect(ort, session, cropTile(page, t), opts);
    const mask = r.mask;
    mask.ox = t.x;
    mask.oy = t.y;
    if (ts.length === 1) panels = r.panels;
    for (const b of r.blocks) {
      // drop blocks cut by an inner tile edge; the neighbouring tile has them whole
      const cutTop = t.y > 0 && b.y < 3;
      const cutBottom = t.y + t.h < page.height && b.y + b.h > t.h - 3;
      const cutLeft = t.x > 0 && b.x < 3;
      const cutRight = t.x + t.w < page.width && b.x + b.w > t.w - 3;
      if (cutTop || cutBottom || cutLeft || cutRight) continue;
      b.x += t.x;
      b.y += t.y;
      for (const l of b.lines) (l.x += t.x), (l.y += t.y);
      b.mask = mask;
      b.tile = ts.indexOf(t);
      all.push(b);
    }
  }
  let keep = all;
  if (ts.length > 1) {
    all.sort((a, b) => b.score - a.score);
    keep = [];
    // the same lettering seen in two overlapping tiles: keep the better one
    for (const b of all) if (!keep.some((k) => k.tile !== b.tile && overlapMin(k, b) > 0.5)) keep.push(b);
  }
  const kinds = opts.kinds || TRANSLATED_KINDS;
  keep = keep.filter((b) => b.w >= 8 && b.h >= 8 && (kinds === 'all' || kinds.includes(b.kind)));
  const rtl = opts.rtl !== false;
  const out = ts.length === 1 ? orderBlocks(keep, panels, rtl) : sortReadingOrder(keep, rtl);
  for (const b of out) b.panelBox = b.panel >= 0 && panels[b.panel] ? panels[b.panel] : null;
  out.panels = panels;
  return out;
}
