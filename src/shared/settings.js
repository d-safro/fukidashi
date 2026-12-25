export const DEFAULTS = {
  source: 'ja',
  target: 'en',
  // 'auto'    local LLM if one is running, otherwise the bundled models
  // 'llm'     the LLM server configured below
  // 'libre'   LibreTranslate on this computer
  // 'builtin' bundled FuguMT / OPUS-MT
  engine: 'auto',
  llm: { api: 'ollama', url: 'http://127.0.0.1:11434', model: '' },
  libre: { url: 'http://127.0.0.1:5000' },
  // The desktop app (npm run app) does the heavy work natively, several
  // times faster than the browser can. 'auto' uses it whenever it is running.
  app: { mode: 'auto', url: 'http://127.0.0.1:7575' },
  cache: { persist: true, maxMB: 800 },
  ahead: 'near', // 'near': images close to the viewport; 'all': every page image at once
  autoSites: {}, // hostname -> true
  siteLangs: {}, // hostname -> { source, target }
  uppercase: true,
  minWidth: 300, // ignore images smaller than this (natural pixels)
  minHeight: 300,
};

const NESTED = ['llm', 'libre', 'app', 'cache'];

function merge(base, patch) {
  const out = { ...base, ...(patch || {}) };
  for (const k of NESTED) out[k] = { ...base[k], ...((patch || {})[k] || {}) };
  return out;
}

export async function loadSettings() {
  const { settings } = await browser.storage.local.get('settings');
  const s = merge(DEFAULTS, settings);
  if (settings?.direction && !settings.source) [s.source, s.target] = settings.direction.split('-'); // 0.1 settings
  delete s.direction;
  return s;
}

export async function saveSettings(patch) {
  const next = merge(await loadSettings(), patch);
  await browser.storage.local.set({ settings: next });
  return next;
}

// Languages for one site: what the user last chose there, else the defaults.
export function langsFor(settings, host) {
  const site = settings.siteLangs[host];
  return { source: site?.source || settings.source, target: site?.target || settings.target };
}

export function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}
