// Shared helpers for the detection / cleaning quality tools.
//
// The detector network is by far the slowest step, and its output only
// depends on the input pixels. cachedSession() wraps the ONNX session and
// stores the raw network outputs on disk (keyed by a hash of the input
// tensor), so that post-processing, masking and inpainting changes can be
// re-measured in milliseconds.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
export const CACHE = process.env.FUKI_DET_CACHE || join(ROOT, 'test/out/det-cache');

export async function decode(input) {
  const { data, info } = await sharp(input, { failOn: 'none' }).rotate().ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.length), width: info.width, height: info.height };
}

export const clonePage = (p) => ({ data: p.data.slice(), width: p.width, height: p.height });

export function toSharp(page) {
  return sharp(Buffer.from(page.data.buffer, page.data.byteOffset, page.data.length), { raw: { width: page.width, height: page.height, channels: 4 } });
}

const q8 = (f) => {
  const o = new Uint8Array(f.length);
  for (let i = 0; i < f.length; i++) o[i] = Math.max(0, Math.min(255, Math.round(f[i] * 255)));
  return o;
};
const f32 = (u) => {
  const o = new Float32Array(u.length);
  for (let i = 0; i < u.length; i++) o[i] = u[i] / 255;
  return o;
};

/** ort + a session-like object whose run() is served from disk when possible. */
export async function cachedSession() {
  const ort = { Tensor: class { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } } };
  let real;
  const getReal = async () => {
    if (!real) {
      const o = await import('onnxruntime-node');
      real = { o, s: await o.InferenceSession.create(join(ROOT, 'models/detector/comic-text-detector.onnx'), { executionProviders: ['cpu'], graphOptimizationLevel: 'all', logSeverityLevel: 3, intraOpNumThreads: 4 }) };
    }
    return real;
  };
  await mkdir(CACHE, { recursive: true });
  const session = {
    hits: 0,
    misses: 0,
    ms: 0, // time spent inside run(), so callers can report pure JS time
    async run(feeds) {
      const t = performance.now();
      try {
        return await session.run0(feeds);
      } finally {
        session.ms += performance.now() - t;
      }
    },
    async run0({ images }) {
      const key = createHash('sha1').update(Buffer.from(images.data.buffer, images.data.byteOffset, images.data.byteLength)).digest('hex').slice(0, 20);
      const base = join(CACHE, key);
      if (existsSync(base + '.json')) {
        session.hits++;
        const meta = JSON.parse(await readFile(base + '.json', 'utf8'));
        const blk = await readFile(base + '.blk');
        const seg = await readFile(base + '.seg');
        const det = await readFile(base + '.det');
        return {
          blk: { data: new Float32Array(blk.buffer, blk.byteOffset, blk.byteLength / 4).slice(), dims: meta.blk },
          seg: { data: f32(seg), dims: meta.seg },
          det: { data: f32(det), dims: meta.det },
        };
      }
      session.misses++;
      const { o, s } = await getReal();
      const out = await s.run({ images: new o.Tensor('float32', images.data, images.dims) });
      await writeFile(base + '.blk', Buffer.from(out.blk.data.buffer, out.blk.data.byteOffset, out.blk.data.byteLength));
      await writeFile(base + '.seg', q8(out.seg.data));
      await writeFile(base + '.det', q8(out.det.data));
      await writeFile(base + '.json', JSON.stringify({ blk: out.blk.dims, seg: out.seg.dims, det: out.det.dims }));
      // serve the quantised copy so cached and uncached runs are identical
      return { blk: { data: out.blk.data, dims: out.blk.dims }, seg: { data: f32(q8(out.seg.data)), dims: out.seg.dims }, det: { data: f32(q8(out.det.data)), dims: out.det.dims } };
    },
  };
  return { ort, session };
}

export const SAMPLE_SETS = {
  pepper: (lang) => ['E01P01', 'E01P02', 'E01P03', 'E06P01', 'E06P03', 'E06P05'].map((p) => join(ROOT, `test/samples/pepper/${lang}/${p}.jpg`)),
  fixture: (lang) => [join(ROOT, `test/fixtures/page-${lang}.png`)],
};
export const LANGS5 = ['ja', 'ko', 'zh', 'es', 'en'];
