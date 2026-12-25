// Translating a whole folder of page images.
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';

const IMAGE = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif', '.bmp', '.tif', '.tiff']);
export const IMAGE_EXTENSIONS = IMAGE;
// Written into every output folder; a sub-folder that has one holds pages that
// were already translated, so it is never picked up as input again.
export const LOG_NAME = 'fukidashi.json';
const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export async function listImages(root) {
  const out = [];
  async function walk(dir) {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => natural.compare(a.name, b.name));
    if (dir !== root && entries.some((e) => e.name === LOG_NAME && e.isFile())) return;
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && IMAGE.has(extname(e.name).toLowerCase())) out.push(p);
    }
  }
  await walk(root);
  return out;
}

export const defaultOutDir = (input, target) => join(dirname(resolve(input)), `${basename(resolve(input))} [${target}]`);

const exists = (p) => stat(p).then(() => true, () => false);

/**
 * @param engine   from createEngine()
 * @param opts     { input, output, source, target, engine, llm, libre, uppercase, format: 'keep'|'png'|'webp'|'jpg', force }
 * @param onEvent  ({type:'start'|'page'|'done', ...}) => void
 *                 start: { total, input, output, files: [relative paths] }
 *                 page:  { index, total, file, output, status: 'translated'|'unchanged'|'skipped'|'failed',
 *                          blocks: count, detail: [{box,text,confidence,translation}], engine, note, ms, error }
 * @param signal   optional { aborted } flag object to stop between pages
 */
export async function translateFolder(engine, opts, onEvent = () => {}, signal = {}) {
  const input = resolve(opts.input);
  const info = await stat(input);
  const single = info.isFile();
  const files = single ? [input] : await listImages(input);
  const base = single ? dirname(input) : input;
  const output = resolve(opts.output || defaultOutDir(input, opts.target || 'en'));
  if (output === base) throw new Error('The output folder must be different from the input folder');
  await mkdir(output, { recursive: true });
  const logPath = join(output, LOG_NAME);
  let log = { source: opts.source, target: opts.target, pages: {} };
  if (!opts.force && (await exists(logPath))) {
    try {
      const prev = JSON.parse(await readFile(logPath, 'utf8'));
      if (prev.source === opts.source && prev.target === opts.target) log = prev;
    } catch {}
  }
  onEvent({ type: 'start', total: files.length, input, output, files: files.map((f) => relative(base, f)) });
  const stats = { total: files.length, translated: 0, unchanged: 0, skipped: 0, failed: 0 };
  let context = [];
  const t0 = performance.now();
  for (let i = 0; i < files.length; i++) {
    if (signal.aborted) break;
    const file = files[i];
    const rel = relative(base, file);
    const ext = extname(file).toLowerCase();
    const fmt = !opts.format || opts.format === 'keep' ? (ext === '.png' ? 'png' : ext === '.webp' ? 'webp' : 'jpg') : opts.format;
    const outRel = rel.slice(0, rel.length - ext.length) + '.' + fmt;
    const dest = join(output, outRel);
    const ev = { type: 'page', index: i, total: files.length, file: rel, output: outRel };
    try {
      if (!opts.force && log.pages[rel] && (await exists(dest))) {
        stats.skipped++;
        context = (log.pages[rel].blocks || []).map((b) => b.translation).slice(-8);
        onEvent({ ...ev, status: 'skipped', blocks: (log.pages[rel].blocks || []).length, engine: log.pages[rel].engine, detail: log.pages[rel].blocks || [] });
        continue;
      }
      const r = await engine.translateImage(file, { ...opts, format: fmt, context });
      await mkdir(dirname(dest), { recursive: true });
      if (r.unchanged) {
        // no text found: copy the page as it is so the output folder is complete
        await writeFile(dest, fmt === (ext === '.png' ? 'png' : ext === '.webp' ? 'webp' : 'jpg') ? await readFile(file) : await engine.encode(await engine.decode(file), fmt));
        stats.unchanged++;
        log.pages[rel] = { output: outRel, blocks: [] };
        onEvent({ ...ev, status: 'unchanged', ms: r.timings ? Math.round(r.timings.detect + r.timings.ocr) : 0 });
      } else {
        await writeFile(dest, r.image);
        stats.translated++;
        context = r.blocks.map((b) => b.translation).slice(-8);
        log.pages[rel] = { output: outRel, engine: r.engine, blocks: r.blocks };
        onEvent({ ...ev, status: 'translated', blocks: r.blocks.length, engine: r.engine, note: r.note, ms: Math.round(r.timings.total), detail: r.blocks });
      }
    } catch (e) {
      stats.failed++;
      onEvent({ ...ev, status: 'failed', error: String(e?.message || e) });
    }
    if (i % 5 === 4) await writeFile(logPath, JSON.stringify(log, null, 1));
  }
  await writeFile(logPath, JSON.stringify(log, null, 1));
  const done = { type: 'done', ...stats, output, stopped: !!signal.aborted, seconds: +((performance.now() - t0) / 1000).toFixed(1) };
  onEvent(done);
  return done;
}
