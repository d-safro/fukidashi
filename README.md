# Fukidashi – local manga translator for Firefox-based browsers

Translates manga pages in place, Japanese → English. Text detection, OCR and
translation all run on your own machine from model files shipped inside the
extension. Nothing is uploaded, there is no account or API key, and there is
no profanity filter: crude language is translated as written.

Status: working prototype (v0.1.0), tested end to end in Firefox 161 on Linux.

![A synthetic manga page before and after translation](docs/before-after.png)

## What it does

1. Finds manga-sized images on the page (`<img>`, including `<picture>`/`srcset`
   and images served from another origin).
2. Detects text blocks and a per-pixel text mask (comic-text-detector).
3. Reads each block with manga-ocr (vertical and horizontal Japanese).
4. Translates with the bundled FuguMT model, or with an LLM server running on
   your computer (Ollama, llama.cpp, LM Studio, KoboldCpp).
5. Erases the original lettering (flat fill in bubbles, smooth inpaint over
   artwork), typesets the English text into the bubble, and swaps the image.

Originals are never modified on the site; you can flip between original and
translation at any time.

## Setup

You need:

- Node.js 20 or newer with npm (built and tested with Node 22)
- git
- A Firefox-based browser, version 115 or newer (Firefox, LibreWolf, Zen, Floorp, Waterfox…)
- About 2.5 GB of free disk space (1.6 GB build dependencies, 500 MB models, 370 MB built extension)

### 1. Get the code

```bash
git clone https://github.com/d-safro/fukidashi.git
```

```bash
cd fukidashi
```

### 2. Install the build tools

```bash
npm install
```

### 3. Download the models (once)

```bash
npm run fetch-models
```

This is the only step that uses the network at all: about 500 MB from Hugging
Face into `models/`. The models are not stored in this repository. Re-running
the command skips files that are already there.

### 4. Build the extension

```bash
npm run build
```

The result is `dist/`, a complete, self-contained extension.

### 5. Load it into the browser

Pick one:

- **Temporary (works in every Firefox-based browser).** Open
  `about:debugging#/runtime/this-firefox`, click *Load Temporary Add-on…* and
  choose `dist/manifest.json`. It stays until the browser closes.
- **Permanent.** Build the package:

  ```bash
  npm run package
  ```

  Rename `web-ext-artifacts/fukidashi_local_manga_translator-0.1.0.zip` to end
  in `.xpi`. In `about:config` set `xpinstall.signatures.required` to `false`,
  then open `about:addons` → gear icon → *Install Add-on From File…* and pick
  the `.xpi`. LibreWolf, Firefox Developer Edition, Nightly and ESR honour
  that setting; release Firefox does not, so use the temporary method there.
  The package is about 260 MB, too large for addons.mozilla.org signing.
- **Development.** `npm start` launches a throwaway Firefox profile with the
  extension loaded; `npm run watch` rebuilds the scripts on change.

### 6. Check that it works

Open a page with Japanese manga images and press `Alt+Shift+T` (or use the
toolbar button). Images get a dashed outline while they are being translated.
To verify the install without visiting any site:

```bash
npm run test:e2e
```

It should end with `E2E PASS`.

### Updating

```bash
git pull
```

```bash
npm install && npm run fetch-models && npm run build
```

Then reload the extension from `about:debugging` (temporary install) or
reinstall the rebuilt `.xpi`.

## Use

- Toolbar button → **Translate this page**, or `Alt+Shift+T`.
- **Always translate on this site** turns on automatic mode for that site;
  pages are translated as they come near the viewport.
- **Show originals / translations**, or `Alt+Shift+O`, flips back and forth.
- Right-click an image → **Translate this image**.

A dashed outline marks an image being worked on. The first page takes a few
seconds longer while the models load.

### Better translations with a local LLM (optional)

The built-in translator is fast but literal. An LLM on your machine sees the
whole page as context and produces much more natural dialogue.

1. Start Ollama so it accepts the extension:
   `OLLAMA_ORIGINS="moz-extension://*" ollama serve`
   (for the systemd service: `systemctl edit ollama`, add
   `Environment="OLLAMA_ORIGINS=moz-extension://*"`, restart).
2. Settings → Translator → *Local LLM server* → **Find models on this computer**.

The prompt tells the model to translate faithfully with no softening. If a
model refuses or skips a line anyway, that line is translated by the built-in
model instead, so nothing is dropped or bleeped. Only `127.0.0.1`, `localhost`
and `[::1]` are accepted as server addresses.

## Privacy, concretely

- Model files are bundled; `env.allowRemoteModels = false`. There is no
  download-at-runtime path.
- The background page and its workers run under this content-security policy:
  `connect-src 'self' blob: data: http://127.0.0.1:* http://localhost:* http://[::1]:*`.
  They cannot open a connection to any internet host.
- Image bytes are read by the content script inside the page that is already
  showing the image (normally from the browser cache) and passed only to the
  extension's own background page.
- Translated pages are cached in memory only (60 pages) and vanish when the
  browser closes. Idle model workers are shut down after five minutes.
- Manifest declares `data_collection_permissions: none`. No telemetry.
- No word lists, masking or "safe mode" anywhere in the code.

## Architecture

```
page ── content.js ──(image bytes)──► background page ──► worker pools
          ▲                              │  cache, queue    ├─ detect  ×1-2  comic-text-detector + render
          └────(translated WebP)─────────┘  local-LLM call  ├─ ocr     ×2-4  manga-ocr
                                                            └─ mt      ×1    FuguMT ja→en
```

| Path | Role |
| --- | --- |
| `src/core/` | Platform-neutral pipeline: `detector.js`, `ocr.js`, `cleaner.js` (erase + bubble area search), `translate-mt.js`, `translate-llm.js`, `image.js`. Runs unchanged in Node for tests. |
| `src/worker/` | ONNX Runtime Web + transformers.js host, canvas typesetting (`render.js`). |
| `src/background/` | Worker pools, job scheduling, cache, messaging, context menu, shortcuts. |
| `src/content/` | Image discovery, byte reading, image swapping, status toast. |
| `src/popup/`, `src/options/` | UI. |
| `scripts/` | `fetch-models.mjs`, `build.mjs` (esbuild). |
| `test/` | `pipeline.node.mjs` (core in Node), `e2e.firefox.mjs` (real Firefox via geckodriver). |

Design decisions:

- **Manifest V2 with a persistent background page.** Models stay loaded
  between pages; Firefox-based browsers keep supporting MV2.
- **Worker pools instead of threads.** Firefox gives extension pages no
  `SharedArrayBuffer`, so ONNX Runtime is single-threaded. Detection, OCR and
  translation each run in their own workers to use several cores.
- **Image replacement, not DOM overlays.** The translated page is a new image
  with identical dimensions, so every reader layout, zoom mode and lazy loader
  keeps working.
- **CPU-only runtime.** WebGPU is not available to extension workers in
  Firefox on Linux today; the build aliases ONNX Runtime to its WASM backend.

## Models

| Model | Purpose | Size | License |
| --- | --- | --- | --- |
| [comic-text-detector](https://github.com/dmMaze/comic-text-detector) (ONNX by mayocream) | text blocks + text mask | 95 MB | Apache-2.0 |
| [manga-ocr](https://github.com/kha-white/manga_ocr) (ONNX by onnx-community, 8-bit) | Japanese OCR | 117 MB | Apache-2.0 |
| [FuguMT ja→en](https://huggingface.co/staka/fugumt-ja-en) (ONNX by Kadonox, 8-bit) | translation | 145 MB | CC-BY-SA 4.0 |
| Comic Neue | lettering font | 60 KB | OFL 1.1 |

## Measured (Ryzen laptop, 24 threads, Firefox 161)

| Stage | Time per page (9 bubbles) |
| --- | --- |
| Text detection | 5.8 s |
| OCR (4 workers) | 2.2 s |
| Translation, built-in | 0.9 s |
| Translation, local LLM (gemma4 e2b, warm) | about 1 s |
| Erase + typeset + encode | 0.2 s |
| **Total** | **about 9 s**, pages ahead of the viewport are prepared in advance |

## Tests

```bash
npm run test:pipeline
```

```bash
npm run test:e2e
```

The end-to-end test installs `dist/` into headless Firefox, opens a local
reader page with a synthetic manga page (`test/fixtures/`, original artwork),
and checks that plain, `<picture>` and cross-origin images are translated,
that small images are ignored, and that the original/translated toggle
restores everything. Add `--llm=<ollama model>` to exercise the LLM path.

## Known limits

- **English → Japanese is not implemented yet.** The translation model for it
  is fetched and the pipeline is direction-aware, but there is no English OCR
  model in the bundle.
- Only `<img>` elements. Readers that draw pages on `<canvas>` or use CSS
  background images are not handled.
- Sound effects and stylised lettering drawn into the art are often missed or
  left alone by design (only text recognised as Japanese is replaced).
- Text over busy artwork is removed with a smooth fill, not a true inpainting
  model, so screentone under the text is blurred.
- The built-in translator is sentence-level and literal; it can mistranslate
  subject-less lines. Use a local LLM for quality.
- About 9 s per page on CPU. Detection is the bottleneck.
- Tested on a synthetic page only; real scans will surface more edge cases.

## Roadmap

1. English → Japanese: add an English OCR model and line segmentation.
2. Faster detection: prune the unused line head from the detector, try an
   int8 build, and use WebGPU once Firefox exposes it to extension workers.
3. `<canvas>` and background-image readers.
4. Proper inpainting (LaMa) for text over artwork.
5. Per-bubble editing: click a bubble to see the OCR text and fix the translation.
6. Optional on-disk cache, opt-in.
7. Vertical typesetting for the Japanese output direction.
