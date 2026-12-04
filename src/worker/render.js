// Typesets translated text into the cleaned bubbles on an OffscreenCanvas.

export const FONT_FAMILY = 'FukidashiComic';
const FALLBACK = '"Comic Neue", "CC Wild Words", "Comic Sans MS", "Noto Sans CJK JP", "Noto Sans JP", sans-serif';
const LINE_HEIGHT = 1.14;

export async function loadFonts(base) {
  if (typeof FontFace === 'undefined' || !self.fonts) return false;
  try {
    const faces = [
      new FontFace(FONT_FAMILY, `url(${base}fonts/comic-neue-700.woff2)`, { weight: '700', style: 'normal' }),
      new FontFace(FONT_FAMILY, `url(${base}fonts/comic-neue-700-italic.woff2)`, { weight: '700', style: 'italic' }),
    ];
    for (const f of faces) self.fonts.add(await f.load());
    return true;
  } catch (e) {
    console.warn('[fukidashi] font load failed, using system fonts', e);
    return false;
  }
}

const fontOf = (size) => `700 ${size}px ${FONT_FAMILY}, ${FALLBACK}`;
const isCJK = (s) => /[぀-ヿ㐀-鿿]/.test(s);

// Tokens are words for spaced scripts and single characters for Japanese.
function tokenize(text) {
  if (isCJK(text)) return { tokens: Array.from(text.replace(/\s+/g, '')), sep: '' };
  return { tokens: text.split(/\s+/).filter(Boolean), sep: ' ' };
}

function wrap(ctx, tokens, sep, maxW, allowBreak) {
  const lines = [];
  let line = '';
  for (let tok of tokens) {
    const cand = line ? line + sep + tok : tok;
    if (ctx.measureText(cand).width <= maxW) {
      line = cand;
      continue;
    }
    if (line) lines.push(line);
    line = tok;
    if (ctx.measureText(tok).width > maxW) {
      if (!allowBreak) return null;
      // hard-break an over-long word with hyphens
      while (tok.length > 1 && ctx.measureText(tok).width > maxW) {
        let n = tok.length - 1;
        while (n > 1 && ctx.measureText(tok.slice(0, n) + '-').width > maxW) n--;
        lines.push(tok.slice(0, n) + '-');
        tok = tok.slice(n);
      }
      line = tok;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function layoutAt(ctx, tokens, sep, size, w, h, allowBreak = false) {
  ctx.font = fontOf(size);
  const lines = wrap(ctx, tokens, sep, w, allowBreak);
  if (!lines) return null;
  if (lines.length * size * LINE_HEIGHT > h) return null;
  return { size, lines };
}

function fit(ctx, tokens, sep, w, h, minSize, maxSize) {
  let lo = Math.floor(minSize);
  let hi = Math.max(lo, Math.floor(maxSize));
  let best = layoutAt(ctx, tokens, sep, lo, w, h);
  if (!best) return null;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const l = layoutAt(ctx, tokens, sep, mid, w, h);
    if (l) {
      best = l;
      lo = mid;
    } else hi = mid - 1;
  }
  return best;
}

const rgb = (c) => `rgb(${c[0] | 0},${c[1] | 0},${c[2] | 0})`;

/**
 * @param ctx   2D context already holding the cleaned page
 * @param items [{ text, areas:[{x,y,w,h}], bg, fg, flat, glyph }]
 *              areas[0] is the original text box, the rest are larger
 *              rectangles inside the same bubble; glyph is the estimated
 *              size of the original characters in pixels.
 */
export function drawBlocks(ctx, W, H, items, { uppercase = true } = {}) {
  const ref = Math.min(W, H * 0.75);
  const pageMax = Math.max(14, ref * 0.042);
  const minSize = Math.max(9, ref * 0.0165);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';

  for (const it of items) {
    let text = (it.text || '').trim();
    if (!text) continue;
    if (uppercase && !isCJK(text)) text = text.toUpperCase();
    const { tokens, sep } = tokenize(text);
    if (!tokens.length) continue;
    // Stay close to the size of the original lettering.
    const maxSize = Math.max(minSize * 1.15, Math.min(pageMax, (it.glyph || pageMax) * 0.95));

    // Pick the rectangle that allows the largest type; prefer the smaller
    // rectangle on ties so text stays near its original position.
    let best = null;
    for (const a of it.areas) {
      const lay = fit(ctx, tokens, sep, a.w, a.h, minSize, maxSize);
      if (!lay) continue;
      if (!best || lay.size > best.lay.size) best = { lay, area: a };
      if (lay.size >= Math.floor(maxSize)) break;
    }
    let { x, y, w, h } = best ? best.area : it.areas[it.areas.length - 1];
    const cx = x + w / 2;
    const cy = y + h / 2;
    let lay = best && best.lay;
    // Nothing fits at a readable size (text over artwork, tiny bubbles):
    // widen the box around its centre, then, as a last resort, shrink the
    // type and hard-break words.
    let grow = 0;
    while (!lay && grow < 14) {
      grow++;
      w = Math.min(W * 0.96, w * 1.18 + 4);
      h = Math.min(H * 0.96, h * 1.04);
      lay = fit(ctx, tokens, sep, w, h, minSize, maxSize);
    }
    for (let s = Math.floor(minSize) - 1; !lay && s >= 7; s--) lay = layoutAt(ctx, tokens, sep, s, w, h, true);
    if (!lay) lay = layoutAt(ctx, tokens, sep, 7, w, 1e9, true);
    if (!lay) continue;

    // keep the text box inside the image
    const bx = Math.max(w / 2 + 2, Math.min(W - w / 2 - 2, cx));
    const lh = lay.size * LINE_HEIGHT;
    const total = lay.lines.length * lh;
    const by = Math.max(total / 2 + 2, Math.min(H - total / 2 - 2, cy));

    ctx.font = fontOf(lay.size);
    // An outline in the bubble colour keeps the text legible where it runs
    // over line art or outside the cleaned area.
    const overflow = grow > 0 || !it.flat;
    ctx.strokeStyle = rgb(it.bg);
    ctx.lineWidth = Math.max(2, lay.size * (overflow ? 0.3 : 0.16));
    ctx.fillStyle = rgb(it.fg);
    let ly = by - total / 2 + lh / 2;
    for (const line of lay.lines) {
      ctx.strokeText(line, bx, ly);
      ly += lh;
    }
    ly = by - total / 2 + lh / 2;
    for (const line of lay.lines) {
      ctx.fillText(line, bx, ly);
      ly += lh;
    }
  }
}
