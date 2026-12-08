#!/usr/bin/env node
// Nightly pre-releases of develop (task VM-1360, .github/workflows/nightly.yml): whether tonight's nightly is published
// and under which version. A nightly is published only when develop changed since the last one (the git tag `nightly`,
// moved by the workflow once the images are out) and CI (ci.yml) passed on that develop commit; otherwise nothing is
// published and the job summary says why. `force` (manual dispatch) skips only the "unchanged" check, never CI.
//
// Version: `<X.Y.Z>-nightly.YYYYMMDD` (UTC date), where X.Y.Z is the version the next release gets at least: the next
// patch of package.json's version between releases (0.5.0 → 0.5.1-nightly.20261209, newer than v0.5.0 and older than
// v0.5.1), or the core of a release candidate's version during an rc phase (0.6.0-rc.1 → 0.6.0-nightly.…, which sorts
// below that core's rc tags). The images get the tags `nightly`, the version and `sha-<short>`; the build stamp is
// `<version>+<short sha>`.
//
// `node scripts/nightly.mjs` reads the checkout (HEAD = develop, tags fetched), GITHUB_REPOSITORY, GITHUB_API_URL,
// GH_TOKEN and FORCE, asks the GitHub API for ci.yml's runs on HEAD and appends `key=value` lines to $GITHUB_OUTPUT and
// a summary to $GITHUB_STEP_SUMMARY (stdout without them).
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** The git tag on the newest nightly's commit (the master's update check reads it too). */
export const NIGHTLY_TAG = 'nightly';

/**
 * `0.5.0` + 2026-12-09 → `0.5.1-nightly.20261209`; `0.6.0-rc.1` → `0.6.0-nightly.20261209`.
 * @param {string} version package.json's version
 * @param {Date} date
 */
export function nightlyVersion(version, date) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version ?? '');
  if (!m) throw new Error(`package.json version ${version} is not X.Y.Z`);
  const core = m[4] ? `${m[1]}.${m[2]}.${m[3]}` : `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
  const day = date.toISOString().slice(0, 10).replaceAll('-', '');
  return `${core}-nightly.${day}`;
}

/**
 * Whether to publish (pure).
 * @param {{head: string, last: string | null, ci: string | null, force?: boolean, version: string, date: Date}} input
 *   `ci`: the conclusion of ci.yml's newest run on `head` (`success`, `failure`, …), `pending` while it runs, null when
 *   there is none.
 * @returns {{publish: boolean, reason: string, sha: string, short: string, version: string | null, tags: string[]}}
 */
export function decideNightly({ head, last, ci, force = false, version, date }) {
  if (!/^[0-9a-f]{40}$/.test(head ?? '')) throw new Error(`not a full commit sha: ${head}`);
  const short = head.slice(0, 8);
  const skip = (reason) => ({ publish: false, reason, sha: head, short, version: null, tags: [] });
  if (last === head && !force) return skip(`develop (${short}) is unchanged since the last nightly`);
  if (ci === null) return skip(`no CI run (ci.yml) on develop ${short} yet`);
  if (ci === 'pending') return skip(`CI (ci.yml) on develop ${short} has not finished`);
  if (ci !== 'success') return skip(`CI (ci.yml) on develop ${short} ended ${ci}`);
  const v = nightlyVersion(version, date);
  return {
    publish: true,
    reason: `develop ${short}${last ? ` (last nightly ${last.slice(0, 8)})` : ' (first nightly)'} passed CI`,
    sha: head,
    short,
    version: v,
    tags: [NIGHTLY_TAG, v, `sha-${short}`],
  };
}

/** The newest ci.yml run on `sha` as {@link decideNightly}'s `ci`. */
export function ciState(runs) {
  const newest = [...(runs ?? [])].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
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

async function main() {
  const head = git('rev-parse', 'HEAD');
  const last = git('rev-parse', '-q', '--verify', `refs/tags/${NIGHTLY_TAG}^{commit}`);
  const repo = process.env.GITHUB_REPOSITORY;
  const api = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  const res = await fetch(`${api}/repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${head}&per_page=20`, {
    headers: {
      accept: 'application/vnd.github+json',
      ...(process.env.GH_TOKEN ? { authorization: `Bearer ${process.env.GH_TOKEN}` } : {}),
    },
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for the CI runs of ${head}`);
  const body = await res.json();
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  const out = decideNightly({
    head,
    last,
    ci: ciState(body.workflow_runs),
    force: process.env.FORCE === 'true',
    version,
    date: new Date(),
  });
  const lines = Object.entries(out).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(' ') : String(v ?? '')}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  const summary = out.publish
    ? `### Nightly ${out.version}\n\nPublishing ${out.tags.map((t) => `\`${t}\``).join(', ')}: ${out.reason}.\n`
    : `### No nightly tonight\n\n${out.reason}; nothing is published.\n`;
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log(lines.join('\n'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`::error::${err.message}`);
    process.exit(1);
  });
}
