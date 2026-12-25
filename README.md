# Fukidashi – local manga translator

Translates manga, manhwa, manhua and comics between **Japanese, Korean, Chinese,
English and Spanish**, entirely on your own computer. Two front ends share one
engine:

- a **Firefox extension** that translates pages in place while you read online
- a **desktop app** (rpm, deb, Arch package, AppImage, single-file executable) that translates a folder of downloaded page images

Nothing is uploaded, there is no account or API key, and there is no profanity
filter: swearing and crude language are translated at full strength.

![A synthetic manga page before and after translation](docs/before-after.png)

![A page of Pepper&Carrot (David Revoy, CC BY 4.0), Japanese edition, before and after](docs/before-after-color.jpg)

## What it does

1. Finds the text on a page (speech bubbles, captions, text over artwork).
2. Reads it: manga-ocr for Japanese, PP-OCR line recognition for Korean,
   Chinese, English and Spanish (vertical and horizontal text).
3. Translates it with the best translator available on your machine: a local
   LLM if one is running (recommended, see [docs/MODELS.md](docs/MODELS.md)),
   a self-hosted LibreTranslate, or the bundled FuguMT / OPUS-MT models.
4. Removes the original lettering and typesets the translation into the bubble.
5. Keeps the result, so a page is never translated twice.

## Install the desktop app

Ready-made packages for Linux x86_64 are on the
[Releases page](https://github.com/d-safro/fukidashi/releases). Each one
carries its own Node.js runtime, so nothing else has to be installed.

| System | File | Install |
| --- | --- | --- |
| Fedora, RHEL, openSUSE | `fukidashi-<version>-1.x86_64.rpm` | `sudo dnf install ./fukidashi-*.rpm` |
| Debian, Ubuntu, Mint | `fukidashi_<version>_amd64.deb` | `sudo apt install ./fukidashi_*.deb` |
| Arch, Manjaro, EndeavourOS | `fukidashi-<version>-1-x86_64.pkg.tar.zst` | `sudo pacman -U fukidashi-*.pkg.tar.zst` (a `PKGBUILD` is attached too) |
| Any distribution | `Fukidashi-<version>-x86_64.AppImage` | `chmod +x` it and run it |
| Any distribution, one file | `fukidashi-<version>-linux-x64.run` | `chmod +x` it and run it; it unpacks itself into `~/.local/share/fukidashi` on first start |
| Any distribution, no root | `fukidashi-<version>-linux-x64.tar.gz` | unpack, then `./fukidashi/install.sh` (adds a menu entry and `~/.local/bin/fukidashi`) |

Start **Fukidashi** from the application menu, or run `fukidashi`. The first
start offers a one-time download of the AI models (about 1.1 GB, into
`~/.local/share/fukidashi/models`); `fukidashi fetch-models` does the same from
a terminal. That download is the only time Fukidashi uses the internet.

For the best translations also install [Ollama](https://ollama.com) and one of
the models in [docs/MODELS.md](docs/MODELS.md). Fukidashi starts Ollama by
itself when it is installed.

## Build from source

You need Node.js 20 or newer with npm, git, and for the extension a
Firefox-based browser (version 115 or newer). About 4 GB of free disk space.

```bash
git clone https://github.com/d-safro/fukidashi.git
```

```bash
cd fukidashi
```

```bash
npm install
```

```bash
npm run fetch-models
```

```bash
npm run build
```

`fetch-models` is the only step that uses the network (about 1.1 GB from
Hugging Face, once; `npm run fetch-models -- --minimal` fetches Japanese →
English only, about 360 MB). `npm run build` builds the browser extension into
`dist/`; `npm run package:app` builds the packages listed above into
`release/out/`. In a source checkout, `npm run app` and
`npm run translate -- <folder>` stand in for the `fukidashi` command.

## Desktop app: translate a folder

```bash
fukidashi
```

opens the app in your browser at `http://127.0.0.1:7575`. Pick the folder with
your pages, choose the languages and press Translate. The translated pages are
written to a new folder next to the original (`My Manga` → `My Manga [en]`),
sub-folders (chapters) are kept, and pages that are already done are skipped,
so an interrupted run continues where it stopped. A before/after viewer shows
every page with the text that was read and how it was translated.

The same thing from the command line:

```bash
fukidashi translate "/path/to/My Manga" --from ja --to en
```

```bash
fukidashi translate "/path/to/manhwa" --from ko --to es --out "/path/to/output"
```

Useful options: `--engine auto|llm|builtin|libre`, `--model <ollama tag>`,
`--format keep|png|webp|jpg`, `--no-caps`, `--force`, `--keep-llm`.
`fukidashi --help` lists everything.

### LLMs: on when needed, off when you are done

- When the app starts and Ollama is installed but not running, the app starts
  it. A model is loaded into memory only when a page needs it.
- **Turn off LLMs** (in the app, in the extension's popup, or
  `fukidashi llm-off`) unloads every model from GPU and RAM at once.
- When the app closes — the *Quit* button, Ctrl+C, logging out — it unloads
  every model and stops the Ollama server it started. `fukidashi translate`
  does the same at the end of a run.
- Both behaviours are switches in the app ("Turn LLMs off when Fukidashi
  closes", "Start Ollama together with Fukidashi") and are on by default.

## Browser extension

Load it:

- **Temporary (every Firefox-based browser):** open
  `about:debugging#/runtime/this-firefox` → *Load Temporary Add-on…* → pick
  `dist/manifest.json`. Lasts until the browser closes.
- **Permanent:** `npm run package`, rename the file in `web-ext-artifacts/` to
  end in `.xpi`, set `xpinstall.signatures.required` to `false` in
  `about:config`, then install it from `about:addons` → gear → *Install Add-on
  From File…*. LibreWolf, Firefox Developer Edition, Nightly and ESR honour
  that setting; release Firefox does not.
- **Development:** `npm start` launches a throwaway Firefox with the extension.

Use it:

- Toolbar button → choose **from / to** language → **Translate this page**
  (`Alt+Shift+T`). The language choice is remembered per site.
- **Always translate on this site** makes it automatic there.
- **Show originals / translations** (`Alt+Shift+O`) flips back and forth.
- Right-click an image → **Translate this image**.

**Saved pages.** Every translated page is kept in the browser profile (up to
800 MB by default, oldest removed first). Flipping back a page or reopening a
chapter later shows the translation instantly without doing any work again.

**Speed.** Firefox gives extensions neither threads nor the GPU, so a page
takes several seconds in the browser. If the desktop app is running
(`fukidashi`), the extension hands each page to it on this computer and gets
it back several times faster; it also makes every language pair and your local
LLM available without extra configuration. Nothing else changes, and the
extension falls back to the in-browser engine when the app is not running.

## Translators

| Translator | Quality | Needs |
| --- | --- | --- |
| **Local LLM** (Ollama, LM Studio, llama.cpp, KoboldCpp, text-generation-webui, Jan, LocalAI) | Best. Sees the whole page as context, keeps tone and swearing. | A model from [docs/MODELS.md](docs/MODELS.md) |
| **LibreTranslate** (self-hosted) | Similar to built-in | `pip install libretranslate` |
| **Built-in** FuguMT / OPUS-MT | Literal, weakest on Japanese | Nothing |

`Auto` (the default) uses a local LLM when one is running and the built-in
models otherwise. Whatever is chosen, a line the translator refuses, skips or
bleeps (`f**k`) is redone by the built-in models, so nothing is dropped or
censored. Only `127.0.0.1`, `localhost` and `[::1]` are accepted as server
addresses.

Built-in models exist for Japanese/Korean/Chinese/Spanish → English and
English → Spanish/Chinese/Japanese; other pairs go through English. Anything
**into Korean** needs a local LLM. The extension bundles the → English models
plus English → Spanish; the desktop app uses all of them.

Using Ollama from the extension directly (without the desktop app) requires
starting it with `OLLAMA_ORIGINS="moz-extension://*"`.

## Privacy, concretely

- Model files are on disk; remote model loading is switched off. There is no
  download-at-runtime path.
- The extension's background page runs under
  `connect-src 'self' blob: data: http://127.0.0.1:* http://localhost:* http://[::1]:*`
  and cannot open a connection to any internet host.
- Image bytes are read by the content script inside the page that is already
  showing the image and passed only to the extension's own background page
  (and from there, if it is running, to the desktop app on the same computer).
- The desktop app listens on `127.0.0.1` only, checks the `Host` header,
  requires a per-run token for everything that touches folders, and accepts
  page requests only from the extension, never from web pages.
- No telemetry. No word lists, masking or "safe mode" anywhere in the code.

## How it is built

```
            ┌──────────────── src/core (shared, plain JS) ────────────────┐
            │ detector · ocr · ocr-lines · cleaner · render · translate*   │
            └───────────────▲──────────────────────────────▲──────────────┘
   Firefox extension        │                              │      Desktop app
   content.js → background ─┤ worker pools (WASM)          ├─ app/engine.mjs (native ONNX Runtime, Skia)
        saved pages (IndexedDB)                            │  app/jobs.mjs   folders
        └───── optional fast path: http://127.0.0.1:7575 ──┘  app/server.mjs local web UI + API
```

| Path | Role |
| --- | --- |
| `src/core/` | The pipeline: detection, OCR, text removal, typesetting, translation routing. Runs unchanged in a browser worker and in Node. |
| `src/worker/`, `src/background/`, `src/content/`, `src/popup/`, `src/options/` | The extension. |
| `app/` | The desktop app: engine, folder jobs, CLI, local server and web UI. |
| `scripts/` | Model download, build, translator benchmark, sample pages, launcher. |
| `test/` | Fixtures, the one-page runner, end-to-end tests. |

## Models

| Model | Purpose | Size | Licence |
| --- | --- | --- | --- |
| [comic-text-detector](https://github.com/dmMaze/comic-text-detector) (ONNX by mayocream) | text blocks + text mask | 95 MB | Apache-2.0 |
| [manga-ocr](https://github.com/kha-white/manga_ocr) (ONNX by onnx-community, 8-bit) | Japanese OCR | 117 MB | Apache-2.0 |
| [PP-OCRv6 small rec](https://huggingface.co/PaddlePaddle/PP-OCRv6_small_rec_onnx) | Chinese, English, Spanish line OCR | 21 MB | Apache-2.0 |
| [PP-OCRv5 Korean rec](https://huggingface.co/PaddlePaddle/korean_PP-OCRv5_mobile_rec_onnx) | Korean line OCR | 13 MB | Apache-2.0 |
| [FuguMT](https://huggingface.co/staka/fugumt-ja-en) ja↔en (ONNX by Kadonox, 8-bit) | built-in translation | 145 MB each | CC-BY-SA 4.0 |
| [OPUS-MT](https://github.com/Helsinki-NLP/Opus-MT) ko-en, zh-en, es-en, en-es, en-zh (ONNX by Xenova, 8-bit) | built-in translation | 120 MB each | CC-BY 4.0 |

Local LLMs are not bundled; see [docs/MODELS.md](docs/MODELS.md).

## Tor Browser

The extension works in Tor Browser at the **Standard** security level (the
Safer and Safest levels switch off WebAssembly, which the models need). Tor
Browser does not keep unsigned add-ons, so it is loaded per session:

```bash
bash scripts/tor-setup.sh
```

copies the built extension to a place Tor Browser can read (for the Flatpak
Tor Browser Launcher that is its own data folder) and prints these steps:

1. In Tor Browser open `about:debugging#/runtime/this-firefox` → *Load
   Temporary Add-on…* → pick `manifest.json` in the folder the script named.
2. First time only: `about:addons` → Fukidashi → set **Run in Private
   Windows** to *Allow* (Tor Browser is always in private mode; without this
   the add-on does nothing).

On its own, the extension uses the built-in translators there, and saved pages
last until Tor Browser closes. Tor Browser blocks every connection to programs
on your computer, so the desktop app and local LLMs are out of reach unless
you add one exception in `about:config`:

`network.proxy.no_proxies_on` = `127.0.0.1:7575`

(`bash scripts/tor-setup.sh --allow-app` writes that into the profile's
`user.js` for you; `--undo` removes it.)

With that set and the desktop app running, Tor Browser gets the same speed and
translation quality as Firefox. Connections to that port never leave your
computer. The trade-off: a website could detect that something answers on that
port, which makes your browser slightly more distinguishable. Leave it unset
if that matters more to you than translation quality.

## Tests

```bash
npm test
```

runs the unit tests (language routing, sentence splitting, refusal and
bleep detection, line splitting, model choice).

```bash
npm run test:app
```

starts the desktop app's server and checks a full folder job, the extension
endpoints and every security rule (146 checks; `-- --fake` skips the models).
`npm run test:app:ui` drives the app's page in headless Firefox.

```bash
npm run test:e2e
```

installs the built extension into headless Firefox and checks translation of
plain, `<picture>` and cross-origin images, the original/translated toggle,
saved pages across a reload, and a Korean page. Options:
`--app=http://127.0.0.1:7575` (through the desktop app), `--engine=auto`
(local LLM), `--binary=<path to another Firefox-based browser>`.

```bash
node test/run-page.mjs test/fixtures/page-ko.png --from ko --to en
```

runs one image through the native engine and writes a before/after comparison
to `test/out/`. `npm run fetch-samples` downloads a few real comic pages in all
five languages (Pepper&Carrot by David Revoy, CC BY 4.0) for testing.

```bash
npm run bench:translators
```

scores every model of your local Ollama server on profanity-heavy dialogue.

## Measured

On a 24-thread laptop with an RTX 4050 (6 GB), while it was busy with other
work, one page with nine bubbles:

| Path | Time per page |
| --- | --- |
| Extension alone, in the browser (WASM, single-threaded) | about 15 s |
| Extension through the desktop app, built-in translator | about 6 s |
| Extension through the desktop app, local LLM (Gemma-4 E4B abliterated, warm) | about 4 s |
| A page seen before (saved pages) | 0.25 s |

## Known limits

- Tested on synthetic manga pages and on Pepper&Carrot (painted colour comic,
  CC BY) in all five languages. Real black-and-white scans with screentone and
  furigana will surface edge cases that these do not.
- Only `<img>` pages in the extension. Readers that draw onto a `<canvas>` or
  use CSS background images are not handled.
- Sound effects and lettering that is part of the artwork (signs, banners) are
  detected and deliberately left alone.
- Text over busy artwork is removed with a smooth or texture-continuing fill,
  not a learned inpainting model; heavy screentone can show a seam.
- Korean OCR uses a small model and now and then misreads a syllable; a local
  LLM usually corrects it from context.
- Built-in translation into Korean does not exist; that needs a local LLM.
- Japanese line breaking has no dictionary, so a break can fall inside a word.
- The in-browser engine is slow because Firefox gives extensions neither
  threads nor the GPU. The desktop app is the fix; WebGPU would be another
  once Firefox exposes it to extension workers.
- Packages are Linux x86_64 only.

## Licences

Code: MIT. Bundled lettering fonts: Grandstander and Bangers, SIL OFL 1.1.
Models keep their own licences (table above; local LLMs: see their model
cards, summarised in [docs/MODELS.md](docs/MODELS.md)).
