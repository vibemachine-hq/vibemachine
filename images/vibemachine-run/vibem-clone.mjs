#!/usr/bin/env node
// Clone step of run containers (task VM-951, part of VM-805): the run clones its repos itself, fresh from the remote,
// with its own read credentials — no node mirror, no alternates, no checkout of another run. The entrypoint runs this
// before the command when `VIBEM_CLONE_PLAN` names the plan the node wrote into the session's read-only meta dir
// (`packages/node/src/clone-plan.ts` writes it and parses the markers below; keep both in step).
//
// Credentials: none here. Remotes are cloned by their record URL; the session git config (`GIT_CONFIG_GLOBAL`)
// rewrites them to the master's git proxy and its credential helper answers with the token from the environment, so
// the token is never written to disk or put in a URL. Plain Node and git only: no dependencies.
//
// Per repo, in plan order (workspace first, the others inside it):
// - a directory that already holds a repo is kept (a resumed session keeps its clone);
// - `git clone --no-checkout` of the remote, then the start: `start` (a commit, branch or tag; VM-255), else the
//   session branch on the remote (pushed by an earlier session: continued), else the tracked branch (`track`);
//   reference repos are detached at `track`, their directory left empty when the remote lacks it;
// - a remote without the tracked branch (an empty repo) leaves the session branch unborn;
// - `pushurl` replaces `remote.origin.pushurl` (a dead URL or the proxy, as the node sets them today).
// Markers on stderr (one line each): `vibem: clone: started <n> repo(s)`, `vibem: clone: repo <json>`,
// `vibem: clone: warning <text>`, `vibem: clone: ok <ms>`, `vibem: clone: failed <ms> <json {repo, error, hint}>`.
// Exit 0, or CLONE_FAILED_EXIT when a clone failed (the entrypoint then ends the container without the command).
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const MARK = 'vibem: clone: ';
const CLONE_FAILED_EXIT = 86;
const exec = promisify(execFile);

const say = (text) => process.stderr.write(`${MARK}${text}\n`);

class CloneError extends Error {
  constructor(repo, error) {
    super(error);
    this.repo = repo;
  }
}

async function git(repo, args, cwd) {
  try {
    const { stdout } = await exec('git', cwd ? ['-C', cwd, ...args] : args, {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      maxBuffer: 16 << 20,
      timeout: 30 * 60_000,
    });
    return stdout.trim();
  } catch (err) {
    const stderr = String(err.stderr ?? err.message ?? err)
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    // The whole message (git's reason often comes first, its generic advice last), capped.
    const text = stderr.join(' | ');
    throw new CloneError(repo, (text.length > 800 ? `${text.slice(0, 800)}…` : text) || `git ${args[0]} failed`);
  }
}

/** The commit a ref names in `dir`, or '' when it does not exist. */
const revParse = (repo, dir, ref) =>
  git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], dir).catch(() => '');

/** What to tell the owner next to a failed clone. */
function hintFor(error) {
  const e = error.toLowerCase();
  if (/busy/.test(e))
    return "The master's git proxy is busy; the run can be retried. If it happens often, raise git.proxy_max_active or git.proxy_queue_wait_s.";
  if (/could not read username|authentication failed|\b401\b|\b403\b|forbidden|permission denied/.test(e))
    return "The run's git read token was refused. Check the repo's credential (Project › Repos) and that the master's git proxy serves the repo; a run of a role without git.clone (permissions) cannot clone.";
  if (/not found|\b404\b|does not appear to be a git repository/.test(e))
    return "The remote does not have this repo, or it is not in the run's project. Check the repo's remote URL (Project › Repos).";
  if (
    /could not resolve host|connection refused|timed out|couldn't connect|network is unreachable|ssl|certificate/.test(
      e,
    )
  )
    return "The run cannot reach the master's git proxy. Check the master URL the node gives runs (VIBEM_RUN_MASTER_URL) and the run's network policy.";
  if (/no space left/.test(e)) return 'The node is out of disk space: free some (vibem node gc <node>).';
  return 'See the git error above; the remote and its credential are set in Project › Repos.';
}

async function cloneRepo(plan, repo) {
  const dir = repo.dir;
  if (existsSync(join(dir, '.git'))) return { name: repo.name, kept: true };
  mkdirSync(dir, { recursive: true });
  if (readdirSync(dir).length > 0) throw new CloneError(repo.name, `${dir} is not empty`);
  const started = Date.now();
  await git(repo.name, ['clone', '--quiet', '--no-checkout', '--origin', 'origin', repo.remote, dir]);
  const reference = repo.role === 'reference';
  let at = '';
  const warnings = [];
  if (repo.start && !reference) {
    if (repo.start.commit) {
      at = await revParse(repo.name, dir, repo.start.commit);
      // Not on any branch the remote advertises (a deleted branch): servers that allow it hand it out by id.
      if (!at) {
        await git(repo.name, ['fetch', '--quiet', 'origin', repo.start.commit], dir).catch(() => undefined);
        at = await revParse(repo.name, dir, repo.start.commit);
      }
      if (!at) throw new CloneError(repo.name, `commit ${repo.start.commit} was not found`);
    } else if (repo.start.branch) {
      at = await revParse(repo.name, dir, `refs/remotes/origin/${repo.start.branch}`);
    } else if (repo.start.tag) {
      await git(
        repo.name,
        ['fetch', '--quiet', 'origin', `+refs/tags/${repo.start.tag}:refs/tags/${repo.start.tag}`],
        dir,
      ).catch(() => undefined);
      at = await revParse(repo.name, dir, `refs/tags/${repo.start.tag}`);
    }
    if (!at && !repo.start.commit) {
      warnings.push(
        `${repo.name}: no ${repo.start.branch ? `branch ${repo.start.branch}` : `tag ${repo.start.tag}`}; it starts at ${repo.track}`,
      );
    }
  }
  if (repo.pushurl) await git(repo.name, ['config', 'remote.origin.pushurl', repo.pushurl], dir);
  let base;
  let missing = false;
  if (reference) {
    base = await revParse(repo.name, dir, `refs/remotes/origin/${repo.track}`);
    if (base) {
      await git(repo.name, ['checkout', '--quiet', '--detach', base], dir);
    } else {
      missing = true;
      warnings.push(
        `${repo.name}: reference branch ${repo.track} does not exist on the remote; ${repo.path ?? repo.name} is empty in this session`,
      );
    }
  } else {
    // An existing session branch on the remote (pushed by an earlier session) is continued.
    const existing = at ? '' : await revParse(repo.name, dir, `refs/remotes/origin/${plan.branch}`);
    base = at || existing || (await revParse(repo.name, dir, `refs/remotes/origin/${repo.track}`));
    if (base) {
      await git(repo.name, ['checkout', '--quiet', '--no-track', '-B', plan.branch, base], dir);
    } else {
      await git(repo.name, ['symbolic-ref', 'HEAD', `refs/heads/${plan.branch}`], dir);
      warnings.push(
        `${repo.name}: the remote has no ${repo.track} branch yet (empty repo); the session starts on a new branch without history and the merge creates ${repo.track}`,
      );
    }
  }
  if (repo.exclude?.length) {
    appendFileSync(join(dir, '.git', 'info', 'exclude'), `${repo.exclude.join('\n')}\n`);
  }
  for (const w of warnings) say(`warning ${w}`);
  return { name: repo.name, base: base ?? '', ...(missing ? { missing: true } : {}), ms: Date.now() - started };
}

async function main(path) {
  const t0 = Date.now();
  let plan;
  try {
    plan = JSON.parse(readFileSync(path, 'utf8'));
    if (plan.version !== 1 || !Array.isArray(plan.repos) || typeof plan.branch !== 'string')
      throw new Error('bad plan');
  } catch (err) {
    say(
      `failed 0 ${JSON.stringify({ repo: null, error: `unreadable clone plan ${path}: ${err.message}`, hint: 'A node bug: report it with the run id.' })}`,
    );
    return CLONE_FAILED_EXIT;
  }
  say(`started ${plan.repos.length} repo(s)`);
  try {
    for (const repo of plan.repos) say(`repo ${JSON.stringify(await cloneRepo(plan, repo))}`);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const repo = err instanceof CloneError ? err.repo : null;
    say(`failed ${Date.now() - t0} ${JSON.stringify({ repo, error, hint: hintFor(error) })}`);
    return CLONE_FAILED_EXIT;
  }
  say(`ok ${Date.now() - t0}`);
  return 0;
}

process.exitCode = await main(process.argv[2] ?? process.env.VIBEM_CLONE_PLAN ?? '');
