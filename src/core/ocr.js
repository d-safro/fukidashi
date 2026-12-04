// Japanese OCR with manga-ocr (kha-white): ViT encoder + autoregressive
// character decoder. Handles vertical/horizontal multi-line bubble crops.
import { crop, resize } from './image.js';

const SIZE = 224;
const BOS = 2; // [CLS]
const EOS = 3; // [SEP]

export function parseVocab(text) {
  return text.split('\n').map((l) => l.replace(/\r$/, ''));
}

export function preprocess(img) {
  const r = resize(img, SIZE, SIZE);
  const plane = SIZE * SIZE;
  const data = new Float32Array(3 * plane);
  for (let i = 0, s = 0; i < plane; i++, s += 4) {
    // grayscale -> 3 channels, normalised to [-1, 1]
    const g = (0.299 * r.data[s] + 0.587 * r.data[s + 1] + 0.114 * r.data[s + 2]) / 255;
    const v = (g - 0.5) / 0.5;
    data[i] = v;
    data[i + plane] = v;
    data[i + 2 * plane] = v;
  }
  return data;
}

export function cleanText(s) {
  return s
    .replace(/\s+/g, '')
    .replace(/…/g, '...')
    .replace(/[・.]{2,}/g, (m) => '.'.repeat(m.length));
}

/**
 * @param m   { ort, encoder, decoder, vocab }
 * @param img RGBA crop containing one text block
 */
export async function recognize(m, img, { maxLen = 128 } = {}) {
  const { ort, encoder, decoder, vocab } = m;
  const pixels = new ort.Tensor('float32', preprocess(img), [1, 3, SIZE, SIZE]);
  const { last_hidden_state: hidden } = await encoder.run({ pixel_values: pixels });

  const ids = [BOS];
  let logProb = 0;
  for (let step = 0; step < maxLen; step++) {
    const input = new ort.Tensor('int64', BigInt64Array.from(ids, (v) => BigInt(v)), [1, ids.length]);
    const { logits } = await decoder.run({ input_ids: input, encoder_hidden_states: hidden });
    const V = logits.dims[2];
    const off = (ids.length - 1) * V;
    const row = logits.data;
    let best = 0;
    let bestV = -Infinity;
    let maxV = -Infinity;
    for (let i = 0; i < V; i++) {
      const v = row[off + i];
      if (v > bestV) {
        bestV = v;
        best = i;
      }
      if (v > maxV) maxV = v;
    }
    // log-softmax of the chosen token, for a confidence estimate
    let sum = 0;
    for (let i = 0; i < V; i++) sum += Math.exp(row[off + i] - maxV);
    logProb += bestV - maxV - Math.log(sum);
    if (best === EOS) break;
    ids.push(best);
    // stop on degenerate loops (same 3-gram repeating)
    const n = ids.length;
    if (n > 9 && ids[n - 1] === ids[n - 4] && ids[n - 2] === ids[n - 5] && ids[n - 3] === ids[n - 6] && ids[n - 4] === ids[n - 7]) {
      ids.length = n - 6;
      break;
    }
  }
  const text = cleanText(
    ids
      .slice(1)
      .filter((i) => i > 4)
      .map((i) => vocab[i] ?? '')
      .join(''),
  );
  const confidence = Math.exp(logProb / Math.max(1, ids.length));
  return { text, confidence };
}

export async function recognizeBlock(m, page, block, pad = 0.04) {
  const px = Math.max(2, block.w * pad);
  const py = Math.max(2, block.h * pad);
  const c = crop(page, block.x - px, block.y - py, block.w + 2 * px, block.h + 2 * py);
  return recognize(m, c);
}
