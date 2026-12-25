// Starting, emptying and stopping the local Ollama server.
// Fukidashi only ever talks to a loopback address.
import { spawn } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { assertLoopback, ollamaLoaded, ollamaUnloadAll } from '../src/core/translate-llm.js';

const DEFAULT_URL = 'http://127.0.0.1:11434';

async function get(url, path, ms = 1500) {
  const res = await fetch(assertLoopback(url) + path, { signal: AbortSignal.timeout(ms) });
  if (!res.ok) throw new Error(`Ollama answered ${res.status}`);
  return res.json();
}

export async function isRunning(url = DEFAULT_URL) {
  try {
    await get(url, '/api/version', 1000);
    return true;
  } catch {
    return false;
  }
}

export const loadedModels = (url = DEFAULT_URL) => ollamaLoaded(url);

/** Unload every model from memory (the server itself keeps running, idle). */
export async function unloadAll(url = DEFAULT_URL) {
  try {
    return await ollamaUnloadAll(url);
  } catch {
    return []; // not running: nothing is loaded
  }
}

export async function findBinary() {
  const dirs = [...(process.env.PATH || '').split(delimiter), join(homedir(), '.local', 'bin'), '/usr/local/bin', '/usr/bin', '/opt/ollama/bin'];
  for (const d of dirs) {
    if (!d) continue;
    const p = join(d, 'ollama');
    try {
      await access(p, constants.X_OK);
      return p;
    } catch {}
  }
  return '';
}

/**
 * Make sure an Ollama server is answering on the default address. Starts
 * one when the program is installed and nothing is running.
 * @returns {{ running:boolean, started:boolean, child?:ChildProcess, binary:string }}
 */
export async function ensureServer({ url = DEFAULT_URL, log = () => {} } = {}) {
  if (await isRunning(url)) return { running: true, started: false, binary: await findBinary() };
  const binary = await findBinary();
  if (!binary || assertLoopback(url) !== DEFAULT_URL) return { running: false, started: false, binary };
  const child = spawn(binary, ['serve'], {
    stdio: 'ignore',
    // let the Fukidashi browser extension use this server too
    env: { ...process.env, OLLAMA_HOST: '127.0.0.1:11434', OLLAMA_ORIGINS: [process.env.OLLAMA_ORIGINS, 'moz-extension://*'].filter(Boolean).join(',') },
  });
  let exited = false;
  child.once('exit', () => (exited = true));
  child.once('error', () => (exited = true));
  for (let i = 0; i < 40 && !exited; i++) {
    if (await isRunning(url)) {
      log('Started Ollama for this session; it stops again when Fukidashi closes.');
      return { running: true, started: true, child, binary };
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!exited) child.kill();
  return { running: false, started: false, binary };
}

export function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {}
}
