// Draws a synthetic page with lettering set straight on screentone, hatching,
// paper grain and a noisy gradient: the backgrounds a plain smooth fill gets
// wrong. Original content, safe to keep.
//   node test/quality/make-tone.mjs [out.png]
import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { ROOT } from './lib.mjs';

const out = process.argv[2] || join(ROOT, 'test/out/quality/tone-page.png');
const W = 1100;
const H = 1560;
const cv = createCanvas(W, H);
const g = cv.getContext('2d');
g.fillStyle = '#fff';
g.fillRect(0, 0, W, H);

let seed = 12345;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-9)) * Math.cos(2 * Math.PI * rnd());

function panel(x, y, w, h, paint) {
  const img = g.createImageData(w, h);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const v = Math.max(0, Math.min(255, paint(i, j)));
      const o = (j * w + i) * 4;
      img.data[o] = img.data[o + 1] = img.data[o + 2] = v;
      img.data[o + 3] = 255;
    }
  }
  g.putImageData(img, x, y);
  g.strokeStyle = '#111';
  g.lineWidth = 5;
  g.strokeRect(x, y, w, h);
}
// smooth dot: 1 inside radius r, antialiased edge
const dot = (dx, dy, r) => Math.max(0, Math.min(1, r + 0.5 - Math.hypot(dx, dy)));

// 1: 45-degree dot screen, period 8
panel(30, 30, 500, 480, (i, j) => {
  const u = (i + j) / Math.SQRT2;
  const v = (i - j) / Math.SQRT2;
  const p = 6;
  const du = ((u % p) + p) % p - p / 2;
  const dv = ((v % p) + p) % p - p / 2;
  return 232 - 170 * dot(du, dv, 1.7);
});
// 2: hatching
panel(560, 30, 510, 480, (i, j) => {
  const t = i * Math.cos(1.1) + j * Math.sin(1.1);
  const d = Math.abs((((t % 9) + 9) % 9) - 4.5);
  return 244 - 150 * Math.max(0, Math.min(1, 1.6 - d));
});
// 3: paper grain on a gradient
panel(30, 540, 500, 480, (i, j) => 150 + 80 * (j / 480) + 7 * gauss());
// 4: dark dot tone with a gradient in dot size
panel(560, 540, 510, 480, (i, j) => {
  const p = 7;
  const dx = ((i % p) + p) % p - p / 2;
  const dy = ((j % p) + p) % p - p / 2;
  return 40 + 150 * dot(dx, dy, 1.2 + 1.3 * (j / 480));
});
// 5: coarse grain (scanned paper look), wide
panel(30, 1050, 1040, 480, (i, j) => 205 + 14 * gauss() + 20 * Math.sin(i / 90) * Math.cos(j / 70));

function text(lines, x, y, size, { fill = '#111', stroke = null, vertical = false } = {}) {
  g.font = `700 ${size}px "Noto Sans CJK JP", "Noto Sans JP", sans-serif`;
  g.textBaseline = 'middle';
  g.textAlign = 'center';
  g.lineJoin = 'round';
  const draw = (s, px, py) => {
    if (stroke) {
      g.strokeStyle = stroke;
      g.lineWidth = size * 0.22;
      g.strokeText(s, px, py);
    }
    g.fillStyle = fill;
    g.fillText(s, px, py);
  };
  if (vertical) {
    lines.forEach((l, c) => Array.from(l).forEach((ch, r) => draw(ch, x - c * size * 1.3, y + r * size * 1.08)));
  } else lines.forEach((l, r) => draw(l, x, y + r * size * 1.3));
}
text(['ふざけるな', 'この野郎'], 330, 120, 40, { vertical: true });
text(['絶対に', '許さない！'], 815, 220, 44, { fill: '#fff', stroke: '#111' });
text(['その夜、', '事件は起きた。'], 280, 740, 36);
text(['逃げろ！', '早く！'], 860, 700, 46, { fill: '#fff', stroke: '#000', vertical: true });
text(['もう二度と会いたくない。', 'さよなら。'], 550, 1250, 38);
await mkdir(dirname(out), { recursive: true });
await writeFile(out, cv.toBuffer('image/png'));
console.log('wrote', out);
