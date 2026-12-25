#!/usr/bin/env node
// Fukidashi desktop app, command line.
//   fukidashi translate <folder|image> [options]   translate a folder of pages
//   fukidashi serve [--port 7575] [--no-open]      local web app + fast path for the extension
import { parseArgs } from 'node:util';
import { createEngine } from './engine.mjs';
import { translateFolder, defaultOutDir } from './jobs.mjs';
import { LANG_CODES } from '../src/core/langs.js';

const HELP = `Fukidashi – local manga translator

  fukidashi translate <folder|image> [options]
  fukidashi serve [--port 7575] [--no-open]
  fukidashi fetch-models [--minimal]        one-time download of the AI models (1.1 GB)
  fukidashi llm-off                         unload every LLM from memory (Ollama)

Options for translate:
  --from <lang>      source language: ${LANG_CODES.join(', ')}        (default ja)
  --to <lang>        target language: ${LANG_CODES.join(', ')}        (default en)
  --out <folder>     where to write the pages          (default "<folder> [<to>]")
  --engine <name>    auto | llm | builtin | libre      (default auto: local LLM if one is running)
  --model <name>     LLM model, e.g. an Ollama tag
  --llm-url <url>    LLM server                        (default http://127.0.0.1:11434)
  --api <name>       ollama | openai                   (default ollama)
  --libre-url <url>  LibreTranslate server             (default http://127.0.0.1:5000)
  --format <fmt>     keep | png | webp | jpg           (default keep)
  --no-caps          keep normal capitalisation instead of ALL-CAPS lettering
  --force            redo pages that were already translated
  --device <name>    cpu | cuda                        (default cpu)
  --keep-llm         leave the LLM loaded in memory afterwards (default: turn it off)

Everything runs on this computer. Only loopback addresses are accepted for servers.`;

const { values: v, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    from: { type: 'string', default: 'ja' },
    to: { type: 'string', default: 'en' },
    out: { type: 'string' },
    engine: { type: 'string', default: 'auto' },
    model: { type: 'string', default: '' },
    'llm-url': { type: 'string', default: 'http://127.0.0.1:11434' },
    api: { type: 'string', default: 'ollama' },
    'libre-url': { type: 'string', default: 'http://127.0.0.1:5000' },
    format: { type: 'string', default: 'keep' },
    'no-caps': { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
    device: { type: 'string', default: 'cpu' },
    port: { type: 'string', default: '7575' },
    'no-open': { type: 'boolean', default: false },
    minimal: { type: 'boolean', default: false },
    'keep-llm': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});
const [cmd, ...rest] = positionals;
if (v.help || !cmd) {
  console.log(HELP);
  process.exit(cmd ? 0 : 1);
}
for (const l of [v.from, v.to]) {
  if (!LANG_CODES.includes(l)) {
    console.error(`Unknown language "${l}". Use one of: ${LANG_CODES.join(', ')}`);
    process.exit(1);
  }
}

if (cmd === 'serve') {
  const port = Number(v.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    console.error(`Invalid port "${v.port}". Use a number between 1024 and 65535.`);
    process.exit(1);
  }
  const { startServer } = await import('./server.mjs');
  await startServer({ port, open: !v['no-open'], device: v.device });
} else if (cmd === 'llm-off') {
  const { unloadAll } = await import('./ollama.mjs');
  const names = await unloadAll(v['llm-url']);
  console.log(names.length ? `Turned off: ${names.join(', ')}` : 'No LLM was loaded.');
} else if (cmd === 'fetch-models') {
  const { fetchModels, modelsDir } = await import('./models.mjs');
  const dir = await modelsDir();
  console.log(`Downloading the AI models into ${dir}\n(the only time Fukidashi uses the internet)`);
  let last = 0;
  try {
    const r = await fetchModels({
      dir,
      minimal: v.minimal,
      onProgress: (p) => {
        if (p.state === 'done' || Date.now() - last < 1000) return;
        last = Date.now();
        const pct = p.total ? Math.round((p.done / p.total) * 100) : 100;
        process.stdout.write(`\r  ${String(pct).padStart(3)}%  ${(p.done / 1048576).toFixed(0)} / ${(p.total / 1048576).toFixed(0)} MB   file ${p.filesDone}/${p.files}   `);
      },
    });
    console.log(`\n${r.fetched ? `Done: ${r.fetched} file(s) downloaded.` : 'Everything was already there.'}`);
  } catch (e) {
    console.error(`\n${e.message}`);
    process.exit(1);
  }
} else if (cmd === 'translate') {
  if (!rest.length) {
    console.error('Give a folder or an image to translate.\n\n' + HELP);
    process.exit(1);
  }
  let engine;
  try {
    engine = await createEngine({ device: v.device, log: (m) => console.error(m) });
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  // A local LLM gives the best translation: start Ollama for this run if it
  // is installed, and turn everything off again afterwards.
  const useLlm = (v.engine === 'auto' || v.engine === 'llm') && v.api === 'ollama';
  const ollama = useLlm ? await import('./ollama.mjs') : null;
  const started = ollama ? await ollama.ensureServer({ url: v['llm-url'], log: (m) => console.error(m) }).catch(() => null) : null;
  let failed = 0;
  for (const input of rest) {
    const opts = {
      input,
      output: v.out || defaultOutDir(input, v.to),
      source: v.from,
      target: v.to,
      engine: v.engine,
      llm: { api: v.api, url: v['llm-url'], model: v.model },
      libre: { url: v['libre-url'] },
      uppercase: !v['no-caps'],
      format: v.format,
      force: v.force,
    };
    const r = await translateFolder(engine, opts, (e) => {
      if (e.type === 'start') console.log(`${e.total} page(s): ${e.input}\n  -> ${e.output}`);
      else if (e.type === 'page') {
        const n = `[${String(e.index + 1).padStart(String(e.total).length)}/${e.total}]`;
        if (e.status === 'translated') console.log(`${n} ${e.file}  ${e.blocks} bubble(s), ${(e.ms / 1000).toFixed(1)} s, ${e.engine}${e.note ? `  (${e.note})` : ''}`);
        else if (e.status === 'failed') console.log(`${n} ${e.file}  FAILED: ${e.error}`);
        else console.log(`${n} ${e.file}  ${e.status}`);
      } else if (e.type === 'done') console.log(`Done in ${e.seconds} s: ${e.translated} translated, ${e.unchanged} without text, ${e.skipped} already done, ${e.failed} failed.`);
    });
    failed += r.failed;
  }
  if (ollama && !v['keep-llm']) {
    const names = await ollama.unloadAll(v['llm-url']);
    if (names.length) console.log(`LLM turned off (${names.map((n) => n.split('/').pop()).join(', ')}).`);
    if (started?.started) ollama.stopServer(started.child);
  } else if (started?.started) started.child.unref();
  process.exit(failed ? 1 : 0);
} else {
  console.error(`Unknown command "${cmd}".\n\n${HELP}`);
  process.exit(1);
}
