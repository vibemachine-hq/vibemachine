/**
 * Clone plan of a run (task VM-951, part of VM-805): what the run container's clone step
 * (`images/vibemachine-run/vibem-clone.mjs`, run by the entrypoint before the command) clones, and the markers it
 * prints. The node writes the plan into the session's read-only meta dir and passes its path as `VIBEM_CLONE_PLAN`;
 * the run clones every repo itself, fresh from the remote with its own read credentials (the session git config sends
 * it through the master's git proxy), so no node mirror, alternates file or other run's checkout is involved.
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Exit code of the clone step when a clone failed (the command did not run). */
export const CLONE_FAILED_EXIT = 86;
export const CLONE_MARKER = 'vibem: clone: ';
export const CLONE_PLAN_FILE = 'clone-plan.json';

export interface ClonePlanRepo {
  name: string;
  role: 'workspace' | 'code' | 'reference';
  /** Absolute path inside the container (the session dir is mounted at the same path). */
  dir: string;
  /** Path relative to the workspace (code and reference repos), for messages. */
  path?: string;
  /** The record URL; the session git config rewrites it to the proxy and supplies the credential. */
  remote: string;
  /** `merge_to` of a code/workspace repo, `default_branch` of a reference repo. */
  track: string;
  /** Where the session starts (a deployment's source, VM-255): one of a commit, a branch or a tag. */
  start?: { commit?: string; branch?: string; tag?: string };
  /** `remote.origin.pushurl` to set: a dead URL or the master's proxy (VM-806). */
  pushurl?: string;
  /** Lines appended to `.git/info/exclude` (nested repos, attachments, generated rule files). */
  exclude?: string[];
}

export interface ClonePlan {
  version: 1;
  /** The session branch (`vibem/run-<id>`, chats `vibem/chat-<id>`). */
  branch: string;
  /** Workspace first; the other repos live inside its directory. */
  repos: ClonePlanRepo[];
}

/** Writes the plan into the meta dir and returns its path (the value of `VIBEM_CLONE_PLAN`). */
export async function writeClonePlan(metaDir: string, plan: ClonePlan): Promise<string> {
  const ordered = [
    ...plan.repos.filter((r) => r.role === 'workspace'),
    ...plan.repos.filter((r) => r.role !== 'workspace'),
  ];
  const path = join(metaDir, CLONE_PLAN_FILE);
  await writeFile(path, `${JSON.stringify({ ...plan, repos: ordered }, null, 2)}\n`);
  return path;
}

/** One cloned (or kept) repo as the clone step reports it. */
export interface ClonedRepo {
  name: string;
  /** The commit the session branch starts at; '' = unborn (empty remote). */
  base?: string;
  /** A reference repo whose branch the remote lacks (its directory stays empty). */
  missing?: boolean;
  /** Kept from an earlier start of the session (resume). */
  kept?: boolean;
  ms?: number;
}

export type CloneEvent =
  | { kind: 'started'; repos: number }
  | { kind: 'repo'; repo: ClonedRepo }
  | { kind: 'warning'; text: string }
  /** git is moving (at most every 15 s) and the stage it is in (VM-1560): `ref listing`, `pack`, `checkout`. */
  | { kind: 'progress'; repo: string | null; stage: string }
  /**
   * The clone script's watchdog found git stalled (VM-1569) and kills it after a short grace: the node captures its stall
   * snapshot meanwhile.
   */
  | { kind: 'stall'; repo: string | null; stage: string }
  | { kind: 'ok'; ms: number }
  | {
      kind: 'failed';
      ms: number;
      repo: string | null;
      error: string;
      hint: string;
      /** The node's stall snapshot (VM-1569), added to a stalled clone's `failed` marker by the node. */
      snapshot?: string;
    };

/**
 * Where a line's clone marker starts, or -1 (VM-2003): only at the start of the line or right after a carriage return
 * (git's `\r` progress shares the step's stderr line). A marker quoted inside other output — a tool result showing a
 * file, the agent's text in a JSON stream line — is not one.
 */
export function cloneMarkerAt(line: string): number {
  const text = line.replace(/\r+$/, '');
  const at = text.lastIndexOf('\r') + 1;
  return text.startsWith(CLONE_MARKER, at) ? at : -1;
}

/** A clone step marker line, or undefined for any other line (the command's own output). */
export function parseCloneLine(line: string): CloneEvent | undefined {
  const at = cloneMarkerAt(line);
  if (at < 0) return undefined;
  const rest = line.slice(at + CLONE_MARKER.length).trim();
  const space = rest.indexOf(' ');
  const word = space < 0 ? rest : rest.slice(0, space);
  const tail = space < 0 ? '' : rest.slice(space + 1);
  try {
    switch (word) {
      case 'started':
        return { kind: 'started', repos: Number.parseInt(tail, 10) || 0 };
      case 'repo': {
        const repo = JSON.parse(tail) as ClonedRepo;
        return typeof repo.name === 'string' ? { kind: 'repo', repo } : undefined;
      }
      case 'warning':
        return { kind: 'warning', text: tail };
      case 'progress':
      case 'stall': {
        const info = JSON.parse(tail) as { repo?: string | null; stage?: string };
        return { kind: word, repo: info.repo ?? null, stage: String(info.stage ?? '') };
      }
      case 'ok':
        return { kind: 'ok', ms: Number.parseInt(tail, 10) || 0 };
      case 'failed': {
        const sp = tail.indexOf(' ');
        const info = JSON.parse(tail.slice(sp + 1)) as {
          repo?: string | null;
          error?: string;
          hint?: string;
          snapshot?: unknown;
        };
        return {
          kind: 'failed',
          ms: Number.parseInt(tail.slice(0, sp), 10) || 0,
          repo: info.repo ?? null,
          error: String(info.error ?? 'clone failed'),
          hint: String(info.hint ?? ''),
          ...(typeof info.snapshot === 'string' && info.snapshot ? { snapshot: info.snapshot } : {}),
        };
      }
      default:
        return undefined;
    }
  } catch {
    return undefined;
  }
}

/** The run's failure reason for a failed clone step. */
export function cloneFailureReason(ev: Extract<CloneEvent, { kind: 'failed' }>): string {
  return `clone failed${ev.repo ? ` (${ev.repo})` : ''}: ${ev.error}`;
}

/**
 * Follows a run's output for the clone step (task VM-951): reports it as the run's `workspace` step (started, then ok
 * with the cloned repos and warnings, or failed with the git error and a fix hint) and remembers a failure for the
 * run's outcome. `feed` returns true for a marker line (not part of the transcript).
 */
export class CloneStepTracker {
  readonly repos: ClonedRepo[] = [];
  readonly warnings: string[] = [];
  failure: string | undefined;
  /** The step announced itself (a run image without it prints no marker at all). */
  started = false;

  constructor(
    private readonly report: (
      state: 'started' | 'ok' | 'warn' | 'failed',
      extra: { detail?: string; output?: string; ms?: number },
    ) => void,
  ) {}

  feed(line: string): boolean {
    const ev = parseCloneLine(line);
    if (!ev) return false;
    switch (ev.kind) {
      case 'started':
        this.started = true;
        this.report('started', { detail: `cloning ${ev.repos} repo(s) in the container` });
        break;
      case 'repo':
        this.repos.push(ev.repo);
        break;
      case 'warning':
        this.warnings.push(ev.text);
        break;
      case 'progress':
      case 'stall':
        break;
      case 'ok': {
        const cloned = this.repos.filter((r) => !r.kept);
        const kept = this.repos.filter((r) => r.kept);
        const parts = [
          cloned.length
            ? `cloned ${cloned.map((r) => `${r.name}${r.ms !== undefined ? ` (${(r.ms / 1000).toFixed(1)} s)` : ''}`).join(', ')}`
            : '',
          kept.length ? `kept ${kept.map((r) => r.name).join(', ')}` : '',
        ].filter(Boolean);
        this.report(this.warnings.length ? 'warn' : 'ok', {
          detail: parts.join('; ') || 'nothing to clone',
          ms: ev.ms,
          ...(this.warnings.length ? { output: this.warnings.join('\n') } : {}),
        });
        break;
      }
      case 'failed':
        this.failure = cloneFailureReason(ev);
        this.report('failed', {
          detail: this.failure,
          output: [ev.error, ev.hint, ev.snapshot].filter(Boolean).join('\n'),
          ms: ev.ms,
        });
        break;
    }
    return true;
  }
}

/**
 * The reason of a clone step that exited non-zero without its own `failed` marker (and not stopped by its run or the
 * node's watchdog, which name themselves). 143/137 are a stop from outside the step (VM-1568: the master's orphan
 * auto-stop killed clones of active runs as "run unknown"), not a remote or credential problem: say so.
 */
export function cloneExitReason(code: number | null, output: readonly string[]): string {
  const tail = output.length ? `: ${output.slice(-5).join(' | ')}` : '';
  if (code === 143 || code === 137) {
    const how = code === 143 ? 'SIGTERM' : 'SIGKILL';
    return (
      `clone failed: the clone container was stopped from outside the clone step (exit ${code}, ${how}) — ` +
      `by a docker stop on the node, the master's orphan auto-stop (activity: docker.orphan_stopped)` +
      `${code === 137 ? ' or the out-of-memory killer' : ''}; not a remote or credential error${tail}`
    );
  }
  return `clone failed: the clone step exited with ${code ?? 'a signal'}${tail}`;
}

/** No-progress limits of a clone step on the node (VM-1560), behind the clone script's own watchdog. */
export interface CloneWatchLimits {
  /** Until the step's first marker (container start, secrets, the entrypoint). Default 5 min. */
  startMs?: number;
  /**
   * Silence after a `progress` marker (a clone script that reports progress beats every 15 s while git moves, and kills
   * git itself after `VIBEM_CLONE_STALL_S` = 120 s without progress). Default 4 min.
   */
  idleMs?: number;
  /** Silence of a clone step that never reported progress (a run image older than VM-1560). Default 35 min. */
  legacyIdleMs?: number;
  /** Budget of the stall snapshot (VM-1569) before the step is stopped. Default 5 s. */
  snapshotMs?: number;
}

export const CLONE_WATCH_DEFAULTS: Required<CloneWatchLimits> = {
  startMs: 5 * 60_000,
  idleMs: 4 * 60_000,
  legacyIdleMs: 35 * 60_000,
  snapshotMs: 5000,
};

/**
 * Set by a clone runner once its step runs (VM-1569): captures what the step's container or process tree is doing
 * (`captureCloneSnapshot` in clone-snapshot.ts). The watchdog calls it when the step stalls, before it is stopped.
 */
export interface CloneProbe {
  snapshot?: () => Promise<string>;
}

type CloneRunner<R extends { signal: AbortSignal; probe?: CloneProbe }> = (
  req: R,
  line: (text: string) => void,
) => Promise<number | null>;

const STALL_HINT =
  "The clone stalled (a dead connection to the master's git proxy, a stuck sidecar or Docker); the run can be retried. If it repeats on one node, check that node's network to the master.";

/** A `failed` marker line with the snapshot added to its JSON (the line unchanged when it does not parse). */
function withSnapshot(text: string, snapshot: string): string {
  const at = cloneMarkerAt(text);
  if (at < 0 || !text.startsWith(`${CLONE_MARKER}failed `, at)) return text;
  const rest = text.slice(at + CLONE_MARKER.length + 'failed '.length);
  const sp = rest.indexOf(' ');
  try {
    const info = JSON.parse(rest.slice(sp + 1)) as Record<string, unknown>;
    return `${text.slice(0, at)}${CLONE_MARKER}failed ${rest.slice(0, sp)} ${JSON.stringify({ ...info, snapshot })}`;
  } catch {
    return text;
  }
}

/**
 * A clone step with the node's no-progress backstop (VM-1560): clones hung until the run was killed (exit 143 after
 * ~11 min) and every later clone with them. When the step stays silent past its limit the wrapper aborts it (the
 * container is stopped, the host process killed) and feeds a `failed` marker naming the repo and stage it was last in,
 * so the run fails at once with that reason. The caller's own signal still stops it as before.
 *
 * Stall snapshot (VM-1569): before that stop, and when the clone script reports a `stall` (it kills git after a short
 * grace), the runner's {@link CloneProbe} captures what the step is doing; the text joins the step's `failed` marker.
 * The capture is bounded by `snapshotMs`; a failing capture only goes to `log`.
 */
export function watchCloneStep<R extends { signal: AbortSignal; probe?: CloneProbe }>(
  runner: CloneRunner<R>,
  limits: CloneWatchLimits = {},
  now: () => number = Date.now,
  log?: (msg: string) => void,
): CloneRunner<R> {
  const l = { ...CLONE_WATCH_DEFAULTS, ...limits };
  return async (req, line) => {
    const t0 = now();
    const ctl = new AbortController();
    const probe: CloneProbe = {};
    const forward = () => ctl.abort(req.signal.reason);
    if (req.signal.aborted) forward();
    else req.signal.addEventListener('abort', forward, { once: true });
    let started = false;
    let progress = false;
    let ended = false;
    let repo: string | null = null;
    let stage = '';
    let failure: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let snapshot: Promise<string | undefined> | undefined;
    /** The step's own `failed` marker, held until the snapshot it waits for is there. */
    let held: string | undefined;
    const capture = (): Promise<string | undefined> => {
      if (snapshot) return snapshot;
      const take = probe.snapshot;
      if (!take) return (snapshot = Promise.resolve(undefined));
      let budget: ReturnType<typeof setTimeout> | undefined;
      snapshot = Promise.race([
        Promise.resolve()
          .then(take)
          .catch((err: unknown) => {
            log?.(`clone stall snapshot failed: ${(err as Error)?.message ?? String(err)}`);
            return undefined;
          }),
        new Promise<undefined>((r) => {
          // A little over the capture's own budget: it reports parts that did not answer itself.
          budget = setTimeout(() => {
            log?.(`clone stall snapshot: no answer within ${l.snapshotMs + 1000} ms`);
            r(undefined);
          }, l.snapshotMs + 1000);
          budget.unref?.();
        }),
      ]).finally(() => clearTimeout(budget));
      return snapshot;
    };
    const arm = () => {
      clearTimeout(timer);
      const ms = !started ? l.startMs : progress ? l.idleMs : l.legacyIdleMs;
      timer = setTimeout(() => {
        const s = Math.round(ms / 1000);
        const where = repo
          ? stage
            ? `${repo}, stage: ${stage}`
            : repo
          : stage
            ? `stage: ${stage}`
            : 'no repo started';
        failure = !started
          ? `the clone step did not start: no output for ${s} s (container start, session secrets or the entrypoint hung)`
          : `the clone step made no progress for ${s} s (${where}); stopped`;
        const reason = new Error(failure);
        // Snapshot first, then the stop: the processes and sockets are what the stall looked like.
        void capture().then(() => ctl.abort(reason));
      }, ms);
      timer.unref?.();
    };
    arm();
    try {
      const code = await runner({ ...req, signal: ctl.signal, probe }, (text) => {
        if (ended) return;
        const ev = parseCloneLine(text);
        if (ev?.kind === 'started') started = true;
        else if (ev?.kind === 'progress') {
          progress = started = true;
          repo = ev.repo;
          stage = ev.stage;
        } else if (ev?.kind === 'stall') {
          void capture();
        } else if (ev?.kind === 'repo') {
          repo = null;
          stage = '';
        } else if (ev?.kind === 'ok' || ev?.kind === 'failed') {
          ended = true;
          if (ev.kind === 'failed' && snapshot) {
            held = text;
            return;
          }
        }
        if (!failure) arm();
        line(text);
      });
      if (held !== undefined) {
        const snap = await capture();
        line(snap ? withSnapshot(held, snap) : held);
        return code;
      }
      if (failure && !ended) {
        const snap = await capture();
        line(
          `${CLONE_MARKER}failed ${now() - t0} ${JSON.stringify({
            repo,
            error: failure,
            hint: STALL_HINT,
            ...(snap ? { snapshot: snap } : {}),
          })}`,
        );
        return CLONE_FAILED_EXIT;
      }
      return code;
    } finally {
      clearTimeout(timer);
      req.signal.removeEventListener('abort', forward);
    }
  };
}
