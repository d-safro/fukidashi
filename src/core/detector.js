// Text detection with comic-text-detector (dmMaze), ONNX export.
//   input  images [1,3,1024,1024] float32 RGB 0..1, letterboxed top-left
//   output blk    [1,N,7]  YOLO rows: cx, cy, w, h, objectness, p(eng), p(ja)
//          seg    [1,1,1024,1024] text-pixel probability mask
//          det    [1,2,1024,1024] DBNet line maps (unused here)
import { resize } from './image.js';

export const DET_SIZE = 1024;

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
  return { data, scale, nw, nh };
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
  const tmp = new Uint8Array(nw * nh);
  const mask = new Uint8Array(nw * nh);
  for (let y = 0; y < nh; y++) {
    const row = y * nw;
    for (let x = 0; x < nw; x++) {
      let v = 0;
      const a = Math.max(0, x - dilate);
      const b = Math.min(nw - 1, x + dilate);
      for (let k = a; k <= b && !v; k++) v = raw[row + k];
      tmp[row + x] = v;
    }
  }
  for (let x = 0; x < nw; x++) {
    for (let y = 0; y < nh; y++) {
      let v = 0;
      const a = Math.max(0, y - dilate);
      const b = Math.min(nh - 1, y + dilate);
      for (let k = a; k <= b && !v; k++) v = tmp[k * nw + x];
      mask[y * nw + x] = v;
    }
  }
  return { raw, mask };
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
  return rows.flatMap((r) => r.items.sort((a, b) => (rtl ? b.x - a.x : a.x - b.x)));
}

/**
 * @param ort     onnxruntime module (web or node)
 * @param session InferenceSession for comic-text-detector.onnx
 * @param img     RGBA image
 */
export async function detect(ort, session, img, opts = {}) {
  const pre = preprocess(img);
  const input = new ort.Tensor('float32', pre.data, [1, 3, DET_SIZE, DET_SIZE]);
  const out = await session.run({ images: input });
  const blocks = postprocessBlocks(out.blk.data, out.blk.dims[1], { scale: pre.scale, width: img.width, height: img.height }, opts);
  const { raw, mask } = buildMask(out.seg.data, pre.nw, pre.nh, opts);
  return {
    blocks: sortReadingOrder(blocks, opts.rtl !== false),
    mask: { data: mask, raw, width: pre.nw, height: pre.nh, scale: pre.scale },
  };
}
