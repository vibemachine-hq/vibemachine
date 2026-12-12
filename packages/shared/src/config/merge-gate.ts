/**
 * Pre-merge gate (task VM-1696): whether a branch must pass the project's gate commands before it merges into
 * `merge_to`. A branch needs it when its changed paths touch a shared area (`merge.pre_gate.shared_paths`), when it
 * changes more than `max_packages` packages or carries more than `max_tasks` tasks. Without commands the gate is off.
 * This module only decides; the master defers the merge and runs the gate (follow-up tasks of VM-1696).
 */
import type { Config } from './schema.js';

export type PreGateConfig = Config['merge']['pre_gate'];

export interface PreGateInput {
  /** Paths the branch changes against its merge base (repo-relative, `/`-separated). */
  paths: readonly string[];
  /** Tasks the branch (or a batch of branches) carries; omitted = not counted. */
  tasks?: number;
}

export interface PreGateDecision {
  /** The gate must pass before the merge. */
  needed: boolean;
  /** Why, one line each (empty when not needed): `shared area packages/shared/src/config/ (3 files)`, … */
  reasons: string[];
  /** The changed paths that matched a shared area. */
  shared: string[];
  /** The packages the branch changes (see {@link changedPackages}). */
  packages: string[];
}

/** Directories whose children are packages (monorepo layouts). */
const PACKAGE_ROOTS = new Set(['packages', 'apps', 'libs', 'services']);

const normalize = (p: string): string => p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');

/** A glob as a regular expression: `**` any path (also empty), `*` within a segment, `?` one character. */
function globRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      // `**/` also matches no directory at all (`a/**/b` matches `a/b`).
      if (glob[i + 1] === '/') {
        i++;
        re += '(?:.*/)?';
      } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/**
 * Whether a changed path matches a shared-area pattern: a glob (`*`, `?`, `**`), a directory (`dir/`: everything
 * below it) or a path (that file, or everything below it when it is a directory).
 */
export function sharedPathMatch(pattern: string, path: string): boolean {
  const pat = normalize(pattern);
  const file = normalize(path);
  if (!pat || !file) return false;
  if (/[*?]/.test(pat)) return globRegExp(pat).test(file);
  if (pat.endsWith('/')) return file.startsWith(pat);
  return file === pat || file.startsWith(`${pat}/`);
}

/** The packages changed paths fall into: `packages/<name>`, `apps/<name>`, … (other paths count for none). */
export function changedPackages(paths: readonly string[]): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    const parts = normalize(p).split('/');
    if (parts.length > 2 && PACKAGE_ROOTS.has(parts[0]!)) out.add(`${parts[0]}/${parts[1]}`);
  }
  return [...out].sort();
}

/** Whether the gate must run before a branch with these changes merges, and why. */
export function preGateDecision(cfg: PreGateConfig, input: PreGateInput): PreGateDecision {
  const packages = changedPackages(input.paths);
  if (!cfg.commands.length) return { needed: false, reasons: [], shared: [], packages };
  const reasons: string[] = [];
  const shared = new Set<string>();
  for (const pattern of cfg.shared_paths) {
    const hits = input.paths.filter((p) => sharedPathMatch(pattern, p));
    if (!hits.length) continue;
    hits.forEach((h) => shared.add(normalize(h)));
    reasons.push(`shared area ${pattern} (${hits.length} file${hits.length === 1 ? '' : 's'})`);
  }
  if (cfg.max_packages !== null && packages.length > cfg.max_packages)
    reasons.push(`${packages.length} packages changed (more than ${cfg.max_packages})`);
  if (cfg.max_tasks !== null && input.tasks !== undefined && input.tasks > cfg.max_tasks)
    reasons.push(`${input.tasks} tasks (more than ${cfg.max_tasks})`);
  return { needed: reasons.length > 0, reasons, shared: [...shared].sort(), packages };
}

/** The gate commands in one short phrase (VM-1700): `pnpm test + pnpm e2e --grep @smoke`; `gate commands` when none. */
export function preGateCommandsSummary(commands: readonly string[]): string {
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const parts = commands.map((c) => clip(c.trim().replace(/\s+/g, ' '), 60)).filter(Boolean);
  return parts.length ? clip(parts.join(' + '), 160) : 'gate commands';
}

/** What a pre-merge gate line needs (a task's `pre_gate`, VM-1700). */
export interface PreGateLineInput {
  state: 'pending' | 'passed' | 'failed' | 'approved' | 'declined';
  hold?: string;
  commands: readonly string[];
  tests?: { passed: number; failed: number } | null;
}

/**
 * The one-line gate state for run logs, `vibem task show` and the task drawer (VM-1700):
 * `pre-merge gate: pnpm test + pnpm e2e — passed (412 tests)`, `… — failed (412 tests, 2 failed)`,
 * `… — pending (hold VM-12)`, `… — merged by the owner without the gate`, `… — declined by the owner`.
 */
export function preGateLine(g: PreGateLineInput): string {
  const head = `pre-merge gate: ${preGateCommandsSummary(g.commands)} — `;
  const n = g.tests ? g.tests.passed + g.tests.failed : null;
  const counts =
    n === null || !g.tests
      ? ''
      : ` (${n} test${n === 1 ? '' : 's'}${g.tests.failed ? `, ${g.tests.failed} failed` : ''})`;
  switch (g.state) {
    case 'pending':
      return `${head}pending${g.hold ? ` (hold ${g.hold})` : ''}`;
    case 'passed':
    case 'failed':
      return `${head}${g.state}${counts}`;
    case 'approved':
      return `${head}merged by the owner without the gate`;
    case 'declined':
      return `${head}declined by the owner`;
  }
}
