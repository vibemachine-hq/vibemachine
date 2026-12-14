/**
 * Task footprints for automatic parallelism (VM-1643, proposal VM-1592 §4.2): the path globs a task is expected to
 * change, so the scheduler keeps tasks that may touch the same files out of parallel dev runs. A footprint comes from
 * the first source that gives one: the owned paths of the task's lane, the task's own `paths`, repo paths named in its
 * title, description or acceptance — cut to two directory levels below a package root
 * (`packages/web/src/pages/board/BoardPage.tsx` → `packages/web/src/pages/**`) —, then the files related merged
 * tasks changed (learned, VM-1610; files only since VM-1899). Hot files (lockfiles, generated docs, files most merged tasks change) are never
 * part of one: per-task merges resolve those. Overlap is the lanes' conservative glob test (VM-300). A task with no
 * footprint overlaps nothing. Pure: the caller reads the merge records.
 */
import { laneGlobRegExp, overlappingGlobs } from './lanes.js';

export type FootprintSource = 'lane' | 'paths' | 'text' | 'learned';

export interface Footprint {
  /** Where the globs come from; null = no footprint (the task may run beside anything). */
  source: FootprintSource | null;
  globs: string[];
}

export interface FootprintTask {
  title: string;
  description: string;
  acceptance: readonly string[];
  paths?: readonly string[] | undefined;
}

/** Files many tasks touch whose conflicts per-task merges resolve (proposal §4.2 "Hot files"), by repo path. */
export const HOT_FILES: readonly string[] = ['docs/CONFIG.md'];

/** A file is hot when more than this share of the last {@link HOT_WINDOW} merged tasks changed it (VM-1610). */
export const HOT_SHARE = 0.3;
/** How many of the newest merged tasks the hot-file share is taken over. */
export const HOT_WINDOW = 100;
/** Fewer merged tasks than this learn no hot files (two of three tasks changing a file says little). */
export const HOT_MIN_TASKS = 10;
/** How many of the newest related merged tasks a learned footprint is taken from. */
export const LEARNED_TASKS = 10;

/** Lockfiles, wherever they sit. */
const LOCKFILES = new Set([
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lockb',
  'npm-shrinkwrap.json',
  'Cargo.lock',
  'go.sum',
  'poetry.lock',
  'uv.lock',
  'Pipfile.lock',
  'Gemfile.lock',
  'composer.lock',
]);

/** Directories whose children are package roots (`packages/web`, `apps/site`). */
const PACKAGE_PARENTS = new Set(['packages', 'apps', 'libs', 'services', 'crates', 'modules', 'plugins']);

/** First segments a repo path in prose may start with when it names no file and no glob (`packages/web/src`). */
const REPO_DIRS = new Set([
  ...PACKAGE_PARENTS,
  'src',
  'lib',
  'docs',
  'scripts',
  'e2e',
  'test',
  'tests',
  'images',
  'fixtures',
  'internal',
  'deploy',
  '.github',
]);

/** Directory levels kept below a package root (or the repo root) when a text path is cut. */
const LEVELS = 2;

const GLOB = /[*?[\]{}]/;
const FILE = /\.[A-Za-z][A-Za-z0-9]{0,5}$/;

/** Whether a repo path is a hot file (a lockfile anywhere, or one of {@link HOT_FILES}). */
export function isHotPath(path: string, hot: readonly string[] = HOT_FILES): boolean {
  const p = normPath(path);
  return LOCKFILES.has(p.split('/').pop()!) || hot.includes(p);
}

/** `./a/b/` → `a/b`; backslashes and empty segments dropped. */
function normPath(path: string): string {
  return path
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/, '');
}

/** Task `paths` as stored (VM-1643): trimmed, `./` and trailing slashes dropped, empty and duplicate ones removed. */
export function normTaskPaths(paths: readonly string[]): string[] {
  return [...new Set(paths.map(normPath).filter(Boolean))];
}

/**
 * One path named in text as a footprint glob: within two directory levels below its package root (or the repo root)
 * a file or a glob stays as it is and a directory becomes `dir/**`; deeper paths are cut to `<two levels>/**` (a glob
 * by the directories before its first wildcard segment).
 */
export function cutPath(path: string): string {
  const segs = normPath(path).split('/');
  const wild = segs.findIndex((s) => GLOB.test(s));
  const isFile = wild < 0 && FILE.test(segs[segs.length - 1]!);
  // Directory segments before the file name or the first wildcard.
  const dirs = wild >= 0 ? segs.slice(0, wild) : isFile ? segs.slice(0, -1) : segs;
  const root = PACKAGE_PARENTS.has(segs[0]!) && dirs.length >= 2 ? 2 : 0;
  const keep = root + LEVELS;
  if (dirs.length > keep) return `${dirs.slice(0, keep).join('/')}/**`;
  return wild >= 0 || isFile ? segs.join('/') : `${segs.join('/')}/**`;
}

/** Path-like tokens: segments of word characters, dots, dashes, `@` and glob characters, joined by `/`. */
const PATH_TOKEN = /(?<![\w./:@-])\.{0,2}\/?[\w.@*?{}[\]-]+(?:\/[\w.@*?{}[\]-]*)+/g;

/**
 * Repo paths named in prose (VM-1643): `packages/web/src/pages/board/BoardPage.tsx:1484`, `docs/SPEC.md`,
 * `e2e/screens-*.spec.ts`, `packages/master/src/runs/placement*`. A token counts when its last segment is a file
 * name, it holds a wildcard or ends with `/`, or it starts with a usual repo directory. URLs, host names, absolute and
 * parent paths, dates and `a/b` word pairs do not count. Returned as written (normalized, line suffix dropped).
 */
export function textPaths(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(PATH_TOKEN)) {
    const at = m.index ?? 0;
    // Part of a URL (`https://host/x`, `host.example.com/x`): the token follows `//` or a host name.
    if (/[a-z][\w+.-]*:\/\/\S*$/i.test(text.slice(Math.max(0, at - 200), at))) continue;
    const raw = m[0].replace(/[.,;:)]+$/, '').replace(/:\d+(?::\d+)?$/, '');
    if (raw.startsWith('/') || raw.startsWith('../') || raw.split('/').includes('..')) continue;
    const path = normPath(raw);
    const segs = path.split('/');
    if (segs.length < 2 || segs.some((s) => s === '')) continue;
    const first = segs[0]!;
    // A host name (`gitea.example.com/org`) or a number path (`2026/12/01`, `1/3`).
    if ((first.includes('.') && !first.startsWith('.')) || segs.every((s) => /^\d+$/.test(s))) continue;
    const last = segs[segs.length - 1]!;
    const named = FILE.test(last) || GLOB.test(path) || m[0].endsWith('/') || REPO_DIRS.has(first);
    if (named) out.push(path);
  }
  return [...new Set(out)];
}

/** The text of a task its footprint is read from. */
function taskText(task: FootprintTask): string {
  return [task.title, task.description, ...task.acceptance].join('\n');
}

/**
 * A task's footprint: its lane's owned paths (when it is in an open lane), else its `paths`, else the repo paths
 * named in its text, cut ({@link cutPath}), else its learned globs ({@link learnedGlobs}; a function is called only
 * when the other sources give nothing). Hot files are left out of every source. Empty = no footprint.
 */
export function taskFootprint(
  task: FootprintTask,
  opts: {
    laneGlobs?: readonly string[] | null;
    hot?: readonly string[];
    learned?: readonly string[] | (() => readonly string[]);
  } = {},
): Footprint {
  const cold = (paths: readonly string[]) => paths.filter((p) => !isHotPath(p, opts.hot));
  const lane = cold(opts.laneGlobs ?? []);
  if (lane.length) return { source: 'lane', globs: lane };
  const own = cold(normTaskPaths(task.paths ?? []));
  if (own.length) return { source: 'paths', globs: own };
  const named = [...new Set(cold(textPaths(taskText(task))).map(cutPath))];
  if (named.length) return { source: 'text', globs: named };
  const learned = cold(typeof opts.learned === 'function' ? opts.learned() : (opts.learned ?? []));
  if (learned.length) return { source: 'learned', globs: [...learned] };
  return { source: null, globs: [] };
}

/** A task merged per task (VM-1603) as learned footprints and hot files read it (VM-1610). */
export interface MergedTask {
  id: string;
  parent_id: string | null;
  milestone_id: string | null;
  labels: readonly string[];
  /** Its latest per-task merge. */
  at: string;
  /** The repo paths its merges changed, all repos together (normalized, unique). */
  paths: readonly string[];
}

/** The {@link MergedTask} of a task with per-task merge records; null without one. */
export function mergedTaskOf(t: {
  id: string;
  parent_id: string | null;
  milestone_id: string | null;
  labels: readonly string[];
  merged?: Readonly<Record<string, { at: string; paths: readonly string[] }>> | null | undefined;
}): MergedTask | null {
  const records = Object.values(t.merged ?? {});
  if (!records.length) return null;
  const at = records.reduce((a, r) => (r.at > a ? r.at : a), records[0]!.at);
  const paths = [...new Set(records.flatMap((r) => r.paths.map(normPath)).filter(Boolean))];
  return { id: t.id, parent_id: t.parent_id, milestone_id: t.milestone_id, labels: t.labels, at, paths };
}

/** Newest first (by the latest merge), ties by id. */
const newestFirst = (a: MergedTask, b: MergedTask) => (a.at === b.at ? (a.id < b.id ? -1 : 1) : a.at > b.at ? -1 : 1);

/**
 * The hot files of a project (proposal §4.2): {@link HOT_FILES} plus every file more than {@link HOT_SHARE} of the last
 * {@link HOT_WINDOW} merged tasks (merged before `before`, when given) changed — once {@link HOT_MIN_TASKS} tasks
 * merged. Lockfiles are hot anyway ({@link isHotPath}) and not listed. Sorted.
 */
export function hotFiles(merged: readonly MergedTask[], opts: { before?: string } = {}): string[] {
  const recent = merged
    .filter((m) => opts.before === undefined || m.at < opts.before)
    .sort(newestFirst)
    .slice(0, HOT_WINDOW);
  const hot = new Set(HOT_FILES);
  if (recent.length >= HOT_MIN_TASKS) {
    const counts = new Map<string, number>();
    for (const m of recent) for (const p of new Set(m.paths)) counts.set(p, (counts.get(p) ?? 0) + 1);
    for (const [p, n] of counts) if (n > HOT_SHARE * recent.length && !isHotPath(p, [])) hot.add(p);
  }
  return [...hot].sort();
}

/** Most files a learned footprint holds (the newest related tasks' files first). */
export const LEARNED_FILES_MAX = 60;

/**
 * A task's learned footprint (proposal §4.2 source 4; VM-1899): the files the newest {@link LEARNED_TASKS} related
 * merged tasks changed — never their directories: a learned `packages/web/src/pages/**` held a CI task back behind
 * unrelated web work. Related = the closest relation that has merged tasks: same parent (or the parent or a subtask
 * itself), else a shared label. A milestone is no relation (its tasks span the whole repo). Hot files are left out;
 * at most {@link LEARNED_FILES_MAX} files. Only tasks merged before `before` count, when given.
 */
export function learnedGlobs(
  task: { id: string; parent_id: string | null; milestone_id: string | null; labels: readonly string[] },
  merged: readonly MergedTask[],
  opts: { hot?: readonly string[]; before?: string } = {},
): string[] {
  const pool = merged.filter(
    (m) => m.id !== task.id && (opts.before === undefined || m.at < opts.before) && m.paths.length > 0,
  );
  const labels = new Set(task.labels);
  const relations: ((m: MergedTask) => boolean)[] = [
    (m) =>
      (task.parent_id !== null && (m.parent_id === task.parent_id || m.id === task.parent_id)) ||
      m.parent_id === task.id,
    (m) => m.labels.some((l) => labels.has(l)),
  ];
  for (const related of relations) {
    const tasks = pool.filter(related).sort(newestFirst).slice(0, LEARNED_TASKS);
    const files = new Set<string>();
    for (const m of tasks) {
      for (const p of m.paths) if (!isHotPath(p, opts.hot) && files.size < LEARNED_FILES_MAX) files.add(p);
    }
    if (files.size) return [...files].sort();
  }
  return [];
}

/**
 * Whether a literal file path (a learned footprint's, VM-1973) meets a glob: the same path, the glob owns it, or the
 * other side is literal too and one is the other's directory. `[`, `{`, `*` and `?` in a literal path are characters:
 * a route file `pages/[slug].tsx` is not a character class that `pages/s.tsx` would match.
 */
function literalMeets(path: string, other: string, otherLiteral: boolean): boolean {
  const p = path.replace(/^\.\//, '').replace(/\/+$/, '');
  const o = other.replace(/^\.\//, '').replace(/\/+$/, '');
  if (p === o || p.startsWith(`${o}/`)) return true;
  if (otherLiteral) return o.startsWith(`${p}/`);
  return laneGlobRegExp(o).test(p);
}

/**
 * Pairs of overlapping globs of two footprints (empty = disjoint; a footprint without globs overlaps nothing). A learned
 * footprint holds file paths, compared literally (VM-1973); the other sources' globs keep the lanes' glob test.
 */
export function footprintOverlap(a: Footprint, b: Footprint): [string, string][] {
  const la = a.source === 'learned';
  const lb = b.source === 'learned';
  if (!la && !lb) return overlappingGlobs(a.globs, b.globs);
  const out: [string, string][] = [];
  for (const x of a.globs) {
    for (const y of b.globs) {
      if (la ? literalMeets(x, y, lb) : literalMeets(y, x, false)) out.push([x, y]);
    }
  }
  return out;
}
