// Speech-bubble geometry: grows the region of bubble-coloured pixels around a
// text box and describes its shape. Shared by the detector (at detector
// resolution, to tell bubbles from captions and free text) and the cleaner
// (at page resolution, to tell the typesetter where text may go).
//
// Everything works on a coarse grid of square cells (at most `maxCells` per
// side) so the cost does not depend on the page resolution.

/**
 * @param img  RGBA image { data, width, height }
 * @param box  { x, y, w, h } text box in image pixels; always part of the region
 * @param bg   [r, g, b] bubble colour
 * @param opts tol      per-channel colour tolerance (default 30)
 *             reachX/Y how far beyond the box to look, in pixels
 *             maxCells grid size limit (default 240)
 *             walls    boxes that the region may not enter (other text blocks)
 *             clip     { x, y, w, h }: the region stays inside this rectangle
 *             open     pixels: parts of the region narrower than about twice
 *                      this are cut off (gutter strips, bubble tails, the
 *                      neck between two joined bubbles)
 *             pass     (x, y) => truthy for pixels that count as bubble
 *                      whatever their colour (text that is still on the page)
 * @returns null when the window is degenerate, else
 *   { f, gw, gh, x0, y0, grid }  grid cells: 2 = region, 1 = bubble-coloured
 *                                but not connected, 0 = anything else
 *   cells   number of region cells
 *   bbox    { x, y, w, h } of the region in pixels
 *   fill    region area / bbox area (ellipse ~0.79, rectangle ~1)
 *   leak    fraction of the window border that the region touches
 *           (large when the "bubble" is really open background)
 *   edges   { left, right, top, bottom } fraction of each window side touched
 */
export function growRegion(img, box, bg, opts = {}) {
  const { width: W, height: H, data } = img;
  const tol = opts.tol ?? 30;
  const reachX = opts.reachX ?? Math.max(box.w, box.h) * 1.15 + 8;
  const reachY = opts.reachY ?? box.h * 0.6 + box.w * 0.4 + 8;
  const maxCells = opts.maxCells ?? 240;
  const pass = opts.pass || null;
  const wx0 = Math.max(0, Math.floor(box.x - reachX));
  const wy0 = Math.max(0, Math.floor(box.y - reachY));
  const wx1 = Math.min(W, Math.ceil(box.x + box.w + reachX));
  const wy1 = Math.min(H, Math.ceil(box.y + box.h + reachY));
  const f = Math.max(1, Math.ceil(Math.max(wx1 - wx0, wy1 - wy0) / maxCells));
  const gw = Math.floor((wx1 - wx0) / f);
  const gh = Math.floor((wy1 - wy0) / f);
  if (gw < 3 || gh < 3) return null;

  const b0 = bg[0];
  const b1 = bg[1];
  const b2 = bg[2];
  const near = (x, y) => {
    const i = (y * W + x) * 4;
    const d0 = data[i] - b0;
    const d1 = data[i + 1] - b1;
    const d2 = data[i + 2] - b2;
    if (d0 < tol && d0 > -tol && d1 < tol && d1 > -tol && d2 < tol && d2 > -tol) return true;
    return pass ? !!pass(x, y) : false;
  };
  const grid = new Uint8Array(gw * gh);
  const h1 = Math.max(0, (f >> 1) - 1);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const px = wx0 + gx * f;
      const py = wy0 + gy * f;
      if (f === 1) {
        grid[gy * gw + gx] = near(px, py) ? 1 : 0;
        continue;
      }
      const x2 = Math.min(W - 1, px + f - 1);
      const y2 = Math.min(H - 1, py + f - 1);
      grid[gy * gw + gx] = near(px, py) && near(x2, py) && near(px, y2) && near(x2, y2) && near(Math.min(W - 1, px + h1), Math.min(H - 1, py + h1)) ? 1 : 0;
    }
  }
  const toG = (x, y) => [Math.floor((x - wx0) / f), Math.floor((y - wy0) / f)];
  if (opts.clip) {
    // nothing outside the clip rectangle (the panel) can be part of the bubble
    const c = opts.clip;
    const ax = Math.ceil((c.x - wx0) / f);
    const ay = Math.ceil((c.y - wy0) / f);
    const bx = Math.floor((c.x + c.w - wx0) / f);
    const by = Math.floor((c.y + c.h - wy0) / f);
    for (let gy = 0; gy < gh; gy++) {
      const outY = gy < ay || gy >= by;
      for (let gx = 0; gx < gw; gx++) if (outY || gx < ax || gx >= bx) grid[gy * gw + gx] = 0;
    }
  }
  for (const o of opts.walls || []) {
    const [ax, ay] = toG(o.x - 2, o.y - 2);
    const [bx, by] = toG(o.x + o.w + 2, o.y + o.h + 2);
    for (let gy = Math.max(0, ay); gy <= Math.min(gh - 1, by); gy++) for (let gx = Math.max(0, ax); gx <= Math.min(gw - 1, bx); gx++) grid[gy * gw + gx] = 0;
  }
  // the text box itself is always usable; flood-fill outwards from it
  const [sx0, sy0] = toG(box.x, box.y);
  const [sx1, sy1] = toG(box.x + box.w - 1, box.y + box.h - 1);
  const bx0 = Math.max(0, sx0);
  const by0 = Math.max(0, sy0);
  const bx1 = Math.min(gw - 1, sx1);
  const by1 = Math.min(gh - 1, sy1);
  const stack = new Int32Array(gw * gh);
  let cells = 0;
  let minX = gw;
  let minY = gh;
  let maxX = -1;
  let maxY = -1;
  const flood = () => {
    let sp = 0;
    cells = 0;
    minX = gw;
    minY = gh;
    maxX = -1;
    maxY = -1;
    for (let gy = by0; gy <= by1; gy++) {
      for (let gx = bx0; gx <= bx1; gx++) {
        grid[gy * gw + gx] = 2;
        stack[sp++] = gy * gw + gx;
      }
    }
    while (sp) {
      const g = stack[--sp];
      const gx = g % gw;
      const gy = (g - gx) / gw;
      cells++;
      if (gx < minX) minX = gx;
      if (gx > maxX) maxX = gx;
      if (gy < minY) minY = gy;
      if (gy > maxY) maxY = gy;
      if (gx > 0 && grid[g - 1] === 1) (grid[g - 1] = 2), (stack[sp++] = g - 1);
      if (gx < gw - 1 && grid[g + 1] === 1) (grid[g + 1] = 2), (stack[sp++] = g + 1);
      if (gy > 0 && grid[g - gw] === 1) (grid[g - gw] = 2), (stack[sp++] = g - gw);
      if (gy < gh - 1 && grid[g + gw] === 1) (grid[g + gw] = 2), (stack[sp++] = g + gw);
    }
  };
  flood();
  const r = Math.min(8, Math.round((opts.open || 0) / f));
  if (r >= 1 && cells) {
    // Opening: drop everything narrower than 2r+1 cells (a gap between two
    // bubbles, a strip of gutter, the bubble's tail), then keep what is still
    // connected to the text box.
    const n = gw * gh;
    const a = new Uint8Array(n);
    const b = new Uint8Array(n);
    // erosion, rows then columns (cells outside the window count as not region)
    for (let gy = 0; gy < gh; gy++) {
      const row = gy * gw;
      let run = 0;
      for (let gx = 0; gx < gw; gx++) {
        run = grid[row + gx] === 2 ? run + 1 : 0;
        if (run >= 2 * r + 1) a[row + gx - r] = 1;
      }
    }
    for (let gx = 0; gx < gw; gx++) {
      let run = 0;
      for (let gy = 0; gy < gh; gy++) {
        run = a[gy * gw + gx] ? run + 1 : 0;
        if (run >= 2 * r + 1) b[(gy - r) * gw + gx] = 1;
      }
    }
    // dilation back
    a.fill(0);
    for (let gy = 0; gy < gh; gy++) {
      const row = gy * gw;
      for (let gx = 0; gx < gw; gx++) {
        if (!b[row + gx]) continue;
        for (let k = Math.max(0, gx - r); k <= Math.min(gw - 1, gx + r); k++) a[row + k] = 1;
      }
    }
    b.fill(0);
    for (let gy = 0; gy < gh; gy++) {
      const row = gy * gw;
      for (let gx = 0; gx < gw; gx++) {
        if (!a[row + gx]) continue;
        for (let k = Math.max(0, gy - r); k <= Math.min(gh - 1, gy + r); k++) b[k * gw + gx] = 1;
      }
    }
    for (let g = 0; g < n; g++) if (grid[g] === 2) grid[g] = b[g] ? 1 : 3;
    flood();
    for (let g = 0; g < n; g++) if (grid[g] === 3) grid[g] = 1;
  }
  if (!cells) return null;
  let top = 0;
  let bottom = 0;
  let left = 0;
  let right = 0;
  for (let gx = 0; gx < gw; gx++) {
    if (grid[gx] === 2) top++;
    if (grid[(gh - 1) * gw + gx] === 2) bottom++;
  }
  for (let gy = 0; gy < gh; gy++) {
    if (grid[gy * gw] === 2) left++;
    if (grid[gy * gw + gw - 1] === 2) right++;
  }
  // window sides that coincide with the image border are not leaks: a bubble
  // cut by the page edge is still a bubble
  const edges = { left: wx0 > 0 ? left / gh : 0, right: wx1 < W ? right / gh : 0, top: wy0 > 0 ? top / gw : 0, bottom: wy1 < H ? bottom / gw : 0 };
  const leak = ((wx0 > 0 ? left : 0) + (wx1 < W ? right : 0) + (wy0 > 0 ? top : 0) + (wy1 < H ? bottom : 0)) / (2 * (gw + gh));
  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  return {
    f,
    gw,
    gh,
    x0: wx0,
    y0: wy0,
    grid,
    cells,
    bbox: { x: wx0 + minX * f, y: wy0 + minY * f, w: bw * f, h: bh * f },
    fill: cells / (bw * bh),
    leak,
    edges,
  };
}

/**
 * Per-row free extent of a region around a point: in every grid row the run of
 * region cells that continues the run of the row before it, starting from the
 * row of (cx, cy). Rows the region does not reach are empty (x1 <= x0).
 * @returns { y, step, x0: Int32Array, x1: Int32Array } in pixels; row i covers
 *          y + i*step .. y + (i+1)*step, free from x0[i] to x1[i] (exclusive)
 */
export function regionRows(region, cx, cy) {
  const { f, gw, gh, grid } = region;
  const gcx = Math.max(0, Math.min(gw - 1, Math.floor((cx - region.x0) / f)));
  const gcy = Math.max(0, Math.min(gh - 1, Math.floor((cy - region.y0) / f)));
  const a = new Int32Array(gh).fill(0);
  const b = new Int32Array(gh).fill(0); // exclusive; a >= b means empty
  const runAt = (gy, lo, hi, prefer) => {
    // the region run in row gy that overlaps [lo, hi) the most (nearest to prefer on ties)
    let best = null;
    let x = 0;
    const row = gy * gw;
    while (x < gw) {
      if (grid[row + x] !== 2) {
        x++;
        continue;
      }
      let e = x;
      while (e < gw && grid[row + e] === 2) e++;
      const ov = Math.min(e, hi) - Math.max(x, lo);
      if (ov > 0) {
        const hit = prefer >= x && prefer < e ? 1 : 0;
        if (!best || hit > best.hit || (hit === best.hit && ov > best.ov)) best = { x, e, ov, hit };
      }
      x = e;
    }
    return best;
  };
  const first = runAt(gcy, 0, gw, gcx);
  if (!first) return { y: region.y0, step: f, x0: a, x1: b };
  a[gcy] = first.x;
  b[gcy] = first.e;
  for (const dir of [-1, 1]) {
    let lo = first.x;
    let hi = first.e;
    for (let gy = gcy + dir; gy >= 0 && gy < gh; gy += dir) {
      const r = runAt(gy, lo, hi, gcx);
      if (!r) break;
      a[gy] = r.x;
      b[gy] = r.e;
      lo = r.x;
      hi = r.e;
    }
  }
  const x0 = new Int32Array(gh);
  const x1 = new Int32Array(gh);
  for (let gy = 0; gy < gh; gy++) {
    x0[gy] = region.x0 + a[gy] * f;
    x1[gy] = region.x0 + b[gy] * f;
  }
  return { y: region.y0, step: f, x0, x1 };
}

/** Bounding box of the non-empty rows. */
export function rowsBBox(rows) {
  let xa = Infinity;
  let xb = -Infinity;
  let ia = -1;
  let ib = -1;
  for (let i = 0; i < rows.x0.length; i++) {
    if (rows.x1[i] <= rows.x0[i]) continue;
    if (ia < 0) ia = i;
    ib = i;
    if (rows.x0[i] < xa) xa = rows.x0[i];
    if (rows.x1[i] > xb) xb = rows.x1[i];
  }
  if (ia < 0) return null;
  return { x: xa, y: rows.y + ia * rows.step, w: xb - xa, h: (ib - ia + 1) * rows.step };
}

/**
 * Largest axis-aligned rectangle inside the row extents that contains the
 * point (cx, cy) (or, when no rectangle contains it, the largest anywhere).
 */
export function innerRect(rows, cx, cy) {
  const n = rows.x0.length;
  const ci = Math.floor((cy - rows.y) / rows.step);
  let best = null;
  let bestAny = null;
  for (let i = 0; i < n; i++) {
    if (rows.x1[i] <= rows.x0[i]) continue;
    let lo = -Infinity;
    let hi = Infinity;
    for (let j = i; j < n; j++) {
      if (rows.x1[j] <= rows.x0[j]) break;
      if (rows.x0[j] > lo) lo = rows.x0[j];
      if (rows.x1[j] < hi) hi = rows.x1[j];
      if (hi <= lo) break;
      const area = (hi - lo) * (j - i + 1) * rows.step;
      const r = { x: lo, y: rows.y + i * rows.step, w: hi - lo, h: (j - i + 1) * rows.step, area };
      if (!bestAny || area > bestAny.area) bestAny = r;
      if (i <= ci && j >= ci && lo <= cx && hi >= cx && (!best || area > best.area)) best = r;
    }
  }
  const r = best || bestAny;
  if (!r) return null;
  return { x: r.x, y: r.y, w: r.w, h: r.h };
}

/**
 * Largest axis-aligned ellipse with the centre and aspect of `rect` that stays
 * inside the row extents (an elliptical bubble gives back the bubble itself, a
 * rectangular one the ellipse inscribed in the rectangle).
 */
export function innerEllipse(rows, rect) {
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  const fits = (k) => {
    const rx = (rect.w / 2) * k;
    const ry = (rect.h / 2) * k;
    const ia = Math.floor((cy - ry - rows.y) / rows.step);
    const ib = Math.ceil((cy + ry - rows.y) / rows.step) - 1;
    if (ia < 0 || ib >= rows.x0.length) return false;
    for (let i = ia; i <= ib; i++) {
      // widest point of the ellipse inside this row
      const ya = rows.y + i * rows.step;
      const yb = ya + rows.step;
      const dy = cy >= ya && cy <= yb ? 0 : Math.min(Math.abs(ya - cy), Math.abs(yb - cy));
      const t = 1 - (dy * dy) / (ry * ry);
      if (t <= 0) continue;
      const half = rx * Math.sqrt(t);
      if (rows.x1[i] <= rows.x0[i] || cx - half < rows.x0[i] - 0.5 || cx + half > rows.x1[i] + 0.5) return false;
    }
    return true;
  };
  let lo = 1;
  let hi = Math.SQRT2 * 1.06;
  if (!fits(lo)) return { cx, cy, rx: rect.w / 2, ry: rect.h / 2 };
  for (let it = 0; it < 7; it++) {
    const mid = (lo + hi) / 2;
    if (fits(mid)) lo = mid;
    else hi = mid;
  }
  return { cx, cy, rx: (rect.w / 2) * lo, ry: (rect.h / 2) * lo };
}
