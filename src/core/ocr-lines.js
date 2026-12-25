// Line-based OCR (PaddleOCR recognition models, CTC) for Korean, Chinese,
// English and Spanish. A detected text block is split into lines with
// projection profiles, each line is recognised on its own, and the results
// are joined in reading order.
import { crop, resize, rotateCCW, luma, median } from './image.js';
import { LANGS } from './langs.js';

const H = 48;
const MAX_W = 1600;

// --- splitting a block into lines -------------------------------------------
function runs(profile, minCount) {
  const out = [];
  let start = -1;
  for (let i = 0; i <= profile.length; i++) {
    const on = i < profile.length && profile[i] > minCount;
    if (on && start < 0) start = i;
    else if (!on && start >= 0) {
      out.push({ a: start, b: i });
      start = -1;
    }
  }
  return out;
}

// Accents, dots and punctuation produce thin runs of their own: fold them
// into the nearest real line.
function mergeThin(rs) {
  if (rs.length < 2) return rs;
  const med = median(rs.map((r) => r.b - r.a));
  const out = rs.map((r) => ({ ...r }));
  let changed = true;
  while (changed && out.length > 1) {
    changed = false;
    for (let i = 0; i < out.length; i++) {
      if (out[i].b - out[i].a >= med * 0.45) continue;
      const gapPrev = i > 0 ? out[i].a - out[i - 1].b : Infinity;
      const gapNext = i < out.length - 1 ? out[i + 1].a - out[i].b : Infinity;
      if (Math.min(gapPrev, gapNext) > med * 0.6) continue; // a line of its own ("…")
      const j = gapPrev <= gapNext ? i - 1 : i + 1;
      out[j] = { a: Math.min(out[i].a, out[j].a), b: Math.max(out[i].b, out[j].b) };
      out.splice(i, 1);
      changed = true;
      break;
    }
  }
  return out;
}

const medianGap = (rs) => (rs.length < 2 ? 0 : median(rs.slice(1).map((r, i) => r.a - rs[i].b)));

/**
 * @returns {{vertical:boolean, lines:{x,y,w,h}[]}} line boxes in page pixels,
 *          in reading order
 */
export function splitLines(page, mask, block, { allowVertical = false } = {}) {
  const x0 = Math.max(0, Math.floor(block.x));
  const y0 = Math.max(0, Math.floor(block.y));
  const w = Math.max(1, Math.min(page.width - x0, Math.ceil(block.w)));
  const h = Math.max(1, Math.min(page.height - y0, Math.ceil(block.h)));
  const s = mask.scale;
  const ox = mask.ox || 0;
  const oy = mask.oy || 0;
  const mAt = (x, y) => {
    const mx = ((x - ox) * s) | 0;
    const my = ((y - oy) * s) | 0;
    if (mx < 0 || my < 0 || mx >= mask.width || my >= mask.height) return 0;
    return mask.data[my * mask.width + mx];
  };
  // "ink" = inside the text mask and clearly different from the background
  const bgS = [];
  const lum = new Float32Array(w * h);
  const inMask = new Uint8Array(w * h);
  let maskCount = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = ((y0 + y) * page.width + x0 + x) * 4;
      const l = luma(page.data[i], page.data[i + 1], page.data[i + 2]);
      lum[y * w + x] = l;
      if (mAt(x0 + x, y0 + y)) {
        inMask[y * w + x] = 1;
        maskCount++;
      } else if ((x + y) % 3 === 0) bgS.push(l);
    }
  }
  const bg = bgS.length ? median(bgS) : 255;
  const ink = new Uint8Array(w * h);
  let inkCount = 0;
  for (let i = 0; i < w * h; i++) {
    if (inMask[i] && Math.abs(lum[i] - bg) > 60) {
      ink[i] = 1;
      inkCount++;
    }
  }
  const src = inkCount > maskCount * 0.12 ? ink : inMask;

  const rows = new Float32Array(h);
  const cols = new Float32Array(w);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (src[y * w + x]) {
        rows[y]++;
        cols[x]++;
      }
    }
  }
  const R = mergeThin(runs(rows, 0));
  const C = mergeThin(runs(cols, 0));
  if (!R.length || !C.length) return { vertical: false, lines: [{ x: x0, y: y0, w, h }] };

  let vertical = false;
  if (allowVertical) {
    if (R.length >= 2 && C.length >= 2) {
      // both directions have gaps (CJK sits on a grid): lines are further apart than characters
      vertical = medianGap(C) > medianGap(R) * 1.15;
    } else if (R.length === 1) {
      // one row of ink: a horizontal line, unless it is a single tall column
      vertical = C.length === 1 && h > w * 1.3;
    } else {
      // one column of ink and several rows: a vertical column if the rows are
      // glyph-sized (as tall as the block is wide), otherwise stacked lines
      vertical = Math.max(...R.map((r) => r.b - r.a)) >= w * 0.6;
    }
  }

  const pad = (a, b, limit, extra) => [Math.max(0, a - extra), Math.min(limit, b + extra)];
  const lines = [];
  if (!vertical) {
    for (const r of R) {
      // tight horizontal extent of this line
      let xa = w, xb = 0;
      for (let y = r.a; y < r.b; y++) for (let x = 0; x < w; x++) if (src[y * w + x]) { if (x < xa) xa = x; if (x > xb) xb = x; }
      if (xb < xa) continue;
      const e = Math.max(2, Math.round((r.b - r.a) * 0.14));
      const [ya, yb] = pad(r.a, r.b, h, e);
      const [xa2, xb2] = pad(xa, xb + 1, w, e);
      lines.push({ x: x0 + xa2, y: y0 + ya, w: xb2 - xa2, h: yb - ya });
    }
  } else {
    for (const c of [...C].reverse()) {
      let ya = h, yb = 0;
      for (let x = c.a; x < c.b; x++) for (let y = 0; y < h; y++) if (src[y * w + x]) { if (y < ya) ya = y; if (y > yb) yb = y; }
      if (yb < ya) continue;
      const e = Math.max(2, Math.round((c.b - c.a) * 0.14));
      const [xa, xb] = pad(c.a, c.b, w, e);
      const [ya2, yb2] = pad(ya, yb + 1, h, e);
      lines.push({ x: x0 + xa, y: y0 + ya2, w: xb - xa, h: yb2 - ya2 });
    }
  }
  if (!lines.length) lines.push({ x: x0, y: y0, w, h });
  return { vertical, lines };
}

// --- recognition -------------------------------------------------------------
export function preprocessLine(img) {
  const tw = Math.max(16, Math.min(MAX_W, Math.round((H * img.width) / Math.max(1, img.height))));
  const r = resize(img, tw, H);
  const plane = tw * H;
  const data = new Float32Array(3 * plane);
  for (let i = 0, s = 0; i < plane; i++, s += 4) {
    // model expects BGR, normalised to [-1, 1]
    data[i] = (r.data[s + 2] / 255 - 0.5) / 0.5;
    data[i + plane] = (r.data[s + 1] / 255 - 0.5) / 0.5;
    data[i + 2 * plane] = (r.data[s] / 255 - 0.5) / 0.5;
  }
  return { data, width: tw };
}

/**
 * @param rec { ort, session, dict } (dict = character list without blank)
 */
export async function recognizeLine(rec, img) {
  const { ort, session, dict } = rec;
  const pre = preprocessLine(img);
  const input = new ort.Tensor('float32', pre.data, [1, 3, H, pre.width]);
  const out = await session.run({ [session.inputNames[0]]: input });
  const t = out[session.outputNames[0]];
  const [, T, V] = t.dims;
  const p = t.data;
  let text = '';
  let prev = 0;
  let conf = 0;
  let n = 0;
  for (let i = 0; i < T; i++) {
    let best = 0;
    let bv = -Infinity;
    const off = i * V;
    for (let k = 0; k < V; k++) {
      if (p[off + k] > bv) {
        bv = p[off + k];
        best = k;
      }
    }
    if (best !== 0 && best !== prev) {
      // index 0 is the CTC blank; the last index is the space character
      text += best - 1 < dict.length ? dict[best - 1] : ' ';
      conf += bv;
      n++;
    }
    prev = best;
  }
  return { text, confidence: n ? conf / n : 0 };
}

export function joinLines(texts, lang) {
  const parts = texts.map((t) => t.trim()).filter(Boolean);
  if (!LANGS[lang]?.spaces) return parts.join('').replace(/\s+/g, '');
  let out = '';
  for (const p of parts) {
    if (!out) out = p;
    else if (/[A-Za-zÀ-ÿ]-$/.test(out) && /^[a-zà-ÿ]/.test(p)) out = out.slice(0, -1) + p; // hyphenated word
    else out += ' ' + p;
  }
  return out.replace(/\s+/g, ' ');
}

// Cut a block into ready-to-recognise line images (vertical lines are turned
// on their side, which is how the recognition models were trained).
export function extractLineImages(page, mask, block, lang) {
  const { vertical, lines } = splitLines(page, mask, block, { allowVertical: lang === 'zh' || lang === 'ja' });
  const images = [];
  for (const l of lines) {
    if (l.w < 4 || l.h < 4) continue;
    const img = crop(page, l.x, l.y, l.w, l.h);
    images.push(vertical ? rotateCCW(img) : img);
  }
  return { vertical, images };
}

function tidyLine(text, lang, vertical) {
  let t = text.replace(/●/g, '…');
  if (vertical && (lang === 'zh' || lang === 'ja')) t = t.replace(/[’'‘`]/g, '，'); // a comma read sideways
  return t;
}

export async function recognizeLineImages(rec, images, lang, vertical = false) {
  const texts = [];
  let conf = 0;
  for (const img of images) {
    const r = await recognizeLine(rec, img);
    if (!r.text.trim()) continue;
    texts.push(tidyLine(r.text, lang, vertical));
    conf += r.confidence;
  }
  return { text: joinLines(texts, lang), confidence: texts.length ? conf / texts.length : 0 };
}

export async function recognizeBlockLines(rec, page, mask, block, lang) {
  const { vertical, images } = extractLineImages(page, mask, block, lang);
  const r = await recognizeLineImages(rec, images, lang, vertical);
  return { ...r, vertical, lines: images.length };
}
