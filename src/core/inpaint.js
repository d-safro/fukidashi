// Hole filling for the cleaner. Dependency-free and windowed: every function
// works on a small rectangle of the page, so the cost follows the size of the
// lettering, not the size of the page.
//
//   boxDilate()      square dilation of a 0/1 map
//   label()          8-connected components of a 0/1 map
//   membraneFill()   smooth (harmonic) interpolation of unknown pixels from the
//                    known ones around them: continues flat colour and
//                    gradients exactly, blurs anything else
//   noiseLevel()     how grainy the known pixels are
//   findShifts()     for textured backgrounds: displacements at which the
//                    surroundings repeat (a whole number of screentone
//                    periods) or, failing that, simply nearby clean patches
//   detailSampler()  fine detail (pixel minus local mean) of source pixels,
//                    added on top of the membrane so that the fill carries the
//                    same grain as its surroundings

/** Square dilation by r pixels (separable, linear time). */
export function boxDilate(src, w, h, r) {
  if (r <= 0) return src.slice();
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let until = -1; // last x still covered by a set pixel
    // forward: pixel x is set if a set source pixel lies in [x - r, x + r]
    let next = 0; // scan pointer for set pixels ahead
    for (let x = 0; x < w; x++) {
      while (next < w && next <= x + r) {
        if (src[row + next]) until = next + r;
        next++;
      }
      if (until >= x) tmp[row + x] = 1;
    }
  }
  for (let x = 0; x < w; x++) {
    let until = -1;
    let next = 0;
    for (let y = 0; y < h; y++) {
      while (next < h && next <= y + r) {
        if (tmp[next * w + x]) until = next + r;
        next++;
      }
      if (until >= y) out[y * w + x] = 1;
    }
  }
  return out;
}

/**
 * 8-connected components.
 * @returns { labels: Int32Array (0 = background), count, x0, y0, x1, y1, area } (arrays indexed by label)
 */
export function label(bin, w, h) {
  const labels = new Int32Array(w * h);
  const stack = new Int32Array(w * h);
  const x0 = [0];
  const y0 = [0];
  const x1 = [0];
  const y1 = [0];
  const area = [0];
  let count = 0;
  for (let i0 = 0; i0 < w * h; i0++) {
    if (!bin[i0] || labels[i0]) continue;
    const id = ++count;
    let sp = 0;
    stack[sp++] = i0;
    labels[i0] = id;
    let a = 0;
    let ax = w;
    let ay = h;
    let bx = -1;
    let by = -1;
    while (sp) {
      const i = stack[--sp];
      const x = i % w;
      const y = (i - x) / w;
      a++;
      if (x < ax) ax = x;
      if (x > bx) bx = x;
      if (y < ay) ay = y;
      if (y > by) by = y;
      for (let dy = y > 0 ? -1 : 0; dy <= (y < h - 1 ? 1 : 0); dy++) {
        for (let dx = x > 0 ? -1 : 0; dx <= (x < w - 1 ? 1 : 0); dx++) {
          const j = i + dy * w + dx;
          if (bin[j] && !labels[j]) {
            labels[j] = id;
            stack[sp++] = j;
          }
        }
      }
    }
    x0.push(ax);
    y0.push(ay);
    x1.push(bx);
    y1.push(by);
    area.push(a);
  }
  return { labels, count, x0, y0, x1, y1, area };
}

/**
 * Smooth fill. `col` is a Float32Array(3 * w * h) holding the colours of the
 * known pixels (anything at unknown pixels is ignored); unknown pixels are
 * overwritten with a membrane stretched between the known ones.
 * Pull-push pyramid for the far field, a few relaxation sweeps per level for
 * smoothness.
 */
export function membraneFill(col, unknown, w, h, sweeps = 4) {
  // level 0 works in place on `col`
  let lv = { w, h, c: col, k: new Uint8Array(w * h) };
  let any = false;
  for (let i = 0; i < w * h; i++) {
    if (unknown[i]) any = true;
    else lv.k[i] = 1;
  }
  if (!any) return col;
  const pyr = [lv];
  while (lv.w > 1 || lv.h > 1) {
    const nw = (lv.w + 1) >> 1;
    const nh = (lv.h + 1) >> 1;
    const nx = { w: nw, h: nh, c: new Float32Array(nw * nh * 3), k: new Uint8Array(nw * nh) };
    const cnt = new Uint8Array(nw * nh);
    for (let y = 0; y < lv.h; y++) {
      const prow = (y >> 1) * nw;
      for (let x = 0; x < lv.w; x++) {
        const g = y * lv.w + x;
        if (!lv.k[g]) continue;
        const p = prow + (x >> 1);
        nx.c[p * 3] += lv.c[g * 3];
        nx.c[p * 3 + 1] += lv.c[g * 3 + 1];
        nx.c[p * 3 + 2] += lv.c[g * 3 + 2];
        cnt[p]++;
      }
    }
    let unknownLeft = false;
    for (let p = 0; p < nw * nh; p++) {
      const n = cnt[p];
      if (!n) {
        unknownLeft = true;
        continue;
      }
      nx.c[p * 3] /= n;
      nx.c[p * 3 + 1] /= n;
      nx.c[p * 3 + 2] /= n;
      nx.k[p] = 1;
    }
    pyr.push(nx);
    lv = nx;
    if (!unknownLeft) break;
  }
  // the coarsest level may still have holes if nothing at all is known
  const top = pyr[pyr.length - 1];
  for (let p = 0; p < top.w * top.h; p++) if (!top.k[p]) (top.c[p * 3] = top.c[p * 3 + 1] = top.c[p * 3 + 2] = 255), (top.k[p] = 1);
  for (let l = pyr.length - 2; l >= 0; l--) {
    const a = pyr[l];
    const b = pyr[l + 1];
    const todo = [];
    for (let y = 0; y < a.h; y++) {
      for (let x = 0; x < a.w; x++) {
        const g = y * a.w + x;
        if (a.k[g]) continue;
        // bilinear from the coarser level (cell centres)
        const fx = Math.max(0, Math.min(b.w - 1, (x + 0.5) / 2 - 0.5));
        const fy = Math.max(0, Math.min(b.h - 1, (y + 0.5) / 2 - 0.5));
        const xa = fx | 0;
        const ya = fy | 0;
        const xb = Math.min(b.w - 1, xa + 1);
        const yb = Math.min(b.h - 1, ya + 1);
        const tx = fx - xa;
        const ty = fy - ya;
        const p00 = (ya * b.w + xa) * 3;
        const p01 = (ya * b.w + xb) * 3;
        const p10 = (yb * b.w + xa) * 3;
        const p11 = (yb * b.w + xb) * 3;
        for (let c = 0; c < 3; c++) {
          a.c[g * 3 + c] = (b.c[p00 + c] * (1 - tx) + b.c[p01 + c] * tx) * (1 - ty) + (b.c[p10 + c] * (1 - tx) + b.c[p11 + c] * tx) * ty;
        }
        todo.push(g);
      }
    }
    const n = todo.length;
    if (!n) continue;
    const aw = a.w;
    const ah = a.h;
    const c = a.c;
    for (let it = 0; it < sweeps; it++) {
      // alternate the direction so information travels both ways
      for (let q = 0; q < n; q++) {
        const g = it & 1 ? todo[n - 1 - q] : todo[q];
        const x = g % aw;
        const y = (g - x) / aw;
        const l3 = (x > 0 ? g - 1 : g) * 3;
        const r3 = (x < aw - 1 ? g + 1 : g) * 3;
        const u3 = (y > 0 ? g - aw : g) * 3;
        const d3 = (y < ah - 1 ? g + aw : g) * 3;
        const g3 = g * 3;
        c[g3] = (c[l3] + c[r3] + c[u3] + c[d3]) * 0.25;
        c[g3 + 1] = (c[l3 + 1] + c[r3 + 1] + c[u3 + 1] + c[d3 + 1]) * 0.25;
        c[g3 + 2] = (c[l3 + 2] + c[r3 + 2] + c[u3 + 2] + c[d3 + 2]) * 0.25;
      }
    }
  }
  return col;
}

const lumaAt = (data, i) => 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];

// High-pass of the page at (x, y): luma minus the mean of four neighbours two
// pixels away. Zero on flat colour and on gradients, large on grain and tone.
function highPass(data, W, H, x, y) {
  if (x < 2 || y < 2 || x >= W - 2 || y >= H - 2) return 0;
  const i = (y * W + x) * 4;
  return lumaAt(data, i) - (lumaAt(data, i - 8) + lumaAt(data, i + 8) + lumaAt(data, i - 8 * W) + lumaAt(data, i + 8 * W)) * 0.25;
}

/**
 * Grain of the background: robust standard deviation of the high-pass over
 * the given sample points ([x0, y0, x1, y1, ...] page coordinates).
 */
export function noiseLevel(page, pts) {
  const n = pts.length >> 1;
  if (n < 8) return 0;
  const v = new Float32Array(n);
  for (let k = 0; k < n; k++) v[k] = Math.abs(highPass(page.data, page.width, page.height, pts[2 * k], pts[2 * k + 1]));
  v.sort();
  // median absolute value -> sigma; the high-pass of white noise has variance 1.25 sigma^2
  return (v[n >> 1] * 1.4826) / Math.sqrt(1.25);
}

/**
 * Where detail could be copied from: one candidate displacement per
 * direction (up, down, left, right of the hole), each nudged to the nearby
 * offset at which the surroundings repeat best.
 * @param page   RGBA page
 * @param pts    known sample points around the hole ([x, y, ...])
 * @param box    { x, y, w, h } bounding box of the hole
 * @param usable (x, y) => true if that page pixel is clean background
 * @returns [{ dx, dy, score, periodic }]: score ~1.4 means the source is
 *          unrelated grain, well below 1 that the pattern lines up
 *          (periodic: a screentone that continues exactly)
 */
export function findShifts(page, pts, box, usable, search = 8) {
  const { width: W, height: H, data } = page;
  const n = pts.length >> 1;
  if (n < 16) return [];
  const ref = new Float32Array(n);
  let base = 0;
  for (let k = 0; k < n; k++) {
    ref[k] = highPass(data, W, H, pts[2 * k], pts[2 * k + 1]);
    base += Math.abs(ref[k]);
  }
  base = base / n + 1e-3;
  const gap = 6;
  const dirs = [
    [0, -(box.h + gap)],
    [0, box.h + gap],
    [-(box.w + gap), 0],
    [box.w + gap, 0],
  ];
  const out = [];
  for (const [bx, by] of dirs) {
    let local = null;
    for (let ddy = -search; ddy <= search; ddy++) {
      for (let ddx = -search; ddx <= search; ddx++) {
        const dx = bx + ddx;
        const dy = by + ddy;
        let sum = 0;
        let cnt = 0;
        for (let k = 0; k < n; k++) {
          const qx = pts[2 * k] + dx;
          const qy = pts[2 * k + 1] + dy;
          if (qx < 2 || qy < 2 || qx >= W - 2 || qy >= H - 2 || !usable(qx, qy)) continue;
          sum += Math.abs(ref[k] - highPass(data, W, H, qx, qy));
          cnt++;
        }
        if (cnt < n * 0.5) continue;
        // a small preference for the plain shift, so grain does not wander
        const score = sum / cnt / base + (ddx || ddy ? 0.02 : 0);
        if (!local || score < local.score) local = { dx, dy, score };
      }
    }
    if (local) out.push({ dx: local.dx, dy: local.dy, score: local.score, periodic: local.score < 0.6 });
  }
  return out;
}

/** Mean luma of a 13x13 neighbourhood, from 25 samples; -1 when it leaves the page or hits unusable pixels. */
export function sparseMean(page, x, y, usable) {
  const { width: W, height: H, data } = page;
  let sum = 0;
  for (let dy = -6; dy <= 6; dy += 3) {
    for (let dx = -6; dx <= 6; dx += 3) {
      const qx = x + dx;
      const qy = y + dy;
      if (qx < 0 || qy < 0 || qx >= W || qy >= H || !usable(qx, qy)) return -1;
      sum += lumaAt(data, (qy * W + qx) * 4);
    }
  }
  return sum / 25;
}

/**
 * Fine detail of the page around a rectangle: per pixel, colour minus the
 * mean of the (2r+1)^2 box around it.
 * @returns (x, y, out) => writes detail to out[0..2] and the local mean to
 *          out[3..5]; x, y in page coordinates inside the rectangle
 */
export function detailSampler(page, rect, r = 3) {
  const { width: W, height: H, data } = page;
  const x0 = Math.max(0, rect.x - r);
  const y0 = Math.max(0, rect.y - r);
  const x1 = Math.min(W, rect.x + rect.w + r);
  const y1 = Math.min(H, rect.y + rect.h + r);
  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= 0 || h <= 0) return null;
  // integral images per channel (taken now: the page is painted afterwards)
  const w1 = w + 1;
  const I = [new Float64Array(w1 * (h + 1)), new Float64Array(w1 * (h + 1)), new Float64Array(w1 * (h + 1))];
  const copy = new Uint8ClampedArray(w * h * 3);
  for (let y = 0; y < h; y++) {
    let r0 = 0;
    let r1 = 0;
    let r2 = 0;
    const src = ((y0 + y) * W + x0) * 4;
    const up = y * w1;
    const cur = up + w1;
    for (let x = 0; x < w; x++) {
      const a = data[src + x * 4];
      const b = data[src + x * 4 + 1];
      const c = data[src + x * 4 + 2];
      const o = (y * w + x) * 3;
      copy[o] = a;
      copy[o + 1] = b;
      copy[o + 2] = c;
      r0 += a;
      r1 += b;
      r2 += c;
      I[0][cur + x + 1] = I[0][up + x + 1] + r0;
      I[1][cur + x + 1] = I[1][up + x + 1] + r1;
      I[2][cur + x + 1] = I[2][up + x + 1] + r2;
    }
  }
  return (x, y, out) => {
    if (x < x0 || y < y0 || x >= x1 || y >= y1) return false;
    const ax = Math.max(0, x - r - x0);
    const ay = Math.max(0, y - r - y0);
    const bx = Math.min(w, x + r + 1 - x0);
    const by = Math.min(h, y + r + 1 - y0);
    const n = (bx - ax) * (by - ay);
    const o = ((y - y0) * w + x - x0) * 3;
    for (let c = 0; c < 3; c++) {
      const S = I[c];
      const mean = (S[by * w1 + bx] - S[ay * w1 + bx] - S[by * w1 + ax] + S[ay * w1 + ax]) / n;
      out[c] = copy[o + c] - mean;
      out[3 + c] = mean;
    }
    return true;
  };
}

/**
 * Local mean of the known pixels: for every pixel, the average colour of the
 * known pixels in the (2r+1)^2 box around it (the pixel's own colour when the
 * box holds none). `col` is Float32Array(3*w*h); returns a new array.
 */
export function knownMean(col, unknown, w, h, r = 3) {
  const w1 = w + 1;
  const I = [new Float64Array(w1 * (h + 1)), new Float64Array(w1 * (h + 1)), new Float64Array(w1 * (h + 1))];
  const N = new Int32Array(w1 * (h + 1));
  for (let y = 0; y < h; y++) {
    let r0 = 0;
    let r1 = 0;
    let r2 = 0;
    let rn = 0;
    const up = y * w1;
    const cur = up + w1;
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!unknown[i]) {
        r0 += col[i * 3];
        r1 += col[i * 3 + 1];
        r2 += col[i * 3 + 2];
        rn++;
      }
      I[0][cur + x + 1] = I[0][up + x + 1] + r0;
      I[1][cur + x + 1] = I[1][up + x + 1] + r1;
      I[2][cur + x + 1] = I[2][up + x + 1] + r2;
      N[cur + x + 1] = N[up + x + 1] + rn;
    }
  }
  const out = new Float32Array(col.length);
  for (let y = 0; y < h; y++) {
    const ay = Math.max(0, y - r);
    const by = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const ax = Math.max(0, x - r);
      const bx = Math.min(w, x + r + 1);
      const a = ay * w1 + ax;
      const b = ay * w1 + bx;
      const c = by * w1 + ax;
      const d = by * w1 + bx;
      const n = N[d] - N[b] - N[c] + N[a];
      const i = (y * w + x) * 3;
      if (!n) {
        out[i] = col[i];
        out[i + 1] = col[i + 1];
        out[i + 2] = col[i + 2];
        continue;
      }
      out[i] = (I[0][d] - I[0][b] - I[0][c] + I[0][a]) / n;
      out[i + 1] = (I[1][d] - I[1][b] - I[1][c] + I[1][a]) / n;
      out[i + 2] = (I[2][d] - I[2][b] - I[2][c] + I[2][a]) / n;
    }
  }
  return out;
}
