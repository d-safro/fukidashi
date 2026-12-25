// Drives the desktop app's page in a real (headless) Firefox: pick a folder,
// translate it, open the before/after viewer. Screenshots go to test/out/app/.
//
//   node test/app/ui.firefox.mjs            real engine, built-in translator
//   node test/app/ui.firefox.mjs --fake     stub engine (fast; pages are not really translated)
//   node test/app/ui.firefox.mjs --headed
import { mkdtemp, mkdir, copyFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { start as startGeckodriver } from 'geckodriver';
import { startServer } from '../../app/server.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'test', 'out', 'app');
const FAKE = process.argv.includes('--fake');
const headed = process.argv.includes('--headed');
const PORT = Number(process.env.PORT) || 7592;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) passed++;
  else failures.push(name);
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${!ok && detail !== '' ? `\n         got: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
}

// --- fixture ------------------------------------------------------------------
const tmp = await mkdtemp(join(process.env.FUKIDASHI_TEST_TMP || tmpdir(), 'fukidashi-ui-'));
const library = join(tmp, 'Library');
const manga = join(library, 'Yoru no Machi');
const ja = join(ROOT, 'test/fixtures/page-ja.png');
const blank = await sharp({ create: { width: 600, height: 850, channels: 3, background: '#ffffff' } }).png().toBuffer();
for (const d of ['Yoru no Machi/Chapter 1', 'Yoru no Machi/Chapter 2', 'Hana to Kaze/Volume 3', 'Scans to sort']) await mkdir(join(library, d), { recursive: true });
await copyFile(ja, join(manga, 'Chapter 1', '001.png'));
await copyFile(ja, join(manga, 'Chapter 1', '002.png'));
await copyFile(ja, join(manga, 'Chapter 2', '001.png'));
await writeFile(join(manga, 'Chapter 2', '002.png'), blank);
for (let i = 1; i <= 7; i++) await writeFile(join(library, 'Hana to Kaze', 'Volume 3', `${String(i).padStart(3, '0')}.png`), blank);

const fakeEngine = async () => ({
  mtPairs: ['ja-en', 'ko-en', 'zh-en', 'es-en', 'en-es'],
  decode: async (input) => input,
  encode: async () => blank,
  async translateImage(input, s) {
    await sleep(1500);
    const stats = await sharp(input).stats();
    if (stats.channels.every((c) => c.min === 255)) return { unchanged: true, blocks: [], timings: { detect: 1, ocr: 1 } };
    const image = await sharp(input).negate({ alpha: false }).toFormat(s.format === 'jpg' ? 'jpeg' : s.format).toBuffer();
    const blocks = [
      { box: [60, 80, 220, 300], text: 'おい、どこへ行くんだ', confidence: 0.93, translation: 'HEY, WHERE ARE YOU GOING?' },
      { box: [420, 500, 200, 260], text: 'うるせえ、ほっとけ', confidence: 0.9, translation: 'SHUT UP AND LEAVE ME ALONE.' },
    ];
    return { image, width: 1, height: 1, engine: 'builtin', note: '', blocks, timings: { detect: 1, ocr: 1, translate: 1, render: 1, total: 1500 } };
  },
});

const opened = [];
const options = { port: PORT, open: false, configDir: join(tmp, 'config'), openPath: async (p) => void opened.push(p), log: () => {}, onQuit: () => {} };
if (FAKE) options.createEngine = fakeEngine;
const app = await startServer(options);

// --- minimal WebDriver client ---------------------------------------------------
const GD_PORT = 5444 + Math.floor(Math.random() * 1000);
const gd = await startGeckodriver({ port: GD_PORT, host: '127.0.0.1', allowSystemAccess: true });
const WD = `http://127.0.0.1:${GD_PORT}`;
async function wd(method, path, body) {
  const res = await fetch(WD + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json();
  if (json.value && json.value.error) throw new Error(`${json.value.error}: ${json.value.message}`);
  return json.value;
}
for (let i = 0; i < 100; i++) {
  try {
    await wd('GET', '/status');
    break;
  } catch {
    await sleep(100);
  }
}

let sid = null;
let exitCode = 1;
try {
  const session = await wd('POST', '/session', {
    capabilities: { alwaysMatch: { browserName: 'firefox', 'moz:firefoxOptions': { args: headed ? [] : ['-headless'], prefs: { 'datareporting.policy.dataSubmissionEnabled': false, 'toolkit.telemetry.enabled': false, 'app.update.auto': false, 'ui.prefersReducedMotion': 1 } } } },
  });
  sid = session.sessionId;
  const S = `/session/${sid}`;
  await wd('POST', `${S}/window/rect`, { width: 1360, height: 960 });
  await wd('POST', `${S}/timeouts`, { script: 60000, pageLoad: 60000 });
  const js = (script, args = []) => wd('POST', `${S}/execute/sync`, { script, args });
  const $ = async (css) => Object.values(await wd('POST', `${S}/element`, { using: 'css selector', value: css }))[0];
  const click = async (css) => wd('POST', `${S}/element/${await $(css)}/click`, {});
  const key = (value) => wd('POST', `${S}/actions`, { actions: [{ type: 'key', id: 'kb', actions: [{ type: 'keyDown', value }, { type: 'keyUp', value }] }] });
  const KEY = { left: '\uE012', right: '\uE014', escape: '\uE00C', enter: '\uE007' };
  async function waitFor(what, script, timeout = 30000) {
    const t0 = Date.now();
    for (;;) {
      const v = await js(script);
      if (v) return v;
      if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`);
      await sleep(200);
    }
  }
  await mkdir(OUT, { recursive: true });
  const shot = async (name) => {
    await sleep(350);
    await writeFile(join(OUT, name), Buffer.from(await wd('GET', `${S}/screenshot`), 'base64'));
    console.log(`         screenshot ${join(OUT, name)}`);
  };
  const visible = (id) => js(`return !document.getElementById(arguments[0]).hidden`, [id]);
  const text = (css) => js(`return document.querySelector(arguments[0])?.textContent ?? null`, [css]);

  console.log('\nOpening the app');
  await wd('POST', `${S}/url`, { url: app.url });
  await waitFor('the set-up view', `return !document.getElementById('setup').hidden && document.querySelectorAll('#folders li').length > 0`);
  check('the token is taken out of the address bar', await js(`return location.search === '' && !location.href.includes('token')`), await js('return location.href'));
  check('the token is kept for this tab only', await js(`return sessionStorage.getItem('fukidashi-token') === arguments[0] && localStorage.length === 0`, [app.token]));
  check('the version is shown', (await text('#version')).startsWith('Version '));
  check('the lettering font loaded', await js(`return document.fonts.check('700 20px "Fukidashi Comic"')`));

  console.log('\nPicking a folder');
  await wd('POST', `${S}/element/${await $('#path')}/clear`, {});
  await wd('POST', `${S}/element/${await $('#path')}/value`, { text: library + KEY.enter });
  await waitFor('the library folder', `return document.querySelector('#crumbs .here')?.textContent === 'Library'`);
  const rows = await js(`return [...document.querySelectorAll('#folders .row')].map(r => r.textContent)`);
  check('sub-folders are listed with page counts', rows.some((r) => r.includes('Yoru no Machi') && r.includes('4 pages')) && rows.some((r) => r.includes('Hana to Kaze') && r.includes('7 pages')) && rows.some((r) => r.includes('Scans to sort') && r.includes('no pages')), rows);
  check('the count of the whole library is announced', (await text('#found-count')) === '11 pages', await text('#found-count'));
  await shot('1-setup.png');
  await js(`[...document.querySelectorAll('#folders .row')].find(r => r.textContent.includes('Yoru no Machi')).click()`);
  await waitFor('the manga folder', `return document.querySelector('#crumbs .here')?.textContent === 'Yoru no Machi'`);
  check('4 pages found', (await text('#found-count')) === '4 pages' && (await text('#start')) === 'Translate 4 pages', await text('#start'));
  check('the output folder is suggested next to it', (await js(`return document.getElementById('output').value`)) === `${manga} [en]`);
  await js(`const s = document.getElementById('target'); s.value = 'es'; s.dispatchEvent(new Event('change'))`);
  check('the suggestion follows the target language', (await js(`return document.getElementById('output').value`)) === `${manga} [es]`);
  await js(`const s = document.getElementById('target'); s.value = 'ja'; s.dispatchEvent(new Event('change'))`);
  check('the same language twice is refused', (await js(`return document.getElementById('start').disabled`)) && /different languages/.test(await text('#start-error')), await text('#start-error'));
  await js(`const s = document.getElementById('target'); s.value = 'en'; s.dispatchEvent(new Event('change'));
            const t = document.getElementById('translator'); t.value = 'builtin'; t.dispatchEvent(new Event('change'))`);
  check('the start button is ready', !(await js(`return document.getElementById('start').disabled`)) && (await text('#start-error')) === '');
  check('the LLM hint is filled in', (await text('#llm-status')).length > 20, await text('#llm-status'));

  console.log('\nTranslating');
  await click('#start');
  await waitFor('the run view', `return !document.getElementById('run').hidden && document.querySelectorAll('#grid .tile').length === 4`, 60000);
  check('the address remembers the job', /^#job=[0-9a-f]{16}$/.test(await js('return location.hash')));
  await waitFor('the first translated page', `return document.querySelectorAll('#grid .tile[data-status=translated]').length >= 1 && document.querySelector('#grid .tile[data-status=working]')`, 600000);
  check('speed and time left are shown', /pages a minute, about .+ left/.test(await text('#run-status')), await text('#run-status'));
  check('the stop button is offered while running', (await visible('stop')) && !(await visible('open-output')));
  await shot('2-running.png');
  await waitFor('the end of the job', `return !document.getElementById('another').hidden`, 900000);
  const counts = await js(`return ['translated','unchanged','skipped','failed'].map(k => +document.getElementById('n-' + k).textContent)`);
  check('3 translated, 1 without text, 0 failed', counts.join() === '3,1,0,0', counts);
  check('the summary says where the pages are', (await text('#run-status')).includes(`${manga} [en]`) && (await text('#pct')) === '100%', await text('#run-status'));
  check('tiles show the translated pages', await js(`return [...document.querySelectorAll('#grid .tile img')].every(i => i.complete && i.naturalWidth > 0 && i.src.includes('side=out'))`));
  await shot('3-done.png');

  console.log('\nBefore/after viewer');
  await click('#grid li:first-child .tile');
  await waitFor('the viewer', `return document.getElementById('viewer').open && document.querySelectorAll('#v-pairs .dst').length > 0 && document.getElementById('v-base').naturalWidth > 0 && document.getElementById('v-over').naturalWidth > 0`);
  check('the viewer names the page', (await text('#v-name')) === 'Chapter 1/001.png' && (await text('#v-pos')) === 'Page 1 of 4', await text('#v-name'));
  const pairs = await js(`return [...document.querySelectorAll('#v-pairs li')].map(li => [li.querySelector('.src').textContent, li.querySelector('.dst').textContent])`);
  check('OCR text and translation are listed side by side', pairs.length > 0 && pairs.every(([a, b]) => a && b) && /[\u3040-\u30ff\u4e00-\u9fff]/.test(pairs[0][0]), pairs[0]);
  console.log(`         e.g. ${pairs[0][0]} -> ${pairs[0][1]}`);
  check('it opens in compare mode with both pictures', await js(`return document.getElementById('compare').dataset.mode === 'compare' && document.getElementById('v-base').src.includes('side=out') && document.getElementById('v-over').src.includes('side=in')`));
  // drag the divider to a quarter of the width
  const box = await js(`const r = document.getElementById('compare').getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }`);
  await wd('POST', `${S}/actions`, {
    actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerMove', x: box.x + Math.round(box.w / 2), y: box.y + Math.round(box.h / 2) }, { type: 'pointerDown', button: 0 }, { type: 'pointerMove', duration: 100, x: box.x + Math.round(box.w / 4), y: box.y + Math.round(box.h / 2) }, { type: 'pointerUp', button: 0 }] }],
  });
  const split = await js(`return parseFloat(document.getElementById('compare').style.getPropertyValue('--split'))`);
  check('dragging moves the divider', split > 20 && split < 30, split);
  // hover a text pair: its bubble is outlined on the page
  await js(`document.querySelector('#v-pairs li').dispatchEvent(new MouseEvent('mouseenter'))`);
  check('pointing at a text pair outlines its bubble', await js(`const m = document.getElementById('v-mark'); return !m.hidden && parseFloat(m.style.width) > 0`));
  await shot('4-viewer.png');
  await key(KEY.right);
  check('right arrow goes to the next page', (await text('#v-name')) === 'Chapter 1/002.png', await text('#v-name'));
  await key('o');
  check('O shows the original', (await js(`return document.getElementById('compare').dataset.mode`)) === 'in');
  await key('o');
  check('O again shows the translation', (await js(`return document.getElementById('compare').dataset.mode`)) === 'out');
  await key(KEY.right);
  await key(KEY.right);
  await waitFor('the last page', `return document.getElementById('v-pos').textContent === 'Page 4 of 4'`);
  check('a page without text says so', /No text was found/.test(await text('#v-pairs')) && (await js(`return document.getElementById('v-next').disabled`)), await text('#v-pairs'));
  await key(KEY.left);
  check('left arrow goes back', (await text('#v-pos')) === 'Page 3 of 4');
  await key(KEY.escape);
  check('Escape closes the viewer', !(await js(`return document.getElementById('viewer').open`)));

  console.log('\nAfterwards');
  await click('#open-output');
  await waitFor('the folder to be opened', `return true`);
  await sleep(300);
  check('"Open output folder" opens the output folder', opened.length === 1 && opened[0] === `${manga} [en]`, opened);
  await wd('POST', `${S}/refresh`, {});
  await waitFor('the job after a reload', `return !document.getElementById('run').hidden && document.querySelectorAll('#grid .tile').length === 4 && !document.getElementById('another').hidden`);
  check('a reload comes back to the finished job', (await text('#n-translated')) === '3');
  await click('#another');
  // after a reload the picker opens where the last folder came from
  await waitFor('the library again', `return !document.getElementById('setup').hidden && document.querySelector('#crumbs .here')?.textContent === 'Library'`);
  const after = await js(`return [...document.querySelectorAll('#folders .row')].map(r => r.textContent)`);
  check('the output folder is shown as translated pages and not counted', after.some((r) => r.includes('Yoru no Machi [en]') && r.includes('translated pages')) && (await text('#found-count')) === '11 pages', after);
  // same folder again: everything is already done
  await js(`[...document.querySelectorAll('#folders .row')].find(r => r.textContent.startsWith('Yoru no Machi') && !r.textContent.includes('[en]')).click()`);
  await waitFor('the manga folder', `return document.querySelector('#crumbs .here')?.textContent === 'Yoru no Machi' && !document.getElementById('start').disabled`);
  await click('#start');
  await waitFor('the second run to end', `return !document.getElementById('run').hidden && !document.getElementById('another').hidden && document.getElementById('n-skipped').textContent === '4'`, 120000);
  check('a second run skips the pages already done', (await js(`return document.querySelectorAll('#grid .tile[data-status=skipped]').length`)) === 4);

  console.log('\nDark theme, narrow window, missing token');
  await wd('POST', `${S}/moz/context`, { context: 'chrome' });
  await js(`Services.prefs.setIntPref('layout.css.prefers-color-scheme.content-override', 0)`);
  await wd('POST', `${S}/moz/context`, { context: 'content' });
  await waitFor('dark colours', `return matchMedia('(prefers-color-scheme: dark)').matches`);
  await shot('5-dark-done.png');
  await click('#another');
  await waitFor('the set-up view', `return !document.getElementById('setup').hidden`);
  await shot('6-dark-setup.png');
  await wd('POST', `${S}/moz/context`, { context: 'chrome' });
  await js(`Services.prefs.setIntPref('layout.css.prefers-color-scheme.content-override', 1)`);
  await wd('POST', `${S}/moz/context`, { context: 'content' });
  await wd('POST', `${S}/window/rect`, { width: 560, height: 960 });
  await sleep(300);
  check('nothing sticks out sideways in a narrow window', await js(`return document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1`), await js(`return [document.documentElement.scrollWidth, document.documentElement.clientWidth]`));
  await shot('7-narrow-setup.png');
  await wd('POST', `${S}/window/rect`, { width: 1360, height: 960 });
  const tab = await wd('POST', `${S}/window/new`, { type: 'tab' });
  await wd('POST', `${S}/window`, { handle: tab.handle });
  await wd('POST', `${S}/url`, { url: app.origin + '/' });
  await waitFor('the locked view', `return !document.getElementById('locked').hidden`);
  check('without the token the page only asks for the link', (await visible('locked')) && !(await visible('setup')) && !(await visible('run')));
  await shot('8-locked.png');
  await wd('POST', `${S}/element/${await $('#unlock-value')}/value`, { text: app.url + KEY.enter });
  await waitFor('the set-up view after pasting the link', `return !document.getElementById('setup').hidden`);
  check('pasting the link from the terminal unlocks the page', await visible('setup'));

  exitCode = failures.length ? 1 : 0;
} catch (e) {
  console.error('\nThe run broke off:', e);
  try {
    if (sid) {
      await mkdir(OUT, { recursive: true });
      await writeFile(join(OUT, 'failure.png'), Buffer.from(await wd('GET', `/session/${sid}/screenshot`), 'base64'));
      console.error(`screenshot of the failure: ${join(OUT, 'failure.png')}`);
    }
  } catch {}
} finally {
  if (sid) await wd('DELETE', `/session/${sid}`).catch(() => {});
  gd.kill();
  await app.close();
  await rm(tmp, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? ':\n  - ' + failures.join('\n  - ') : ''}`);
process.exit(exitCode);
