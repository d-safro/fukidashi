// Shapes a text block to its bubble.
//
// A "shape" describes the room a bubble offers around a centre point as a
// symmetric profile: widthAt(dy) is the width available at the vertical
// distance dy from the centre. An ellipse gives a profile that narrows
// towards the top and bottom, a caption box a constant one.
//
// compose() sets a text at a font size into a shape: for every possible
// number of lines the lines are placed symmetrically around the centre, each
// line gets the width the profile offers at its height, and the breaks are
// chosen so that all lines are equally full. In a round bubble that yields
// the lens-shaped block of hand lettering (short lines at the top and bottom,
// the longest in the middle), in a box a balanced rectangle. The number of
// lines that leaves the most even margin on all sides wins.
import { breakLines, greedyFits, lineText } from './linebreak.js';

/**
 * Shape from nested rectangles sharing a centre (what cleaner.findAreas()
 * returns for a bubble), united with the original text box.
 * @param areas [{x,y,w,h}]  areas[0] = original text box
 * @param opts  { padX, padY: margins kept free, in units of the font size }
 */
export function profileShape(areas, { padX = 0.3, padY = 0.2, smooth = true } = {}) {
  const base = areas[0];
  const rest = areas.slice(1).filter((a) => a.w > 0 && a.h > 0);
  let cx = base.x + base.w / 2;
  let cy = base.y + base.h / 2;
  if (rest.length) {
    // the centre the rectangles agree on (the median is robust against a stray one)
    const xs = rest.map((a) => a.x + a.w / 2).sort((p, q) => p - q);
    const ys = rest.map((a) => a.y + a.h / 2).sort((p, q) => p - q);
    cx = xs[xs.length >> 1];
    cy = ys[ys.length >> 1];
  }
  // (half height, width) of every rectangle, as it applies around (cx, cy)
  const pts = [];
  for (const a of rest) {
    const hw = Math.min(cx - a.x, a.x + a.w - cx);
    const hh = Math.min(cy - a.y, a.y + a.h - cy);
    if (hw > 0 && hh > 0) pts.push([hh, 2 * hw]);
  }
  pts.sort((p, q) => p[0] - q[0]);
  for (let i = pts.length - 2; i >= 0; i--) pts[i][1] = Math.max(pts[i][1], pts[i + 1][1]); // taller rectangles also cover the lines nearer the centre
  const bhw = Math.min(cx - base.x, base.x + base.w - cx);
  const bhh = Math.min(cy - base.y, base.y + base.h - cy);
  const profile = (dy) => {
    if (!pts.length) return 0;
    if (dy <= pts[0][0]) return pts[0][1];
    for (let i = 1; i < pts.length; i++) {
      if (dy <= pts[i][0]) {
        if (!smooth) return pts[i][1];
        const t = (dy - pts[i - 1][0]) / Math.max(1e-6, pts[i][0] - pts[i - 1][0]);
        return pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t;
      }
    }
    return 0;
  };
  const hh = Math.max(pts.length ? pts[pts.length - 1][0] : 0, bhh > 0 ? bhh : 0, 1);
  let maxW = Math.max(pts.length ? pts[0][1] : 0, bhw > 0 ? 2 * bhw : 0, 1);
  return {
    cx,
    cy,
    hh,
    maxW,
    padX,
    padY,
    // the original lettering proves its own box is free, right up to its edges
    widthAt: (dy) => Math.max(profile(dy), bhw > 0 && dy <= bhh ? 2 * bhw : 0),
    // width with the margin for a font size taken off; none inside the original box
    roomAt(dy, size) {
      const p = profile(dy + this.padY * size) - 2 * this.padX * size;
      const b = bhw > 0 && dy <= bhh ? 2 * bhw : 0;
      return Math.max(p, b, 0);
    },
  };
}

export function rectShape(r, { padX = 0, padY = 0 } = {}) {
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  return {
    cx,
    cy,
    hh: r.h / 2,
    maxW: r.w,
    padX,
    padY,
    widthAt: (dy) => (dy <= r.h / 2 ? r.w : 0),
    roomAt(dy, size) {
      return dy + this.padY * size <= r.h / 2 ? Math.max(0, r.w - 2 * this.padX * size) : 0;
    },
  };
}

/** An ellipse inscribed in a rectangle (a bubble whose outline box is known). */
export function ellipseShape(r, { padX = 0.3, padY = 0.2, inset = 0.9, power = 2 } = {}) {
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const a = (r.w / 2) * inset;
  const b = (r.h / 2) * inset;
  // power 2 = ellipse, larger = squarer (superellipse)
  const widthAt = (dy) => (dy >= b ? 0 : 2 * a * Math.pow(1 - Math.pow(dy / b, power), 1 / power));
  return {
    cx,
    cy,
    hh: b,
    maxW: 2 * a,
    padX,
    padY,
    widthAt,
    roomAt(dy, size) {
      return Math.max(0, widthAt(dy + this.padY * size) - 2 * this.padX * size);
    },
  };
}

/**
 * Shape from the free extent of every pixel row of a bubble (the flood fill
 * of the bubble interior that the cleaner stores as erase.rows), made
 * symmetric about (cx, cy).
 * @param rows { y, step, x0:[], x1:[] }  row i covers y+i*step .. y+(i+1)*step
 *             and is free from x0[i] to x1[i] (empty when x1 <= x0)
 * @param opts inset: margin kept to the bubble outline, as a fraction of the
 *             bubble's width / height; base: the original text box, which is
 *             usable right up to its edges whatever the fill says
 * @returns null when (cx, cy) is not inside the bubble
 */
export function rowsShape(rows, cx, cy, { padX = 0.18, padY = 0.1, inset = 0.035, base = null } = {}) {
  const n = rows.x0.length;
  const step = rows.step;
  const ci = Math.floor((cy - rows.y) / step);
  if (ci < 0 || ci >= n) return null;
  const half = (i) => (i < 0 || i >= n || rows.x1[i] <= rows.x0[i] ? 0 : Math.max(0, Math.min(cx - rows.x0[i], rows.x1[i] - cx)));
  // prof[j] = half width free for a band reaching j rows above and below the centre row
  const prof = [];
  let h = half(ci);
  for (let j = 0; h > 0 && j <= n; j++) {
    h = Math.min(h, half(ci - j), half(ci + j));
    if (h > 0) prof.push(h);
  }
  if (!prof.length) return null;
  const rawHH = (prof.length - 0.5) * step;
  const ix = step + inset * 2 * prof[0];
  const iy = step + inset * 2 * rawHH * 0.85;
  const profile = (dy) => {
    const j = Math.max(0, Math.ceil((dy + iy) / step - 0.5));
    return j < prof.length ? Math.max(0, 2 * (prof[j] - ix)) : 0;
  };
  const bhw = base ? Math.min(cx - base.x, base.x + base.w - cx) : 0;
  const bhh = base ? Math.min(cy - base.y, base.y + base.h - cy) : 0;
  const inBase = (dy) => (bhw > 0 && bhh > 0 && dy <= bhh ? 2 * bhw : 0);
  const hh = Math.max(rawHH - iy, bhh, 1);
  const maxW = Math.max(profile(0), inBase(0), 1);
  return {
    cx,
    cy,
    hh,
    maxW,
    padX,
    padY,
    widthAt: (dy) => Math.max(profile(dy), inBase(dy)),
    roomAt(dy, size) {
      return Math.max(profile(dy + this.padY * size) - 2 * this.padX * size, inBase(dy), 0);
    },
  };
}

/** The same shape, scaled about its centre (k < 1: how the text sits with room to spare). */
export function scaleShape(s, k) {
  return {
    ...s,
    hh: s.hh * k,
    maxW: s.maxW * k,
    widthAt: (dy) => s.widthAt(dy / k) * k,
    roomAt: (dy, size) => s.roomAt(dy / k, size / k) * k,
  };
}

/** The same shape, stretched about its centre (text that has to leave its bubble). */
export function growShape(s, gx, gy, W, H) {
  const limW = Math.max(8, 2 * Math.min(s.cx - 2, W - 2 - s.cx));
  const limH = Math.max(8, 2 * Math.min(s.cy - 2, H - 2 - s.cy));
  const g = {
    ...s,
    hh: Math.min(limH / 2, s.hh * gy),
    maxW: Math.min(limW, s.maxW * gx),
    padX: 0,
    padY: 0,
    grown: true,
    widthAt: (dy) => Math.min(limW, s.widthAt(dy / gy) * gx),
  };
  g.roomAt = (dy) => (dy <= g.hh ? g.widthAt(dy) : 0);
  return g;
}

/**
 * Vertical geometry of n lines of a face at a size, centred on y = 0.
 * @param face { cap, xh, asc, desc, lh } in units of the size; `top`/`bottom`
 *             are the ink extents of a line above/below its baseline
 */
export function lineBands(n, size, face) {
  const lh = face.lh * size;
  const top = face.top * size;
  const bot = face.bottom * size;
  const H = (n - 1) * lh + top + bot;
  const base = new Array(n);
  for (let k = 0; k < n; k++) base[k] = -H / 2 + top + k * lh;
  return { H, lh, top, bot, base };
}

function rooms(shape, n, size, face, uniform) {
  const g = lineBands(n, size, face);
  if (g.H > 2 * shape.hh - 2 * shape.padY * size + 0.5) return null;
  const max = new Array(n);
  let lo = Infinity;
  for (let k = 0; k < n; k++) {
    const dy = Math.max(Math.abs(g.base[k] - g.top), Math.abs(g.base[k] + g.bot));
    max[k] = shape.roomAt(dy, size);
    if (max[k] <= 0) return null;
    lo = Math.min(lo, max[k]);
  }
  // a rectangular block (columns of vertical text all start at the same height)
  if (uniform) max.fill(lo);
  return { g, max };
}

/** Does the text fit into the shape at this size (with any number of lines)? */
export function fits(m, shape, size, face, { uniform = false } = {}) {
  const k = size / m.at;
  if (m.widest * k > shape.maxW) return false;
  const lhpx = face.lh * size;
  const nMax = Math.min(m.chunks.length, Math.max(1, Math.floor((2 * shape.hh - (face.top + face.bottom) * size) / lhpx) + 1));
  // fewest lines that could hold the text at all
  const nMin = Math.max(1, Math.ceil((m.total * k) / shape.maxW));
  for (let n = nMin; n <= nMax; n++) {
    const r = rooms(shape, n, size, face, uniform);
    if (!r) break; // more lines only get taller
    if (greedyFits(m, r.max, k)) return true;
  }
  return false;
}

/** Largest size in [lo, hi] (steps of 0.5) at which the text fits; 0 if none. */
export function maxFit(m, shape, face, lo, hi, opts) {
  if (hi < lo) hi = lo;
  if (fits(m, shape, hi, face, opts)) return hi;
  if (!fits(m, shape, lo, face, opts)) return 0;
  let a = Math.round(lo * 2);
  let b = Math.round(hi * 2);
  while (b - a > 1) {
    const mid = (a + b) >> 1;
    if (fits(m, shape, mid / 2, face, opts)) a = mid;
    else b = mid;
  }
  return a / 2;
}

/**
 * Set the text at a size.
 * @returns { lines:[{text, y, w}], size, n, tight, score, H } with y = baseline
 *          relative to the shape centre, or null when it does not fit
 */
export function compose(units, m, shape, size, face, { lineBias = 0.035, tall = 1.3, uniform = false } = {}) {
  const k = size / m.at;
  const lhpx = face.lh * size;
  const nMax = Math.min(units.length, Math.max(1, Math.floor((2 * shape.hh - (face.top + face.bottom) * size) / lhpx) + 1));
  const nMin = Math.max(1, Math.ceil((m.total * k) / shape.maxW));
  let best = null;
  for (let n = nMin; n <= nMax; n++) {
    const r = rooms(shape, n, size, face, uniform);
    if (!r) break;
    if (!greedyFits(m, r.max, k)) continue;
    // every line equally full: targets proportional to the room at its height
    let sum = 0;
    for (const w of r.max) sum += w;
    const fill = Math.min(1, (m.total * k) / sum);
    const target = r.max.map((w) => w * fill);
    const br = breakLines(units, m, k, target, r.max);
    if (!br) continue;
    let tx = 0;
    for (let i = 0; i < n; i++) tx = Math.max(tx, br.widths[i] / r.max[i]);
    const ty = r.g.H / Math.max(1, 2 * shape.hh - 2 * shape.padY * size);
    // even margins all round; a block may be a little wider than tall for its bubble
    // breaks in places a letterer would avoid (inside a word, before a particle, hyphens)
    let bad = 0;
    for (let i = 1; i < n; i++) if (units[br.breaks[i]].pen >= 1.8) bad++;
    if (n > 1) for (let i = 0; i < n; i++) if ((i + 1 < n ? br.breaks[i + 1] : units.length) - br.breaks[i] === 1 && units[br.breaks[i]].weak) bad++; // "THE" alone on a line
    const score = Math.max(tx, tall * ty) + br.cost * 0.9 + lineBias * (n - 1) + 0.22 * bad;
    if (!best || score < best.score) {
      const lines = [];
      for (let i = 0; i < n; i++) {
        const to = i + 1 < n ? br.breaks[i + 1] : units.length;
        lines.push({ text: lineText(units, br.breaks[i], to), from: br.breaks[i], to, y: r.g.base[i], w: br.widths[i] });
      }
      best = { lines, size, n, tight: Math.max(tx, ty), score, bad, H: r.g.H, top: r.g.top, bot: r.g.bot };
    }
    if (n > nMin + 7) break;
  }
  return best;
}
