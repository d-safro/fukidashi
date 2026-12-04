// Removes the original lettering and works out where the translation can go.
//
//  eraseBlock()  paints over the (dilated) text mask: a flat fill inside plain
//                speech bubbles, a smooth push-pull inpaint over artwork.
//  findAreas()   flood-fills the bubble interior around a block and returns
//                candidate rectangles for the typesetter to choose from.
import { luma, median } from './image.js';

function maskReader(mask) {
  const s = mask.scale;
  const ox = mask.ox || 0; // tile offset in page pixels
  const oy = mask.oy || 0;
  return (x, y) => {
    const mx = ((x - ox) * s) | 0;
    const my = ((y - oy) * s) | 0;
    if (mx < 0 || my < 0 || mx >= mask.width || my >= mask.height) return 0;
    return mask.data[my * mask.width + mx];
  };
}

// Smoothly fills masked pixels from their surroundings (pull-push pyramid).
function inpaint(page, mAt, x0, y0, x1, y1) {
  const { width: W, data } = page;
  const w = x1 - x0;
  const h = y1 - y0;
  const f = Math.max(1, Math.ceil(Math.max(w, h) / 192));
  const gw = Math.ceil(w / f);
  const gh = Math.ceil(h / f);
  // level 0: mean colour of the known pixels in each cell
  let lvl = { w: gw, h: gh, c: new Float32Array(gw * gh * 3), k: new Float32Array(gw * gh) };
  for (let y = y0; y < y1; y++) {
    const gy = ((y - y0) / f) | 0;
    for (let x = x0; x < x1; x++) {
      if (mAt(x, y)) continue;
      const g = gy * gw + (((x - x0) / f) | 0);
      const i = (y * W + x) * 4;
      lvl.c[g * 3] += data[i];
      lvl.c[g * 3 + 1] += data[i + 1];
      lvl.c[g * 3 + 2] += data[i + 2];
      lvl.k[g]++;
    }
  }
  const full = f * f;
  for (let g = 0; g < gw * gh; g++) {
    const n = lvl.k[g];
    if (n >= Math.max(1, full * 0.5)) {
      lvl.c[g * 3] /= n;
      lvl.c[g * 3 + 1] /= n;
      lvl.c[g * 3 + 2] /= n;
      lvl.k[g] = 1;
    } else {
      lvl.c[g * 3] = lvl.c[g * 3 + 1] = lvl.c[g * 3 + 2] = 0;
      lvl.k[g] = 0;
    }
  }
  const unknown0 = lvl.k.slice();
  // pull: build coarser levels from known cells only
  const pyr = [lvl];
  while (lvl.w > 1 || lvl.h > 1) {
    const nw = Math.max(1, Math.ceil(lvl.w / 2));
    const nh = Math.max(1, Math.ceil(lvl.h / 2));
    const nx = { w: nw, h: nh, c: new Float32Array(nw * nh * 3), k: new Float32Array(nw * nh) };
    for (let y = 0; y < lvl.h; y++) {
      for (let x = 0; x < lvl.w; x++) {
        const g = y * lvl.w + x;
        if (!lvl.k[g]) continue;
        const p = (y >> 1) * nw + (x >> 1);
        nx.c[p * 3] += lvl.c[g * 3];
        nx.c[p * 3 + 1] += lvl.c[g * 3 + 1];
        nx.c[p * 3 + 2] += lvl.c[g * 3 + 2];
        nx.k[p]++;
      }
    }
    for (let p = 0; p < nw * nh; p++) {
      if (!nx.k[p]) continue;
      nx.c[p * 3] /= nx.k[p];
      nx.c[p * 3 + 1] /= nx.k[p];
      nx.c[p * 3 + 2] /= nx.k[p];
      nx.k[p] = 1;
    }
    pyr.push(nx);
    lvl = nx;
  }
  // push: fill holes from the coarser level
  for (let l = pyr.length - 2; l >= 0; l--) {
    const a = pyr[l];
    const b = pyr[l + 1];
    for (let y = 0; y < a.h; y++) {
      for (let x = 0; x < a.w; x++) {
        const g = y * a.w + x;
        if (a.k[g]) continue;
        const p = (y >> 1) * b.w + (x >> 1);
        if (!b.k[p]) continue;
        a.c[g * 3] = b.c[p * 3];
        a.c[g * 3 + 1] = b.c[p * 3 + 1];
        a.c[g * 3 + 2] = b.c[p * 3 + 2];
        a.k[g] = 1;
      }
    }
  }
  // relax the filled cells so the patch has no blocky steps
  const g0 = pyr[0];
  const tmp = new Float32Array(g0.c.length);
  for (let it = 0; it < 24; it++) {
    tmp.set(g0.c);
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        const g = y * gw + x;
        if (unknown0[g]) continue; // originally known: keep
        const xl = x > 0 ? g - 1 : g;
        const xr = x < gw - 1 ? g + 1 : g;
        const yu = y > 0 ? g - gw : g;
        const yd = y < gh - 1 ? g + gw : g;
        for (let c = 0; c < 3; c++) g0.c[g * 3 + c] = (tmp[xl * 3 + c] + tmp[xr * 3 + c] + tmp[yu * 3 + c] + tmp[yd * 3 + c]) / 4;
      }
    }
  }
  // paint masked pixels with a bilinear lookup into the filled grid
  let painted = 0;
  for (let y = y0; y < y1; y++) {
    const fy = Math.max(0, Math.min(gh - 1, (y - y0 + 0.5) / f - 0.5));
    const ya = fy | 0;
    const yb = Math.min(gh - 1, ya + 1);
    const ty = fy - ya;
    for (let x = x0; x < x1; x++) {
      if (!mAt(x, y)) continue;
      const fx = Math.max(0, Math.min(gw - 1, (x - x0 + 0.5) / f - 0.5));
      const xa = fx | 0;
      const xb = Math.min(gw - 1, xa + 1);
      const tx = fx - xa;
      const i = (y * W + x) * 4;
      for (let c = 0; c < 3; c++) {
        const top = g0.c[(ya * gw + xa) * 3 + c] * (1 - tx) + g0.c[(ya * gw + xb) * 3 + c] * tx;
        const bot = g0.c[(yb * gw + xa) * 3 + c] * (1 - tx) + g0.c[(yb * gw + xb) * 3 + c] * tx;
        data[i + c] = top * (1 - ty) + bot * ty;
      }
      data[i + 3] = 255;
      painted++;
    }
  }
  return painted;
}

/**
 * Mutates page.data in place.
 * @returns {{bg:number[], fg:number[], flat:boolean, painted:number}}
 */
export function eraseBlock(page, mask, block) {
  const { width: W, height: H, data } = page;
  const mAt = maskReader(mask);
  const pad = Math.ceil(3 / mask.scale) + 2;
  const x0 = Math.max(0, Math.floor(block.x - pad));
  const y0 = Math.max(0, Math.floor(block.y - pad));
  const x1 = Math.min(W, Math.ceil(block.x + block.w + pad));
  const y1 = Math.min(H, Math.ceil(block.y + block.h + pad));

  // Sample background (non-text) and text pixels on a coarse grid.
  const step = Math.max(1, Math.floor(Math.min(x1 - x0, y1 - y0) / 80));
  const bgS = [[], [], []];
  const fgS = [[], [], []];
  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      const i = (y * W + x) * 4;
      const t = mAt(x, y) ? fgS : bgS;
      t[0].push(data[i]);
      t[1].push(data[i + 1]);
      t[2].push(data[i + 2]);
    }
  }
  let bg = bgS[0].length ? bgS.map(median) : [255, 255, 255];
  const fgRaw = fgS[0].length ? fgS.map(median) : [0, 0, 0];

  // How uniform is the background? (speech bubble vs. text over artwork)
  let dev = 0;
  for (let k = 0; k < bgS[0].length; k++) {
    dev += Math.abs(bgS[0][k] - bg[0]) + Math.abs(bgS[1][k] - bg[1]) + Math.abs(bgS[2][k] - bg[2]);
  }
  dev /= Math.max(1, bgS[0].length) * 3;
  // A flat fill only looks right on a truly uniform bubble. Gradients and
  // screentone have a low mean deviation too, so also require a narrow
  // brightness spread (10th..90th percentile); everything else is inpainted.
  const lum = [];
  for (let k = 0; k < bgS[0].length; k++) lum.push(luma(bgS[0][k], bgS[1][k], bgS[2][k]));
  lum.sort((a, b) => a - b);
  const spread = lum.length ? lum[Math.floor(lum.length * 0.9)] - lum[Math.floor(lum.length * 0.1)] : 0;
  const flat = dev < 14 && spread < 20;
  // Snap near-white / near-black bubbles to pure colours: avoids grey patches.
  if (flat && Math.min(...bg) > 235) bg = [255, 255, 255];
  if (flat && Math.max(...bg) < 20) bg = [0, 0, 0];

  let painted = 0;
  if (flat) {
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        if (!mAt(x, y)) continue;
        const i = (y * W + x) * 4;
        data[i] = bg[0];
        data[i + 1] = bg[1];
        data[i + 2] = bg[2];
        data[i + 3] = 255;
        painted++;
      }
    }
  } else {
    // Over artwork the lettering usually has an outline or glow that the
    // mask only partly covers; widen it so no halo is left behind and none
    // of it bleeds into the fill colour.
    const d = Math.max(2, Math.round(2.5 / mask.scale));
    const wide = (x, y) =>
      mAt(x, y) || mAt(x - d, y) || mAt(x + d, y) || mAt(x, y - d) || mAt(x, y + d) || mAt(x - d, y - d) || mAt(x + d, y - d) || mAt(x - d, y + d) || mAt(x + d, y + d);
    const p2 = pad * 3;
    painted = inpaint(page, wide, Math.max(0, x0 - p2), Math.max(0, y0 - p2), Math.min(W, x1 + p2), Math.min(H, y1 + p2));
  }

  const bgL = luma(...bg);
  const fgL = luma(...fgRaw);
  // Keep the original ink colour when it contrasts well, otherwise pick b/w.
  const fg = Math.abs(bgL - fgL) > 90 ? fgRaw : bgL > 128 ? [17, 17, 17] : [255, 255, 255];
  return { bg, fg, flat, painted };
}

const boxOf = (b) => ({ x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.w), h: Math.round(b.h) });

/**
 * Candidate text rectangles for a block, all centred on the block centre.
 * Call after every block on the page has been erased.
 *
 * Speech bubbles are usually much wider than the vertical Japanese column
 * inside them. The bubble interior is found by flood-filling pixels of the
 * bubble colour outwards from the block; rectangles of different aspect
 * ratios that stay inside it are offered to the typesetter.
 */
export function findAreas(page, block, erase, others = []) {
  const base = boxOf(block);
  const { width: W, height: H, data } = page;
  if (!erase.flat) {
    // Text over artwork has no bubble to fill. Offer boxes of about the same
    // area but a friendlier shape for horizontal text, centred on the block.
    const out = [base];
    const area = block.w * block.h * 1.2;
    const cx = block.x + block.w / 2;
    const cy = block.y + block.h / 2;
    for (const ratio of [1, 1.7, 2.6]) {
      const w = Math.min(W * 0.9, Math.sqrt(area * ratio));
      const h = Math.min(H * 0.9, area / w);
      const x = Math.max(2, Math.min(W - w - 2, cx - w / 2));
      const y = Math.max(2, Math.min(H - h - 2, cy - h / 2));
      out.push({ x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) });
    }
    return out;
  }
  const bg = erase.bg;
  const reachX = Math.max(block.w, block.h) * 1.15 + 8;
  const reachY = block.h * 0.6 + block.w * 0.4 + 8;
  const wx0 = Math.max(0, Math.floor(block.x - reachX));
  const wy0 = Math.max(0, Math.floor(block.y - reachY));
  const wx1 = Math.min(W, Math.ceil(block.x + block.w + reachX));
  const wy1 = Math.min(H, Math.ceil(block.y + block.h + reachY));
  const f = Math.max(1, Math.ceil(Math.max(wx1 - wx0, wy1 - wy0) / 240));
  const gw = Math.floor((wx1 - wx0) / f);
  const gh = Math.floor((wy1 - wy0) / f);
  if (gw < 3 || gh < 3) return [base];

  const tol = 30;
  const near = (x, y) => {
    const i = (y * W + x) * 4;
    return Math.abs(data[i] - bg[0]) < tol && Math.abs(data[i + 1] - bg[1]) < tol && Math.abs(data[i + 2] - bg[2]) < tol;
  };
  // 1 = bubble-coloured cell, 0 = anything else
  const grid = new Uint8Array(gw * gh);
  const h1 = Math.max(0, (f >> 1) - 1);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const px = wx0 + gx * f;
      const py = wy0 + gy * f;
      const x2 = Math.min(W - 1, px + f - 1);
      const y2 = Math.min(H - 1, py + f - 1);
      grid[gy * gw + gx] = near(px, py) && near(x2, py) && near(px, y2) && near(x2, y2) && near(Math.min(W - 1, px + h1), Math.min(H - 1, py + h1)) ? 1 : 0;
    }
  }
  const toG = (x, y) => [Math.floor((x - wx0) / f), Math.floor((y - wy0) / f)];
  // other text blocks are walls, so neighbouring translations never overlap
  for (const o of others) {
    const [ax, ay] = toG(o.x - 2, o.y - 2);
    const [bx, by] = toG(o.x + o.w + 2, o.y + o.h + 2);
    for (let gy = Math.max(0, ay); gy <= Math.min(gh - 1, by); gy++) for (let gx = Math.max(0, ax); gx <= Math.min(gw - 1, bx); gx++) grid[gy * gw + gx] = 0;
  }
  // the block's own box is always usable; flood-fill outwards from it (2 = region)
  const [sx0, sy0] = toG(block.x, block.y);
  const [sx1, sy1] = toG(block.x + block.w - 1, block.y + block.h - 1);
  const stack = [];
  for (let gy = Math.max(0, sy0); gy <= Math.min(gh - 1, sy1); gy++) {
    for (let gx = Math.max(0, sx0); gx <= Math.min(gw - 1, sx1); gx++) {
      grid[gy * gw + gx] = 2;
      stack.push(gy * gw + gx);
    }
  }
  while (stack.length) {
    const g = stack.pop();
    const gx = g % gw;
    const gy = (g / gw) | 0;
    if (gx > 0 && grid[g - 1] === 1) (grid[g - 1] = 2), stack.push(g - 1);
    if (gx < gw - 1 && grid[g + 1] === 1) (grid[g + 1] = 2), stack.push(g + 1);
    if (gy > 0 && grid[g - gw] === 1) (grid[g - gw] = 2), stack.push(g - gw);
    if (gy < gh - 1 && grid[g + gw] === 1) (grid[g + gw] = 2), stack.push(g + gw);
  }
  // free run to the left/right of the centre column, per row
  const cxp = block.x + block.w / 2;
  const cyp = block.y + block.h / 2;
  const [cx, cy] = toG(cxp, cyp);
  if (cx < 0 || cy < 0 || cx >= gw || cy >= gh) return [base];
  const half = new Int32Array(gh);
  for (let gy = 0; gy < gh; gy++) {
    if (grid[gy * gw + cx] !== 2) {
      half[gy] = -1;
      continue;
    }
    let l = 0;
    while (cx - l - 1 >= 0 && grid[gy * gw + cx - l - 1] === 2) l++;
    let r = 0;
    while (cx + r + 1 < gw && grid[gy * gw + cx + r + 1] === 2) r++;
    half[gy] = Math.min(l, r);
  }
  const out = [base];
  let hw = Infinity;
  for (let hh = 0; cy - hh >= 0 && cy + hh < gh; hh++) {
    const a = half[cy - hh];
    const b = half[cy + hh];
    if (a < 0 || b < 0) break;
    hw = Math.min(hw, a, b);
    if (hw < 1) break;
    // inset a little so the text does not touch the bubble outline
    const pw = (2 * hw + 1) * f;
    const ph = (2 * hh + 1) * f;
    const iw = pw * 0.92 - 2 * f;
    const ih = ph * 0.94 - 2 * f;
    if (iw < 12 || ih < 10) continue;
    out.push({ x: Math.round(cxp - iw / 2), y: Math.round(cyp - ih / 2), w: Math.round(iw), h: Math.round(ih) });
  }
  // thin out: the typesetter tries each candidate
  if (out.length > 22) {
    const keep = [out[0]];
    const n = out.length - 1;
    for (let i = 0; i < 20; i++) keep.push(out[1 + Math.round((i * (n - 1)) / 19)]);
    return keep;
  }
  return out;
}
