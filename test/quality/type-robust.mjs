// Typesetting stress test: odd inputs must neither throw nor leave the page.
//   node test/quality/type-robust.mjs [--out dir]
// Writes <out>/robust-<lang>.png for a look and exits non-zero on a failure.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { drawBlocks } from '../../src/core/render.js';
import { FONTS } from '../../src/core/fonts.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const { values: v } = parseArgs({ options: { out: { type: 'string', default: join(ROOT, 'test/out/type') } } });
for (const f of FONTS) GlobalFonts.registerFromPath(join(ROOT, 'node_modules', f.npm), f.family);
await mkdir(v.out, { recursive: true });

const W = 900;
const H = 1200;
const LONG = {
  en: "Listen to me very carefully, because I am only going to say this once: if you ever touch my sister again I will personally make sure that you regret the day you were born, you worthless piece of shit!",
  es: '¡Escúchame con muchísima atención, porque solo te lo voy a decir una vez: si vuelves a tocar a mi hermana, me encargaré personalmente de que te arrepientas del día en que naciste, pedazo de mierda, ¿entendido?!',
  ja: 'よく聞け、一度しか言わないからな。もう一度でも妹に手を出したら、生まれてきたことを後悔させてやる、このクソ野郎が！！絶対に許さないからな、覚悟しておけよ。',
  ko: '잘 들어, 딱 한 번만 말할 테니까. 내 동생한테 또 손대면 태어난 걸 후회하게 만들어 주겠어, 이 개자식아!! 절대로 용서하지 않을 거야, 각오해.',
  zh: '给我听好了，我只说一遍：你要是再敢碰我妹妹一下，我一定让你后悔来到这个世界上，你这个混蛋！！我绝对不会原谅你的，给我等着。',
};
const SHOUT = { en: 'NOOOOOOO!!', es: '¡¡NOOOOOO!!', ja: 'やめろおおお！！', ko: '안 돼애애애!!', zh: '不要啊啊啊！！' };
const WORD = { en: 'Supercalifragilisticexpialidocious', es: 'Electroencefalografistas', ja: 'スーパーカリフラジリスティックエクスピアリドーシャス', ko: '수퍼칼리프래질리스틱엑스피알리도셔스', zh: '超级无敌霹雳旋风回旋踢必杀技' };
const SHORT = { en: 'Huh?', es: '¿Eh?', ja: 'え？', ko: '어?', zh: '啊？' };

const oval = (cx, cy, rx, ry, n = 14) => {
  // what cleaner.findAreas() returns for an elliptical bubble around a small text box
  const a = [{ x: cx - rx * 0.3, y: cy - ry * 0.5, w: rx * 0.6, h: ry }];
  for (let i = 1; i <= n; i++) {
    const hh = (ry * 0.94 * i) / (n + 0.5);
    const hw = rx * Math.sqrt(1 - (hh / ry) ** 2) * 0.92;
    a.push({ x: Math.round(cx - hw), y: Math.round(cy - hh), w: Math.round(2 * hw), h: Math.round(2 * hh) });
  }
  return a;
};
let failed = 0;
for (const lang of ['en', 'es', 'ja', 'ko', 'zh']) {
  const cjkSrc = lang === 'en' || lang === 'es';
  const base = { bg: [255, 255, 255], fg: [17, 17, 17], flat: true, glyph: 26, source: cjkSrc ? 'ja' : 'en', srcText: cjkSrc ? 'これはテストです' : 'This is a test' };
  const bubbles = [
    { cx: 150, cy: 120, rx: 120, ry: 80, text: LONG[lang] }, // far too long for the bubble
    { cx: 450, cy: 120, rx: 60, ry: 45, text: LONG[lang] }, // ... and for a tiny one
    { cx: 730, cy: 120, rx: 140, ry: 90, text: SHOUT[lang], srcText: 'うわあああ！！', glyph: 60 },
    { cx: 150, cy: 360, rx: 45, ry: 130, text: WORD[lang] }, // one long word, tall narrow bubble
    { cx: 420, cy: 360, rx: 130, ry: 100, text: WORD[lang] },
    { cx: 730, cy: 360, rx: 130, ry: 110, text: SHORT[lang] },
    { cx: 20, cy: 600, rx: 100, ry: 70, text: LONG[lang].slice(0, 60) }, // cut by the left edge
    { cx: 880, cy: 600, rx: 100, ry: 70, text: LONG[lang].slice(0, 60) }, // ... the right edge
    { cx: 450, cy: 12, rx: 150, ry: 40, text: LONG[lang].slice(0, 40) }, // ... the top
    { cx: 450, cy: 1190, rx: 150, ry: 40, text: LONG[lang].slice(0, 40) }, // ... the bottom
    { cx: 450, cy: 600, rx: 170, ry: 110, text: LONG[lang].slice(0, 90) },
  ];
  const items = bubbles.map((b) => ({ ...base, ...b, areas: oval(b.cx, b.cy, b.rx, b.ry) }));
  items.push(
    { ...base, text: '', areas: oval(100, 850, 80, 50) },
    { ...base, text: '   \n\t ', areas: oval(100, 850, 80, 50) },
    { ...base, text: null, areas: oval(100, 850, 80, 50) },
    { text: SHORT[lang] }, // nothing to place it with
    { text: SHORT[lang], areas: [] },
    { text: SHORT[lang], areas: [{ x: 100, y: 850, w: 0, h: 0 }] },
    { text: LONG[lang].slice(0, 30), areas: [{ x: 60, y: 820, w: 160, h: 60 }] }, // only text and one box
    { text: LONG[lang].slice(0, 30), block: { x: 300, y: 820, w: 40, h: 200, vertical: true, kind: 'bubble' }, source: 'ja', srcText: '縦書きのテキスト' }, // block only
    { ...base, text: LONG[lang].slice(0, 50), flat: false, bg: [60, 30, 90], fg: [255, 240, 120], areas: [{ x: 420, y: 830, w: 60, h: 220 }, { x: 370, y: 880, w: 160, h: 120 }], block: { kind: 'free', angle: -12 } },
    { ...base, text: SHOUT[lang], flat: false, bg: [200, 40, 40], fg: [255, 255, 255], glyph: NaN, areas: [{ x: 600, y: 850, w: 260, h: 90 }], block: { kind: 'sfx', angle: 9 } },
    { ...base, text: LONG[lang].slice(0, 70), bg: [0, 0, 0], fg: [255, 255, 255], areas: [{ x: 600, y: 1000, w: 250, h: 110 }], block: { kind: 'caption' } },
    { ...base, text: `(${SHORT[lang]})`, areas: oval(170, 1090, 120, 60) },
    { ...base, text: 'A', areas: [{ x: -50, y: -50, w: 30, h: 30 }] }, // off the page
    { ...base, text: LONG[lang], areas: [{ x: 5000, y: 5000, w: 10, h: 10 }] },
  );
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#9aa7b8';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#fff';
  ctx.strokeStyle = '#111';
  ctx.lineWidth = 3;
  for (const b of bubbles) {
    ctx.beginPath();
    ctx.ellipse(b.cx, b.cy, b.rx, b.ry, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.fillStyle = '#000';
  ctx.fillRect(600, 1000, 250, 110);
  let plans;
  const t0 = performance.now();
  try {
    plans = drawBlocks(ctx, W, H, items, { uppercase: lang === 'en' || lang === 'es', target: lang });
  } catch (e) {
    console.error(`${lang}: THREW`, e);
    failed++;
    continue;
  }
  const ms = performance.now() - t0;
  let bad = 0;
  for (const p of plans) {
    const b = p.box;
    const ok = b && [b.x, b.y, b.w, b.h, p.size].every(Number.isFinite) && b.x >= -1 && b.y >= -1 && (b.x + b.w <= W + 1 || b.w > W - 6) && (b.y + b.h <= H + 1 || b.h > H - 6) && p.size >= 4;
    if (!ok) {
      bad++;
      console.error(`${lang}: bad plan`, p.text.slice(0, 30), b, p.size);
    }
  }
  failed += bad;
  await writeFile(join(v.out, `robust-${lang}.png`), canvas.toBuffer('image/png'));
  console.log(`${lang}: ${plans.length} of ${items.length} items set in ${ms.toFixed(1)} ms, sizes ${plans.map((p) => p.size).join(' ')}${bad ? `, ${bad} BAD` : ''}`);
}
// degenerate calls
const ctx = createCanvas(10, 10).getContext('2d');
for (const args of [[ctx, 10, 10, []], [ctx, 10, 10, null], [ctx, 10, 10, [null, {}, { text: 'x' }]], [ctx, 0, 0, [{ text: 'x', areas: [{ x: 0, y: 0, w: 5, h: 5 }] }]], [ctx, 10, 10, [{ text: 'hello world', areas: [{ x: 0, y: 0, w: 5, h: 5 }] }], null]]) {
  try {
    drawBlocks(...args);
  } catch (e) {
    console.error('degenerate call THREW', e);
    failed++;
  }
}
console.log(failed ? `${failed} FAILURES` : 'ok');
process.exit(failed ? 1 : 0);
