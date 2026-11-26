// Minimal ASAR reader (no Electron needed). Usage:
//   node asar-lite.js ls <prefix>          list paths under prefix
//   node asar-lite.js cat <path>           print file content
//   node asar-lite.js grep <regex> [prefix]  search text files under prefix
const fs = require('fs');
const path = require('path');

const ASAR = process.env.ASAR_PATH || 'C:\\Users\\xqkj\\AppData\\Local\\Programs\\DSH NEXT\\resources\\app.asar';
const fd = fs.openSync(ASAR, 'r');

const sizeBuf = Buffer.alloc(8);
fs.readSync(fd, sizeBuf, 0, 8, 0);
const headerSize = sizeBuf.readUInt32LE(4);
const headerBuf = Buffer.alloc(headerSize);
fs.readSync(fd, headerBuf, 0, headerSize, 8);
const strLen = headerBuf.readUInt32LE(4);
const header = JSON.parse(headerBuf.slice(8, 8 + strLen).toString('utf8'));

const dataStart = 8 + headerSize;
const files = [];
(function walk(node, prefix) {
  for (const [name, entry] of Object.entries(node.files || {})) {
    const p = prefix ? prefix + '/' + name : name;
    if (entry.files) walk(entry, p);
    else files.push({ path: p, offset: entry.offset, size: entry.size, unpacked: !!entry.unpacked });
  }
})(header, '');

function readFile(p) {
  const f = files.find((x) => x.path === p);
  if (!f) throw new Error('not found: ' + p);
  if (f.unpacked) {
    const unpacked = ASAR.replace(/\.asar$/, '.asar.unpacked') + '/' + p;
    return fs.readFileSync(unpacked);
  }
  const off = typeof f.offset === 'string' ? Number(f.offset) : f.offset;
  const size = typeof f.size === 'string' ? Number(f.size) : f.size;
  const buf = Buffer.alloc(size);
  fs.readSync(fd, buf, 0, size, dataStart + off);
  return buf;
}

const [cmd, a1, a2] = process.argv.slice(2);
if (cmd === 'ls') {
  const prefix = a1 || '';
  for (const f of files) if (f.path.startsWith(prefix)) console.log(f.path);
} else if (cmd === 'cat') {
  process.stdout.write(readFile(a1).toString('utf8'));
} else if (cmd === 'grep') {
  const re = new RegExp(a1, 'i');
  const prefix = a2 || '';
  let hits = 0;
  for (const f of files) {
    if (!f.path.startsWith(prefix)) continue;
    if (!/\.(js|mjs|cjs|json|ts|md)$/.test(f.path)) continue;
    let s;
    try { s = readFile(f.path).toString('utf8'); } catch { continue; }
    const m = re.exec(s);
    if (!m) continue;
    const i = m.index;
    const line = s.slice(Math.max(0, s.lastIndexOf('\n', i) + 1), s.indexOf('\n', i));
    console.log(`${f.path}:${s.slice(0, i).split('\n').length}: ${line.trim().slice(0, 300)}`);
    if (++hits >= 200) break;
  }
  console.log('# hits', hits);
}
