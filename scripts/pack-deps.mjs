import { readdirSync, statSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import { zipSync } from 'fflate';

/**
 * Split node_modules into volume-sized zips.
 *
 * npm trees cannot be split by file without breaking symlink/relative requires,
 * so the unit is the top-level package directory (or scope for @scope/name).
 * Volumes are packed greedily in descending size order, which keeps the count
 * near the theoretical minimum.
 */
const srcRoot = process.argv[2];
const outDir = process.argv[3];
const limitMb = Number(process.argv[4] || 130);
const limit = limitMb * 1024 * 1024;

const nm = join(srcRoot, 'node_modules');
const units = [];
for (const name of readdirSync(nm)) {
  // `.bin` holds the executables npm links for `npm run <script>`. Skipping it
  // (as a blanket dotfile filter would) yields a tree that installs but cannot
  // build: `tsc` / `vite` resolve to "not recognized as a command".
  if (name === '.bin') {
    const p = join(nm, name);
    if (statSync(p).isDirectory()) units.push({ key: name, path: p, size: dirSize(p), force: true });
    continue;
  }
  if (name.startsWith('.')) continue;
  const full = join(nm, name);
  const st = statSync(full);
  if (!st.isDirectory()) continue;
  if (name.startsWith('@')) {
    for (const sub of readdirSync(full)) {
      const p = join(full, sub);
      if (statSync(p).isDirectory()) units.push({ key: `${name}/${sub}`, path: p, size: dirSize(p) });
    }
  } else {
    units.push({ key: name, path: full, size: dirSize(full) });
  }
}

function dirSize(d) {
  let t = 0;
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    const s = statSync(p);
    t += s.isDirectory() ? dirSize(p) : s.size;
  }
  return t;
}

units.sort((a, b) => b.size - a.size);
const volumes = [];
for (const u of units) {
  // Raw size overstates the zipped size; JS/debug-heavy packages compress well.
  const estimate = u.size * 0.45;
  let placed = false;
  for (const v of volumes) {
    if (v.estimate + estimate <= limit) { v.units.push(u); v.estimate += estimate; placed = true; break; }
  }
  if (!placed) volumes.push({ units: [u], estimate });
}

mkdirSync(outDir, { recursive: true });
let total = 0;
volumes.forEach((v, i) => {
  const files = {};
  const walk = (d, prefix) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      const s = statSync(p);
      const key = `${prefix}/${f}`;
      if (s.isDirectory()) walk(p, key);
      else files[key.split(sep).join('/')] = new Uint8Array(readFileSync(p));
    }
  };
  for (const u of v.units) walk(u.path, `node_modules/${u.key}`);
  const z = zipSync(files, { level: 9 });
  const name = `${outDir}/evidence-writer-offline-deps.part${String(i + 1).padStart(2, '0')}of${String(volumes.length).padStart(2, '0')}.zip`;
  writeFileSync(name, z);
  total += z.length;
  console.log(`part${i + 1}: ${v.units.length} pkgs, ${(z.length / 1024 / 1024).toFixed(1)} MB`);
});
console.log(`TOTAL ${volumes.length} volumes, ${(total / 1024 / 1024).toFixed(1)} MB`);
