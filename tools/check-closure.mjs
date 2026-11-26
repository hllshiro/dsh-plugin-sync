// Verify a closure (pkg@exact-version list) against a registry:
//  - metadata reachable?
//  - version present in metadata?
//  - tarball actually fetchable (HEAD)?
// usage: node check-closure.mjs <registry-url> [closure.txt]
// 不给第三个参数时，清单取自 ../plugins.json 的插件版本（只含顶层插件，
// 不含依赖闭包；要核对完整闭包就传一个 pkg@version 清单文件）。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = path.join(ROOT, 'plugins.json');
const registry = (process.argv[2] || '').replace(/\/+$/, '');
if (!registry) { console.error('usage: node check-closure.mjs <registry-url> [closure.txt]'); process.exit(2); }

const specs = process.argv[3]
  ? readFileSync(process.argv[3], 'utf8').split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#'))
  : JSON.parse(readFileSync(MANIFEST, 'utf8')).plugins.map((p) => `${p.name}@${p.version}`).sort();
const byName = new Map();
for (const spec of specs) {
  const at = spec.lastIndexOf('@');
  const name = spec.slice(0, at), version = spec.slice(at + 1);
  if (!byName.has(name)) byName.set(name, []);
  byName.get(name).push(version);
}
const names = [...byName.keys()];

async function pool(items, size, fn) {
  const queue = items.slice();
  await Promise.all(Array.from({ length: size }, async () => {
    while (queue.length) await fn(queue.shift());
  }));
}

const meta = new Map();
const unreachable = [];
await pool(names, 8, async (name) => {
  const enc = name.replace('/', '%2f');
  try {
    const r = await fetch(`${registry}/${enc}`, { headers: { accept: 'application/json' } });
    if (!r.ok) { meta.set(name, null); unreachable.push(`${name} (HTTP ${r.status})`); return; }
    meta.set(name, await r.json());
  } catch (e) {
    meta.set(name, null); unreachable.push(`${name} (${e.message})`);
  }
});

const missing = [];   // version absent from metadata
const noTarball = []; // version present, tarball unusable
await pool(specs, 8, async (spec) => {
  const at = spec.lastIndexOf('@');
  const name = spec.slice(0, at), version = spec.slice(at + 1);
  const m = meta.get(name);
  if (!m || !m.versions) return;
  const v = m.versions[version];
  if (!v) { missing.push(spec); return; }
  const url = v.dist && v.dist.tarball;
  if (!url) { noTarball.push(`${spec} (no dist.tarball)`); return; }
  try {
    const r = await fetch(url, { method: 'HEAD' });
    if (!r.ok) noTarball.push(`${spec} (HTTP ${r.status})`);
  } catch (e) {
    noTarball.push(`${spec} (${e.message})`);
  }
});

console.log(`registry: ${registry}`);
console.log(`unique names: ${names.length}, exact versions: ${specs.length}`);
console.log(`missing versions:  ${missing.length}`);
missing.slice(0, 60).forEach(m => console.log('  MISS ' + m));
if (missing.length > 60) console.log(`  ... and ${missing.length - 60} more`);
console.log(`tarball problems:  ${noTarball.length}`);
noTarball.slice(0, 60).forEach(m => console.log('  TAR  ' + m));
if (noTarball.length > 60) console.log(`  ... and ${noTarball.length - 60} more`);
console.log(`unreachable meta:  ${unreachable.length}`);
unreachable.forEach(u => console.log('  BAD  ' + u));
process.exitCode = (missing.length || noTarball.length || unreachable.length) ? 1 : 0;
