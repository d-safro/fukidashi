// Minimal RGBA image helpers. Pure JS so the exact same code runs in the
// extension worker and in the Node test harness.
// An image is { data: Uint8ClampedArray|Uint8Array (RGBA), width, height }.

export function crop(img, x, y, w, h) {
  x = Math.max(0, Math.floor(x));
  y = Math.max(0, Math.floor(y));
  w = Math.max(1, Math.min(img.width - x, Math.ceil(w)));
  h = Math.max(1, Math.min(img.height - y, Math.ceil(h)));
  const out = new Uint8ClampedArray(w * h * 4);
  for (let row = 0; row < h; row++) {
    const s = ((y + row) * img.width + x) * 4;
    out.set(img.data.subarray(s, s + w * 4), row * w * 4);
  }
  return { data: out, width: w, height: h };
}

// Per-axis filter taps. Triangle filter widened when downscaling, i.e. the
// same antialiased bilinear that Pillow uses (manga-ocr was trained with it).
function taps(srcSize, dstSize) {
  const scale = srcSize / dstSize;
  const fscale = Math.max(scale, 1);
  const lo = new Int32Array(dstSize);
  const weights = new Array(dstSize);
  for (let i = 0; i < dstSize; i++) {
    const center = (i + 0.5) * scale;
    const a = Math.max(0, Math.floor(center - fscale));
    const b = Math.min(srcSize, Math.ceil(center + fscale));
    const w = new Float32Array(Math.max(1, b - a));
    let sum = 0;
    for (let j = a; j < b; j++) {
      const d = Math.abs((j + 0.5 - center) / fscale);
      const v = d < 1 ? 1 - d : 0;
      w[j - a] = v;
      sum += v;
    }
    if (sum === 0) {
      w[0] = 1;
      sum = 1;
    }
    for (let k = 0; k < w.length; k++) w[k] /= sum;
    lo[i] = a;
    weights[i] = w;
  }
  return { lo, weights };
}

export function resize(img, dw, dh) {
  const { width: sw, height: sh, data: src } = img;
  if (sw === dw && sh === dh) return img;
  // horizontal pass
  const tx = taps(sw, dw);
  const tmp = new Float32Array(dw * sh * 4);
  for (let y = 0; y < sh; y++) {
    const rowS = y * sw * 4;
    const rowD = y * dw * 4;
    for (let x = 0; x < dw; x++) {
      const w = tx.weights[x];
      let s = rowS + tx.lo[x] * 4;
      let r = 0, g = 0, b = 0, a = 0;
      for (let k = 0; k < w.length; k++, s += 4) {
        const wk = w[k];
        r += src[s] * wk;
        g += src[s + 1] * wk;
        b += src[s + 2] * wk;
        a += src[s + 3] * wk;
      }
      const d = rowD + x * 4;
      tmp[d] = r;
      tmp[d + 1] = g;
      tmp[d + 2] = b;
      tmp[d + 3] = a;
    }
  }
  // vertical pass
  const ty = taps(sh, dh);
  const out = new Uint8ClampedArray(dw * dh * 4);
  const stride = dw * 4;
  for (let y = 0; y < dh; y++) {
    const w = ty.weights[y];
    const base = ty.lo[y] * stride;
    const rowD = y * stride;
    for (let i = 0; i < stride; i++) {
      let v = 0;
      let s = base + i;
      for (let k = 0; k < w.length; k++, s += stride) v += tmp[s] * w[k];
      out[rowD + i] = v + 0.5;
    }
  }
  return { data: out, width: dw, height: dh };
}

export const luma = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;

export function median(values) {
  if (!values.length) return 0;
  const a = Array.from(values).sort((x, y) => x - y);
  return a[a.length >> 1];
}

// Rotate 90° counter-clockwise (the top of the result is the right edge of the source).
export function rotateCCW(img) {
  const { width: w, height: h, data } = img;
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * 4;
      const d = ((w - 1 - x) * h + y) * 4;
      out[d] = data[s];
      out[d + 1] = data[s + 1];
      out[d + 2] = data[s + 2];
      out[d + 3] = data[s + 3];
    }
  }
  return { data: out, width: h, height: w };
}
