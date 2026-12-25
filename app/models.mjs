// Where the model files live and how they get there.
// A source checkout keeps them in ./models (npm run fetch-models); an
// installed package downloads them once into the user's data folder.
// Downloading is the ONLY thing in Fukidashi that uses the internet.
import { createWriteStream } from 'node:fs';
import { mkdir, stat, rename, rm, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HF = 'https://huggingface.co';

const MARIAN = ['config.json', 'generation_config.json', 'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json', 'onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx'];
const marian = (repo, pair) => MARIAN.map((f) => ({ repo, file: f, to: `mt/${pair}/${f}` }));

export function modelFiles({ minimal = false } = {}) {
  return [
    // Text block + text mask detection (dmMaze comic-text-detector), Apache-2.0
    { repo: 'mayocream/comic-text-detector-onnx', file: 'comic-text-detector.onnx', to: 'detector/comic-text-detector.onnx' },
    // Japanese OCR (kha-white manga-ocr), Apache-2.0
    { repo: 'onnx-community/manga-ocr-base-ONNX', file: 'onnx/encoder_model_quantized.onnx', to: 'manga-ocr/encoder_model_quantized.onnx' },
    { repo: 'onnx-community/manga-ocr-base-ONNX', file: 'onnx/decoder_model_quantized.onnx', to: 'manga-ocr/decoder_model_quantized.onnx' },
    { repo: 'kha-white/manga-ocr-base', file: 'vocab.txt', to: 'manga-ocr/vocab.txt' },
    // Built-in translation, Japanese -> English (FuguMT), CC-BY-SA 4.0
    ...marian('Kadonox/fugumt-ja-en-onnx', 'ja-en'),
    ...(minimal
      ? []
      : [
          // Line OCR for Chinese, English and Spanish (PP-OCRv6 small), Apache-2.0
          { repo: 'PaddlePaddle/PP-OCRv6_small_rec_onnx', file: 'inference.onnx', to: 'ocr-multi/model.onnx' },
          { repo: 'PaddlePaddle/PP-OCRv6_small_rec_onnx', file: 'inference.yml', to: 'ocr-multi/inference.yml', dict: 'ocr-multi/dict.json' },
          // Line OCR for Korean (PP-OCRv5 mobile, Korean), Apache-2.0
          { repo: 'PaddlePaddle/korean_PP-OCRv5_mobile_rec_onnx', file: 'inference.onnx', to: 'ocr-ko/model.onnx' },
          { repo: 'PaddlePaddle/korean_PP-OCRv5_mobile_rec_onnx', file: 'inference.yml', to: 'ocr-ko/inference.yml', dict: 'ocr-ko/dict.json' },
          // Built-in translation for the other pairs (OPUS-MT, CC-BY 4.0; FuguMT, CC-BY-SA 4.0).
          // Pairs without a direct model go through English.
          ...marian('Xenova/opus-mt-ko-en', 'ko-en'),
          ...marian('Xenova/opus-mt-zh-en', 'zh-en'),
          ...marian('Xenova/opus-mt-es-en', 'es-en'),
          ...marian('Xenova/opus-mt-en-es', 'en-es'),
          ...marian('Xenova/opus-mt-en-zh', 'en-zh'),
          ...marian('Kadonox/fugumt-en-ja-onnx', 'en-ja'),
        ]),
  ];
}

const exists = async (p) => {
  try {
    return (await stat(p)).size > 0;
  } catch {
    return false;
  }
};

/** The folder the engine reads models from. */
export async function modelsDir() {
  if (process.env.FUKIDASHI_MODELS) return process.env.FUKIDASHI_MODELS;
  const local = join(ROOT, 'models');
  const packaged = await stat(join(ROOT, '.packaged')).then(() => true, () => false);
  if (!packaged && (await exists(join(local, 'detector/comic-text-detector.onnx')))) return local; // source checkout
  // installed package, or a checkout that has not fetched yet and cannot write next to itself
  const data = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  const installed = join(data, 'fukidashi', 'models');
  if (await exists(join(installed, 'detector/comic-text-detector.onnx'))) return installed;
  return !packaged && (await writable(ROOT)) ? local : installed;
}

async function writable(dir) {
  try {
    const probe = join(dir, `.fukidashi-write-test-${process.pid}`);
    await writeFile(probe, '');
    await rm(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** Which files of the set are not on disk yet. */
export async function missingModels(dir, opts) {
  const out = [];
  for (const f of modelFiles(opts)) {
    if (!(await exists(join(dir, f.to))) || (f.dict && !(await exists(join(dir, f.dict))))) out.push(f);
  }
  return out;
}

// PaddleOCR ships its character list inside inference.yml; pull it out as JSON.
function yamlScalar(s) {
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1).replace(/''/g, "'");
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return s.slice(1, -1).replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (m, e) => {
      if (e[0] === 'x' || e[0] === 'u' || e[0] === 'U') return String.fromCodePoint(parseInt(e.slice(1), 16));
      return { n: '\n', t: '\t', r: '\r', 0: '\0', _: '\u00a0', N: '\u0085', L: '\u2028', P: '\u2029', e: '\x1b', ' ': ' ' }[e] ?? e;
    });
  }
  return s;
}
async function extractDict(ymlPath, jsonPath) {
  const lines = (await readFile(ymlPath, 'utf8')).split('\n');
  const start = lines.findIndex((l) => /^\s*character_dict:/.test(l));
  if (start < 0) throw new Error(`no character_dict in ${ymlPath}`);
  const chars = [];
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(/^\s*- (.*)$/);
    if (!m) {
      if (lines[i].trim() === '') continue;
      break;
    }
    chars.push(yamlScalar(m[1]));
  }
  await writeFile(jsonPath, JSON.stringify(chars));
  return chars.length;
}

/**
 * Download whatever is missing.
 * @param onProgress ({ file, done, total, files, filesDone, state:'fetching'|'have'|'done' }) => void
 *                   done/total are bytes over all files still to fetch
 */
export async function fetchModels({ dir, minimal = false, onProgress = () => {}, signal } = {}) {
  dir ||= await modelsDir();
  const all = modelFiles({ minimal });
  const todo = await missingModels(dir, { minimal });
  // sizes first, so progress can be shown against a real total
  let total = 0;
  await Promise.all(
    todo.map(async (f) => {
      f.size = 0;
      if (await exists(join(dir, f.to))) return; // only its dictionary is missing
      try {
        const res = await fetch(`${HF}/${f.repo}/resolve/main/${f.file}`, { method: 'HEAD', redirect: 'follow', signal });
        f.size = Number(res.headers.get('content-length') || 0);
      } catch {}
      total += f.size;
    }),
  );
  let done = 0;
  let filesDone = all.length - todo.length;
  const report = (file, state) => onProgress({ file, done, total, files: all.length, filesDone, state });
  report('', 'fetching');

  async function one(f) {
    const dest = join(dir, f.to);
    if (!(await exists(dest))) {
      await mkdir(dirname(dest), { recursive: true });
      const url = `${HF}/${f.repo}/resolve/main/${f.file}`;
      const res = await fetch(url, { redirect: 'follow', signal });
      if (!res.ok || !res.body) throw new Error(`${res.status} ${res.statusText} for ${url}`);
      const tmp = dest + '.part';
      let got = 0;
      const count = new Transform({
        transform(chunk, _enc, cb) {
          got += chunk.length;
          done += chunk.length;
          report(f.to, 'fetching');
          cb(null, chunk);
        },
      });
      try {
        await pipeline(Readable.fromWeb(res.body), count, createWriteStream(tmp));
      } catch (e) {
        await rm(tmp, { force: true });
        done -= got;
        throw e;
      }
      const expected = Number(res.headers.get('content-length') || 0);
      if (expected && got !== expected) {
        await rm(tmp, { force: true });
        throw new Error(`size mismatch for ${f.to}: got ${got}, expected ${expected}`);
      }
      await rename(tmp, dest);
    }
    if (f.dict && !(await exists(join(dir, f.dict)))) await extractDict(dest, join(dir, f.dict));
    filesDone++;
    report(f.to, 'have');
  }

  const queue = [...todo];
  const errors = [];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        if (signal?.aborted) return;
        try {
          await one(job);
        } catch (e) {
          errors.push(new Error(`${job.to}: ${e.message}`));
        }
      }
    }),
  );
  if (errors.length) throw new Error(`Could not download ${errors.length} file(s). ${errors[0].message}`);
  report('', 'done');
  return { dir, fetched: todo.length };
}
