#!/usr/bin/env node
/**
 * dsh-mirror.mjs — DSH 插件镜像工作台（第一版）
 *
 * 两份人工维护文件 + 一份生成物：
 *   mirror.config.json  环境配置（注册表、DSH 版本、策略）
 *   plugins.json       插件清单（install/remove/update 直接维护）
 *   index.json         生成物，供 DSH「发现」页作为索引源，随时可重建
 *
 * 命令：
 *   init      初始化配置文件
 *   install   加入插件（默认取 dist-tags.latest；可 pkg@1.2.3 指定）
 *   remove    从清单移除插件
 *   update    按 dist-tags.latest 指针刷新（engines.dsh 闸门 + 回滚保护）
 *   list      查看清单 / --check 联网比对 latest 是否漂移
 *   build     生成 index.json 并做格式自检
 *
 * 用法示例：
 *   node dsh-mirror.mjs init --source <verdaccio> --target http://<内网>/repository/npm-dsh/ --dsh 0.2.2-rc.5
 *   node dsh-mirror.mjs install dsh-rewind-plugin
 *   node dsh-mirror.mjs install dsh-n8n-plugin@0.4.0 --no-deps
 *   node dsh-mirror.mjs update --check
 *   node dsh-mirror.mjs build
 */
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import process from 'node:process';

const SCHEMA = 1;
const DEFAULT_TIMEOUT = 30_000;
const TGZ_TIMEOUT = 120_000;

// ─────────────────────────────────────────────────────────────── semver ──
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseSemver(v) {
  const m = SEMVER_RE.exec(String(v).trim());
  if (!m) return null;
  return {
    major: +m[1], minor: +m[2], patch: +m[3],
    pre: m[4] ? m[4].split('.') : [],
  };
}

function comparePre(a, b) {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;   // release > prerelease
  if (!b.length) return -1;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i], y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    if (xn && yn) { const d = +x - +y; if (d) return d < 0 ? -1 : 1; continue; }
    if (xn) return -1;
    if (yn) return 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function compareSemver(a, b) {
  const A = parseSemver(a), B = parseSemver(b);
  if (!A || !B) throw new Error(`invalid semver: ${!A ? a : b}`);
  if (A.major !== B.major) return A.major < B.major ? -1 : 1;
  if (A.minor !== B.minor) return A.minor < B.minor ? -1 : 1;
  if (A.patch !== B.patch) return A.patch < B.patch ? -1 : 1;
  return comparePre(A.pre, B.pre);
}

const isPrerelease = (v) => (parseSemver(v)?.pre.length ?? 0) > 0;

function maxVersion(candidates, { allowPrerelease = false } = {}) {
  const stable = candidates.filter((v) => allowPrerelease || !isPrerelease(v));
  const pool = stable.length ? stable : [];
  return pool.reduce((best, v) => (best === null || compareSemver(v, best) > 0 ? v : best), null);
}

/** 比较器：支持 >= <= > < = ^ ~ 以及 x 通配/部分版本写法 */
function parseComparator(tok) {
  const m = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(tok);
  if (!m) return null;
  const op = m[1] || '=';
  const raw = m[2].trim();
  const pm = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw);
  if (!pm) return null;
  const num = (s) => (s === undefined || /^[xX*]$/.test(s) ? null : +s);
  return {
    op,
    major: num(pm[1]), minor: num(pm[2]), patch: num(pm[3]),
    pre: pm[4] ? pm[4].split('.') : [],
    raw,
  };
}

function cmpMatches(v, c) {
  const V = parseSemver(v);
  if (!V) return false;
  // 部分版本（x/*）：按前缀匹配
  if (c.major === null) return true;
  if (c.minor === null) return V.major === c.major;
  if (c.patch === null) return V.major === c.major && V.minor === c.minor;

  if (c.op === '^' || c.op === '~') {
    const base = `${c.major}.${c.minor}.${c.patch}${c.pre.length ? '-' + c.pre.join('.') : ''}`;
    if (compareSemver(v, base) < 0) return false;
    let upper;
    if (c.op === '^') {
      if (c.major > 0) upper = `${c.major + 1}.0.0-0`;
      else if (c.minor > 0) upper = `0.${c.minor + 1}.0-0`;
      else upper = `0.0.${c.patch + 1}-0`;
    } else {
      upper = `${c.major}.${c.minor + 1}.0-0`;
    }
    return compareSemver(v, upper) < 0;
  }

  const target = `${c.major}.${c.minor}.${c.patch}${c.pre.length ? '-' + c.pre.join('.') : ''}`;
  const d = compareSemver(v, target);
  switch (c.op) {
    case '>=': return d >= 0;
    case '>': return d > 0;
    case '<=': return d <= 0;
    case '<': return d < 0;
    default: return d === 0;
  }
}

/**
 * 范围匹配。默认 includePrerelease=true，与 DSH 对预发布宿主（0.2.2-rc.5）
 * 的实际判定一致：否则 ">=0.2.1-rc.2" 会因 npm 的 tuple 规则拒绝 0.2.2-rc.5。
 */
function satisfies(version, range, { includePrerelease = true } = {}) {
  if (!range || !range.trim() || range.trim() === '*') return true;
  if (!parseSemver(version)) return false;
  // 归一化 ">= 2.1.2" 这类操作符与版本号之间带空格的写法
  range = range.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1');
  if (!includePrerelease && isPrerelease(version)) {
    // npm 语义：预发布版本只有在比较器自身带同一 tuple 的预发布时才允许
    const alts = range.split('||').map((s) => s.trim());
    return alts.some((alt) =>
      alt.split(/\s+/).every((tok) => {
        const c = parseComparator(tok);
        if (!c || !c.pre.length) return true;
        const V = parseSemver(version);
        return c.major === V.major && c.minor === V.minor && c.patch === V.patch;
      }),
    ) && alts.some((alt) => alt.split(/\s+/).every((tok) => { const c = parseComparator(tok); return c ? cmpMatches(version, c) : true; }));
  }
  return range.split('||').some((alt) => {
    const toks = alt.trim().split(/\s+/).filter(Boolean);
    if (!toks.length) return true;
    // hyphen range: "1.2.3 - 2.3.4"
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(alt.trim());
    if (hyphen) {
      const lo = parseComparator('>=' + hyphen[1]);
      const hi = parseComparator('<=' + hyphen[2]);
      return (!lo || cmpMatches(version, lo)) && (!hi || cmpMatches(version, hi));
    }
    return toks.every((tok) => {
      const c = parseComparator(tok);
      return c ? cmpMatches(version, c) : false;
    });
  });
}

// ────────────────────────────────────────────────────────────── helpers ──
const nowIso = () => new Date().toISOString();
const trimSlash = (u) => u.replace(/\/+$/, '');
const encName = (name) => (name.startsWith('@') ? name.replace('/', '%2f') : encodeURIComponent(name));

async function exists(p) { try { await stat(p); return true; } catch { return false; } }

async function readJson(p, fallback) {
  try { return JSON.parse(await readFile(p, 'utf8')); } catch (e) {
    if (fallback !== undefined) return fallback;
    throw new Error(`cannot read ${p}: ${e.message}`);
  }
}

async function writeJson(p, data) {
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

async function httpJson(url, timeout = DEFAULT_TIMEOUT) {
  const res = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'dsh-mirror/0.1' },
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status}`);
  return res.json();
}

async function httpBuffer(url, timeout = TGZ_TIMEOUT) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

function integrityOf(buf, algorithm = 'sha512') {
  return `${algorithm}-${createHash(algorithm).update(buf).digest('base64')}`;
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 ** 2).toFixed(1)} MB`;
}

// ──────────────────────────────────────────────────────────────── store ──
class Mirror {
  constructor(dir, config) {
    this.dir = dir;
    this.config = config;
    this.manifestFile = path.join(dir, config.paths.manifest);
    this.outDir = path.join(dir, config.paths.out);
    this.manifest = { schema: SCHEMA, plugins: [] };
    this.packuments = new Map();
  }

  get source() { return trimSlash(this.config.sourceRegistry); }
  get target() { return (this.config.targetRegistry || '').trim(); }

  async load() {
    this.manifest = await readJson(this.manifestFile, { schema: SCHEMA, plugins: [] });
    if (!Array.isArray(this.manifest.plugins)) this.manifest.plugins = [];
    this.migrated = false;
    for (const p of this.manifest.plugins) {
      if (p.cached !== undefined) { p.warmed = p.cached; delete p.cached; this.migrated = true; }
      const repo = normalizeRepository(p.repository);
      if (p.repository && !repo) { delete p.repository; this.migrated = true; } else if (repo) {
        if (JSON.stringify(repo) !== JSON.stringify(p.repository)) this.migrated = true;
        p.repository = repo;
      }
      const home = normalizeHomepage(p.homepage);
      if (p.homepage && !home) { delete p.homepage; this.migrated = true; } else if (home && home !== p.homepage) {
        p.homepage = home; this.migrated = true;
      }
    }
    await mkdir(this.outDir, { recursive: true });
  }

  async save() {
    this.manifest.updatedAt = nowIso();
    await writeJson(this.manifestFile, this.manifest);
  }

  entry(name) { return this.manifest.plugins.find((p) => p.name === name) || null; }

  async packument(name, { fresh = false } = {}) {
    const key = name.toLowerCase();
    if (!fresh && this.packuments.has(key)) return this.packuments.get(key);
    const meta = await httpJson(`${this.source}/${encName(name)}`);
    if (meta.error) throw new Error(`packument ${name}: ${meta.error}`);
    this.packuments.set(key, meta);
    return meta;
  }

  selectVersion(meta, range, { allowPrerelease = this.config.allowPrerelease } = {}) {
    const versions = Object.keys(meta.versions || {});
    const pool = versions.filter((v) => {
      if (meta.versions[v]?.deprecated) return false;
      if (!allowPrerelease && isPrerelease(v) && !isPrerelease(range.replace(/^[<>=^~]+/, ''))) return false;
      return satisfies(v, range);
    });
    return pool.reduce((best, v) => (best === null || compareSemver(v, best) > 0 ? v : best), null);
  }

  /**
   * 暖缓存：GET 一次 tarball，让源 registry 把它落进自己的 storage；字节算完校验值即丢弃，
   * 既不在本地保留、也不记台账。不按任何本地状态短路：源 registry 自己会判断有没有
   * （有就本地返回、没有就回源补），每次都真的发一次请求，这个判断才生效。
   */
  async warmTarball(name, version, packumentEntry) {
    const key = `${name}@${version}`;
    if (!packumentEntry) {
      throw new Error(`no metadata for ${key} in packument (cannot warm)`);
    }
    const url = packumentEntry.dist?.tarball;
    if (!url) throw new Error(`no dist.tarball for ${key}`);

    const buf = await httpBuffer(url);
    const integrity = integrityOf(buf);
    const expected = packumentEntry.dist?.integrity;
    if (expected && expected.startsWith('sha512-') && expected !== integrity) {
      throw new Error(`integrity mismatch for ${key}\n  expected ${expected}\n  got      ${integrity}`);
    }
    return { size: buf.length, integrity };
  }

  async ensureVersion(name, range, { allowPrerelease = this.config.allowPrerelease } = {}) {
    const meta = await this.packument(name);
    const version = this.selectVersion(meta, range, { allowPrerelease });
    if (!version) throw new Error(`no version of ${name} satisfies "${range}" (allowPrerelease=${allowPrerelease})`);
    const data = meta.versions[version];
    const got = await this.warmTarball(name, version, data);
    return { name, version, manifest: data, meta, ...got };
  }

  /** 递归下载依赖闭包（可选依赖、peer、宿主提供包都跳过） */
  async fetchClosure(roots, { quiet = false } = {}) {
    const pending = [...roots];
    const visited = new Set();
    const added = [];
    while (pending.length) {
      const item = pending.shift();
      const deps = { ...(item.manifest.dependencies || {}), ...(item.manifest.optionalDependencies || {}) };
      for (const [depName, range] of Object.entries(deps)) {
        if (/^(file|link|workspace|git\+|git:|https?:)/.test(range)) {
          if (!quiet) console.warn(`  ! skip ${item.name}@${item.version} dep ${depName}@${range} (non-registry spec)`);
          continue;
        }
        let meta;
        try { meta = await this.packument(depName); } catch (e) {
          if (!quiet) console.warn(`  ! cannot resolve ${depName}@${range}: ${e.message}`);
          continue;
        }
        const v = this.selectVersion(meta, range);
        if (!v) { if (!quiet) console.warn(`  ! no version of ${depName} satisfies ${range}`); continue; }
        const key = `${depName}@${v}`;
        if (visited.has(key)) continue;
        visited.add(key);
        const got = await this.warmTarball(depName, v, meta.versions[v]);
        if (added.length % 25 === 0 && !quiet) process.stdout.write(`  … ${visited.size} deps\n`);
        added.push({ key, ...got });
        pending.push({ name: depName, version: v, manifest: meta.versions[v] });
      }
    }
    return added;
  }

  metaLite(manifest) {
    const pick = (v) => (typeof v === 'string' ? v : undefined);
    return {
      description: pick(manifest.description),
      author: pick(manifest.author?.name) || pick(manifest.author),
      homepage: normalizeHomepage(pick(manifest.homepage)),
      repository: normalizeRepository(manifest.repository),
    };
  }

  async addPlugin(spec, { noDeps = false, allowPrerelease = this.config.allowPrerelease } = {}) {
    const parsed = parseSpec(spec);
    const meta = await this.packument(parsed.name);
    const latestTag = meta['dist-tags']?.latest;
    const targetVersion = parsed.version || latestTag;
    if (!targetVersion) throw new Error(`${parsed.name} has no dist-tags.latest and no explicit version given`);
    if (!meta.versions[targetVersion]) throw new Error(`${parsed.name}@${targetVersion} not found on source registry`);

    const data = meta.versions[targetVersion];
    if (!allowPrerelease && isPrerelease(targetVersion)) {
      throw new Error(`${parsed.name}@${targetVersion} is a prerelease (use --prerelease to allow)`);
    }
    this.assertEngines(parsed.name, targetVersion, data.engines?.dsh);

    const dl = await this.warmTarball(parsed.name, targetVersion, data);
    const entry = {
      name: parsed.name,
      addedAt: nowIso(),
      version: targetVersion,
      publishTimestamp: Math.floor(Date.parse(meta.time?.[targetVersion] || Date.now()) / 1000),
      engines: data.engines || {},
      integrity: dl.integrity,
      warmed: true,
      seen: [targetVersion],
      lastCheckedAt: nowIso(),
      ...this.metaLite(data),
    };
    const existing = this.entry(parsed.name);
    if (existing) {
      if (existing.version !== targetVersion) {
        entry.addedAt = existing.addedAt;
        entry.seen = [...new Set([...existing.seen, existing.version, targetVersion])];
      } else {
        entry.addedAt = existing.addedAt;
        entry.seen = [...new Set([...existing.seen, targetVersion])];
      }
      Object.assign(existing, entry);
    } else {
      this.manifest.plugins.push(entry);
    }

    let closure = [];
    if (!noDeps) closure = await this.fetchClosure([{ name: parsed.name, version: targetVersion, manifest: data }]);

    await this.save();
    return { name: parsed.name, version: targetVersion, warm: dl, closure, replaced: !!existing };
  }

  assertEngines(name, version, range) {
    if (!range) return;
    if (!parseSemver(this.config.dshVersion)) throw new Error(`config.dshVersion "${this.config.dshVersion}" is not semver`);
    if (!satisfies(this.config.dshVersion, range)) {
      throw new Error(
        `${name}@${version} requires dsh ${range}, but configured dshVersion is ${this.config.dshVersion}`,
      );
    }
  }

  /** 指针推进：只认 dist-tags.latest，不走“最大版本号” */
  async update(names, { dryRun = false, noDeps = false } = {}) {
    const targets = names.length ? names.map((n) => ({ name: n, entry: this.entry(n), isNew: false }))
      .filter((t) => { if (!t.entry) throw new Error(`${t.name} is not in manifest (use install)`); return true; })
      : this.manifest.plugins.map((p) => ({ name: p.name, entry: p, isNew: false }));

    const results = [];
    for (const { name, entry } of targets) {
      let meta;
      try {
        meta = await this.packument(name, { fresh: true });
      } catch (e) {
        results.push({ name, status: 'error', message: e.message });
        continue;
      }
      const latestTag = meta['dist-tags']?.latest;
      entry.lastCheckedAt = nowIso();
      if (!latestTag) { results.push({ name, status: 'error', message: 'no dist-tags.latest' }); continue; }
      if (!meta.versions[latestTag]) { results.push({ name, status: 'error', message: `latest tag points at missing version ${latestTag}` }); continue; }

      const data = meta.versions[latestTag];
      const cmp = compareSemver(latestTag, entry.version);
      if (cmp === 0) { results.push({ name, status: 'up-to-date', version: entry.version }); continue; }

      if (cmp < 0) {
        if (!this.config.allowDowngrade) {
          results.push({ name, status: 'rolled-back', from: entry.version, to: latestTag, message: `latest tag moved backwards; kept ${entry.version} (allowDowngrade=false)` });
          continue;
        }
      }

      if (!this.config.allowPrerelease && isPrerelease(latestTag)) {
        results.push({ name, status: 'skipped-prerelease', from: entry.version, to: latestTag });
        continue;
      }

      const engineRange = data.engines?.dsh;
      if (engineRange && !satisfies(this.config.dshVersion, engineRange)) {
        const fallback = this.selectVersion(meta, `>${entry.version}`);
        results.push({
          name, status: 'incompatible', from: entry.version, to: latestTag, engines: engineRange,
          message: `latest ${latestTag} requires dsh ${engineRange} (dshVersion=${this.config.dshVersion}); kept ${entry.version}` +
            (fallback ? `, highest compatible is ${fallback}` : ''),
        });
        continue;
      }

      if (dryRun) { results.push({ name, status: 'update-available', from: entry.version, to: latestTag }); continue; }

      const dl = await this.warmTarball(name, latestTag, data);
      const previous = entry.version;
      entry.version = latestTag;
      entry.publishTimestamp = Math.floor(Date.parse(meta.time?.[latestTag] || Date.now()) / 1000);
      entry.engines = data.engines || {};
      entry.integrity = dl.integrity;
      entry.warmed = true;
      entry.seen = [...new Set([...(entry.seen || []), previous, latestTag])];
      Object.assign(entry, this.metaLite(data));

      let closure = [];
      if (!noDeps) closure = await this.fetchClosure([{ name, version: latestTag, manifest: data }]);
      results.push({ name, status: 'updated', from: previous, to: latestTag, closure: closure.length });
    }
    if (!dryRun) await this.save();
    return results;
  }

  remove(name) {
    const before = this.manifest.plugins.length;
    this.manifest.plugins = this.manifest.plugins.filter((p) => p.name !== name);
    return before !== this.manifest.plugins.length;
  }

  async build({ validateOnly = false } = {}) {
    if (!validateOnly) {
      if (!this.target) throw new Error('config.targetRegistry is empty; set it to your intranet registry URL');
      if (this.migrated) await this.save();
      const plugins = [];
      for (const p of this.manifest.plugins) {
        if (!p.version) throw new Error(`plugin ${p.name} has no version`);
        const versions = this.config.history === 'all'
          ? [...new Set([...(p.seen || []), p.version])].map((v) => this.versionEntry(p, v)).sort((a, b) => compareSemver(b.version, a.version))
          : [this.versionEntry(p, p.version)];
        plugins.push({
          name: p.name,
          title: p.title || { en: p.name },
          description: p.description ? localize(p.description) : undefined,
          author: p.author,
          homepage: p.homepage,
          repository: p.repository,
          versions,
        });
      }
      const index = {
        format: 1,
        title: localize(this.config.indexTitle || 'Intranet plugins', true),
        description: this.config.indexDescription ? localize(this.config.indexDescription) : undefined,
        plugins,
      };
      const outFile = path.join(this.outDir, 'index.json');
      await writeJson(outFile, index);
      const problems = validateIndex(index);
      return { outFile, index, problems };
    }
    // validate-only：校验已生成文件
    const outFile = path.join(this.outDir, 'index.json');
    const index = await readJson(outFile);
    return { outFile, index, problems: validateIndex(index) };
  }

  versionEntry(p, version) {
    return {
      version,
      publishTimestamp: p.publishTimestamp,
      engines: p.engines?.dsh ? { dsh: p.engines.dsh } : undefined,
      source: { type: 'npm', registry: this.target },
    };
  }
}

function localize(value, requireEn = false) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (requireEn && !value.en) throw new Error('title must contain "en"');
    return value;
  }
  if (requireEn) throw new Error('title must be an object with "en"');
  return { en: String(value) };
}

/**
 * npm 在 packument 里会把 repository.url 规范成 `git+https://host/path.git`，
 * 而 DSH 索引只接受 http:/https:。这里统一成官网索引的写法：
 * 去 git+ / 去 .git / git://、ssh://、git@host:path、github:owner/repo 一律转 https。
 */
function normalizeRepoUrl(value) {
  if (typeof value !== 'string') return undefined;
  let url = value.trim();
  if (!url) return undefined;
  url = url.replace(/^git\+/i, '');
  let m = /^github:([^/\s]+)\/(.+)$/i.exec(url);
  if (m) url = `https://github.com/${m[1]}/${m[2]}`;
  else if ((m = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(url))) url = `https://${m[1]}/${m[2]}`;
  else if ((m = /^git:\/\/([^/]+)\/(.+)$/i.exec(url))) url = `https://${m[1]}/${m[2]}`;
  else if ((m = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(url))) url = `https://${m[1]}/${m[2]}`;
  url = url.replace(/\.git$/i, '').replace(/\/+$/, '');
  return /^https?:\/\/[^\s]+$/i.test(url) ? url : undefined;
}

function normalizeRepository(repository) {
  if (!repository) return undefined;
  const url = normalizeRepoUrl(typeof repository === 'string' ? repository : repository.url);
  if (!url) return undefined;
  const directory = typeof repository === 'object' ? repository.directory : undefined;
  return directory ? { url, directory } : { url };
}

/** npm 的 homepage 常带 `#readme` 片段；DSH 允许，但官网索引里是干净的 URL。 */
function normalizeHomepage(value) {
  if (typeof value !== 'string') return undefined;
  const url = value.trim().replace(/#readme$/i, '');
  return /^https?:\/\/[^\s]+$/i.test(url) ? url : undefined;
}

function parseSpec(spec) {
  const s = spec.trim();
  const at = s.lastIndexOf('@');
  if (at > 0) return { name: s.slice(0, at), version: s.slice(at + 1) || undefined };
  return { name: s, version: undefined };
}

function validateIndex(index) {
  const problems = [];
  const fail = (msg) => problems.push(msg);
  if (index.format !== 1) fail('format must be 1');
  if (!index.title) fail('title is required');
  else if (typeof index.title !== 'object' || !index.title.en) fail('title must include "en"');
  const names = new Set();
  for (const [i, p] of (index.plugins || []).entries()) {
    if (!p.name) fail(`plugins[${i}] has no name`);
    if (names.has(p.name)) fail(`duplicate plugin name ${p.name}`);
    names.add(p.name);
    if (!Array.isArray(p.versions) || !p.versions.length) fail(`${p.name} has no versions`);
    if (p.repository?.url && !/^https?:\/\//i.test(p.repository.url)) fail(`${p.name}: repository.url must use http: or https:`);
    if (p.homepage && !/^https?:\/\//i.test(p.homepage)) fail(`${p.name}: homepage must use http: or https:`);
    const vs = new Set();
    for (const v of p.versions || []) {
      if (!parseSemver(v.version)) fail(`${p.name}: invalid version ${v.version}`);
      if (vs.has(v.version)) fail(`${p.name}: duplicate version ${v.version}`);
      vs.add(v.version);
      if (!Number.isInteger(v.publishTimestamp)) fail(`${p.name}@${v.version}: publishTimestamp must be integer seconds`);
      if (!v.source || !['npm', 'git'].includes(v.source.type)) fail(`${p.name}@${v.version}: bad source`);
      if (v.source?.type === 'npm' && v.source.registry && !/^https?:\/\//.test(v.source.registry)) fail(`${p.name}@${v.version}: registry must be http(s)`);
    }
  }
  return problems;
}

// ─────────────────────────────────────────────────────────────────  CLI ──
function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, ...rest] = a.slice(2).split('=');
      const inline = rest.join('=');
      const key = k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const next = argv[i + 1];
      if (inline) args[key] = inline;
      else if (next && !next.startsWith('--')) { args[key] = next; i++; }
      else args[key] = true;
    } else args._.push(a);
  }
  return args;
}

async function loadMirror(dir) {
  const configFile = path.join(dir, 'mirror.config.json');
  if (!await exists(configFile)) throw new Error(`missing ${configFile} (run: init)`);
  const config = await readJson(configFile);
  const m = new Mirror(dir, config);
  await m.load();
  return { m, config, configFile };
}

const HELP = `dsh-mirror — DSH 插件镜像工作台

  init      --source <verdaccio> --target <intranet registry> --dsh <version>
  install   <pkg[@version]> [--no-deps] [--prerelease]
  remove    <pkg>
  update    [pkg...] [--check] [--no-deps]
  list      [--check]
  build     [--validate-only]

选项：--dir <目录>  工作目录（默认当前目录）`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  const dir = path.resolve(args.dir || process.cwd());

  if (!command || command === 'help' || args.help) { console.log(HELP); return; }

  if (command === 'init') {
    const configFile = path.join(dir, 'mirror.config.json');
    if (await exists(configFile) && !args.force) throw new Error(`${configFile} already exists (use --force)`);
    const config = {
      sourceRegistry: args.source || 'http://192.168.2.8:4873/',
      targetRegistry: args.target || '',
      dshVersion: args.dsh || '0.2.2-rc.5',
      history: args.history === 'all' ? 'all' : 1,
      allowPrerelease: false,
      allowDowngrade: false,
      indexTitle: { en: 'Intranet plugins', zh: '内网插件' },
      indexDescription: { en: 'Synced from upstream registry', zh: '从上游注册表同步' },
      paths: { manifest: 'plugins.json', out: '.' },
    };
    await writeJson(configFile, config);
    await writeJson(path.join(dir, config.paths.manifest), { schema: SCHEMA, plugins: [] });
    console.log(`created ${configFile}`);
    console.log(`created ${path.join(dir, config.paths.manifest)}`);
    return;
  }

  const { m, config } = await loadMirror(dir);

  if (command === 'install') {
    const spec = args._[1];
    if (!spec) throw new Error('install needs a package spec');
    const res = await m.addPlugin(spec, { noDeps: !!args.noDeps, allowPrerelease: !!args.prerelease });
    console.log(`✔ ${res.name}@${res.version}${res.replaced ? ' (replaced)' : ''} — ${fmtBytes(res.warm.size)}`);
    if (!args.noDeps) console.log(`  dependencies: ${res.closure.length} tarballs ensured`);
    return;
  }

  if (command === 'remove') {
    const name = args._[1];
    if (!name) throw new Error('remove needs a package name');
    if (!m.remove(name)) throw new Error(`${name} is not in manifest`);
    await m.save();
    console.log(`✔ removed ${name}`);
    return;
  }

  if (command === 'update') {
    const names = args._.slice(1);
    const results = await m.update(names, { dryRun: !!args.check, noDeps: !!args.noDeps });
    for (const r of results) {
      switch (r.status) {
        case 'updated': console.log(`✔ ${r.name}: ${r.from} → ${r.to} (deps +${r.closure})`); break;
        case 'update-available': console.log(`↑ ${r.name}: ${r.from} → ${r.to} (dry-run)`); break;
        case 'up-to-date': console.log(`= ${r.name} ${r.version}`); break;
        case 'rolled-back': console.log(`! ${r.name}: ${r.message}`); break;
        case 'skipped-prerelease': console.log(`- ${r.name}: ${r.to} is prerelease, skipped`); break;
        case 'incompatible': console.log(`! ${r.name}: ${r.message}`); break;
        default: console.log(`✖ ${r.name}: ${r.message}`);
      }
    }
    return;
  }

  if (command === 'list') {
    const check = !!args.check;
    console.log(`${m.manifest.plugins.length} plugin(s) in ${path.relative(dir, m.manifestFile)}`);
    for (const p of m.manifest.plugins) {
      let extra = '';
      if (check) {
        try {
          const meta = await m.packument(p.name, { fresh: true });
          const latestTag = meta['dist-tags']?.latest;
          extra = latestTag === p.version ? ' (latest)' : ` (latest tag: ${latestTag})`;
        } catch (e) { extra = ` (check failed: ${e.message})`; }
      }
      console.log(`  ${p.name.padEnd(34)} ${p.version}${extra}`);
    }
    return;
  }

  if (command === 'build') {
    const { outFile, index, problems } = await m.build({ validateOnly: !!args.validateOnly });
    console.log(`✔ wrote ${path.relative(dir, outFile)} — ${index.plugins.length} plugins, ${index.plugins.reduce((n, p) => n + p.versions.length, 0)} versions`);
    if (problems.length) {
      for (const p of problems) console.error(`  ✖ ${p}`);
      process.exitCode = 1;
    } else console.log('  index validation: ok');
    return;
  }

  throw new Error(`unknown command: ${command}`);
}

main().catch((e) => {
  console.error(`error: ${e.message}`);
  process.exitCode = 1;
});
