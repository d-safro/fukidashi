// Removes the original lettering and works out where the translation can go.
//
//  eraseBlock(page, mask, block)
//      Paints over the lettering of one block, in place. Only the mask pixels
//      the detector gave to this block are touched (mask.owner / block.maskId),
//      so a sound effect or a neighbouring bubble inside the block's box is
//      left alone. What is painted depends on what is around the glyphs:
//        'flat'     uniform bubble: the exact bubble colour
//        'smooth'   gradients and soft painted art: a membrane stretched
//                   between the surrounding pixels, and only over the glyphs
//                   themselves (the background between them is kept)
//        'texture'  grainy paper and screentone: the same membrane plus fine
//                   detail copied from a nearby patch, shifted by a whole
//                   number of tone periods when the pattern repeats
//      Bubble outlines and line art that merely cross the mask are protected.
//
//  findAreas(page, block, erase, others)
//      Call after every block on the page has been erased. Flood-fills the
//      bubble interior around the block and returns candidate rectangles for
//      the typesetter (first = the original text box). Also completes the
//      erase result with the bubble geometry.
//
// The erase result (pipeline.js forwards it to the typesetter as item.erase)
// ---------------------------------------------------------------------------
//   bg        [r,g,b] colour around the lettering (median)
//   fg        [r,g,b] colour to draw the translation in: the original ink
//             colour when it contrasts with bg, otherwise near-black / white
//   flat      true when the surroundings are uniform (a plain bubble or box)
//   painted   number of pixels painted
//   fill      'flat' | 'smooth' | 'texture' | 'none': how they were painted
//   ink       [r,g,b] colour of the original glyphs
//   outline   [r,g,b] | null: colour of the stroke/glow around the original
//             glyphs when they had one (text set straight on artwork)
//   spread    brightness spread of the surroundings (10th..90th percentile)
//   noise     grain of the surroundings (0 = clean, >2.5 = visibly textured)
//   box       {x,y,w,h} bounding box of what was painted
//   vertical, fontSize, lineCount, angle, kind
//             copied from the block (see detector.js): direction, glyph size
//             in pixels, number of lines and slant of the ORIGINAL lettering
//  added by findAreas():
//   bubble    {x,y,w,h} | null: bounding box of the bubble interior the block
//             sits in (null when the block is not in a bubble)
//   rows      { y, step, x0[], x1[] } | null: the bubble interior row by row:
//             row i spans y + i*step .. y + (i+1)*step and is free from x0[i]
//             to x1[i] (exclusive); rows the bubble does not reach have
//             x1[i] <= x0[i]. Other text blocks are already cut out.
//   inner     {x,y,w,h} | null: largest rectangle inside the bubble interior
//             that contains the centre of the original text
//   ellipse   {cx,cy,rx,ry} | null: largest ellipse around the centre of
//             `inner` (same aspect) that stays inside the bubble interior
//   open      true when the "bubble" runs out of the search window on
//             several sides, i.e. the text sits on open plain background
import { luma } from './image.js';
import { boxDilate, label, membraneFill, noiseLevel, findShifts, sparseMean, detailSampler, knownMean } from './inpaint.js';
import { growRegion, regionRows, rowsBBox, innerRect, innerEllipse } from './bubble.js';

const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);

// Median of a typed array (sorts it in place: typed sorts need no comparator).
function medianOf(a) {
  if (!a.length) return 0;
  a.sort();
  return a[a.length >> 1];
}

/**
 * Mutates page.data in place.
 * @returns the erase result described at the top of this file
 */
export function eraseBlock(page, mask, block) {
  const { width: W, height: H, data } = page;
  const s = mask.scale;
  const ox = mask.ox || 0; // tile offset in page pixels
  const oy = mask.oy || 0;
  const mw = mask.width;
  const mh = mask.height;
  const id = block.maskId;
  const owner = mask.owner && id ? mask.owner : null;
  const pad = Math.ceil(3 / s) + 2;
  const R = Math.max(4, Math.round(2.5 / s)); // width of the ring the background is read from
  const G = R + 3;
  const bx0 = Math.max(0, Math.floor(block.x - pad));
  const by0 = Math.max(0, Math.floor(block.y - pad));
  const bx1 = Math.min(W, Math.ceil(block.x + block.w + pad));
  const by1 = Math.min(H, Math.ceil(block.y + block.h + pad));
  const x0 = Math.max(0, bx0 - G);
  const y0 = Math.max(0, by0 - G);
  const x1 = Math.min(W, bx1 + G);
  const y1 = Math.min(H, by1 + G);
  const w = x1 - x0;
  const h = y1 - y0;
  const n = w * h;
  const result = {
    bg: [255, 255, 255],
    fg: [17, 17, 17],
    flat: true,
    painted: 0,
    fill: 'none',
    ink: [0, 0, 0],
    outline: null,
    spread: 0,
    noise: 0,
    box: { x: Math.round(block.x), y: Math.round(block.y), w: Math.round(block.w), h: Math.round(block.h) },
    vertical: !!block.vertical,
    fontSize: block.fontSize || 0,
    lineCount: block.lineCount || 0,
    angle: block.angle || 0,
    kind: block.kind,
  };
  if (w < 1 || h < 1) return result;

  // --- which pixels are ours (M), their glyph cores (C), someone else's (O)
  const M = new Uint8Array(n);
  const C = new Uint8Array(n);
  const O = new Uint8Array(n);
  const mxs = new Int32Array(w);
  const mys = new Int32Array(h);
  for (let x = 0; x < w; x++) {
    const mx = x0 + x >= ox ? ((x0 + x - ox) * s) | 0 : -1;
    mxs[x] = mx < mw ? mx : -1;
  }
  for (let y = 0; y < h; y++) {
    const my = y0 + y >= oy ? ((y0 + y - oy) * s) | 0 : -1;
    mys[y] = my < mh ? my : -1;
  }
  const mdata = mask.data;
  const mraw = mask.raw || mask.data;
  let nM = 0;
  for (let y = 0; y < h; y++) {
    const my = mys[y];
    if (my < 0) continue;
    const inY = y0 + y >= by0 && y0 + y < by1;
    for (let x = 0; x < w; x++) {
      const mx = mxs[x];
      if (mx < 0) continue;
      const m = my * mw + mx;
      if (!mdata[m]) continue;
      const i = y * w + x;
      const mine = owner ? owner[m] === id : inY && x0 + x >= bx0 && x0 + x < bx1;
      if (mine) {
        M[i] = 1;
        nM++;
        if (mraw[m]) C[i] = 1;
      } else O[i] = 1;
    }
  }

  // --- background: the ring of clean pixels right around our lettering
  const near = boxDilate(M, w, h, R);
  let ring = new Int32Array(n);
  let nr = 0;
  for (let i = 0; i < n; i++) if (near[i] && !M[i] && !O[i]) ring[nr++] = i;
  if (nr < 24) {
    nr = 0;
    for (let i = 0; i < n; i++) if (!M[i] && !O[i]) ring[nr++] = i;
  }
  ring = ring.subarray(0, nr);
  const rstep = Math.max(1, Math.floor(nr / 2400));
  const ns = Math.ceil(nr / rstep);
  const sR = new Uint8Array(ns);
  const sG = new Uint8Array(ns);
  const sB = new Uint8Array(ns);
  for (let k = 0, j = 0; k < nr; k += rstep, j++) {
    const i = ring[k];
    const x = i % w;
    const p = ((y0 + (i - x) / w) * W + x0 + x) * 4;
    sR[j] = data[p];
    sG[j] = data[p + 1];
    sB[j] = data[p + 2];
  }
  let bg = ns ? [medianOf(sR), medianOf(sG), medianOf(sB)] : [255, 255, 255];
  let dev = 0;
  const lum = new Float32Array(ns);
  for (let k = 0; k < ns; k++) {
    dev += Math.abs(sR[k] - bg[0]) + Math.abs(sG[k] - bg[1]) + Math.abs(sB[k] - bg[2]);
    lum[k] = luma(sR[k], sG[k], sB[k]);
  }
  dev /= Math.max(1, ns) * 3;
  lum.sort();
  const spread = ns ? lum[Math.floor(ns * 0.9)] - lum[Math.floor(ns * 0.1)] : 0;
  // A plain bubble. Gradients and screentone have a low mean deviation too,
  // so the brightness spread has to be narrow as well.
  const flat = dev < 14 && spread < 20;
  // Uniform enough that one colour is indistinguishable from the original.
  const constant = dev < 4.5 && spread < 9;
  if (constant) {
    // compression noise around pure white / black: avoid off-white patches
    if (Math.min(...bg) >= 250) bg = [255, 255, 255];
    if (Math.max(...bg) <= 5) bg = [0, 0, 0];
  }
  result.bg = bg;
  result.flat = flat;
  result.spread = spread;
  const bgL = luma(bg[0], bg[1], bg[2]);
  result.fg = bgL > 128 ? [17, 17, 17] : [255, 255, 255];
  if (!nM) return result;

  // sample points of the ring in page coordinates, for the texture measures
  const pstep = Math.max(1, Math.floor(nr / 500));
  const pts = [];
  for (let k = 0; k < nr; k += pstep) pts.push(x0 + (ring[k] % w), y0 + ((ring[k] / w) | 0));
  const sigma = noiseLevel(page, pts);
  result.noise = sigma;

  // --- pass 1: what would the background look like without the lettering?
  const D = boxDilate(M, w, h, 3); // the mask plus a rim, where glyph ends and outlines may stick out
  const est = constant ? null : new Float32Array(n * 3);
  if (!constant) {
    const U = new Uint8Array(n);
    for (let y = 0; y < h; y++) {
      let p = ((y0 + y) * W + x0) * 4;
      for (let x = 0; x < w; x++, p += 4) {
        const i = y * w + x;
        est[i * 3] = data[p];
        est[i * 3 + 1] = data[p + 1];
        est[i * 3 + 2] = data[p + 2];
        U[i] = D[i] | O[i];
      }
    }
    membraneFill(est, U, w, h, 3);
  }
  // distance of every pixel in the rim from that background
  const dist = new Float32Array(n);
  const coreD = new Float32Array(nM);
  let nCoreD = 0;
  let nAllD = 0;
  const e0 = bg[0];
  const e1 = bg[1];
  const e2 = bg[2];
  for (let y = 0; y < h; y++) {
    let p = ((y0 + y) * W + x0) * 4;
    for (let x = 0; x < w; x++, p += 4) {
      const i = y * w + x;
      if (!D[i] || O[i]) continue;
      let a;
      let b;
      let c;
      if (constant) {
        a = data[p] - e0;
        b = data[p + 1] - e1;
        c = data[p + 2] - e2;
      } else {
        a = data[p] - est[i * 3];
        b = data[p + 1] - est[i * 3 + 1];
        c = data[p + 2] - est[i * 3 + 2];
      }
      if (a < 0) a = -a;
      if (b < 0) b = -b;
      if (c < 0) c = -c;
      const d = a > b ? (a > c ? a : c) : b > c ? b : c;
      dist[i] = d;
      if (C[i]) coreD[nCoreD++] = d;
    }
  }
  let dsorted = coreD.subarray(0, nCoreD);
  if (!nCoreD) {
    for (let i = 0; i < n; i++) if (M[i]) coreD[nAllD++] = dist[i];
    dsorted = coreD.subarray(0, nAllD);
  }
  dsorted.sort();
  const inkDist = dsorted.length ? dsorted[Math.floor(dsorted.length * 0.75)] : 0;

  // --- ink colour (and outline colour), read before anything is painted
  {
    const lim = inkDist * 0.8;
    let nf = 0;
    for (let i = 0; i < n; i++) if (M[i] && dist[i] >= lim) nf++;
    const fstep = Math.max(1, Math.floor(nf / 3000));
    const m = Math.ceil(nf / fstep);
    const fR = new Uint8Array(m);
    const fG = new Uint8Array(m);
    const fB = new Uint8Array(m);
    const fL = new Float32Array(m);
    let mean = 0;
    for (let i = 0, k = 0, j = 0; i < n; i++) {
      if (!M[i] || dist[i] < lim) continue;
      if (k++ % fstep) continue;
      const x = i % w;
      const p = ((y0 + (i - x) / w) * W + x0 + x) * 4;
      fR[j] = data[p];
      fG[j] = data[p + 1];
      fB[j] = data[p + 2];
      fL[j] = luma(data[p], data[p + 1], data[p + 2]);
      mean += fL[j];
      j++;
    }
    if (m) {
      mean /= m;
      result.ink = [medianOf(fR), medianOf(fG), medianOf(fB)];
      // glyph fill vs. stroke: split the far pixels at their mean brightness
      let nlo = 0;
      for (let k = 0; k < m; k++) if (fL[k] < mean) nlo++;
      if (nlo > m * 0.2 && m - nlo > m * 0.2) {
        const part = (dark) => {
          const cnt = dark ? nlo : m - nlo;
          const r = new Uint8Array(cnt);
          const g = new Uint8Array(cnt);
          const b = new Uint8Array(cnt);
          for (let k = 0, j = 0; k < m; k++) {
            if (fL[k] < mean !== dark) continue;
            r[j] = fR[k];
            g[j] = fG[k];
            b[j] = fB[k];
            j++;
          }
          return [medianOf(r), medianOf(g), medianOf(b)];
        };
        const a = part(true);
        const b = part(false);
        if (Math.abs(luma(a[0], a[1], a[2]) - luma(b[0], b[1], b[2])) > 110) {
          // two distinct colours: the more common one is the glyph fill
          const [fill, stroke] = nlo >= m - nlo ? [a, b] : [b, a];
          result.ink = fill;
          result.outline = stroke;
        }
      }
    }
    const inkL = luma(result.ink[0], result.ink[1], result.ink[2]);
    // Keep the original ink colour when it contrasts well, otherwise pick b/w.
    if (Math.abs(bgL - inkL) > 90) result.fg = result.ink;
  }

  // --- which pixels to paint
  let thr = Math.max(14, Math.min(40, inkDist * 0.3));
  thr = Math.max(thr, sigma * 3.5);
  const separable = inkDist > 20 && thr < inkDist * 0.6;
  let E = new Uint8Array(n);
  if (separable) {
    const K = new Uint8Array(n);
    for (let i = 0; i < n; i++) if (dist[i] > thr) K[i] = 1;
    const cc = label(K, w, h);
    const nIn = new Int32Array(cc.count + 1);
    const nOut = new Int32Array(cc.count + 1);
    const nCore = new Int32Array(cc.count + 1);
    for (let i = 0; i < n; i++) {
      const l = cc.labels[i];
      if (!l) continue;
      if (M[i]) nIn[l]++;
      else nOut[l]++;
      if (C[i]) nCore[l]++;
    }
    const font = block.fontSize || Math.min(block.w, block.h);
    // 2 = lettering (take all of it), 1 = lettering that runs into something
    // else (take the part under the mask), 0 = not lettering (protect)
    const take = new Uint8Array(cc.count + 1);
    for (let l = 1; l <= cc.count; l++) {
      if (!nIn[l]) continue;
      const size = Math.max(cc.x1[l] - cc.x0[l], cc.y1[l] - cc.y0[l]) + 1;
      if (nCore[l]) take[l] = nOut[l] <= nIn[l] * 0.6 ? 2 : 1;
      else if (!nOut[l]) take[l] = 2;
      else if (size <= font * 1.5 && nOut[l] <= nIn[l]) take[l] = 2;
    }
    const E0 = new Uint8Array(n);
    const P0 = new Uint8Array(n);
    let nE = 0;
    for (let i = 0; i < n; i++) {
      const l = cc.labels[i];
      if (!l) continue;
      const t = take[l];
      if (t === 2 || (t === 1 && M[i])) (E0[i] = 1), nE++;
      else if (t === 0 && nIn[l]) P0[i] = 1;
    }
    if (nE) {
      // anti-aliased edges and compression ringing around the glyphs
      E = boxDilate(E0, w, h, 2);
      const P = boxDilate(P0, w, h, 1);
      for (let i = 0; i < n; i++) {
        // on a uniform bubble the whole mask can be wiped: nothing to preserve
        if (constant && M[i]) E[i] = 1;
        if (!D[i] || O[i] || P[i]) E[i] = 0;
      }
    } else E = M;
  } else {
    // lettering and background cannot be told apart by colour (screentone,
    // very faint text): trust the detector's mask, with a small rim for the
    // glyph edges it tends to miss
    E = boxDilate(M, w, h, 2);
    for (let i = 0; i < n; i++) if (O[i]) E[i] = 0;
  }

  // --- paint
  let ex0 = w;
  let ey0 = h;
  let ex1 = -1;
  let ey1 = -1;
  let painted = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!E[y * w + x]) continue;
      painted++;
      if (x < ex0) ex0 = x;
      if (x > ex1) ex1 = x;
      if (y < ey0) ey0 = y;
      if (y > ey1) ey1 = y;
    }
  }
  result.painted = painted;
  if (!painted) return result;
  result.box = { x: x0 + ex0, y: y0 + ey0, w: ex1 - ex0 + 1, h: ey1 - ey0 + 1 };

  if (constant) {
    for (let y = ey0; y <= ey1; y++) {
      let p = ((y0 + y) * W + x0 + ex0) * 4;
      for (let x = ex0; x <= ex1; x++, p += 4) {
        if (!E[y * w + x]) continue;
        data[p] = bg[0];
        data[p + 1] = bg[1];
        data[p + 2] = bg[2];
        data[p + 3] = 255;
      }
    }
    result.fill = 'flat';
    return result;
  }

  // pass 2: membrane over exactly the pixels to paint
  const col = new Float32Array(n * 3);
  const U2 = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    let p = ((y0 + y) * W + x0) * 4;
    for (let x = 0; x < w; x++, p += 4) {
      const i = y * w + x;
      col[i * 3] = data[p];
      col[i * 3 + 1] = data[p + 1];
      col[i * 3 + 2] = data[p + 2];
      U2[i] = E[i] | O[i];
    }
  }
  if (sigma >= 2.5) {
    const usable = (x, y) => {
      if (x < ox || y < oy) return true;
      const mx = ((x - ox) * s) | 0;
      const my = ((y - oy) * s) | 0;
      return mx >= mw || my >= mh || !mdata[my * mw + mx];
    };
    // the membrane has to carry the local mean, not individual grains
    const base = knownMean(col, U2, w, h, 3);
    membraneFill(base, U2, w, h, 4);
    // rate every candidate source by how much of the hole it can serve with
    // background that looks like what belongs in the hole
    const tolMean = 24 + sigma;
    const hs = [];
    const hstep = Math.max(1, Math.floor(Math.sqrt(painted / 160)));
    for (let y = ey0; y <= ey1; y += hstep) for (let x = ex0; x <= ex1; x += hstep) if (E[y * w + x]) hs.push(x, y);
    // looking for a tone period is only worth it when the texture is strong
    const few = [];
    const fstep = Math.max(1, Math.floor(pts.length / 2 / 200));
    for (let k = 0; k < pts.length; k += 2 * fstep) few.push(pts[k], pts[k + 1]);
    const cands = findShifts(page, few, result.box, usable, sigma >= 10 ? 8 : 0);
    for (const c of cands) {
      let ok = 0;
      for (let k = 0; k < hs.length; k += 2) {
        const i = hs[k + 1] * w + hs[k];
        const m = sparseMean(page, x0 + hs[k] + c.dx, y0 + hs[k + 1] + c.dy, usable);
        if (m >= 0 && Math.abs(m - luma(base[i * 3], base[i * 3 + 1], base[i * 3 + 2])) <= tolMean) ok++;
      }
      c.quality = ok / Math.max(1, hs.length >> 1);
    }
    // a tone that repeats is continued exactly whenever that is possible
    const rank = (c) => (c.periodic && c.quality >= 0.5 ? 2 : 0) + c.quality - c.score * 0.05;
    cands.sort((a, b) => rank(b) - rank(a));
    const use = cands.filter((c) => c.quality >= 0.3).slice(0, 2);
    if (use.length) {
      const rect = (c) => ({ x: result.box.x + c.dx, y: result.box.y + c.dy, w: result.box.w, h: result.box.h });
      const samplers = use.map((c) => detailSampler(page, rect(c), 3));
      result.fill = 'texture';
      result.shift = { dx: use[0].dx, dy: use[0].dy, periodic: use[0].periodic };
      const lim = Math.max(10, sigma * 4 + 6);
      const det = new Float32Array(6);
      for (let y = ey0; y <= ey1; y++) {
        let p = ((y0 + y) * W + x0 + ex0) * 4;
        for (let x = ex0; x <= ex1; x++, p += 4) {
          const i = y * w + x;
          if (!E[i]) continue;
          let r = base[i * 3];
          let g = base[i * 3 + 1];
          let b = base[i * 3 + 2];
          for (let k = 0; k < use.length; k++) {
            const c = use[k];
            const qx = x0 + x + c.dx;
            const qy = y0 + y + c.dy;
            if (!samplers[k] || qx < 0 || qy < 0 || qx >= W || qy >= H || !usable(qx, qy) || !samplers[k](qx, qy, det)) continue;
            if (c.periodic) {
              // a repeating tone: the source pixel itself continues the pattern
              r = det[0] + det[3];
              g = det[1] + det[4];
              b = det[2] + det[5];
              break;
            }
            // grain: take the detail only, and only from a patch that is
            // background like ours (no line art, no other panel)
            if (Math.abs(det[0]) > lim || Math.abs(det[1]) > lim || Math.abs(det[2]) > lim) continue;
            if (Math.abs(det[3] - r) > tolMean || Math.abs(det[4] - g) > tolMean || Math.abs(det[5] - b) > tolMean) continue;
            r += det[0];
            g += det[1];
            b += det[2];
            break;
          }
          data[p] = clamp255(r + 0.5);
          data[p + 1] = clamp255(g + 0.5);
          data[p + 2] = clamp255(b + 0.5);
          data[p + 3] = 255;
        }
      }
      return result;
    }
  }
  membraneFill(col, U2, w, h, 4);
  for (let y = ey0; y <= ey1; y++) {
    let p = ((y0 + y) * W + x0 + ex0) * 4;
    for (let x = ex0; x <= ex1; x++, p += 4) {
      const i = y * w + x;
      if (!E[i]) continue;
      data[p] = col[i * 3] + 0.5;
      data[p + 1] = col[i * 3 + 1] + 0.5;
      data[p + 2] = col[i * 3 + 2] + 0.5;
      data[p + 3] = 255;
    }
  }
  result.fill = 'smooth';
  return result;
}

const boxOf = (b) => ({ x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.w), h: Math.round(b.h) });

/**
 * Candidate text rectangles for a block, all centred on the block centre
 * (plus the largest rectangle of the bubble, wherever it is).
 * Call after every block on the page has been erased.
 *
 * Speech bubbles are usually much wider than the vertical Japanese column
 * inside them. The bubble interior is found by flood-filling pixels of the
 * bubble colour outwards from the block; rectangles of different aspect
 * ratios that stay inside it are offered to the typesetter. The geometry is
 * also stored on `erase` (bubble, rows, inner, ellipse, open).
 */
export function findAreas(page, block, erase, others = []) {
  const base = boxOf(block);
  const { width: W, height: H } = page;
  erase.bubble = null;
  erase.rows = null;
  erase.inner = null;
  erase.ellipse = null;
  erase.open = false;
  const cxp = block.x + block.w / 2;
  const cyp = block.y + block.h / 2;

  // A plain bubble is followed by colour. A painted or translucent one
  // (soft shading, texture) gets a wider tolerance, but then it has to be
  // closed, or the "bubble" is just similar-looking artwork.
  let region = null;
  const spread = erase.spread ?? (erase.flat ? 0 : 99);
  // A white bubble that touches a white gutter would flood the gutters and
  // the page margin: keep the region inside the block's panel (with a little
  // slack, bubbles often stick out over the panel border).
  let clip = null;
  if (block.panelBox) {
    const m = Math.max(4, Math.round(Math.min(W, H) * 0.006));
    const p = block.panelBox;
    const x0 = Math.min(p.x - m, block.x);
    const y0 = Math.min(p.y - m, block.y);
    const x1 = Math.max(p.x + p.w + m, block.x + block.w);
    const y1 = Math.max(p.y + p.h + m, block.y + block.h);
    clip = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
  // nothing narrower than a glyph is of use to the typesetter
  const open = Math.max(2, (block.fontSize || Math.min(block.w, block.h) * 0.5) * 0.3);
  // the more uniform the bubble, the closer its colour is followed (so that
  // pale artwork next to a white bubble is not taken for bubble)
  if (erase.flat) region = growRegion(page, block, erase.bg, { tol: Math.max(16, Math.min(30, 10 + spread * 2.2)), walls: others, clip, open });
  else if (spread < 60) {
    const r = growRegion(page, block, erase.bg, { tol: Math.min(56, 22 + spread * 0.8), walls: others, clip, open });
    if (r && r.leak < 0.03 && r.cells * r.f * r.f > block.w * block.h * 1.25) region = r;
  }
  if (!region) {
    // Text over artwork has no bubble to fill. Offer boxes of about the same
    // area but a friendlier shape for horizontal text, centred on the block.
    const out = [base];
    const area = block.w * block.h * 1.2;
    for (const ratio of [1, 1.7, 2.6]) {
      const w = Math.min(W * 0.9, Math.sqrt(area * ratio));
      const h = Math.min(H * 0.9, area / w);
      const x = Math.max(2, Math.min(W - w - 2, cxp - w / 2));
      const y = Math.max(2, Math.min(H - h - 2, cyp - h / 2));
      out.push({ x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) });
    }
    return out;
  }

  const { f, gw, gh, grid } = region;
  const rows = regionRows(region, cxp, cyp);
  const e = region.edges;
  erase.open = region.leak > 0.3 || (e.left > 0.25 ? 1 : 0) + (e.right > 0.25 ? 1 : 0) + (e.top > 0.25 ? 1 : 0) + (e.bottom > 0.25 ? 1 : 0) >= 2;
  erase.rows = { y: rows.y, step: rows.step, x0: Array.from(rows.x0), x1: Array.from(rows.x1) };
  erase.bubble = erase.open ? null : rowsBBox(rows);
  const inner = innerRect(rows, cxp, cyp);
  erase.inner = inner;
  erase.ellipse = inner ? innerEllipse(rows, inner) : null;

  // free run to the left/right of the centre column, per row
  const cx = Math.floor((cxp - region.x0) / f);
  const cy = Math.floor((cyp - region.y0) / f);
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
  let out = [base];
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
    const m = out.length - 1;
    for (let i = 0; i < 20; i++) keep.push(out[1 + Math.round((i * (m - 1)) / 19)]);
    out = keep;
  }
  // the biggest rectangle of the bubble, which need not be centred on the text
  if (inner && !erase.open) {
    const iw = inner.w * 0.92 - 2 * f;
    const ih = inner.h * 0.94 - 2 * f;
    if (iw >= 12 && ih >= 10 && iw * ih > base.w * base.h) {
      out.push({ x: Math.round(inner.x + (inner.w - iw) / 2), y: Math.round(inner.y + (inner.h - ih) / 2), w: Math.round(iw), h: Math.round(ih) });
    }
  }
  return out;
}
