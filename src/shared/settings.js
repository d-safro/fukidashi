export const DEFAULTS = {
  direction: 'ja-en',
  engine: 'builtin', // 'builtin' (bundled FuguMT) | 'llm' (server on localhost)
  llm: { api: 'ollama', url: 'http://127.0.0.1:11434', model: '' },
  autoSites: {}, // hostname -> true
  uppercase: true,
  minWidth: 300, // ignore images smaller than this (natural pixels)
  minHeight: 300,
};

export async function loadSettings() {
  const { settings } = await browser.storage.local.get('settings');
  return { ...DEFAULTS, ...(settings || {}), llm: { ...DEFAULTS.llm, ...(settings?.llm || {}) } };
}

export async function saveSettings(patch) {
  const cur = await loadSettings();
  const next = { ...cur, ...patch, llm: { ...cur.llm, ...(patch.llm || {}) } };
  await browser.storage.local.set({ settings: next });
  return next;
}

export function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}
