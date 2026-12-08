#!/usr/bin/env node
// Release helpers (task VM-1335, docs/RELEASING.md):
//   node scripts/release.mjs changelog [--version X.Y.Z] [--since <ref>] [--tasks <tasks.json>] [--date YYYY-MM-DD] [--write]
//       A CHANGELOG.md section from the commits since the last vX.Y.Z tag (or --since), one entry per task key, grouped
//       into Security, Features and Fixes. --tasks takes `vibem task ls --status done --all --json` output: the entry
//       uses the task's title, a `bug` is a fix, a task labelled `security` goes to Security. Prints the section; with
//       --write it goes into CHANGELOG.md (replacing a section of the same version). Edit it by hand before a release.
//   node scripts/release.mjs notes [--version X.Y.Z]
//       The body of the version's CHANGELOG.md section (the GitHub Release notes). Exit 1 when it is missing or empty.
//   node scripts/release.mjs assets --tag vX.Y.Z --out <dir> [--repo owner/name]
//       The files of a GitHub Release: <dir>/notes.md and <dir>/assets/{install.sh, docker-compose.yml,
//       docker-compose.release.yml, SHA256SUMS}. Exit 1 when the tag is not `v` + package.json's version or the
//       changelog has no section for it, so a mistyped tag never publishes.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const RELEASE_FILES = ['install.sh', 'docker-compose.yml', 'docker-compose.release.yml'];
export const DEFAULT_REPO = 'vibemachine-hq/vibemachine';
/** Where images.yml pushes (its NAMESPACE); forks build but never push. */
export const IMAGE_NAMESPACE = 'ghcr.io/vibemachine-hq';
const GROUPS = /** @type {const} */ (['Security', 'Features', 'Fixes']);
const SUBJECT = /^(?<type>[a-z]+)(?:\((?<scope>[^)]*)\))?(?<bang>!)?: (?<text>.+)$/;
const KEY = /\b[A-Z][A-Z0-9]*-\d+\b/g;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** `feat(master): tasks API (VM-19)` → {type, scopes, text (without the trailing key list), keys}; null if not conventional. */
export function parseSubject(subject) {
  const m = SUBJECT.exec(subject.trim());
  if (!m?.groups) return null;
  const { type, scope = '', text } = m.groups;
  const keys = [...new Set(subject.match(KEY) ?? [])];
  const clean = text
    .replace(/(?:\s*\((?:[A-Z][A-Z0-9]*-\d+(?:,\s*)?)+\))+\s*$/, '')
    .replace(/\s*\((?:task|tasks)\s+[^)]*\)\s*$/i, '')
    .trim();
  return {
    type,
    scopes: scope
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    text: clean,
    keys,
  };
}

/** The group of one commit by its conventional type/scope; null for commits a changelog leaves out (docs, tests, …). */
export function commitGroup({ type, scopes }) {
  if (type === 'security' || scopes.includes('security')) return 'Security';
  if (type === 'feat') return 'Features';
  if (type === 'fix' || type === 'perf') return 'Fixes';
  return null;
}

/**
 * Changelog entries of a list of commit subjects (newest first, as `git log` prints them).
 * @param {string[]} subjects
 * @param {Map<string, {title: string, type?: string, labels?: string[]}>} [tasks]
 * @returns {Record<'Security'|'Features'|'Fixes', string[]>}
 */
export function changelogEntries(subjects, tasks = new Map()) {
  /** @type {Map<string, {group: string|null, text: string, rank: number}>} */
  const byKey = new Map();
  const loose = { Security: [], Features: [], Fixes: [] };
  const rank = { Security: 3, Features: 2, Fixes: 1 };
  // Oldest first: the first feat commit of a task names it best ("tasks API"), later ones are follow-ups.
  for (const subject of [...subjects].reverse()) {
    const c = parseSubject(subject);
    if (!c) continue;
    const group = commitGroup(c);
    if (c.keys.length === 0) {
      if (group && !loose[group].includes(c.text)) loose[group].push(c.text);
      continue;
    }
    for (const key of c.keys) {
      const prev = byKey.get(key);
      const r = group ? rank[group] : 0;
      if (!prev) byKey.set(key, { group, text: c.text, rank: r });
      else if (r > prev.rank) byKey.set(key, { group, text: c.text, rank: r });
    }
  }
  const out = { Security: [], Features: [], Fixes: [] };
  for (const [key, e] of byKey) {
    const task = tasks.get(key);
    let group = e.group;
    if (task) {
      if ((task.labels ?? []).includes('security')) group = 'Security';
      else if (task.type === 'bug') group = 'Fixes';
      else if (task.type === 'feature') group = group === 'Security' ? group : 'Features';
    }
    if (!group) continue;
    out[group].push(`${task?.title?.trim() || e.text} (${key})`);
  }
  for (const g of GROUPS) out[g].push(...loose[g]);
  for (const g of GROUPS) out[g].sort((a, b) => keyNum(a) - keyNum(b));
  return out;
}

const keyNum = (line) => {
  const m = /\(([A-Z][A-Z0-9]*)-(\d+)\)$/.exec(line);
  return m ? Number(m[2]) : Number.MAX_SAFE_INTEGER;
};

/** A `## X.Y.Z — date` section of grouped entries; groups without entries are left out. */
export function renderSection(version, date, entries) {
  const lines = [`## ${version} — ${date}`, ''];
  for (const g of GROUPS) {
    if (entries[g].length === 0) continue;
    lines.push(`### ${g}`, '', ...entries[g].map((e) => `- ${e}`), '');
  }
  if (lines.length === 2) lines.push('No user-visible changes.', '');
  return lines.join('\n');
}

const SECTION = /^## (\S+)(?: .*)?$/;

/** The body of the version's section (between its `## <version>` heading and the next `## `), trimmed; null if missing. */
export function sectionOf(changelog, version) {
  const lines = changelog.split('\n');
  const start = lines.findIndex((l) => SECTION.exec(l)?.[1] === version);
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  if (end < 0) end = lines.length;
  return lines
    .slice(start + 1, end)
    .join('\n')
    .trim();
}

/** CHANGELOG.md with `section` in place of the version's old section, else before the first `## ` (after the intro). */
export function insertSection(changelog, version, section) {
  const lines = changelog.split('\n');
  const start = lines.findIndex((l) => SECTION.exec(l)?.[1] === version);
  const block = section.trimEnd().split('\n').concat('');
  if (start >= 0) {
    let end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
    if (end < 0) end = lines.length;
    lines.splice(start, end - start, ...block);
    return lines.join('\n');
  }
  const first = lines.findIndex((l) => l.startsWith('## '));
  if (first < 0) return `${changelog.trimEnd()}\n\n${block.join('\n')}`;
  lines.splice(first, 0, ...block);
  return lines.join('\n');
}

/** The GitHub Release notes: the changelog section and how to install or update this version. */
export function releaseNotes(version, body, repo = DEFAULT_REPO) {
  const tag = `v${version}`;
  return [
    body.trim(),
    '',
    '## Install or update',
    '',
    '```sh',
    `curl -fsSL https://raw.githubusercontent.com/${repo}/${tag}/install.sh | sh -s -- --version ${tag}`,
    '```',
    '',
    `Images: \`${IMAGE_NAMESPACE}/vibemachine:${tag}\` and \`${IMAGE_NAMESPACE}/vibemachine-run:${tag}\` (amd64, arm64).`,
    'An existing install.sh install updates from Settings > Updates (Update now) or with `vibem system update apply`.',
    'Check the downloaded files against `SHA256SUMS`.',
    '',
  ].join('\n');
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/**
 * Writes <out>/notes.md and <out>/assets/* for the tag; returns their paths.
 * @param {{tag: string, out: string, root?: string, repo?: string}} opts
 */
export function releaseAssets({ tag, out, root = ROOT, repo = DEFAULT_REPO }) {
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  if (tag !== `v${version}`)
    throw new Error(`tag ${tag} does not match package.json version ${version} (expected v${version})`);
  if (!VERSION.test(version)) throw new Error(`version ${version} is not X.Y.Z`);
  const changelogFile = join(root, 'CHANGELOG.md');
  const body = existsSync(changelogFile) ? sectionOf(readFileSync(changelogFile, 'utf8'), version) : null;
  if (!body) throw new Error(`CHANGELOG.md has no section for ${version}`);
  const assets = join(out, 'assets');
  mkdirSync(assets, { recursive: true });
  const sums = [];
  for (const f of RELEASE_FILES) {
    const src = join(root, f);
    if (!existsSync(src)) throw new Error(`release file ${f} is missing`);
    copyFileSync(src, join(assets, f));
    sums.push(`${sha256(src)}  ${f}`);
  }
  writeFileSync(join(assets, 'SHA256SUMS'), `${sums.join('\n')}\n`);
  writeFileSync(join(out, 'notes.md'), releaseNotes(version, body, repo));
  return {
    version,
    prerelease: version.includes('-'),
    notes: join(out, 'notes.md'),
    assets: [...RELEASE_FILES, 'SHA256SUMS'].map((f) => join(assets, f)),
  };
}

function git(args, root = ROOT) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** The newest `vX.Y.Z` tag reachable from HEAD, or null. */
export function lastReleaseTag(root = ROOT) {
  try {
    return git(['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*.[0-9]*.[0-9]*', 'HEAD'], root) || null;
  } catch {
    return null;
  }
}

/** `vibem task ls --json` output (one page or `--all`'s pages) → key → {title, type, labels}. */
export function taskIndex(raw) {
  const pages = Array.isArray(raw) ? raw : [raw];
  const map = new Map();
  for (const p of pages)
    for (const t of Array.isArray(p) ? p : (p?.items ?? [])) {
      if (t?.key) map.set(t.key, { title: t.title, type: t.type, labels: t.labels ?? [] });
    }
  return map;
}

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--write') opts.write = true;
    else if (a.startsWith('--')) opts[a.slice(2)] = argv[++i];
    else opts._.push(a);
  }
  return opts;
}

function readTasks(file) {
  const text = readFileSync(file, 'utf8').trim();
  // `--all` prints one JSON document per page.
  try {
    return taskIndex(JSON.parse(text));
  } catch {
    return taskIndex(text.split(/\n(?=\{)/).map((p) => JSON.parse(p)));
  }
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const o = parseArgs(rest);
  const pkgVersion = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
  if (cmd === 'changelog') {
    const version = o.version ?? pkgVersion;
    const since = o.since ?? lastReleaseTag();
    if (!since) throw new Error('no vX.Y.Z tag yet: give --since <ref>');
    const log = git(['log', '--no-merges', '--format=%s', `${since}..HEAD`]);
    const subjects = log ? log.split('\n') : [];
    const tasks = o.tasks ? readTasks(o.tasks) : new Map();
    const date = o.date ?? new Date().toISOString().slice(0, 10);
    const section = renderSection(version, date, changelogEntries(subjects, tasks));
    if (o.write) {
      const file = join(ROOT, 'CHANGELOG.md');
      const prev = existsSync(file) ? readFileSync(file, 'utf8') : '# Changelog\n';
      writeFileSync(file, insertSection(prev, version, section));
      console.error(`CHANGELOG.md: section ${version} from ${subjects.length} commits since ${since}`);
    } else process.stdout.write(section);
    return 0;
  }
  if (cmd === 'notes') {
    const version = o.version ?? pkgVersion;
    const body = sectionOf(readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8'), version);
    if (!body) throw new Error(`CHANGELOG.md has no section for ${version}`);
    process.stdout.write(`${body}\n`);
    return 0;
  }
  if (cmd === 'assets') {
    if (!o.tag || !o.out) throw new Error('usage: release.mjs assets --tag vX.Y.Z --out <dir> [--repo owner/name]');
    const r = releaseAssets({ tag: o.tag, out: resolve(o.out), repo: o.repo ?? DEFAULT_REPO });
    console.log(`release ${o.tag}${r.prerelease ? ' (pre-release)' : ''}: ${r.notes}`);
    for (const a of r.assets) console.log(`  ${a}`);
    return 0;
  }
  console.error('usage: release.mjs changelog|notes|assets [options] (see the header of scripts/release.mjs)');
  return 64;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    console.error(`release: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
