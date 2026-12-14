#!/usr/bin/env node
// Release helpers (tasks VM-1335, VM-1477, docs/RELEASING.md):
//   node scripts/release.mjs changes [--from <ref>] [--to <ref>] [--tasks <tasks.json>] [--repo owner/name]
//       What changed between two refs (VM-1477): the commits of from..to (no merges) and the task keys they name,
//       grouped into Security, Features, Fixes and Other; tests, CI and release chores are folded into one count line.
//       --to defaults to HEAD; --from to the previous tag of --to (`previousTag`: a release vX.Y.Z → the newest older
//       vX.Y.Z; a pre-release (X.Y.Z-nightly.YYYYMMDD, vX.Y.Z-rc.N) → the newest older tag of any of the three
//       kinds), or of HEAD the newest release tag. The notes of GitHub (pre-)releases and of CHANGELOG.md sections.
//   node scripts/release.mjs changelog [--version X.Y.Z] [--since <ref>] [--to <ref>] [--tasks <tasks.json>]
//                                      [--date YYYY-MM-DD] [--section <file>] [--root <dir>] [--write]
//       A CHANGELOG.md section of the same notes (since the previous release tag of --to, or --since), the hand-written
//       `## Unreleased` notes at its top. --tasks takes `vibem task ls --status done --all --json` output: the entry
//       uses the task's title, a `bug` is a fix, a task labelled `security` goes to Security. Prints the section; with
//       --write it goes into <root>/CHANGELOG.md (replacing a section of the same version) and the Unreleased notes it
//       carries leave the Unreleased section. --section <file> takes a section `assets` generated (the Release
//       workflow puts the published one into develop's CHANGELOG.md this way).
//   node scripts/release.mjs notes [--version X.Y.Z]
//       The body of the version's CHANGELOG.md section. Exit 1 when it is missing or empty.
//   node scripts/release.mjs assets --tag <tag> --out <dir> [--repo owner/name] [--tasks <tasks.json>]
//       The files of a GitHub Release: <dir>/notes.md and <dir>/assets/{install.sh, docker-compose.yml,
//       docker-compose.release.yml, CONFIG.md (generated: run `pnpm docs:config` first, VM-1742), SHA256SUMS}. A tag vX.Y.Z[-rc.N] must be `v` + package.json's version (exit 1
//       otherwise, so a mistyped tag never publishes); its notes are the version's CHANGELOG.md section when there is
//       one (hand-written), else generated since the previous release, written also to <dir>/changelog-section.md
//       for CHANGELOG.md. A nightly tag X.Y.Z-nightly.YYYYMMDD gets the changes since the previous pre-release.
//   node scripts/release.mjs prune-nightlies [--keep 14] < tags
//       Of the tags on stdin, the nightlies to prune (VM-1476): all but the newest --keep by version, oldest first.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const RELEASE_FILES = ['install.sh', 'docker-compose.yml', 'docker-compose.release.yml'];
/**
 * Generated docs a release carries under their base name (VM-1742): never committed, so the workflow writes them
 * first (`pnpm docs:config`). README links to the latest release's copy.
 */
export const RELEASE_DOCS = ['docs/CONFIG.md'];
export const DEFAULT_REPO = 'vibemachine-hq/vibemachine';
/** Where images.yml pushes (its NAMESPACE); forks build but never push. */
export const IMAGE_NAMESPACE = 'ghcr.io/vibemachine-hq';
export const GROUPS = /** @type {const} */ (['Security', 'Features', 'Fixes', 'Other']);
const SUBJECT = /^(?<type>[a-z]+)(?:\((?<scope>[^)]*)\))?(?<bang>!)?: (?<text>.+)$/;
const KEY = /\b[A-Z][A-Z0-9]*-\d+\b/g;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
/** A nightly tag, `….YYYYMMDD.N` for a later one of the same day (VM-1949). */
const NIGHTLY = /^\d+\.\d+\.\d+-nightly\.\d{8}(?:\.[1-9]\d*)?$/;
/** Commit types and scopes that only touch tests, CI or the release itself: folded into one count line. */
const INTERNAL_TYPES = new Set(['test', 'ci', 'style']);
const INTERNAL_SCOPES = new Set(['ci', 'e2e', 'test', 'tests', 'gate', 'lint', 'release', 'changelog']);

const stripKeys = (text) =>
  text
    .replace(/(?:\s*\((?:[A-Z][A-Z0-9]*-\d+(?:,\s*)?)+\))+\s*$/, '')
    .replace(/\s*\((?:task|tasks)\s+[^)]*\)\s*$/i, '')
    .trim();

/** `feat(master): tasks API (VM-19)` → {type, scopes, text (without the trailing key list), keys}; null if not conventional. */
export function parseSubject(subject) {
  const m = SUBJECT.exec(subject.trim());
  if (!m?.groups) return null;
  const { type, scope = '', text } = m.groups;
  const keys = [...new Set(subject.match(KEY) ?? [])];
  return {
    type,
    scopes: scope
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    text: stripKeys(text),
    keys,
  };
}

/**
 * The group of one commit by its conventional type/scope; null for internal work (tests, CI, release chores), which
 * the notes only count. Anything else that is neither a feature nor a fix (docs, refactors, chores) is Other.
 */
export function commitGroup({ type, scopes }) {
  if (type === 'security' || scopes.includes('security')) return 'Security';
  if (INTERNAL_TYPES.has(type)) return null;
  if (scopes.length > 0 && scopes.every((s) => INTERNAL_SCOPES.has(s))) return null;
  if (type === 'feat') return 'Features';
  if (type === 'fix' || type === 'perf') return 'Fixes';
  return 'Other';
}

/** A commit subject as the notes read it; null for merge commits. Non-conventional subjects are Other. */
function readSubject(subject) {
  const s = subject.trim();
  if (!s || /^merge\b/i.test(s)) return null;
  const c = parseSubject(s);
  if (c) return c;
  return { type: '', scopes: [], text: stripKeys(s), keys: [...new Set(s.match(KEY) ?? [])] };
}

/**
 * @typedef {{Security: string[], Features: string[], Fixes: string[], Other: string[], internal: number}} Entries
 */

/**
 * Notes entries of a list of commit subjects (newest first, as `git log` prints them): one entry per task key (the
 * task's title when `tasks` knows it, else its first commit of the highest group), keyless commits one each.
 * @param {string[]} subjects
 * @param {Map<string, {title: string, type?: string, labels?: string[]}>} [tasks]
 * @returns {Entries}
 */
export function changelogEntries(subjects, tasks = new Map()) {
  /** @type {Map<string, {group: string|null, text: string, rank: number}>} */
  const byKey = new Map();
  const loose = { Security: [], Features: [], Fixes: [], Other: [] };
  let looseInternal = 0;
  const rank = { Security: 4, Features: 3, Fixes: 2, Other: 1 };
  // Oldest first: the first feat commit of a task names it best ("tasks API"), later ones are follow-ups.
  for (const subject of [...subjects].reverse()) {
    const c = readSubject(subject);
    if (!c) continue;
    const group = commitGroup(c);
    if (c.keys.length === 0) {
      if (!group) looseInternal++;
      else if (!loose[group].includes(c.text)) loose[group].push(c.text);
      continue;
    }
    for (const key of c.keys) {
      const prev = byKey.get(key);
      const r = group ? rank[group] : 0;
      if (!prev || r > prev.rank) byKey.set(key, { group, text: c.text, rank: r });
    }
  }
  /** @type {Entries} */
  const out = { Security: [], Features: [], Fixes: [], Other: [], internal: looseInternal };
  for (const [key, e] of byKey) {
    const task = tasks.get(key);
    let group = e.group;
    // A task whose commits are all internal stays internal, whatever its type.
    if (task && group) {
      if ((task.labels ?? []).includes('security')) group = 'Security';
      else if (task.type === 'bug') group = 'Fixes';
      else if (task.type === 'feature') group = group === 'Security' ? group : 'Features';
    }
    if (!group) {
      out.internal++;
      continue;
    }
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

/**
 * The grouped notes (Markdown, `###` groups); `since` adds the line naming the previous tag (and the compare view
 * with `repo` and `to`), `intro` (hand-written notes) goes first.
 * @param {Entries} entries
 * @param {{since?: string|null, to?: string, repo?: string, intro?: string|null}} [opts]
 */
export function renderNotes(entries, { since = null, to, repo, intro = null } = {}) {
  const lines = [];
  if (intro?.trim()) lines.push(intro.trim(), '');
  if (since) {
    const cmp = repo && to ? ` ([compare](https://github.com/${repo}/compare/${since}...${to}))` : '';
    lines.push(`Changes since ${since}${cmp}.`, '');
  }
  let listed = 0;
  for (const g of GROUPS) {
    if (entries[g].length === 0) continue;
    listed += entries[g].length;
    lines.push(`### ${g}`, '', ...entries[g].map((e) => `- ${e}`), '');
  }
  if (listed === 0 && !intro?.trim()) lines.push('No user-visible changes.', '');
  const n = entries.internal ?? 0;
  if (n > 0) lines.push(`Also ${n} internal change${n === 1 ? '' : 's'} (tests, CI, release tooling).`, '');
  return lines.join('\n');
}

/** A `## X.Y.Z — date` section of grouped entries; groups without entries are left out. */
export function renderSection(version, date, entries, opts = {}) {
  return `## ${version} — ${date}\n\n${renderNotes(entries, opts)}`;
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
  // A new version goes below `## Unreleased` (what is still unreleased stays on top).
  const unreleased = lines.findIndex((l) => SECTION.exec(l)?.[1] === UNRELEASED);
  let at = lines.findIndex((l, i) => i > unreleased && l.startsWith('## '));
  if (unreleased >= 0 && at < 0) at = lines.length;
  if (at < 0) return `${changelog.trimEnd()}\n\n${block.join('\n')}`;
  lines.splice(at, 0, ...block);
  return lines.join('\n');
}

export const UNRELEASED = 'Unreleased';

/** Items of a notes body: each `### ` heading, each bullet with its continuation lines, each paragraph. */
function items(body) {
  const out = [];
  for (const line of body.split('\n')) {
    const cont = out.length > 0 && /^\s+\S/.test(line) && !out[out.length - 1].startsWith('### ');
    if (cont) out[out.length - 1] += `\n${line}`;
    else if (line.trim()) out.push(line);
  }
  return out;
}

/**
 * CHANGELOG.md without the Unreleased notes that `released` (a released section's text) carries: their bullets and
 * paragraphs leave the `## Unreleased` section, headings left without items go too, an empty section is removed.
 * Notes added to Unreleased after the release stay.
 */
export function dropReleased(changelog, released) {
  const body = sectionOf(changelog, UNRELEASED);
  if (body === null) return changelog;
  const gone = new Set(items(released).map((i) => i.trim()));
  const kept = items(body).filter((i) => i.startsWith('### ') || !gone.has(i.trim()));
  const blocks = [];
  for (let i = 0; i < kept.length; i++) {
    const isHeading = kept[i].startsWith('### ');
    if (isHeading && (i + 1 >= kept.length || kept[i + 1].startsWith('### '))) continue;
    if (isHeading && blocks.length) blocks.push('');
    blocks.push(kept[i]);
    if (isHeading) blocks.push('');
  }
  const lines = changelog.split('\n');
  const start = lines.findIndex((l) => SECTION.exec(l)?.[1] === UNRELEASED);
  let end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  if (end < 0) end = lines.length;
  const repl = blocks.length ? [lines[start], '', ...blocks, ''] : [];
  lines.splice(start, end - start, ...repl);
  return lines.join('\n');
}

/** The image and install tag of a GitHub Release tag (a nightly's has no `v`). */
const imageTag = (version, tag) => tag ?? (NIGHTLY.test(version) ? version : `v${version}`);

/** The GitHub Release notes: the changes and how to install or update this version. */
export function releaseNotes(version, body, repo = DEFAULT_REPO, tag = undefined) {
  const t = imageTag(version, tag);
  return [
    body.trim(),
    '',
    '## Install or update',
    '',
    '```sh',
    `curl -fsSL https://raw.githubusercontent.com/${repo}/${t}/install.sh | sh -s -- --version ${t}`,
    '```',
    '',
    `Images: \`${IMAGE_NAMESPACE}/vibemachine:${t}\` and \`${IMAGE_NAMESPACE}/vibemachine-run:${t}\` (amd64, arm64).`,
    `An existing install.sh install updates with \`install.sh --update --version ${t}\` (docs/OPERATIONS.md).`,
    'Check the downloaded files against `SHA256SUMS`.',
    '',
  ].join('\n');
}

/** The version of a release tag: `v0.5.0` → `0.5.0`, `v0.6.0-rc.1` → `0.6.0-rc.1`, `0.5.1-nightly.20261210` as is. */
export function tagVersion(tag) {
  const m = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(tag ?? '');
  if (m) return m[1];
  return NIGHTLY.test(tag ?? '') ? tag : null;
}

/** Semver order of two X.Y.Z[-pre] versions (build metadata ignored): <0, 0, >0. */
export function compareVersions(a, b) {
  const parse = (v) => {
    const [core, pre = ''] = v.split('+')[0].split(/-(.*)/s);
    return { core: core.split('.').map(Number), pre: pre ? pre.split('.') : [] };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] - y.core[i];
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/**
 * The tag the notes of `tag` start from: for a release vX.Y.Z the newest older release (all pre-releases in between
 * together); for a pre-release (nightly or rc) the newest older tag of any kind (the previous nightly, or the release
 * it follows). null when there is none.
 * @param {string} tag
 * @param {string[]} tags every tag of the repo
 */
export function previousTag(tag, tags) {
  const v = tagVersion(tag);
  if (!v) throw new Error(`${tag} is not a release tag (vX.Y.Z, vX.Y.Z-rc.N or X.Y.Z-nightly.YYYYMMDD)`);
  const stable = !v.includes('-');
  let best = null;
  let bestV = null;
  for (const t of tags) {
    const tv = tagVersion(t);
    if (!tv || compareVersions(tv, v) >= 0) continue;
    if (stable && tv.includes('-')) continue;
    if (!bestV || compareVersions(tv, bestV) > 0) [best, bestV] = [t, tv];
  }
  return best;
}

/** How many nightly pre-releases stay (VM-1476): older ones are deleted with their tags. */
export const NIGHTLY_KEEP = 14;

/**
 * The nightly tags to prune (VM-1476): every `X.Y.Z-nightly.YYYYMMDD[.N]` but the newest `keep` by version, oldest
 * first (a day's `.N` pre-releases count one each, VM-1949). Other tags are never touched.
 * @param {string[]} tags release tags and git tags (duplicates allowed)
 */
export function nightliesToPrune(tags, keep = NIGHTLY_KEEP) {
  const nightlies = [...new Set(tags.map((t) => t.trim()).filter((t) => NIGHTLY.test(t)))];
  nightlies.sort((a, b) => compareVersions(b, a));
  return nightlies.slice(Math.max(0, keep)).reverse();
}

/** The subjects of from..to (no merges), newest first. */
export function subjectsBetween(from, to, root = ROOT) {
  const log = git(['log', '--no-merges', '--format=%s', `${from}..${to}`], root);
  return log ? log.split('\n') : [];
}

/** The ref the notes of `to` start from: its previous tag when `to` is a release tag, else HEAD's last release. */
export function defaultFrom(to, root = ROOT) {
  if (tagVersion(to)) return previousTag(to, git(['tag', '-l'], root).split('\n').filter(Boolean));
  return lastReleaseTag(root, to);
}

/**
 * What changed between two refs, as release notes (no heading).
 * @param {{from?: string|null, to?: string, root?: string, repo?: string, tasks?: Map<string, any>, intro?: string|null}} opts
 */
export function changesBetween({ from, to = 'HEAD', root = ROOT, repo, tasks = new Map(), intro = null }) {
  const since = from === undefined ? defaultFrom(to, root) : from;
  if (!since) return { since: null, notes: renderNotes(emptyEntries(), { intro: intro ?? 'First release.' }) };
  const entries = changelogEntries(subjectsBetween(since, to, root), tasks);
  return { since, notes: renderNotes(entries, { since, to, repo, intro }), entries };
}

const emptyEntries = () => ({ Security: [], Features: [], Fixes: [], Other: [], internal: 0 });

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/**
 * Writes <out>/notes.md and <out>/assets/* for the tag; returns their paths. Notes: a release's hand-written CHANGELOG.md
 * section, else generated since its previous tag (`changesBetween`) with the Unreleased notes on top — then also
 * <out>/changelog-section.md, the section CHANGELOG.md gets; a nightly's are always generated.
 * @param {{tag: string, out: string, root?: string, repo?: string, tasks?: Map<string, any>, date?: string,
 *   from?: string|null}} opts
 */
export function releaseAssets({ tag, out, root = ROOT, repo = DEFAULT_REPO, tasks = new Map(), date, from }) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  const nightly = NIGHTLY.test(tag);
  const version = nightly ? tag : pkg;
  if (!nightly && tag !== `v${version}`)
    throw new Error(`tag ${tag} does not match package.json version ${version} (expected v${version})`);
  if (!VERSION.test(version)) throw new Error(`version ${version} is not X.Y.Z`);
  const changelogFile = join(root, 'CHANGELOG.md');
  const changelog = existsSync(changelogFile) ? readFileSync(changelogFile, 'utf8') : '';
  let body = nightly ? null : sectionOf(changelog, version);
  let section = null;
  if (!body) {
    const intro = nightly ? null : sectionOf(changelog, UNRELEASED);
    const r = changesBetween({ from, to: tag, root, repo, tasks, intro });
    body = r.notes.trim();
    if (!nightly) section = `## ${version} — ${date ?? new Date().toISOString().slice(0, 10)}\n\n${body}\n`;
  }
  mkdirSync(out, { recursive: true });
  const assets = join(out, 'assets');
  mkdirSync(assets, { recursive: true });
  const sums = [];
  for (const f of RELEASE_FILES) {
    const src = join(root, f);
    if (!existsSync(src)) throw new Error(`release file ${f} is missing`);
    copyFileSync(src, join(assets, f));
    sums.push(`${sha256(src)}  ${f}`);
  }
  for (const f of RELEASE_DOCS) {
    const src = join(root, f);
    if (!existsSync(src)) throw new Error(`release doc ${f} is missing: generate it first (pnpm docs:config)`);
    copyFileSync(src, join(assets, basename(f)));
    sums.push(`${sha256(src)}  ${basename(f)}`);
  }
  writeFileSync(join(assets, 'SHA256SUMS'), `${sums.join('\n')}\n`);
  writeFileSync(join(out, 'notes.md'), releaseNotes(version, body, repo, nightly ? tag : `v${version}`));
  if (section) writeFileSync(join(out, 'changelog-section.md'), section);
  return {
    version,
    prerelease: version.includes('-'),
    notes: join(out, 'notes.md'),
    changelog: section ? join(out, 'changelog-section.md') : null,
    assets: [...RELEASE_FILES, ...RELEASE_DOCS.map((f) => basename(f)), 'SHA256SUMS'].map((f) => join(assets, f)),
  };
}

/**
 * CHANGELOG.md with a release's section (replacing one of the same version); the Unreleased notes it carries leave
 * `## Unreleased`.
 */
export function writeChangelog(changelog, version, section) {
  return insertSection(dropReleased(changelog, section.replace(/^## .*\n/, '')), version, section);
}

function git(args, root = ROOT) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** The newest `vX.Y.Z` tag reachable from `ref` (excluding a tag on `ref` itself when `ref` is that tag), or null. */
export function lastReleaseTag(root = ROOT, ref = 'HEAD') {
  try {
    return (
      git(['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*.[0-9]*.[0-9]*', '--exclude', '*-*', ref], root) ||
      null
    );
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
  const root = o.root ? resolve(o.root) : ROOT;
  const pkgVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  const tasks = o.tasks ? readTasks(o.tasks) : new Map();
  if (cmd === 'changes') {
    const r = changesBetween({ from: o.from, to: o.to ?? 'HEAD', root, repo: o.repo ?? DEFAULT_REPO, tasks });
    process.stdout.write(r.notes);
    return 0;
  }
  if (cmd === 'changelog') {
    const version = o.version ?? pkgVersion;
    const file = join(root, 'CHANGELOG.md');
    const prev = existsSync(file) ? readFileSync(file, 'utf8') : '# Changelog\n';
    let section;
    if (o.section) section = readFileSync(o.section, 'utf8');
    else {
      const to = o.to ?? 'HEAD';
      const since = o.since ?? defaultFrom(to, root);
      if (!since) throw new Error('no vX.Y.Z tag yet: give --since <ref>');
      const date = o.date ?? new Date().toISOString().slice(0, 10);
      const entries = changelogEntries(subjectsBetween(since, to, root), tasks);
      section = renderSection(version, date, entries, { since, intro: sectionOf(prev, UNRELEASED) });
    }
    if (!SECTION.test(section.split('\n')[0] ?? '')) throw new Error('a section starts with "## <version>"');
    if (o.write) {
      writeFileSync(file, writeChangelog(prev, version, section));
      console.error(`CHANGELOG.md: section ${version}`);
    } else process.stdout.write(section);
    return 0;
  }
  if (cmd === 'notes') {
    const version = o.version ?? pkgVersion;
    const body = sectionOf(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), version);
    if (!body) throw new Error(`CHANGELOG.md has no section for ${version}`);
    process.stdout.write(`${body}\n`);
    return 0;
  }
  if (cmd === 'assets') {
    if (!o.tag || !o.out) throw new Error('usage: release.mjs assets --tag <tag> --out <dir> [--repo owner/name]');
    const r = releaseAssets({
      tag: o.tag,
      out: resolve(o.out),
      root,
      repo: o.repo ?? DEFAULT_REPO,
      tasks,
      from: o.from,
    });
    console.log(`release ${o.tag}${r.prerelease ? ' (pre-release)' : ''}: ${r.notes}`);
    if (r.changelog) console.log(`  CHANGELOG.md section (generated): ${r.changelog}`);
    for (const a of r.assets) console.log(`  ${a}`);
    return 0;
  }
  if (cmd === 'prune-nightlies') {
    // Tags on stdin, one per line; prints the ones to prune.
    const keep = o.keep === undefined ? NIGHTLY_KEEP : Number(o.keep);
    if (!Number.isInteger(keep) || keep < 1) throw new Error('--keep takes a whole number ≥ 1');
    const list = nightliesToPrune(readFileSync(0, 'utf8').split('\n'), keep);
    if (list.length) process.stdout.write(`${list.join('\n')}\n`);
    return 0;
  }
  console.error(
    'usage: release.mjs changes|changelog|notes|assets|prune-nightlies [options] (see the header of scripts/release.mjs)',
  );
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
