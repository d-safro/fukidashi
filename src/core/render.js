// Typesets (letters) the translations onto the cleaned page.
//
//   drawBlocks(ctx, W, H, items, opts)
//
// works in three steps:
//   1. plan    every item gets a role (speech, shout, caption, text on the
//              artwork), a font, the shape of its bubble and the size its
//              original lettering asks for;
//   2. size    one body size is chosen for the whole page (hand lettering has
//              ONE size; only shouts, whispers and bubbles that are really too
//              small deviate), then every text is set into its bubble shape
//              with optimal line breaks (layout.js, linebreak.js), in columns
//              for Japanese/Chinese where the original was vertical (vertical.js);
//   3. paint   ink colour of the original, outline in the colour behind it.
//
// Runs in a browser worker (OffscreenCanvas) and on Skia (@napi-rs/canvas);
// only canvas API common to both is used.
import { FONTS } from './fonts.js';
import { hasCJK, measureUnits, segment } from './linebreak.js';
import { compose, ellipseShape, fits, growShape, maxFit, profileShape, rectShape, rowsShape, scaleShape } from './layout.js';
import { VFACE, placeColumns, transpose, verticalUnits, wantsVertical } from './vertical.js';

const FACE = Object.fromEntries(FONTS.map((f) => [f.role, f]));
export const FONT_FAMILY = FACE.dialogue.family;

// System fonts for CJK text, per language so that Han characters get the
// regional glyph forms. Covers Linux/Android (Noto), Tor Browser's bundled
// fonts (Noto Sans JP/KR/SC), macOS and Windows.
const CJK_FONTS = {
  ja: ['Noto Sans CJK JP', 'Noto Sans JP', 'Hiragino Sans', 'Hiragino Kaku Gothic ProN', 'Yu Gothic', 'Meiryo', 'MS PGothic'],
  ko: ['Noto Sans CJK KR', 'Noto Sans KR', 'Apple SD Gothic Neo', 'Malgun Gothic', 'NanumGothic'],
  zh: ['Noto Sans CJK SC', 'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei', 'Source Han Sans SC', 'WenQuanYi Micro Hei'],
};
const isCJKLang = (l) => l === 'ja' || l === 'ko' || l === 'zh';
const quote = (f) => (/^[a-z-]+$/.test(f) ? f : `"${f}"`);

function stack(first, ...langs) {
  const out = [];
  for (const f of [...first, ...langs.flatMap((l) => CJK_FONTS[l] || []), ...CJK_FONTS.ja, ...CJK_FONTS.ko, ...CJK_FONTS.zh, 'sans-serif']) if (f && !out.includes(f)) out.push(f);
  return out.map(quote).join(', ');
}

// Metrics of the system CJK fonts (Noto Sans CJK; the others are within a few percent).
const CJK_METRICS = { top: 0.82, bottom: 0.08, lh: 1.24, cap: 0.73 };
const CJK_WEIGHT = { dialogue: 700, italic: 500, shout: 900, sfx: 900 };

/**
 * The font for a role in a language.
 * @returns { css(size), top, bottom, lh, cap, role, cjk }  metrics in units of the size
 */
function faceFor(role, target, source, upper, text) {
  if (isCJKLang(target)) {
    const fam = stack([], target, source);
    const weight = CJK_WEIGHT[role] || 700;
    return { role, cjk: true, ...CJK_METRICS, css: (s) => `normal ${weight} ${s}px ${fam}` };
  }
  const f = FACE[role] || FACE.dialogue;
  const fam = stack([f.family], source);
  const mixedCJK = hasCJK(text); // untranslated leftovers: make room for the taller glyphs
  const top = mixedCJK ? CJK_METRICS.top : upper ? f.cap : (f.cap + f.asc) / 2;
  const bottom = mixedCJK ? CJK_METRICS.bottom : upper ? 0.01 : f.desc * 0.45;
  const lh = mixedCJK ? CJK_METRICS.lh : upper ? f.lhCaps : f.lhMixed;
  return { role, cjk: false, top, bottom, lh, cap: f.cap, xh: f.xh, css: (s) => `${f.style} ${f.weight} ${s}px ${fam}` };
}

/** Extension host: load the bundled fonts into the worker (`base` ends with a slash). */
export async function loadFonts(base, fonts = FONTS) {
  if (typeof FontFace === 'undefined' || typeof self === 'undefined' || !self.fonts) return false;
  let ok = true;
  for (const f of fonts) {
    try {
      self.fonts.add(await new FontFace(f.family, `url(${base}fonts/${f.file})`, { weight: f.weight, style: f.style }).load());
    } catch {
      ok = false;
    }
  }
  return ok;
}

const rgb = (c, a = 1) => (a >= 1 ? `rgb(${c[0] | 0},${c[1] | 0},${c[2] | 0})` : `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`);
const lum = (c) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const half = (v) => Math.round(v * 2) / 2;
const count = (s) => Array.from(s || '').length;

const LOUD = /[!！]{2,}|[!！][?？]|[?？][!！]|[‼⁉⁈]/;

function cleanText(raw, target, upper) {
  let t = String(raw ?? '')
    .replace(/[\u0000-\u001f\u200b\ufeff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return '';
  if (!isCJKLang(target)) {
    t = t.replace(/\s+([,.;:!?…»”)\]])/g, '$1').replace(/([¿¡«“(\[])\s+/g, '$1'); // "word !" -> "word!"
    t = t.replace(/[.…‥]{2,}/g, (m) => (/[…‥]|\.{3}/.test(m) ? '...' : m)).replace(/^(\.{3}|…)\s+(?=\S)/, '$1'); // "... and" -> "...and"
    if (upper) t = t.toUpperCase();
  } else if (target === 'ko') {
    t = t.replace(/[.…‥]{2,}/g, (m) => (/[…‥]|\.{3}/.test(m) ? '…' : m));
  } else {
    // Japanese/Chinese typography: full-width punctuation after CJK characters.
    // A single ! or ? is a full-width character; runs ("!?", "!!") stay
    // narrow so that they can share one cell.
    const C = '[\\u3040-\\u30ff\\u3400-\\u9fff\\uff00-\\uffef\\u3000-\\u303f]';
    t = t.replace(/[!?！？]+/g, (m) => (m.length === 1 ? (m === '!' || m === '！' ? '！' : '？') : m.replace(/！/g, '!').replace(/？/g, '?')));
    t = t.replace(/[.…‥]{2,}|。{3,}/g, (m) => (/[…‥。]|\.{3}/.test(m) ? '…' : m));
    t = t.replace(new RegExp(`(?<=${C}),\\s*`, 'g'), target === 'ja' ? '、' : '，');
    t = t.replace(new RegExp(`(?<=${C})\\.(?![.\\d])\\s*`, 'g'), '。');
    t = t.replace(new RegExp(`(?<=${C}):\\s*`, 'g'), '：').replace(new RegExp(`(?<=${C});\\s*`, 'g'), '；');
  }
  return t;
}

/** What kind of lettering is this? Uses the detector's verdict when there is one. */
function roleOf(it, text) {
  const b = it.block || {};
  const e = it.erase || {};
  const kind = String(b.kind || e.kind || it.kind || '').toLowerCase();
  const loud = LOUD.test(it.srcText || '') || LOUD.test(text);
  const flat = it.flat !== false;
  if (kind === 'sfx') return 'sfx';
  if (kind === 'free' || kind === 'sign' || (!kind && !flat)) return loud ? 'sfx' : 'free';
  if (kind === 'shout' || b.spiky || e.spiky || loud) return 'shout';
  if (kind === 'thought' || /^[(（][^()（）]+[)）]$/.test(text)) return 'italic'; // (an aside)
  if (kind === 'caption' || kind === 'narration' || kind === 'box') return 'caption';
  return 'dialogue';
}

// Font size that matches the original lettering optically.
function wantedSize(it, face, upper, target) {
  const b = it.block || {};
  const e = it.erase || {};
  const srcCJK = isCJKLang(it.source) || (!it.source && hasCJK(it.srcText || ''));
  // The detector measures the thickness of the original lines: the full glyph
  // for CJK, about 0.82 em for Latin lettering. Without lines there is only
  // the pipeline's estimate from the box area.
  const thick = b.fontSize || e.fontSize || 0;
  const srcMixed = /\p{Ll}/u.test(it.srcText || '');
  const g = thick > 0 ? (srcCJK ? thick : thick / (srcMixed ? 0.92 : 0.82)) : it.glyph || 0;
  if (!(g > 0)) return 0;
  if (isCJKLang(target)) return srcCJK ? g : srcMixed ? g * 0.94 : g * 1.02;
  if (srcCJK) return upper ? (g * 0.64) / face.cap : (g * 0.57) / (face.xh || 0.5);
  // Latin to Latin: capitals read larger than the mixed case they replace
  return upper && srcMixed ? g * 0.9 : g;
}

const isRect = (r) => r && r.w > 0 && r.h > 0;
const isRows = (r) => r && r.step > 0 && r.x0 && r.x1 && r.x0.length > 0 && r.x0.length === r.x1.length;

function shapeOf(it, role) {
  const areas = (it.areas || []).filter(isRect);
  const e = it.erase || {};
  const b = it.block || {};
  if (!areas.length) {
    if (isRect(b)) areas.push({ x: b.x, y: b.y, w: b.w, h: b.h });
    else return null;
  }
  const flat = it.flat !== false;
  const base = areas[0];
  if (role === 'caption') {
    // a box whose inside the cleaner has measured: stay clear of its frame
    // (not for narration on open background: there the text stays where it was)
    const inner = e.open ? null : [e.inner, e.rect, e.textRect].find(isRect);
    if (inner && inner.w * inner.h >= base.w * base.h * 0.7) return rectShape(inner, { padX: 0.25, padY: 0.12 });
  }
  // The bubble interior row by row, when the cleaner hands it over: the exact
  // outline instead of a handful of rectangles. (On open plain background,
  // erase.open, the rows are simply wide; whatever walls there are still count.)
  if (isRows(e.rows)) {
    const o = { padX: 0.18, padY: 0.1, inset: 0.035, base };
    const s = rowsShape(e.rows, base.x + base.w / 2, base.y + base.h / 2, o);
    if (s) {
      // The original lettering may sit off-centre in its bubble. Where the
      // translation needs more room than that leaves, it may move to the middle.
      const c = e.ellipse;
      if (!e.open && c && c.rx > 0 && Math.hypot(c.cx - s.cx, c.cy - s.cy) > Math.min(c.rx, c.ry) * 0.12) s.alt = rowsShape(e.rows, c.cx, c.cy, { ...o, base: null });
      return s;
    }
  }
  if (areas.length === 1) return rectShape(base);
  // text on the artwork has no outline to stay away from
  // (the cleaner's rectangles already keep a margin to the bubble outline)
  return profileShape(areas, flat ? { padX: 0.18, padY: 0.1, smooth: areas.length > 5 } : { padX: 0, padY: 0, smooth: false });
}

function percentile(vals, weights, p) {
  const idx = vals.map((_, i) => i).sort((a, b) => vals[a] - vals[b]);
  let total = 0;
  for (const w of weights) total += w;
  let acc = 0;
  for (const i of idx) {
    acc += weights[i];
    if (acc >= total * p - 1e-9) return vals[i];
  }
  return vals[idx[idx.length - 1]];
}

/**
 * Decide font, size, lines and position for every item.
 * @returns plans [{ item, role, face, size, lines:[{text,x,y}], box, overflow, vertical }]
 */
export function planBlocks(ctx, W, H, items, { uppercase = true, target } = {}) {
  const ref = Math.min(W, H * 0.75);
  const floorSize = Math.max(8, ref * 0.0105); // smallest type we set before letting text leave its bubble
  const bodyMax = Math.max(14, ref * 0.045);
  const loudMax = Math.max(20, ref * 0.085);
  const fallbackSize = Math.max(12, ref * 0.02);
  const AT = 100; // widths are measured once at this size and scaled

  const plans = [];
  for (const it of items || []) {
    if (!it) continue;
    const tgt = target || (hasCJK(it.text || '') ? 'ja' : 'en');
    const upper = !!uppercase && !isCJKLang(tgt);
    const text = cleanText(it.text, tgt, upper);
    if (!text) continue;
    const role = roleOf(it, text);
    const shape = shapeOf(it, role);
    if (!shape || !(shape.maxW > 0) || !(shape.hh > 0)) continue;
    // a box that is not on the page at all is a mistake upstream: nothing to letter
    if (shape.cx + shape.maxW / 2 < 0 || shape.cx - shape.maxW / 2 > W || shape.cy + shape.hh < 0 || shape.cy - shape.hh > H) continue;
    const srcLen = count(it.srcText) || count(text);
    const want = wantedSize(it, faceFor('dialogue', tgt, it.source, upper, text), upper, tgt);
    plans.push({ item: it, text, target: tgt, upper, role, shape, srcLen, want: clamp(want || fallbackSize, floorSize, loudMax), sized: want > 0 });
  }
  if (!plans.length) return plans;

  // --- the body size of the page: what most of the running text is set in ------
  // (long texts say more about it than a two-letter sound effect)
  const quiet = plans.filter((p) => p.role !== 'shout' && p.role !== 'sfx');
  let B = 0;
  if (quiet.length) B = Math.min(bodyMax, percentile(quiet.map((p) => p.want), quiet.map((p) => clamp(p.srcLen, 1, 40)), 0.5));
  // short texts lettered much larger than the body are shouts or sound effects
  for (const p of quiet) if (B && p.sized && p.want >= B * 1.5 && p.srcLen <= 8) p.role = p.item.flat === false ? 'sfx' : 'shout';

  // --- fonts and measurements ---------------------------------------------------
  for (const p of plans) {
    p.loud = p.role === 'shout' || p.role === 'sfx';
    p.face = faceFor(p.role === 'free' || p.role === 'caption' ? 'dialogue' : p.role, p.target, p.item.source, p.upper, p.text);
    const cache = new Map();
    const width = (s) => {
      let w = cache.get(s);
      if (w === undefined) {
        ctx.font = p.face.css(AT);
        cache.set(s, (w = ctx.measureText(s).width));
      }
      return w;
    };
    p.width = width;
    p.vertical = wantsVertical(p);
    if (p.vertical) {
      const v = verticalUnits(p.text, p.target, width, AT);
      p.set = { units: v.units, m: v.m, shape: transpose(p.shape), alt: p.shape.alt ? transpose(p.shape.alt) : null, face: { ...VFACE, css: p.face.css }, opts: { uniform: true, tall: 1.25, lineBias: 0.02 } };
    } else {
      const measure = (units) => {
        const m = measureUnits(units, units.map((u) => width(u.t)), width(' '), width('-'));
        m.at = AT;
        return m;
      };
      const units = segment(p.text, p.target);
      p.set = { units, m: measure(units), shape: p.shape, alt: p.shape.alt || null, face: p.face, opts: {}, measure };
    }
  }
  const live = plans.filter((p) => p.set.units.length);

  // --- one size for the running text ---------------------------------------------
  const body = live.filter((p) => !p.loud);
  // (the size estimates scatter by some 15 %: within that band it is the same size)
  const regular = body.filter((p) => p.want >= B * 0.74 && p.want <= B * 1.3);
  if (regular.length) {
    const ones = regular.map(() => 1);
    const up = B * 1.18;
    // room: the largest size each bubble takes; comfy: the largest it takes with air around the text
    const fit = (p, k) => {
      const S = p.set;
      let s = maxFit(S.m, k < 1 ? scaleShape(S.shape, k) : S.shape, S.face, floorSize, up, S.opts);
      if (s < up && S.alt) s = Math.max(s, maxFit(S.m, k < 1 ? scaleShape(S.alt, k) : S.alt, S.face, floorSize, up, S.opts));
      return s || floorSize;
    };
    const room = regular.map((p) => fit(p, 1));
    // (only real bubbles count: text on the artwork or on open background has no shape to fill)
    const inBubble = regular.filter((p) => p.item.flat !== false && !(p.item.erase && p.item.erase.open));
    const comfy = inBubble.map((p) => fit(p, 0.8));
    const airy = comfy.length ? percentile(comfy, comfy.map(() => 1), 0.34) : 0;
    if (airy > B) B = Math.min(airy, bodyMax); // short translations in roomy bubbles: fill them a little more
    else B = clamp(percentile(room, ones, 0.34), B * 0.8, B); // a crowded page steps down as a whole, not bubble by bubble
  }
  B = half(B);
  for (const p of live) {
    if (p.loud) p.goal = clamp(Math.max(p.want, (B || p.want) * 1.2), floorSize, loudMax);
    else p.goal = regular.includes(p) ? B : clamp(p.want, floorSize, bodyMax * 1.25);
    p.goal = half(p.goal);
  }

  for (const p of live) set(p, W, H, floorSize);
  return live.filter((p) => p.lines && p.lines.length);
}

// Set one text: at its goal size if the bubble takes it, else smaller, else
// hyphenated, else beyond the bubble.
function set(p, W, H, floorSize) {
  const S = p.set;
  const { face, opts } = S;
  // inside a bubble rather small than spilling over its outline; on the artwork there is no outline to respect
  const lo = Math.min(p.goal, Math.max(floorSize, p.goal * (p.loud ? 0.42 : p.item.flat === false ? 0.68 : 0.5)));
  let { units, m } = S;
  let shape = S.shape;
  let lay = null;
  let overflow = false;
  const tryIn = (sh, hi) => {
    let s = maxFit(m, sh, face, lo, hi, opts);
    let l = null;
    for (let i = 0; !l && s >= lo && s > 0 && i < 6; i++, s -= 0.5) l = compose(units, m, sh, s, face, opts);
    // The largest size may only be possible with ugly breaks (inside a word,
    // before a particle, after "the"). A slightly smaller size with clean
    // breaks reads better, but one size for the page matters more: only a
    // little for words, more for CJK (a word cut in two), most for a shout
    // (a word or two: better small than cut in half).
    const s0 = l ? l.size : 0;
    const least = p.loud ? 0.6 : isCJKLang(p.target) && p.target !== 'ko' ? 0.87 : 0.93;
    for (let k = 0.94; l && l.bad && k > least; k -= 0.06) {
      const t = half(s0 * k);
      if (t < lo) break;
      const c = compose(units, m, sh, t, face, opts);
      if (c && c.bad < l.bad) l = c;
    }
    return l;
  };
  const hyphenate = () => {
    if (!S.measure || units !== S.units) return false;
    const u = segment(p.text, p.target, { hyphenate: true });
    if (u.length === units.length) return false;
    units = u;
    m = S.measure(u);
    return true;
  };
  lay = tryIn(shape, p.goal);
  if ((!lay || lay.size < p.goal) && S.alt) {
    const other = tryIn(S.alt, p.goal);
    if (other && (!lay || other.size > lay.size * 1.04)) {
      lay = other;
      shape = S.alt;
    }
  }
  const home = shape;
  // A word wider than the bubble even at the smallest size: hyphenate it
  // (Korean: break it between syllables).
  if (!lay && (m.widest * lo) / m.at > shape.maxW * 0.97 && hyphenate()) {
    const plain = maxFit(S.m, shape, face, floorSize, lo, opts); // what it would be without hyphens
    lay = tryIn(shape, plain ? Math.min(p.goal, Math.max(lo, plain * 1.3)) : p.goal);
  }
  // Too much text for the bubble at a readable size: let the block grow
  // beyond it (the outline keeps it legible), wider rather than taller.
  const gx = p.vertical ? 1.07 : 1.13;
  const gy = p.vertical ? 1.1 : 1.05;
  if (!lay) {
    for (let g = 1; g <= 14 && !lay; g++) {
      const grown = growShape(home, Math.pow(gx, g), Math.pow(gy, g), W, H);
      if (!fits(m, grown, lo, face, opts)) continue;
      lay = tryIn(grown, Math.min(p.goal, lo * 1.15));
      if (lay) shape = grown;
    }
    overflow = !!lay;
  }
  if (!lay) {
    const grown = growShape(home, Math.pow(gx, 14), Math.pow(gy, 14), W, H);
    hyphenate();
    for (let s = lo; s >= 6 && !lay; s -= 0.5) if (fits(m, grown, s, face, opts)) lay = compose(units, m, grown, s, face, opts);
    if (!lay) {
      // give up on the height: a column as wide as allowed, however long
      const col = rectShape({ x: grown.cx - grown.maxW / 2, y: grown.cy - 4 * H, w: grown.maxW, h: 8 * H });
      for (let s = Math.min(lo, 9); s >= 4 && !lay; s -= 1) if (fits(m, col, s, face, opts)) lay = compose(units, m, col, s, face, opts);
    }
    shape = grown;
    overflow = true;
  }
  if (!lay) return;
  p.size = lay.size;
  p.overflow = overflow;
  p.tight = lay.tight;

  let lines;
  let box;
  if (p.vertical) {
    const v = placeColumns(units, m, lay, shape.cx, shape.cy, p.width, m.at);
    lines = v.glyphs;
    box = v.box;
  } else {
    let wmax = 0;
    for (const l of lay.lines) wmax = Math.max(wmax, l.w);
    box = { x: shape.cx - wmax / 2, y: shape.cy - lay.H / 2, w: wmax, h: lay.H };
    lines = lay.lines.map((l) => ({ text: l.text, x: shape.cx, y: shape.cy + l.y, w: l.w }));
  }
  // keep the block on the page
  const dx = box.w + 4 < W ? clamp(box.x, 2, W - 2 - box.w) - box.x : W / 2 - (box.x + box.w / 2);
  const dy = box.h + 4 < H ? clamp(box.y, 2, H - 2 - box.h) - box.y : H / 2 - (box.y + box.h / 2);
  if (dx || dy) {
    for (const l of lines) {
      l.x += dx;
      l.y += dy;
    }
    box.x += dx;
    box.y += dy;
  }
  p.lines = lines;
  p.box = box;
  // lettering that was drawn at a slant stays at that slant (degrees, clockwise;
  // two short lines can measure a few degrees off, so small angles are ignored)
  const angle = +((p.item.block && p.item.block.angle) ?? (p.item.erase && p.item.erase.angle) ?? 0) || 0;
  if (Math.abs(angle) >= 8 && Math.abs(angle) <= 40) p.angle = (angle * Math.PI) / 180;
}

function paint(ctx, p) {
  const it = p.item;
  const fg = it.fg || [17, 17, 17];
  let bg = it.bg || [255, 255, 255];
  // lettering that had an outline or glow of its own keeps that colour
  const own = it.erase && Array.isArray(it.erase.outline) && it.erase.outline.length >= 3 ? it.erase.outline : null;
  if (own && Math.abs(lum(fg) - lum(own)) >= 60) bg = own;
  // an outline needs contrast with the ink to be of any use
  if (Math.abs(lum(fg) - lum(bg)) < 70) bg = lum(fg) > 128 ? [0, 0, 0] : [255, 255, 255];
  const s = p.size;
  const onArt = it.flat === false;
  ctx.save();
  ctx.font = p.face.css(s);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  if (p.angle) {
    const cx = p.box.x + p.box.w / 2;
    const cy = p.box.y + p.box.h / 2;
    ctx.translate(cx, cy);
    ctx.rotate(p.angle);
    ctx.translate(-cx, -cy);
  }
  const each = (fn) => {
    for (const l of p.lines) {
      if (l.rot !== undefined || l.sx !== undefined) {
        ctx.save();
        ctx.translate(l.x, l.y);
        if (l.rot) ctx.rotate(l.rot);
        if (l.sx) ctx.scale(l.sx, 1);
        fn(l.text, 0, l.oy || 0);
        ctx.restore();
      } else fn(l.text, l.x, l.y);
    }
  };
  const stroke = (width, alpha) => {
    ctx.strokeStyle = rgb(bg, alpha);
    ctx.lineWidth = width;
    each((t, x, y) => ctx.strokeText(t, x, y));
  };
  if (own && onArt && !p.overflow) {
    // the original was outlined: a clean edge like its own
    stroke(Math.max(3, s * 0.3), 0.22);
    stroke(Math.max(2, s * (p.role === 'sfx' ? 0.2 : 0.16)), 1);
  } else if (onArt || p.overflow) {
    // On artwork a hard outline looks like a sticker: a soft halo that fades
    // out, then a narrow solid edge.
    const k = p.role === 'sfx' ? 1.25 : 1;
    stroke(Math.max(4, s * 0.42 * k), 0.16);
    stroke(Math.max(3, s * 0.28 * k), 0.32);
    stroke(Math.max(2, s * 0.16 * k), 0.95);
  } else {
    // inside a clean bubble: just enough to cover what the eraser left
    stroke(Math.max(1.5, s * 0.1), 1);
  }
  ctx.fillStyle = rgb(fg);
  each((t, x, y) => ctx.fillText(t, x, y));
  ctx.restore();
}

/**
 * @param ctx   2D context already holding the cleaned page
 * @param items [{ text, areas:[{x,y,w,h}], bg, fg, flat, glyph, srcText, source, block, erase }]
 *              areas[0] is the original text box, the rest are larger
 *              rectangles inside the same bubble; glyph is the estimated
 *              size of the original characters in pixels. Only text and
 *              areas (or block) are required.
 * @param opts  { uppercase, target: 'en'|'es'|'ja'|'ko'|'zh' }
 * @returns the layout plans (for tests and debugging)
 */
export function drawBlocks(ctx, W, H, items, opts = {}) {
  const plans = planBlocks(ctx, W, H, items, opts || {});
  for (const p of plans) paint(ctx, p);
  return plans;
}

export { ellipseShape };
