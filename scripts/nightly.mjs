#!/usr/bin/env node
// The nightly flow (task VM-1386, owner decision 2026-12-10 "develop → nightly-tested main → release tag"):
//   1. runs merge into develop; GitHub runs no CI on develop pushes (our own test runs gate every change);
//   2. every night .github/workflows/nightly.yml runs the full gate (e2e all, perf off) on the develop head as the check
//      `Nightly gate` on that commit — unless that commit passed it already (or `force`); on a night without a gate the
//      job still runs and only repeats the earlier result (green only after a green gate), because GitHub reports a
//      skipped job's check as green and the newest check is the one nightly-promote reads;
//   3. the VibeMachine pipeline nightly-promote (VM-1388) merges develop into main once that check is green;
//   4. a push to main publishes the pre-release images (.github/workflows/images.yml, scripts/image-release.mjs) under
//      the version {@link nightlyVersion} gives, tags the commit `X.Y.Z-nightly.YYYYMMDD` and publishes it as a GitHub
//      pre-release with its notes (VM-1476/VM-1477).
//
// Version: `<X.Y.Z>-nightly.YYYYMMDD` (UTC date; a later main push of the same day `….YYYYMMDD.N`, N = 1, 2, …,
// VM-1949), X.Y.Z = package.json's version (VM-1479: the release pipeline moves
// develop to the next patch right after tagging, so between releases it is the version the next release gets:
// 0.5.1 → 0.5.1-nightly.20261209, newer than v0.5.0 and older than v0.5.1), or the core of a release candidate's version
// during an rc phase (0.6.0-rc.1 → 0.6.0-nightly.…, which sorts below that core's rc tags). The images get the tags `main`, `nightly`, the version and `sha-<short>`; the build stamp
// is `<version>+<short sha>`.
//
// `node scripts/nightly.mjs` (nightly.yml's first job) reads GITHUB_SHA (the develop head the scheduled run is for),
// GITHUB_REF, GITHUB_REPOSITORY, GITHUB_API_URL, GH_TOKEN, FORCE and for a fallback run (VM-1563) FALLBACK,
// GITHUB_EVENT_NAME, GITHUB_EVENT_PATH and GITHUB_RUN_ID, asks the GitHub API for the `Nightly gate` check
// runs on that commit and appends `key=value` lines to $GITHUB_OUTPUT and a summary to $GITHUB_STEP_SUMMARY (stdout
// without them).
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * A nightly version or tag (VM-1949): `X.Y.Z-nightly.YYYYMMDD` for the first pre-release of a day, `….YYYYMMDD.N`
 * (N = 1, 2, …) for later ones that day. Semver orders them by date, then N: 20261214 < 20261214.1 < 20261215.
 */
export const NIGHTLY_VERSION = /^\d+\.\d+\.\d+-nightly\.\d{8}(?:\.[1-9]\d*)?$/;

/**
 * The pre-release version of the `n`th main push of a day (VM-1949): `day` (`X.Y.Z-nightly.YYYYMMDD`) for the first
 * (n = 0), `day.n` for later ones.
 * @param {string} day @param {number} n
 */
export const sameDayNightly = (day, n) => (n > 0 ? `${day}.${n}` : day);

/** The image tag of the newest nightly (a git tag of that name moved with it until VM-1476). */
export const NIGHTLY_TAG = 'nightly';

/**
 * `0.5.1` + 2026-12-09 → `0.5.1-nightly.20261209` (package.json's version as it is, VM-1479); `0.6.0-rc.1` →
 * `0.6.0-nightly.20261209`; with `released` (the tag v<version> exists) `0.5.1` → `0.5.2-nightly.20261209`.
 * @param {string} version package.json's version
 * @param {Date} date
 * @param {{released?: boolean}} [opts]
 */
export function nightlyVersion(version, date, { released = false } = {}) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version ?? '');
  if (!m) throw new Error(`package.json version ${version} is not X.Y.Z`);
  // A version tagged already (develop's bump after the release has not reached main): its next patch, so the nightly
  // never sorts below the release it follows.
  const patch = released && !m[4] ? Number(m[3]) + 1 : m[3];
  const day = date.toISOString().slice(0, 10).replaceAll('-', '');
  return `${m[1]}.${m[2]}.${patch}-nightly.${day}`;
}

/** The check (job name in nightly.yml) the promotion pipeline waits for on the develop head (VM-1388). */
export const GATE_CHECK = 'Nightly gate';
/** The branch the nightly gate tests. */
export const GATE_BRANCH = 'develop';

/**
 * Whether tonight's gate runs (pure). Only a green or still running gate counts as tested: a red head is tested again
 * the next night (a flaky failure gets its second chance; a fix lands as a new head anyway).
 * @param {{head: string, ref?: string, tested: string | null, force?: boolean}} input `tested`: the state of the
 *   newest `Nightly gate` check on `head` ({@link gateState}: a conclusion, `pending` while one runs, null for none).
 * @returns {{run: boolean, reason: string, sha: string, short: string, tested: string}} `tested` ('' for none): what
 *   the gate job reports on a night it does not test (nightly.yml: green only for `success`, since GitHub counts a
 *   skipped job's check as green).
 */
export function decideGate({ head, ref = `refs/heads/${GATE_BRANCH}`, tested, force = false }) {
  if (!/^[0-9a-f]{40}$/.test(head ?? '')) throw new Error(`not a full commit sha: ${head}`);
  const short = head.slice(0, 8);
  const out = (run, reason) => ({ run, reason, sha: head, short, tested: tested ?? '' });
  if (ref !== `refs/heads/${GATE_BRANCH}`) return out(false, `the nightly gate tests ${GATE_BRANCH}, not ${ref}`);
  if (tested === 'pending') return out(false, `a ${GATE_CHECK} on ${GATE_BRANCH} ${short} is still running`);
  if (tested === 'success' && !force) return out(false, `${GATE_BRANCH} ${short} passed the ${GATE_CHECK} already`);
  return out(
    true,
    tested === 'success'
      ? `forced: ${GATE_BRANCH} ${short} again`
      : tested
        ? `${GATE_BRANCH} ${short} again (last ${GATE_CHECK}: ${tested})`
        : `${GATE_BRANCH} ${short} has no ${GATE_CHECK} yet`,
  );
}

/**
 * The schedules of nightly.yml (VM-1563). GitHub's schedule is best effort: a cron at the top of the hour is delayed
 * under load or dropped (the 2026-12-10 01:00 run started at 14:59, the 2026-12-11 one never), so the night's run is
 * at an odd minute and a later fallback schedule follows; the master's nightly-dispatch pipeline starts one more
 * fallback by hand (`fallback` input). A fallback tests only when no Nightly of the night started yet.
 */
export const NIGHTLY_CRON = '17 1 * * *';
export const FALLBACK_CRON = '47 2 * * *';

/**
 * Whether a fallback run (VM-1563) goes ahead (pure): only when no other Nightly run of the workflow started since
 * `since` (the night's start, 00:00 UTC) for the same develop head `head` — cancelled ones do not count. Its own run
 * is passed over. A run of the night on an older head does not count (VM-1837): develop moved after it, the new head
 * is untested, and a fallback that skipped it would leave a red `Nightly gate` ("no green one before") on it.
 * @param {{runs: {id: number, event?: string, created_at?: string, conclusion?: string | null, head_sha?: string, html_url?: string}[] | undefined, ownId?: string | number, since: string, head?: string}} input
 *   `head`: the commit this run tests; without it every run of the night counts.
 * @returns {{go: true} | {go: false, reason: string}}
 */
export function decideFallback({ runs, ownId, since, head }) {
  const earlier = (runs ?? []).filter(
    (r) =>
      String(r.id) !== String(ownId ?? '') &&
      String(r.created_at ?? '') >= since &&
      r.conclusion !== 'cancelled' &&
      (!head || r.head_sha === head),
  );
  if (!earlier.length) return { go: true };
  const r = earlier.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))[0];
  return {
    go: false,
    reason: `fallback: tonight's Nightly ran already${head ? ` on ${GATE_BRANCH} ${head.slice(0, 8)}` : ''} (run ${r.id}, ${r.event ?? 'unknown event'}, ${r.created_at})`,
  };
}

/** 00:00 UTC of `date`'s day (ISO): where a night's runs start counting for {@link decideFallback}. */
export const nightStart = (date) => `${date.toISOString().slice(0, 10)}T00:00:00Z`;

/** Whether this run is a fallback (VM-1563): the `fallback` input, or the fallback schedule's event. */
export function isFallback({ fallback, event, schedule }) {
  return fallback === 'true' || (event === 'schedule' && schedule === FALLBACK_CRON);
}

/**
 * The newest `Nightly gate` check run of a commit as {@link decideGate}'s `tested`. Skipped and cancelled runs do not
 * count (a night whose gate was skipped or cancelled tested nothing).
 * @param {{status: string, conclusion: string | null, started_at?: string | null}[] | undefined} runs
 */
export function gateState(runs) {
  const counted = (runs ?? []).filter(
    (r) => r.status !== 'completed' || !['skipped', 'cancelled'].includes(r.conclusion),
  );
  const newest = counted.sort((a, b) => String(b.started_at ?? '').localeCompare(String(a.started_at ?? '')))[0];
  if (!newest) return null;
  return newest.status === 'completed' ? (newest.conclusion ?? 'unknown') : 'pending';
}

const git = (...args) => {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
};

/** The schedule (cron) that started this run, from the event payload; '' for other events. */
function eventSchedule() {
  try {
    const path = process.env.GITHUB_EVENT_PATH;
    return path ? String(JSON.parse(readFileSync(path, 'utf8')).schedule ?? '') : '';
  } catch {
    return '';
  }
}

async function main() {
  const head = process.env.GITHUB_SHA || git('rev-parse', 'HEAD');
  const repo = process.env.GITHUB_REPOSITORY;
  const api = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  const headers = {
    accept: 'application/vnd.github+json',
    ...(process.env.GH_TOKEN ? { authorization: `Bearer ${process.env.GH_TOKEN}` } : {}),
  };
  const q = new URLSearchParams({ check_name: GATE_CHECK, filter: 'all', per_page: '50' });
  const res = await fetch(`${api}/repos/${repo}/commits/${head}/check-runs?${q}`, { headers });
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for the check runs of ${head}`);
  const body = await res.json();
  let out = decideGate({
    head,
    ref: process.env.GITHUB_REF || `refs/heads/${GATE_BRANCH}`,
    tested: gateState(body.check_runs),
    force: process.env.FORCE === 'true',
  });
  const fallback = isFallback({
    fallback: process.env.FALLBACK,
    event: process.env.GITHUB_EVENT_NAME,
    schedule: eventSchedule(),
  });
  if (fallback && out.run) {
    const since = nightStart(new Date());
    const rq = new URLSearchParams({ created: `>=${since}`, per_page: '50' });
    const runs = await fetch(`${api}/repos/${repo}/actions/workflows/nightly.yml/runs?${rq}`, { headers });
    if (!runs.ok) throw new Error(`GitHub answered ${runs.status} for tonight's Nightly runs`);
    const f = decideFallback({
      runs: (await runs.json()).workflow_runs,
      ownId: process.env.GITHUB_RUN_ID,
      since,
      head,
    });
    out = f.go
      ? { ...out, reason: `fallback (no Nightly ran tonight): ${out.reason}` }
      : { ...out, run: false, reason: f.reason };
  }
  const lines = Object.entries(out).map(([k, v]) => `${k}=${String(v)}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  const summary = out.run
    ? `### ${GATE_CHECK}: ${GATE_BRANCH} ${out.short}\n\n${out.reason}: the full gate runs (e2e all, perf off).\n`
    : `### No ${GATE_CHECK} tonight\n\n${out.reason}.\n`;
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log(lines.join('\n'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`::error::${err.message}`);
    process.exit(1);
  });
}
