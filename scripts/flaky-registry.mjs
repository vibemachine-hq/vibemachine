// The gate's side of the flaky-test registry (task VM-1670, part of VM-1663; the registry is VM-1669): a test that
// failed and passed on the rerun is reported with `vibem test flaky <file> <name>`, and a test the owner quarantined
// still runs and is reported but does not fail the step.
//
// Inside a VibeMachine run (`VIBEM_RUN_ID`, or `VIBEM_FLAKY_REGISTRY=1`) the scripts talk to the master through the
// `vibem` CLI; `VIBEM_FLAKY_REGISTRY=0` turns that off. Without it (GitHub CI, a laptop) nothing is reported and the
// quarantine list comes from `VIBEM_QUARANTINE_FILE` (the JSON of `vibem test flakes --quarantined --all --json`, or a
// plain `[{file, name}]` list), else it is empty: the gate fails on every failure as before.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/** How long one `vibem` call may take (a slow master must not stall the gate). */
const VIBEM_TIMEOUT_MS = 30_000;
const ERROR_MAX = 2_000;

/** Does the gate talk to the registry? */
export function registryEnabled(env = process.env) {
  if (env.VIBEM_FLAKY_REGISTRY === '0') return false;
  return env.VIBEM_FLAKY_REGISTRY === '1' || Boolean(env.VIBEM_RUN_ID);
}

/** `./e2e/x.spec.ts` → `e2e/x.spec.ts` (as the master stores it). */
export const normalizeFile = (file) =>
  String(file)
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '');

/** Is the test (file, name) quarantined? A record named `*` stands for its whole file. */
export function isQuarantined(list, file, name) {
  const f = normalizeFile(file);
  return list.some((q) => normalizeFile(q.file) === f && (q.name === name || q.name === '*'));
}

function vibem(args, env) {
  const r = spawnSync('vibem', args, { encoding: 'utf8', env, timeout: VIBEM_TIMEOUT_MS });
  if (r.error) return { ok: false, out: '', err: r.error.message };
  return { ok: r.status === 0, out: r.stdout ?? '', err: (r.stderr ?? '').trim() };
}

/** Records out of a quarantine JSON: `{items: [...]}` or a plain list; only quarantined ones of `{file, name}`. */
export function parseQuarantine(text) {
  const data = JSON.parse(text);
  const items = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [];
  return items
    .filter((t) => t && typeof t.file === 'string' && typeof t.name === 'string' && t.quarantined !== false)
    .map((t) => ({ file: t.file, name: t.name }));
}

/**
 * The project's quarantined tests: `VIBEM_QUARANTINE_FILE`, else the registry when enabled, else none. A failure to
 * read them is logged and leaves the list empty (the gate then fails on them, the safe side).
 * @returns {{ file: string, name: string }[]}
 */
export function quarantinedTests(env = process.env, log = console.log) {
  try {
    if (env.VIBEM_QUARANTINE_FILE) return parseQuarantine(readFileSync(env.VIBEM_QUARANTINE_FILE, 'utf8'));
    if (!registryEnabled(env)) return [];
    const r = vibem(['test', 'flakes', '--quarantined', '--all', '--json'], env);
    if (!r.ok) {
      log(`flaky-registry: could not read the quarantined tests (${r.err || 'vibem failed'}); none tolerated`);
      return [];
    }
    return parseQuarantine(r.out);
  } catch (err) {
    log(`flaky-registry: could not read the quarantined tests (${err.message}); none tolerated`);
    return [];
  }
}

/**
 * Reports flaky tests (`{file, name, error?}`) to the registry when enabled; returns one line per report for the log
 * (`file › name: task filed VM-12`). Never throws: the registry is bookkeeping, not part of the verdict.
 */
export function reportFlaky(tests, env = process.env) {
  if (!registryEnabled(env) || !tests.length) return [];
  const lines = [];
  const seen = new Set();
  for (const t of tests) {
    const key = `${normalizeFile(t.file)}\n${t.name}`;
    if (!t.name || t.name === '*' || seen.has(key)) continue;
    seen.add(key);
    const args = ['test', 'flaky', normalizeFile(t.file), t.name, '--json'];
    // `--error=<text>`: an error starting with `-` must not read as an option (or as `-` = stdin).
    if (t.error && String(t.error).trim() !== '-') args.push(`--error=${String(t.error).slice(0, ERROR_MAX)}`);
    const r = vibem(args, env);
    let what = r.err || 'vibem failed';
    if (r.ok) {
      try {
        const res = JSON.parse(r.out);
        what = `${res.action}${res.test?.task_key ? ` ${res.test.task_key}` : ''} (×${res.test?.occurrences ?? '?'})`;
      } catch {
        what = 'reported';
      }
    }
    lines.push(`${normalizeFile(t.file)} › ${t.name}: ${what}`);
  }
  return lines;
}
