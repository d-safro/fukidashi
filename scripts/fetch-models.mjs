// Downloads the model files used by the extension and the desktop app.
// This is the ONLY step that touches the network. At runtime everything is
// loaded from disk and no model host is ever contacted.
//
//   node scripts/fetch-models.mjs            # everything (about 1.1 GB)
//   node scripts/fetch-models.mjs --minimal  # Japanese -> English only
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchModels } from '../app/models.mjs';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'models');
console.log(`Fetching models into ${dir}`);
const seen = new Set();
try {
  const r = await fetchModels({
    dir,
    minimal: process.argv.includes('--minimal'),
    onProgress: (p) => {
      if (p.state === 'have' && !seen.has(p.file)) {
        seen.add(p.file);
        console.log(`  [${p.filesDone}/${p.files}] ${p.file}`);
      }
    },
  });
  console.log(r.fetched ? `Done: ${r.fetched} file(s) fetched.` : 'Done: everything was already there.');
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
