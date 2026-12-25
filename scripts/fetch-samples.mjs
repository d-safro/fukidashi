// Downloads a few real comic pages for testing, in all five languages.
// Pepper&Carrot by David Revoy, https://www.peppercarrot.com, CC BY 4.0.
// The pages are test data only and are not part of this repository.
import { mkdir, writeFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'samples', 'pepper');
const SITE = { ja: 'ja', ko: 'kr', zh: 'cn', es: 'es', en: 'en' };
const EPISODES = [
  ['ep01_Potion-of-Flight', 'E01', [1, 2, 3]],
  ['ep06_The-Potion-Contest', 'E06', [1, 3, 5]],
];
for (const [lang, code] of Object.entries(SITE)) {
  for (const [dir, ep, pages] of EPISODES) {
    for (const p of pages) {
      const name = `${ep}P${String(p).padStart(2, '0')}.jpg`;
      const dest = join(OUT, lang, name);
      try {
        if ((await stat(dest)).size > 0) continue;
      } catch {}
      const url = `https://www.peppercarrot.com/0_sources/${dir}/low-res/${code}_Pepper-and-Carrot_by-David-Revoy_${ep}P${String(p).padStart(2, '0')}.jpg`;
      const res = await fetch(url);
      if (!res.ok) {
        console.log(`  skip ${lang}/${name} (${res.status})`);
        continue;
      }
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, Buffer.from(await res.arrayBuffer()));
      console.log(`  fetched ${lang}/${name}`);
    }
  }
}
await writeFile(join(OUT, 'ATTRIBUTION.txt'), 'Pepper&Carrot by David Revoy, https://www.peppercarrot.com\nLicensed under Creative Commons Attribution 4.0 (CC BY 4.0).\nUsed here unmodified as test input.\n');
console.log('Done:', OUT);
