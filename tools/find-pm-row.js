import fs from 'node:fs';
import path from 'node:path';

const asar = 'C:\\Users\\xqkj\\AppData\\Local\\Programs\\DSH NEXT\\resources\\app.asar';
const nm = path.join(asar, 'node_modules', '@deepseek-ai');
const base = path.join(nm, 'dsh-base');
console.log('--- dsh-base dir ---');
try { console.log(fs.readdirSync(base).join(', ')); } catch (e) { console.log('err', e.message); }
const patch = path.join(base, 'cordis.patch.yml');
try {
  const t = fs.readFileSync(patch, 'utf8');
  console.log('--- dsh-base cordis.patch.yml ---');
  const lines = t.split(/\r?\n/);
  const idx = lines.findIndex((l) => l.includes('plugin-manager'));
  if (idx >= 0) console.log(lines.slice(Math.max(0, idx - 2), idx + 8).join('\n'));
  else console.log('[no plugin-manager row] total lines', lines.length);
} catch (e) { console.log('read patch failed:', e.message); }

console.log('--- scan all @deepseek-ai/*/cordis.patch.yml for plugin-manager ---');
let dirs = [];
try { dirs = fs.readdirSync(nm); } catch (e) { console.log('list failed', e.message); }
for (const d of dirs) {
  const p = path.join(nm, d, 'cordis.patch.yml');
  try {
    const t = fs.readFileSync(p, 'utf8');
    if (t.includes('plugin-manager')) console.log('HIT', d);
  } catch {}
}
