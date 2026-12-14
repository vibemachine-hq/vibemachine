/**
 * CI job logs for agents (task VM-1382): the tail of a GitHub Actions job log without timestamps and terminal colours,
 * and its highlights — Playwright's summary (failed / flaky tests), the e2e-select and gate summaries, vitest's failed
 * files and the `##[error]` lines — so a run or the controller reads why a CI run failed without the owner pasting it.
 */
import type { CheckAnnotation, CiJobInfo, CiRunInfo, GitProvider } from './provider.js';

/** Default and largest tail (lines) a `ci.logs` call and a CI-failure attachment carry. */
export const CI_TAIL_DEFAULT = 200;
export const CI_TAIL_MAX = 2000;
/** Highlights at most. */
const HIGHLIGHTS_MAX = 120;

// eslint-disable-next-line no-control-regex -- strips the terminal colours of the tools' output
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
/** GitHub's per-line timestamp (`2026-12-10T05:41:39.1234567Z `). */
const STAMP = /^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;

/** The log's lines without timestamps, colours, carriage returns and `##[endgroup]` markers. */
export function logLines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.replace(/\r$/, '').replace(STAMP, '').replace(ANSI, ''))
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

/** The run and job ids in a GitHub Actions job URL (`…/actions/runs/<run>/job/<job>`), or null. */
export function actionsJobOf(url: string | null | undefined): { run: string; job: string } | null {
  const m = /\/actions\/runs\/(\d+)\/job\/(\d+)/.exec(url ?? '');
  return m ? { run: m[1]!, job: m[2]! } : null;
}

/** A job with its log's tail and highlights (`log`: none = the host has no log, e.g. still running or expired). */
export interface CiJobLog extends CiJobInfo {
  log: 'ok' | 'none';
  lines: number;
  tail: string;
  highlights: string[];
}

/** Jobs a call reads at most, and the characters of one job's tail (the op's answer stays below its cap). */
const JOBS_MAX = 5;
const TAIL_CHARS_MAX = 96 * 1024;
/** Runs searched for one that has the asked job. */
const RUNS_SEARCHED = 5;

const FAILED = new Set(['failure', 'timed_out', 'cancelled', 'startup_failure']);

/**
 * The logs of a CI run (VM-1382: `ci.logs`): the run `id`, else the newest completed run (else the newest) of
 * `workflow` / `branch` / `sha` — with `job`, the newest of the last few that has such a job. Jobs: those whose name
 * contains `job` (case-insensitive), else the failed ones, else all; at most five, each with the last `tail` lines.
 */
export async function readCiLogs(
  git: Required<Pick<GitProvider, 'ciRun' | 'ciRuns' | 'ciJobs' | 'ciJobLog'>>,
  repo: string,
  opts: { id?: string; workflow?: string; branch?: string; sha?: string; job?: string; tail?: number },
): Promise<{ run: CiRunInfo | null; jobs: CiJobLog[] }> {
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
  const picked = (want ? jobs.filter(matches) : failed.length ? failed : jobs).slice(0, JOBS_MAX);
  const out: CiJobLog[] = [];
  for (const j of picked) {
    const text = await git.ciJobLog(repo, j.id);
    if (text === null) {
      out.push({ ...j, log: 'none', lines: 0, tail: '', highlights: [] });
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
  return { run, jobs: out };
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
