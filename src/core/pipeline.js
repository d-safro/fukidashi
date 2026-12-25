// Host-independent pieces of the page pipeline. The extension spreads these
// over several workers; the desktop app runs them in one process.
import { crop } from './image.js';
import { recognize as mangaRecognize } from './ocr.js';
import { extractLineImages, recognizeLineImages } from './ocr-lines.js';
import { eraseBlock, findAreas } from './cleaner.js';
import { LANGS, looksLike } from './langs.js';

/** What the OCR step needs for one block (plain data, transferable between workers). */
export function ocrInput(page, block, source) {
  const engine = LANGS[source]?.ocr || 'ocr-multi';
  if (engine === 'manga-ocr') {
    const px = Math.max(2, block.w * 0.04);
    const py = Math.max(2, block.h * 0.04);
    return { engine, images: [crop(page, block.x - px, block.y - py, block.w + 2 * px, block.h + 2 * py)], vertical: false };
  }
  const { vertical, images } = extractLineImages(page, block.mask, block, source);
  return { engine, images, vertical };
}

/**
 * @param models { getMangaOcr(): {ort,encoder,decoder,vocab}, getLineOcr(name): {ort,session,dict} }
 */
export async function ocrRun(models, input, source) {
  if (!input.images.length) return { text: '', confidence: 0 };
  if (input.engine === 'manga-ocr') return mangaRecognize(await models.getMangaOcr(), input.images[0]);
  return recognizeLineImages(await models.getLineOcr(input.engine), input.images, source, input.vertical);
}

// Only text that is really in the source language gets replaced; page
// numbers, other scripts and unreadable scribbles stay untouched.
export function keepText(text, confidence, source) {
  return !!text && confidence >= (LANGS[source]?.ocr === 'manga-ocr' ? 0.3 : 0.5) && looksLike(text, source);
}

// Rough size of the original characters, used to keep the translated
// lettering in proportion. A single column/line is as wide as one glyph.
export function glyphSize(block, srcLen, source) {
  const perChar = LANGS[source]?.cjk ? 1.3 : 0.62; // Latin letters are narrow
  const est = Math.sqrt((block.w * block.h) / (Math.max(1, srcLen || 8) * perChar));
  const short = Math.min(block.w, block.h);
  return short < est * 1.8 ? Math.max(est, short) : est;
}

/**
 * Erase the original lettering (in place) and describe where and how the
 * translations should be drawn.
 * @param entries [{ block, text (translation), srcText }]
 * @returns items for render.drawBlocks()
 */
export function prepareItems(page, entries, source) {
  const todo = entries.filter((e) => e.block && (e.text || '').trim());
  const erased = todo.map((e) => eraseBlock(page, e.block.mask, e.block));
  const used = todo.map((e) => e.block);
  return todo.map((e, k) => ({
    text: e.text,
    areas: findAreas(page, e.block, erased[k], used.filter((o) => o !== e.block)),
    bg: erased[k].bg,
    fg: erased[k].fg,
    flat: erased[k].flat,
    glyph: glyphSize(e.block, Array.from(e.srcText || '').length, source),
    srcText: e.srcText || '',
    source,
    // everything the detector and the cleaner know, for the typesetter to use
    // (all optional; see docs/PIPELINE.md)
    block: { ...e.block, mask: undefined },
    erase: erased[k],
  }));
}
