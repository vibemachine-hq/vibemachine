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
// - `pushurl` replaces `remote.origin.pushurl` (a dead URL or the proxy, as the node sets them today); with the proxy's also
//   `push.negotiate`.
// Markers on stderr (one line each): `vibem: clone: started <n> repo(s)`, `vibem: clone: repo <json>`,
// `vibem: clone: warning <text>`, `vibem: clone: ok <ms>`, `vibem: clone: failed <ms> <json {repo, error, hint}>`.
// Exit 0, or CLONE_FAILED_EXIT when a clone failed (the entrypoint then ends the container without the command).
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

const MARK = 'vibem: clone: ';
const CLONE_FAILED_EXIT = 86;
/**
 * No-progress timeout of one git command (VM-1560): git prints progress (`--progress`) while it receives a pack or
 * checks out files, so `VIBEM_CLONE_STALL_S` seconds (default 120) without a byte from git means the transfer stalled
 * (a dead connection never times out by itself: clones hung until the run was killed). git is then killed and the
 * clone fails with the stage it was in.
 */
const STALL_MS = Math.max(1, Number(process.env.VIBEM_CLONE_STALL_S) || 120) * 1000;
/**
 * Grace between a stall and the kill (VM-1569): the `stall` marker lets the node capture what the step is doing (git's
 * remote helper, its sockets) while git still hangs. `VIBEM_CLONE_SNAPSHOT_S` (default 5, 0 = kill at once).
 */
const SNAPSHOT_MS = Math.max(0, Number(process.env.VIBEM_CLONE_SNAPSHOT_S ?? 5) || 0) * 1000;
/** Hard cap of one git command, whatever its progress. */
const GIT_MAX_MS = 30 * 60_000;
/** At most one `progress` marker per this many ms while git moves (the node's own no-progress backstop reads them). */
const BEAT_MS = 15_000;

const say = (text) => process.stderr.write(`${MARK}${text}\n`);

class CloneError extends Error {
  constructor(repo, error) {
    super(error);
    this.repo = repo;
  }
}

/** Process groups of running git commands: killed with the script (a stop of the step must not leave git behind). */
const running = new Set();
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => {
    for (const pid of running) killGroup(pid);
    process.exit(128 + ({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }[sig] ?? 0));
  });
}
function killGroup(pid) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
}

/**
 * The stage a git command is in, from its progress output (VM-1560): `ref listing` until the server starts sending
 * (the ref advertisement and the negotiation), `pack` while objects come in, `checkout` while files are written.
 */
function stageOf(current, text) {
  if (/Updating files|Checking out files/.test(text)) return 'checkout';
  if (/Resolving deltas/.test(text)) return 'pack (resolving deltas)';
  if (/remote: (Enumerating|Counting|Compressing|Total)|Receiving objects/.test(text)) return 'pack';
  return current;
}

const STAGE_TEXT = {
  'ref listing':
    'listing the remote refs (no answer from the git proxy: a dead connection, or a long wait in its queue)',
  pack: 'receiving the pack',
  'pack (resolving deltas)': 'resolving deltas of the pack',
  checkout: 'checking out files',
};

/**
 * Runs git with a no-progress watchdog. `stage`: the stage it starts in (`ref listing` for network commands,
 * `checkout` for a checkout); network commands and checkouts get `--progress` so a moving transfer keeps printing.
 */
function git(repo, args, cwd, stage = 'local') {
  return new Promise((resolve, reject) => {
    const argv = cwd ? ['-C', cwd, ...args] : args;
    const child = spawn('git', argv, {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      // Its own process group: a stall kills git with its remote helper and index-pack.
      detached: true,
    });
    running.add(child.pid);
    let stdout = '';
    let stderr = '';
    let current = stage;
    let stalled = false;
    let lastBeat = 0;
    const started = Date.now();
    let timer;
    const arm = () => {
      // Stalled: git is killed after the snapshot grace, whatever it prints meanwhile.
      if (stalled) return;
      clearTimeout(timer);
      timer = setTimeout(
        () => {
          stalled = true;
          if (!SNAPSHOT_MS) return killGroup(child.pid);
          say(`stall ${JSON.stringify({ repo, stage: current })}`);
          timer = setTimeout(() => killGroup(child.pid), SNAPSHOT_MS);
        },
        Math.min(STALL_MS, Math.max(0, GIT_MAX_MS - (Date.now() - started))),
      );
    };
    arm();
    const beat = () => {
      if (stage === 'local') return;
      const now = Date.now();
      if (now - lastBeat < BEAT_MS) return;
      lastBeat = now;
      say(`progress ${JSON.stringify({ repo, stage: current })}`);
    };
    child.stdout.on('data', (c) => {
      if (stdout.length < 16 << 20) stdout += c;
      arm();
    });
    child.stderr.on('data', (c) => {
      const text = String(c);
      // Progress lines end with \r and repeat: keep only the last state of each, capped.
      stderr = (stderr + text).slice(-64 << 10);
      const next = stageOf(current, text);
      if (next !== current) {
        current = next;
        lastBeat = 0;
      }
      arm();
      beat();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      running.delete(child.pid);
      reject(new CloneError(repo, `git ${args[0]} could not start: ${err.message}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      running.delete(child.pid);
      if (stalled) {
        const s = Math.round(Math.min(STALL_MS, GIT_MAX_MS) / 1000);
        const over = Date.now() - started >= GIT_MAX_MS;
        return reject(
          new CloneError(
            repo,
            over
              ? `git ${args[0]} timed out after ${Math.round(GIT_MAX_MS / 60_000)} min (stage: ${current})`
              : `git ${args[0]} stalled: no progress for ${s} s while ${STAGE_TEXT[current] ?? current} (stage: ${current}); killed`,
          ),
        );
      }
      if (code === 0) return resolve(stdout.trim());
      const lines = stderr
        .split(/[\r\n]+/)
        .map((l) => l.trim())
        // Progress lines say nothing about the failure.
        .filter(
          (l) => l && !/^(remote: )?(Enumerating|Counting|Compressing|Receiving|Resolving|Updating|Total)\b/.test(l),
        );
      // The whole message (git's reason often comes first, its generic advice last), capped.
      const text = lines.join(' | ');
      reject(
        new CloneError(
          repo,
          (text.length > 800 ? `${text.slice(0, 800)}…` : text) ||
            `git ${args[0]} failed${signal ? ` (${signal})` : ` (exit ${code})`}`,
        ),
      );
    });
  });
}

/** The commit a ref names in `dir`, or '' when it does not exist. */
const revParse = (repo, dir, ref) =>
  git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], dir).catch(() => '');

/** What to tell the owner next to a failed clone. */
function hintFor(error) {
  const e = error.toLowerCase();
  if (/stalled: no progress|timed out after \d+ min \(stage/.test(e))
    return "git stopped making progress on the way to the master's git proxy (a dead connection, a stuck proxy or a stalled sidecar); the run can be retried. If clones stall on one node only, check that node's network to the master; VIBEM_CLONE_STALL_S sets the timeout.";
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
  await git(
    repo.name,
    ['clone', '--progress', '--no-checkout', '--origin', 'origin', repo.remote, dir],
    undefined,
    'ref listing',
  );
  const reference = repo.role === 'reference';
  let at = '';
  const warnings = [];
  if (repo.start && !reference) {
    if (repo.start.commit) {
      at = await revParse(repo.name, dir, repo.start.commit);
      // Not on any branch the remote advertises (a deleted branch): servers that allow it hand it out by id.
      if (!at) {
        await git(repo.name, ['fetch', '--progress', 'origin', repo.start.commit], dir, 'ref listing').catch((err) => {
          if (/stalled|timed out/.test(err.message)) throw err;
        });
        at = await revParse(repo.name, dir, repo.start.commit);
      }
      if (!at) throw new CloneError(repo.name, `commit ${repo.start.commit} was not found`);
    } else if (repo.start.branch) {
      at = await revParse(repo.name, dir, `refs/remotes/origin/${repo.start.branch}`);
    } else if (repo.start.tag) {
      await git(
        repo.name,
        ['fetch', '--progress', 'origin', `+refs/tags/${repo.start.tag}:refs/tags/${repo.start.tag}`],
        dir,
        'ref listing',
      ).catch((err) => {
        if (/stalled|timed out/.test(err.message)) throw err;
      });
      at = await revParse(repo.name, dir, `refs/tags/${repo.start.tag}`);
    }
    if (!at && !repo.start.commit) {
      warnings.push(
        `${repo.name}: no ${repo.start.branch ? `branch ${repo.start.branch}` : `tag ${repo.start.tag}`}; it starts at ${repo.track}`,
      );
    }
  }
  if (repo.pushurl) await git(repo.name, ['config', 'remote.origin.pushurl', repo.pushurl], dir);
  // Small pushes through the proxy after the remote moved on (VM-2959); only there (VM-3080, PROXY_PUSH_CONFIG of the node).
  if (/^https?:/.test(repo.pushurl ?? '')) await git(repo.name, ['config', 'push.negotiate', 'true'], dir);
  let base;
  let missing = false;
  if (reference) {
    base = await revParse(repo.name, dir, `refs/remotes/origin/${repo.track}`);
    if (base) {
      await git(repo.name, ['checkout', '--quiet', '--progress', '--detach', base], dir, 'checkout');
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
      await git(
        repo.name,
        ['checkout', '--quiet', '--progress', '--no-track', '-B', plan.branch, base],
        dir,
        'checkout',
      );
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
