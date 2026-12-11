import { readdirSync, statSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, relative, sep, dirname } from 'node:path';
import { zipSync } from 'fflate';

const [,, srcDir, outFile, rootName] = process.argv;
if (!srcDir || !outFile) {
  console.error('usage: node pack.mjs <srcDir> <outFile> [rootName]');
  process.exit(1);
}

const files = {};
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) { walk(full); continue; }
    const rel = relative(srcDir, full).split(sep).join('/');
    const key = rootName ? `${rootName}/${rel}` : rel;
    files[key] = new Uint8Array(readFileSync(full));
  }
}
walk(srcDir);

const zipped = zipSync(files, { level: 9, mtime: new Date('2026-12-11T10:00:00Z') });
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, zipped);

const mb = zipped.length / 1024 / 1024;
console.log(`OK ${outFile}  ${Object.keys(files).length} files  ${mb.toFixed(1)} MB`);
