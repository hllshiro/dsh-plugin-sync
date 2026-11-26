import fs from 'node:fs';
import path from 'node:path';

const asar = 'C:\\Users\\xqkj\\AppData\\Local\\Programs\\DSH NEXT\\resources\\app.asar';
const roots = [
  path.join(asar, 'node_modules', '@deepseek-ai', 'dsh-plugin-manager'),
  path.join(asar, 'node_modules', '@deepseek-ai', 'dsh', 'docs'),
];

const patterns = [
  /registry/i,
  /npmrc/i,
  /DSH_[A-Z_]*REGISTR/i,
  /fallbackRegistries/,
];

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(js|mjs|cjs|md|json|yml|ts)$/.test(e.name)) out.push(p);
  }
  return out;
}

for (const root of roots) {
  const files = walk(root);
  console.log(`### ${root} -> ${files.length} files`);
  for (const f of files) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const lines = text.split(/\r?\n/);
    lines.forEach((line, i) => {
      if (patterns.some((re) => re.test(line)) && !/^\s*$/.test(line)) {
        const rel = path.relative(asar, f);
        console.log(`${rel}:${i + 1}: ${line.trim().slice(0, 220)}`);
      }
    });
  }
}
