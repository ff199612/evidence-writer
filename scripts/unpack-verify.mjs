import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { unzipSync } from 'fflate';

const [,, pkgDir, destDir] = process.argv;
const zips = readdirSync(pkgDir).filter((f) => f.endsWith('.zip') && f.includes('offline-deps')).sort();
if (!zips.length) { console.error('no volume zips found'); process.exit(1); }

let total = 0;
for (const z of zips) {
  const buf = unzipSync(new Uint8Array(readFileSync(join(pkgDir, z))));
  const keys = Object.keys(buf);
  for (const k of keys) {
    const out = join(destDir, k);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, Buffer.from(buf[k]));
  }
  total += keys.length;
  console.log(`${z}: ${keys.length} files`);
}
console.log(`TOTAL ${total} files restored`);
