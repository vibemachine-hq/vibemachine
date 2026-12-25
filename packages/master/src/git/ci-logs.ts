/**
 * CI job logs for agents (task VM-1382): the tail of a GitHub Actions job log without timestamps and terminal colours,
 * and its highlights — Playwright's summary (failed / flaky tests), the e2e-select and gate summaries, vitest's failed
 * files and the `##[error]` lines — so a run or the controller reads why a CI run failed without the owner pasting it.
 */
import { plainText, type CiJobLog } from '@vibem/shared';
import type { CheckAnnotation, CiJobInfo, CiRunInfo, GitProvider } from './provider.js';

/** Default and largest tail (lines) a `ci.logs` call and a CI-failure attachment carry. */
export const CI_TAIL_DEFAULT = 200;
export const CI_TAIL_MAX = 2000;
/** Highlights at most. */
const HIGHLIGHTS_MAX = 120;

/** GitHub's per-line timestamp (`2026-12-10T05:41:39.1234567Z `). */
const STAMP = /^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;

/** The log's lines without timestamps, terminal codes, carriage returns and `##[endgroup]` markers. */
export function logLines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.replace(/\r$/, '').replace(STAMP, ''))
    .map(plainText)
    .filter((l) => l !== '##[endgroup]');
}

/** The last `n` lines (clamped to 1…{@link CI_TAIL_MAX}) and how many the log has. */
export function logTail(text: string, n = CI_TAIL_DEFAULT): { lines: number; tail: string } {
  const all = logLines(text);
  while (all.length && all[all.length - 1] === '') all.pop();
  const keep = Math.min(Math.max(Math.trunc(n), 1), CI_TAIL_MAX);
  return { lines: all.length, tail: all.slice(-keep).join('\n') };
}

/**
 * What explains a run: Playwright's final summary (from `N failed|flaky|…` to `N passed`), the `e2e-select:` lines with
 * their indented details, the gate summary (`━━ gate summary` to `gate: …`), vitest's ` FAIL ` lines and `##[error]`
 * lines — in log order, without repeats, at most {@link HIGHLIGHTS_MAX}.
 */
export function logHighlights(text: string): string[] {
  const lines = logLines(text);
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (l: string) => {
    if (out.length >= HIGHLIGHTS_MAX || seen.has(l)) return;
    seen.add(l);
    out.push(l);
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (/^\s+\d+ (failed|flaky|interrupted|did not run|skipped)$/.test(l)) {
      // Playwright's summary: the counts and their indented test lines, up to the passed count.
      for (; i < lines.length; i++) {
        const s = lines[i]!;
        if (!/^\s+\S/.test(s)) break;
        add(s);
        if (/^\s+\d+ passed\b/.test(s)) break;
      }
      continue;
    }
    if (l.startsWith('━━ gate summary')) {
      for (; i < lines.length; i++) {
        add(lines[i]!);
        if (/^gate: /.test(lines[i]!)) break;
      }
      continue;
    }
    if (l.startsWith('e2e-select:')) {
      add(l);
      while (i + 1 < lines.length && /^\s{2,}\S/.test(lines[i + 1]!)) add(lines[++i]!);
      continue;
    }
    if (/^ FAIL /.test(l) || l.startsWith('##[error]')) add(l);
  }
  return out;
}

/** What a tool prints for a failure, whatever else the log holds. */
const STRONG_ERROR = /^##\[error\]|^\s*FAIL\s|^\s*[✘×]\s|: error [A-Z]+\d+:|^gate: FAILED/;
/** GitHub's own last word on a failed step: it says that, not why. */
const EXIT_CODE = /^##\[error\]Process completed with exit code/;
const WEAK_ERROR = /^\s*(?:error|fatal|[A-Z]\w*Error|npm (?:ERR!|error))(?:[:[ ]|$)/i;

/**
 * Index of the line a reader wants first (VM-2838), or -1: the first failure a tool marks as one, else the first line
 * that starts like an error (passing tests print such lines too), else the step's exit code.
 */
export function firstErrorLine(lines: readonly string[]): number {
  const strong = lines.findIndex((l) => STRONG_ERROR.test(l) && !EXIT_CODE.test(l));
  if (strong >= 0) return strong;
  const weak = lines.findIndex((l) => WEAK_ERROR.test(l));
  return weak >= 0 ? weak : lines.findIndex((l) => EXIT_CODE.test(l));
}

/** Lines shown before the first error when the last lines do not hold it. */
const ERROR_LEAD = 50;

/**
 * At most `n` lines and {@link TAIL_CHARS_MAX} characters of a log that hold its first error: the last ones when they
 * do, else those from a little before it. `from` = the number of the first line given, `error_line` = the error's.
 */
export function logAtError(
  text: string,
  n = CI_TAIL_DEFAULT,
): { lines: number; tail: string; from: number; error_line: number | null } {
  const all = logLines(text);
  while (all.length && all[all.length - 1] === '') all.pop();
  const keep = Math.min(Math.max(Math.trunc(n), 1), CI_TAIL_MAX);
  const error = firstErrorLine(all);
  let start = all.length;
  for (let chars = 0; start > 0 && all.length - start < keep; start--) {
    chars += all[start - 1]!.length + 1;
    if (chars > TAIL_CHARS_MAX) break;
  }
  let end = all.length;
  if (error >= 0 && error < start) {
    // The lines before the error may take a quarter of the characters at most, so that the error always fits.
    start = error;
    for (let chars = 0; start > 0 && error - start < Math.min(ERROR_LEAD, keep - 1); start--) {
      chars += all[start - 1]!.length + 1;
      if (chars > TAIL_CHARS_MAX / 4) break;
    }
    end = start;
    for (let chars = 0; end < all.length && end - start < keep; end++) {
      chars += all[end]!.length + 1;
      if (chars > TAIL_CHARS_MAX && end > error) break;
    }
  }
  const tail = all.slice(start, end).join('\n');
  return {
    lines: all.length,
    // One line longer than the cap is cut.
    tail: tail.length > TAIL_CHARS_MAX ? tail.slice(0, TAIL_CHARS_MAX) : tail,
    from: start + 1,
    error_line: error >= 0 ? error + 1 : null,
  };
}

/** The run and job ids in a GitHub Actions job URL (`…/actions/runs/<run>/job/<job>`), or null. */
export function actionsJobOf(url: string | null | undefined): { run: string; job: string } | null {
  const m = /\/actions\/runs\/(\d+)\/job\/(\d+)/.exec(url ?? '');
  return m ? { run: m[1]!, job: m[2]! } : null;
}

/** Jobs a call reads at most, and the characters of one job's tail (the op's answer stays below its cap). */
const JOBS_MAX = 5;
const TAIL_CHARS_MAX = 96 * 1024;
/** Runs searched for one that has the asked job. */
const RUNS_SEARCHED = 5;

const FAILED = new Set(['failure', 'timed_out', 'cancelled', 'startup_failure']);

/** Failed jobs first, then cancelled ones (a fail-fast matrix cancels the siblings of the one that failed), then the rest. */
const failureRank = (j: CiJobInfo) =>
  j.conclusion === 'cancelled' ? 1 : j.conclusion !== null && FAILED.has(j.conclusion) ? 0 : 2;

/**
 * The logs of a CI run (VM-1382: `ci.logs`): the run `id`, else the newest completed run (else the newest) of
 * `workflow` / `branch` / `sha` — with `job`, the newest of the last few that has such a job. Jobs: those whose name
 * contains `job` (case-insensitive; a job's id names that job alone), else the failed ones, else all; at most five, failed before
 * cancelled ones (`omitted`: how many more there are, VM-2406), each with the last `tail` lines
 * (`firstError`: see {@link logAtError}).
 */
export async function readCiLogs(
  git: Required<Pick<GitProvider, 'ciRun' | 'ciRuns' | 'ciJobs' | 'ciJobLog'>>,
  repo: string,
  opts: {
    id?: string;
    workflow?: string;
    branch?: string;
    sha?: string;
    job?: string;
    tail?: number;
    firstError?: boolean;
  },
): Promise<{ run: CiRunInfo | null; jobs: CiJobLog[]; omitted?: number }> {
  const want = opts.job?.trim().toLowerCase() ?? '';
  const matches = (j: CiJobInfo) => j.name.toLowerCase().includes(want);
  let run: CiRunInfo | null = null;
  let jobs: CiJobInfo[] | undefined;
  if (opts.id) {
    run = await git.ciRun(repo, opts.id);
  } else {
    const runs = await git.ciRuns(repo, {
      ...(opts.workflow ? { workflow: opts.workflow } : {}),
      ...(opts.branch ? { branch: opts.branch } : {}),
      ...(opts.sha ? { sha: opts.sha } : {}),
      limit: 20,
    });
    const done = runs.filter((r) => r.status === 'completed');
    const candidates = done.length ? done : runs;
    if (want) {
      for (const r of candidates.slice(0, RUNS_SEARCHED)) {
        const js = await git.ciJobs(repo, r.id);
        if (js.some(matches)) {
          run = r;
          jobs = js;
          break;
        }
      }
    } else {
      run = candidates[0] ?? null;
    }
  }
  if (!run) return { run: null, jobs: [] };
  jobs ??= await git.ciJobs(repo, run.id);
  const failed = jobs.filter((j) => j.conclusion !== null && FAILED.has(j.conclusion));
  const byId = want ? jobs.filter((j) => j.id.toLowerCase() === want) : [];
  const named = byId.length ? byId : jobs.filter(matches);
  const chosen = [...(want ? named : failed.length ? failed : jobs)].sort((a, b) => failureRank(a) - failureRank(b));
  const picked = chosen.slice(0, JOBS_MAX);
  const out: CiJobLog[] = [];
  for (const j of picked) {
    const text = await git.ciJobLog(repo, j.id);
    if (text === null) {
      out.push({ ...j, log: 'none', lines: 0, tail: '', highlights: [] });
      continue;
    }
    if (opts.firstError) {
      out.push({ ...j, log: 'ok', ...logAtError(text, opts.tail), highlights: logHighlights(text) });
      continue;
    }
    const { lines, tail } = logTail(text, opts.tail ?? CI_TAIL_DEFAULT);
    out.push({
      ...j,
      log: 'ok',
      lines,
      tail: tail.length > TAIL_CHARS_MAX ? tail.slice(-TAIL_CHARS_MAX) : tail,
      highlights: logHighlights(text),
    });
  }
  const omitted = chosen.length - picked.length;
  return { run, jobs: out, ...(omitted ? { omitted } : {}) };
}

const TEST_FILE = /((?:[\w.@-]+\/)*[\w.@-]+\.(?:spec|test|e2e|it)\.[cm]?[jt]sx?)(?::(\d+))?/;

/**
 * The failing tests a job reports (VM-1897), as `file[:line]`: failure annotations on a test file, the tests in
 * Playwright's `N failed` list and vitest's `FAIL` lines. Flaky and skipped tests do not count.
 */
export function failingTests(annotations: readonly CheckAnnotation[], highlights: readonly string[]): string[] {
  const out = new Set<string>();
  const add = (m: RegExpExecArray | null) => {
    if (m) out.add(m[2] ? `${m[1]}:${m[2]}` : m[1]!);
  };
  for (const a of annotations) {
    if (a.level !== 'failure' && a.level !== 'error') continue;
    // A test file's annotation is at the failing test; others may name it in the message (Playwright's reporter).
    add(TEST_FILE.exec(TEST_FILE.test(a.path) ? `${a.path}${a.line ? `:${a.line}` : ''}` : `${a.title} ${a.message}`));
  }
  let section: string | null = null;
  for (const l of highlights) {
    const head = /^\s+\d+ (failed|flaky|interrupted|did not run|skipped)$/.exec(l);
    if (head) {
      section = head[1]!;
      continue;
    }
    if (/^\s+\d+ passed\b/.test(l) || !/^\s/.test(l)) section = null;
    if (section === 'failed' || /^\s*(FAIL|✘|×)\s/.test(l)) add(TEST_FILE.exec(l));
  }
  return [...out].sort();
}

/** The line of a CI job's section that lists its failing tests (VM-1963). */
export const FAILING_TESTS = 'Failing tests: ';

/** The failing tests of the job sections a handoff carries (their `Failing tests:` lines). */
export function carriedTests(handoff: string): string[] {
  const out = new Set<string>();
  for (const line of handoff.split('\n')) {
    if (!line.startsWith(FAILING_TESTS)) continue;
    for (const m of line.matchAll(/`([^`]+)`/g)) out.add(m[1]!);
  }
  return [...out];
}

/**
 * The failing tests a CI task's handoff names (VM-1968): its job sections' `Failing tests:` lines, the failure
 * annotations and the Playwright failed lists and vitest `FAIL` lines of their highlights. Passing, flaky and skipped
 * tests the log mentions do not count.
 */
export function handoffFailingTests(handoff: string): string[] {
  const lines = handoff.split('\n');
  const annotations: CheckAnnotation[] = [];
  for (const l of lines) {
    const m = /^- (failure|error) (\S+) — (.*)$/.exec(l);
    if (m)
      annotations.push({
        level: m[1]!,
        path: m[2]!.replace(/:\d+$/, ''),
        line: Number(/:(\d+)$/.exec(m[2]!)?.[1]) || null,
        title: '',
        message: m[3]!,
      });
  }
  return [...new Set([...carriedTests(handoff), ...failingTests(annotations, lines)])].sort();
}
