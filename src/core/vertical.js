// Vertical setting (tategaki) for Japanese and Chinese: columns run top to
// bottom and follow each other right to left.
//
// The line machinery of layout.js is reused on the transposed bubble shape (a
// column is a "line" whose length is measured downwards). Canvas has no
// vertical writing mode that works in both hosts, so every character is
// placed individually: full-width characters upright in their cell, long
// marks and brackets turned by 90 degrees, commas and small kana moved to the
// upper right, short runs of digits or "!?" set upright side by side
// (tate-chu-yoko), longer Latin words turned sideways.
import { measureUnits, segment } from './linebreak.js';

const ROTATE = new Set(Array.from('ー〜～…‥⋯—―─–-−=＝:：;；()（）[]［］{}｛｝「」『』【】〈〉《》〔〕〘〙〖〗<>＜＞→←↔~'));
const CORNER = new Set(Array.from('、。，．'));
const SMALL = new Set(Array.from('ぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶ'));
const UPRIGHT_RUN = /^(?:[0-9]{1,2}|[A-Za-z]|[!?！？]{1,3})$/;

export const VFACE = { top: 0.5, bottom: 0.5, lh: 1.18 };

/** Should this item be set vertically? */
export function wantsVertical(p) {
  if (p.target !== 'ja' && p.target !== 'zh') return false;
  if (p.role === 'caption' && p.shape.maxW > p.shape.hh * 2.4) return false;
  const it = p.item;
  const b = it.block || {};
  const e = it.erase || {};
  const n = Array.from(p.text).length;
  if (n < 2) return false;
  const tall = (2 * p.shape.hh) / Math.max(1, p.shape.maxW);
  const flag = e.vertical ?? b.vertical ?? it.vertical;
  if (flag === true) return tall > 0.6;
  // the original was written in columns: a block clearly taller than wide
  // (one horizontal line of n characters is n times wider than tall)
  const srcVertical = (it.source === 'ja' || it.source === 'zh') && flag !== false && b.h > b.w * 1.2 && Array.from(it.srcText || '').length >= 2;
  if (srcVertical) return tall > 0.6;
  // otherwise only where horizontal text would be chopped into tiny lines
  return tall > 1.7 && n >= 4;
}

/** The shape seen from the side: height available at the horizontal distance d from the centre. */
export function transpose(shape) {
  const N = 48;
  const hh = shape.hh;
  const w = new Float64Array(N + 1);
  for (let j = 0; j <= N; j++) w[j] = shape.widthAt((hh * j) / N);
  const heightAt = (d) => {
    if (2 * d > w[0]) return 0;
    let j = 0;
    while (j < N && w[j + 1] >= 2 * d) j++;
    let frac = 0;
    if (j < N && w[j] > w[j + 1]) frac = (w[j] - 2 * d) / (w[j] - w[j + 1]);
    return (2 * hh * Math.min(N, j + Math.min(1, frac))) / N;
  };
  const padAcross = Math.min(shape.padX, 0.18);
  const padAlong = Math.min(shape.padY, 0.12);
  return {
    cx: shape.cx,
    cy: shape.cy,
    hh: w[0] / 2,
    maxW: 2 * hh,
    padX: padAlong,
    padY: padAcross,
    transposed: true,
    widthAt: heightAt,
    roomAt(d, size) {
      return Math.max(0, heightAt(d + padAcross * size) - 2 * padAlong * size);
    },
  };
}

/** Units and their advances down the column (measured at size `at`). */
export function verticalUnits(text, lang, width, at) {
  const units = segment(text, lang);
  const adv = units.map((u) => {
    if (!u.latin) return at;
    if (UPRIGHT_RUN.test(u.t)) return at;
    return width(u.t) + at * 0.12; // turned sideways
  });
  const m = measureUnits(units, adv, at * 0.3, 0);
  m.at = at;
  return { units, m };
}

/**
 * Turn the columns chosen by layout.compose() into positioned glyphs.
 * @param lay    compose() result; lines[i].from/to are unit ranges, lines[i].y
 *               the offset of the column centre (first column = rightmost)
 * @param width  (text) => width at size `at`
 * @returns { glyphs:[{text,x,y,rot?,oy?,sx?}], box }
 */
export function placeColumns(units, m, lay, cx, cy, width, at) {
  const s = lay.size;
  const k = s / m.at;
  let L = 0;
  for (const l of lay.lines) L = Math.max(L, l.w);
  const top = cy - L / 2;
  const glyphs = [];
  const mid = 0.38 * s; // baseline below the centre of a full-width cell
  const latinMid = 0.36 * s;
  for (const col of lay.lines) {
    const x = cx - col.y;
    let y = top;
    for (let i = col.from; i < col.to; i++) {
      const u = units[i];
      if (i > col.from && u.glue) y += m.space * k;
      const a = (m.pre[i + 1] - m.pre[i] - (i > 0 && u.glue ? m.space : 0)) * k;
      const c = y + a / 2;
      const t = u.t;
      if (u.latin) {
        if (UPRIGHT_RUN.test(t)) {
          const w = (width(t) * s) / at;
          const g = { text: t, x, y: c + latinMid };
          if (w > s * 0.98) {
            g.sx = (s * 0.98) / w;
            g.rot = 0;
            g.y = c;
            g.oy = latinMid;
          }
          glyphs.push(g);
        } else if (/^[.,]+$/.test(t)) glyphs.push({ text: t, x: x + 0.3 * s, y: c + mid - 0.55 * s });
        else glyphs.push({ text: t, x, y: c, rot: Math.PI / 2, oy: latinMid });
      } else if (ROTATE.has(t)) glyphs.push({ text: t, x, y: c, rot: Math.PI / 2, oy: mid });
      else if (CORNER.has(t)) glyphs.push({ text: t, x: x + 0.6 * s, y: c + mid - 0.58 * s });
      else if (SMALL.has(t)) glyphs.push({ text: t, x: x + 0.1 * s, y: c + mid - 0.1 * s });
      else glyphs.push({ text: t, x, y: c + mid });
      y += a;
    }
  }
  const n = lay.lines.length;
  const W = (n - 1) * VFACE.lh * s + s;
  return { glyphs, box: { x: cx - W / 2, y: top, w: W, h: L } };
}
