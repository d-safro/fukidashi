#!/usr/bin/env node
// Puts Fukidashi into the desktop's application menu (Linux).
//
//   node scripts/install-launcher.mjs              write the menu entry
//   node scripts/install-launcher.mjs --dry-run    only show what would be written
//   node scripts/install-launcher.mjs --remove     delete the menu entry again
//
//   --terminal     start in a terminal window, so the app's messages are visible
//   --port <n>     start the app on another port (default 7575)
//   --device cuda  use the GPU for the page models
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { values: v } = parseArgs({
  options: {
    'dry-run': { type: 'boolean', default: false },
    remove: { type: 'boolean', default: false },
    terminal: { type: 'boolean', default: false },
    port: { type: 'string' },
    device: { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});
if (v.help) {
  console.log('Usage: node scripts/install-launcher.mjs [--dry-run] [--remove] [--terminal] [--port <n>] [--device cpu|cuda]');
  process.exit(0);
}
if (v.port && !/^\d{2,5}$/.test(v.port)) {
  console.error(`--port must be a number, got "${v.port}"`);
  process.exit(1);
}
if (v.device && v.device !== 'cpu' && v.device !== 'cuda') {
  console.error(`--device must be cpu or cuda, got "${v.device}"`);
  process.exit(1);
}

const dataHome = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
const target = join(dataHome, 'applications', 'fukidashi.desktop');

// Desktop Entry Specification, "The Exec key": an argument is quoted with
// double quotes, with " ` $ \ escaped by a backslash; a literal % is %%. On top
// of that every backslash of a string value is doubled.
const execArg = (arg) => `"${arg.replace(/(["`$\\])/g, '\\$1')}"`.replace(/\\/g, '\\\\').replace(/%/g, '%%');
const value = (text) => text.replace(/\\/g, '\\\\').replace(/\n/g, ' ');

const command = [process.execPath, join(ROOT, 'app', 'cli.mjs'), 'serve'];
if (v.port) command.push('--port', v.port);
if (v.device) command.push('--device', v.device);

const entry = `[Desktop Entry]
Type=Application
Version=1.0
Name=Fukidashi
GenericName=Manga Translator
Comment=Translate folders of manga pages on this computer
Exec=${command.map(execArg).join(' ')}
Path=${value(ROOT)}
Icon=${value(join(ROOT, 'app', 'ui', 'icon.svg'))}
Terminal=${v.terminal ? 'true' : 'false'}
Categories=Graphics;Viewer;
Keywords=manga;comic;manhwa;manhua;webtoon;translate;translator;
StartupNotify=false
`;

if (v.remove) {
  if (v['dry-run']) console.log(`Would delete ${target}`);
  else {
    const there = await stat(target).then(() => true, () => false);
    await rm(target, { force: true });
    console.log(there ? `Deleted ${target}\nFukidashi is gone from the application menu. Nothing else was installed.` : `Nothing to remove: ${target} does not exist.`);
  }
  process.exit(0);
}

if (process.platform !== 'linux') {
  console.log(`Application menu entries are only set up on Linux. On this system, start the app with:\n\n  ${command.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}\n`);
  if (!v['dry-run']) process.exit(0);
}

if (v['dry-run']) console.log(`Would write ${target}:\n`);
else {
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, entry, { mode: 0o644 });
  console.log(`Wrote ${target}:\n`);
}
console.log(entry.replace(/^/gm, '  '));
console.log(
  [
    v['dry-run'] ? 'Nothing was written (dry run).' : 'Fukidashi is now in the application menu (it can take a moment to show up).',
    v.terminal
      ? 'It starts in a terminal window; closing that window stops the app.'
      : 'It starts in the background and opens in your browser. Stop it with "Quit the app" at the bottom of the page.\nStarting it a second time just opens the app that is already running.',
    `The entry points at this folder (${ROOT}); run this script again if you move it.`,
    '',
    'To remove it:',
    `  node ${join(ROOT, 'scripts', 'install-launcher.mjs')} --remove`,
    `or delete ${target}`,
  ].join('\n'),
);
