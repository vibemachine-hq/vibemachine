/**
 * Terminals on a node (SPEC §14.1, task 480): a shell started with a TTY `docker exec` in a run's container or in a
 * managed container. Docker allocates the PTY, so the node needs no native module. Every terminal keeps the last
 * {@link TERMINAL_SCROLLBACK_BYTES} of output; clients (tunnel streams from the master) attach and detach at will and
 * get the scrollback first, so a page reload or a dropped connection loses nothing. A terminal ends when its shell
 * exits, when it is closed, or after `idle_minutes` without any attached client.
 * Host terminals (task 482) — the node's own shell, and shells in host-runtime runs — get their PTY from
 * {@link startHostPty} instead (no Docker).
 *
 * Flow control: output goes to every attached client; when one has more than its window unacknowledged, the exec
 * stream is paused (the shell blocks like on a slow real terminal) until that client catches up.
 */
import type { NodeTerminal, NodeTerminalOpenMessage } from '@vibem/shared';
import { TERMINAL_SCROLLBACK_BYTES, VIBEM_LABELS } from '@vibem/shared/node';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DockerApiError, type DockerEngine } from './docker/engine.js';
import { inspectedOwnLabels } from './docker/own-labels.js';
import { runContainerName } from './docker/runtime.js';
import type { Pty } from './host-pty.js';
import type { WorkspaceShell, WorkspaceShellEnd, WorkspaceShellSpec } from './runs.js';

export type TerminalSpec = NodeTerminalOpenMessage['terminal'];

/** An error carrying a tunnel/command error code (`not_found`, `forbidden`, `conflict`, `failed`). */
export class TerminalError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TerminalError';
  }
}

/** What an attached client receives. */
export interface TerminalSink {
  data(chunk: Buffer): void;
  /** The terminal ended (shell exited or closed). */
  end(): void;
}

/** The handle of an attached client. */
export interface TerminalAttachment {
  input(data: Buffer): void;
  resize(cols: number, rows: number): void;
  /** The client consumed `bytes` of output (credit). */
  ack(bytes: number): void;
  detach(): void;
}

export interface TerminalManagerOptions {
  engine: Pick<DockerEngine, 'json' | 'exec' | 'execTty' | 'resizeExec'>;
  now?: () => number;
  /** Unacknowledged output per client before the shell is paused (default 256 KiB). */
  window?: number;
  /** How often idle terminals are looked for (default 60 s; 0 = never, tests call {@link TerminalManager.reap}). */
  reapEveryMs?: number;
  scrollbackBytes?: number;
  /**
   * Where the ends of workspace terminals are kept until the master confirmed them (task 498, VM-2479): a node
   * shutdown closes them, and a restarted node (or master) still learns what they pushed. Without it they are kept in
   * memory only.
   */
  endedFile?: string;
  /** Checkout + container of a workspace terminal (task 481); without it kind `workspace` is `unsupported`. */
  shells?: (spec: WorkspaceShellSpec) => Promise<WorkspaceShell>;
  /**
   * Session shells of runs idle in their kept worktree here (task 490: a taken-over run has no container); without it
   * a run terminal needs the run's container.
   */
  runSessions?: {
    has(runId: string): boolean;
    shell(runId: string, id: string): Promise<WorkspaceShell>;
  };
  /**
   * Host terminals (task 482): a PTY on the node host. Without it kind `node` and host-run terminals are
   * `unsupported`.
   */
  host?: {
    start(spec: { cols: number; rows: number; cwd: string; env: Record<string, string>; user?: string }): Promise<Pty>;
    /** The node's own shell: off when the node disabled it (`VIBEM_HOST_TERMINAL=0`). */
    nodeShell: { enabled: boolean; cwd: string; root: boolean };
    /** A live host-runtime run on this node: its user and workspace, else null. */
    run(runId: string): { user: string; cwd: string } | null;
  };
  log?: (msg: string) => void;
}

interface Client {
  sink: TerminalSink;
  inflight: number;
}

interface Session {
  info: Omit<NodeTerminal, 'clients' | 'last_used_at'>;
  pty: Pty;
  scrollback: Buffer[];
  scrollbackSize: number;
  clients: Set<Client>;
  lastUsed: number;
  paused: boolean;
  ended: boolean;
  /** A workspace terminal's checkout + container, closed when the terminal ends. */
  shell?: WorkspaceShell;
  /** Being closed: its socket's errors are no failures. */
  closing?: boolean;
  /** The master asked for the close and waits for the result. */
  asked?: boolean;
  /** Commit, push and clean-up after the end of a terminal with a {@link shell}. */
  finishing?: Promise<TerminalEnd>;
  /** Container (id) and user of a Docker terminal's shell: where its history file is read (task 497). */
  exec?: { container: string; user?: string };
}

type TerminalEnd = WorkspaceShellEnd & { report?: string };

/** What a workspace terminal pushed when it ended (reported with `terminal.list` until confirmed, task 495, VM-2479). */
export interface EndedTerminal {
  id: string;
  /** Id of this report: the master confirms it with `ack` of a later `terminal.list`. */
  report?: string;
  /** The terminal's project (task 498: a restarted master no longer knows the terminal). */
  project_id?: string | null;
  pushed: WorkspaceShellEnd['pushed'];
  errors: string[];
  /** Not ended: its commit or a push failed, the checkout is kept for another try (VM-2274, VM-2300). */
  kept?: boolean;
  /** The master asked for this close: a master that cannot confirm reports is not told twice. */
  asked?: boolean;
}

/** Unconfirmed reports kept at most. */
const MAX_REPORTS = 100;

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * The shell: bash when the image has it, else sh; its pid is recorded so `close` can hang it up. Interactive, not a
 * login shell: `/etc/profile` would reset PATH and lose the session's data-dir tools and Nix profiles (task 494). In
 * the run image it goes through the image's entrypoint, which gives the session uid a passwd entry and a writable HOME
 * (task 207) — exec does not run the entrypoint by itself.
 */
const shellCommand = (id: string) => [
  '/bin/sh',
  '-c',
  `echo $$ > ${pidFile(id)} 2>/dev/null; e=${RUN_ENTRYPOINT}; [ -x "$e" ] || e=; ` +
    'export VIBEM_ENTRYPOINT_EXEC=1; command -v bash >/dev/null 2>&1 && exec $e bash -i; exec $e sh -i',
];
/** The run image's entrypoint (images/vibemachine-run). */
const RUN_ENTRYPOINT = '/usr/local/bin/vibem-run-entrypoint';
/** Shell environment of every terminal; PROMPT_DIRTRIM keeps bash prompts short in deep session paths. */
const SHELL_ENV: [string, string][] = [
  ['TERM', 'xterm-256color'],
  ['COLORTERM', 'truecolor'],
  ['LANG', 'C.UTF-8'],
  ['PROMPT_DIRTRIM', '2'],
];
const pidFile = (id: string) => `/tmp/.vibem-term-${id.toLowerCase()}.pid`;
/** The terminal's own bash history, appended after every command (task 497: commands → Dockerfile lines). */
const historyFile = (id: string) => `/tmp/.vibem-term-${id.toLowerCase()}.history`;
/** History lines {@link TerminalManager.history} returns at most. */
const HISTORY_LINES = 500;

export class TerminalManager {
  private readonly sessions = new Map<string, Session>();
  /** Ended terminals whose commit and push still run: a close that comes now waits for them. */
  private readonly finishing = new Map<string, Session>();
  /** Ends the master has not confirmed. `kept` ones are not on disk: the next node process tries and reports again. */
  private reports: (EndedTerminal & { report: string })[] = [];
  private readonly timer: NodeJS.Timeout | undefined;

  constructor(private readonly opts: TerminalManagerOptions) {
    if (opts.endedFile) {
      try {
        const saved = JSON.parse(readFileSync(opts.endedFile, 'utf8')) as unknown;
        if (Array.isArray(saved)) {
          for (const e of saved as EndedTerminal[]) {
            if (typeof e?.id === 'string' && Array.isArray(e.pushed) && Array.isArray(e.errors))
              // One saved by an older node has no report id yet.
              this.reports.push({ ...e, report: e.report ?? randomUUID() });
          }
        }
      } catch {
        // none yet (or unreadable: nothing to report)
      }
    }
    const every = opts.reapEveryMs ?? 60_000;
    if (every > 0) {
      this.timer = setInterval(() => void this.reap(), every);
      this.timer.unref?.();
    }
  }

  private get now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private view(s: Session): NodeTerminal {
    return { ...s.info, clients: s.clients.size, last_used_at: new Date(s.lastUsed).toISOString() };
  }

  list(): NodeTerminal[] {
    return [...this.sessions.values()].map((s) => this.view(s));
  }

  /**
   * The ends of workspace terminals for the answer to `terminal.list`; the master merges the branches of the `ended`
   * ones (task 495). `kept` ones (VM-2274) are apart: a master that does not know the field must not close them.
   * `ack` names the reports the master has handled; the others are answered again, so a lost answer loses nothing
   * (VM-2479). An older master sends no `ack`: it gets each report once, without the closes it asked for itself.
   */
  takeReports(ack?: readonly string[]): { ended: EndedTerminal[]; kept: EndedTerminal[] } {
    const before = this.reports;
    let out: EndedTerminal[];
    if (ack) {
      this.reports = before.filter((r) => !ack.includes(r.report));
      out = this.reports;
    } else {
      this.reports = [];
      out = before.filter((r) => !r.asked);
    }
    if (this.reports.length !== before.length) this.saveEnded();
    const view = out.map(({ asked: _asked, ...r }) => r);
    return { ended: view.filter((r) => !r.kept), kept: view.filter((r) => r.kept) };
  }

  /** A workspace terminal ended or was salvaged after a restart; replaces an earlier report of it (`kept`). */
  reportEnded(end: EndedTerminal): string {
    const report = randomUUID();
    this.reports = [...this.reports.filter((r) => r.id !== end.id), { ...end, report }].slice(-MAX_REPORTS);
    this.saveEnded();
    return report;
  }

  private saveEnded(): void {
    const file = this.opts.endedFile;
    if (!file) return;
    try {
      const ended = this.reports.filter((r) => !r.kept);
      if (ended.length === 0) {
        rmSync(file, { force: true });
        return;
      }
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(`${file}.tmp`, JSON.stringify(ended), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch (err) {
      this.opts.log?.(`ended terminals could not be saved: ${(err as Error).message}`);
    }
  }

  async open(spec: TerminalSpec): Promise<NodeTerminal> {
    const existing = this.sessions.get(spec.id);
    if (existing) return this.view(existing);
    if (spec.kind === 'node' || (spec.kind === 'run' && spec.run_id && this.opts.host?.run(spec.run_id))) {
      return this.openHost(spec);
    }
    if (spec.kind === 'run' && spec.run_id && this.opts.runSessions?.has(spec.run_id)) {
      // A taken-over run (task 490): a session shell on its kept worktree — asked for, or the agent's container is gone.
      if (spec.session) return this.openSession(spec, spec.run_id);
      try {
        return await this.openIn(spec, undefined);
      } catch (err) {
        if (!(err instanceof TerminalError && (err.code === 'not_found' || err.code === 'conflict'))) throw err;
        return this.openSession(spec, spec.run_id);
      }
    }
    if (spec.kind !== 'workspace') return this.openIn(spec, undefined);
    if (!spec.workspace) throw new TerminalError('bad_request', 'a workspace terminal needs its workspace');
    if (!this.opts.shells) throw new TerminalError('unsupported', 'this node has no workspace terminals');
    const shell = await this.opts
      .shells({
        id: spec.id,
        ...spec.workspace,
        ...(spec.network ? { network: spec.network } : {}),
        // An owner root shell (task 533) needs a container that grants root its usual capabilities.
        ...(isRootUser(spec.user) ? { root: true } : {}),
      })
      .catch((err: Error) => {
        // The account is held by a run or another terminal (task 496): a conflict, not a failure.
        if (/is in use by another session/.test(err.message)) throw new TerminalError('conflict', err.message);
        throw new TerminalError('failed', `the workspace could not be prepared: ${err.message}`);
      });
    return this.openShell(spec, shell);
  }

  private async openSession(spec: TerminalSpec, runId: string): Promise<NodeTerminal> {
    const shell = await this.opts.runSessions!.shell(runId, spec.id).catch((err: Error) => {
      throw new TerminalError('failed', `the run's session shell could not be started: ${err.message}`);
    });
    return this.openShell(spec, shell);
  }

  private async openShell(spec: TerminalSpec, shell: WorkspaceShell): Promise<NodeTerminal> {
    try {
      return await this.openIn(spec, shell);
    } catch (err) {
      await shell.close().catch(() => undefined);
      throw err;
    }
  }

  private async openIn(spec: TerminalSpec, shell: WorkspaceShell | undefined): Promise<NodeTerminal> {
    const target = shell ? shell.container : spec.kind === 'run' ? runContainerName(spec.run_id ?? '') : spec.container;
    if (!target || (spec.kind === 'run' && !spec.run_id)) {
      throw new TerminalError('bad_request', 'a run terminal needs run_id, a container terminal a container');
    }
    let inspect: {
      Id: string;
      Image?: string;
      Name?: string;
      State?: { Running?: boolean };
      Config?: { Labels?: Record<string, string> | null };
    };
    try {
      inspect = await this.opts.engine.json('GET', `/containers/${encodeURIComponent(target)}/json`);
    } catch (err) {
      if (err instanceof DockerApiError && err.status === 404) {
        throw new TerminalError(
          'not_found',
          spec.kind === 'run' ? `run ${spec.run_id} has no container on this node` : `container ${target} not found`,
        );
      }
      throw new TerminalError('failed', (err as Error).message);
    }
    const labels = await inspectedOwnLabels(this.opts.engine, inspect);
    if (labels[VIBEM_LABELS.managed] !== 'true' && !(spec.kind === 'container' && spec.allow_unmanaged)) {
      throw new TerminalError('forbidden', `container ${target} is not managed by VibeMachine`);
    }
    if (!inspect.State?.Running) throw new TerminalError('conflict', `container ${target} is not running`);
    const runLabel = labels[VIBEM_LABELS.run]?.toUpperCase();
    // A workspace container carries the terminal id as its run label: it belongs to no run (a session shell to its run).
    const runId = shell
      ? spec.kind === 'run'
        ? spec.run_id
        : null
      : spec.kind === 'run'
        ? spec.run_id
        : runLabel && ULID.test(runLabel) && labels[VIBEM_LABELS.kind] !== 'terminal'
          ? runLabel
          : null;
    const projectLabel = labels[VIBEM_LABELS.project]?.toUpperCase();
    const user = spec.user ?? shell?.user;
    const { execId, socket } = await this.opts.engine
      .execTty(inspect.Id, shellCommand(spec.id), {
        ...(user ? { user } : {}),
        env: [
          ...Object.entries(shell?.env ?? {}),
          ...SHELL_ENV,
          ['HISTFILE', historyFile(spec.id)],
          ['PROMPT_COMMAND', 'history -a'],
        ].map(([k, v]) => `${k}=${v}`),
        cols: spec.cols,
        rows: spec.rows,
      })
      .catch((err: Error) => {
        throw new TerminalError('failed', err.message);
      });
    const engine = this.opts.engine;
    const file = pidFile(spec.id);
    const pty: Pty = {
      socket,
      resize: (cols, rows) => engine.resizeExec(execId, cols, rows),
      // SIGHUP to the shell's process group (best effort), then the exec connection is dropped.
      hangUp: async () => {
        await engine
          .exec(
            inspect.Id,
            [
              'sh',
              '-c',
              `p=$(cat ${file} 2>/dev/null) && { kill -HUP -"$p" 2>/dev/null || kill -HUP "$p"; }; rm -f ${file}`,
            ],
            user ? { user } : {},
          )
          .catch(() => undefined);
        socket.destroy();
      },
    };
    return this.track(
      spec,
      pty,
      {
        exec: { container: inspect.Id, ...(user ? { user } : {}) },
        run_id: runId,
        project_id: projectLabel && ULID.test(projectLabel) ? projectLabel : null,
        container: (inspect.Name ?? target).replace(/^\//, ''),
        root: isRootUser(user),
      },
      shell,
    );
  }

  /** The node's own shell (kind `node`) or a shell as a host-runtime run's user in its workspace. */
  private async openHost(spec: TerminalSpec): Promise<NodeTerminal> {
    const host = this.opts.host;
    if (!host) throw new TerminalError('unsupported', 'this node has no host terminals (util-linux script missing)');
    const run = spec.kind === 'run' && spec.run_id ? host.run(spec.run_id) : null;
    if (spec.kind === 'node' && !host.nodeShell.enabled) {
      throw new TerminalError('forbidden', 'the node shell is disabled on this node (VIBEM_HOST_TERMINAL=0)');
    }
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      ...(process.env.HOME && !run ? { HOME: process.env.HOME } : {}),
      ...Object.fromEntries(SHELL_ENV),
    };
    const pty = await host
      .start({
        cols: spec.cols,
        rows: spec.rows,
        cwd: run ? run.cwd : host.nodeShell.cwd,
        env,
        ...(run ? { user: run.user } : {}),
      })
      .catch((err: Error) => {
        throw new TerminalError('failed', err.message);
      });
    return this.track(spec, pty, {
      run_id: run ? spec.run_id : null,
      project_id: null,
      container: run ? `host run ${spec.run_id!.slice(-6).toLowerCase()}` : 'host',
      root: run ? run.user.startsWith('0:') : host.nodeShell.root,
    });
  }

  private track(
    spec: TerminalSpec,
    pty: Pty,
    where: Pick<NodeTerminal, 'run_id' | 'project_id' | 'container'> & {
      root: boolean;
      exec?: { container: string; user?: string };
    },
    shell?: WorkspaceShell,
  ): NodeTerminal {
    const { exec, ...place } = where;
    const now = this.now;
    const socket = pty.socket;
    const session: Session = {
      info: {
        id: spec.id,
        kind: spec.kind,
        ...place,
        cols: spec.cols,
        rows: spec.rows,
        idle_minutes: spec.idle_minutes,
        started_at: new Date(now).toISOString(),
        branch: spec.workspace?.branch ?? null,
        ...(spec.workspace?.account ? { account: spec.workspace.account.name ?? spec.workspace.account.id } : {}),
      },
      pty,
      scrollback: [],
      scrollbackSize: 0,
      clients: new Set(),
      lastUsed: now,
      paused: false,
      ended: false,
      ...(shell ? { shell } : {}),
      ...(exec ? { exec } : {}),
    };
    this.sessions.set(spec.id, session);
    socket.on('data', (chunk: Buffer) => this.output(session, chunk));
    socket.on('end', () => this.ended(session));
    socket.on('close', () => this.ended(session));
    socket.on('error', (err) => {
      // Destroying the socket ourselves (close, or after the shell's exit) surfaces as an AbortError: not a failure.
      if (!session.closing && !session.ended) this.opts.log?.(`terminal ${spec.id}: ${err.message}`);
      this.ended(session);
    });
    return this.view(session);
  }

  /**
   * The commands typed in a Docker terminal's shell (task 497): its bash history file (appended after every command),
   * last {@link HISTORY_LINES} lines. Host terminals and shells without bash have none (`[]`).
   */
  async history(id: string): Promise<{ lines: string[] }> {
    const s = this.sessions.get(id);
    if (!s || s.ended) throw new TerminalError('not_found', `terminal ${id} not found`);
    if (!s.exec) return { lines: [] };
    const out = await this.opts.engine
      .exec(
        s.exec.container,
        ['sh', '-c', `tail -n ${HISTORY_LINES} "$1" 2>/dev/null || true`, 'vibem-history', historyFile(id)],
        s.exec.user ? { user: s.exec.user } : {},
      )
      .catch((err: Error) => {
        throw new TerminalError('failed', err.message);
      });
    // bash writes `#<epoch>` lines when HISTTIMEFORMAT is set; they are not commands.
    return { lines: out.split('\n').filter((l) => l.trim() !== '' && !/^#\d+$/.test(l)) };
  }

  /** Attaches a client: it gets the scrollback at once, then the live output. */
  attach(id: string, sink: TerminalSink): TerminalAttachment {
    const s = this.sessions.get(id);
    if (!s || s.ended) throw new TerminalError('not_found', `terminal ${id} not found`);
    const client: Client = { sink, inflight: 0 };
    s.clients.add(client);
    s.lastUsed = this.now;
    for (const chunk of s.scrollback) this.send(s, client, chunk);
    return {
      input: (data) => {
        if (!s.ended && s.clients.has(client) && data.length > 0) s.pty.socket.write(data);
      },
      resize: (cols, rows) => {
        if (s.ended || !s.clients.has(client)) return;
        s.info.cols = cols;
        s.info.rows = rows;
        void s.pty.resize(cols, rows).catch(() => undefined);
      },
      ack: (bytes) => {
        client.inflight = Math.max(0, client.inflight - bytes);
        this.maybeResume(s);
      },
      detach: () => {
        if (!s.clients.delete(client)) return;
        s.lastUsed = this.now;
        this.maybeResume(s);
      },
    };
  }

  /**
   * Ends a terminal for the master; a workspace terminal also pushes its branch where it got commits (`pushed`,
   * `errors`). The result is a report as well (`report`): the master may not hear this answer.
   */
  close(id: string): Promise<{ closed: boolean } & Partial<TerminalEnd>> {
    return this.end(id, true);
  }

  private async end(id: string, asked: boolean): Promise<{ closed: boolean } & Partial<TerminalEnd>> {
    // Also one that already ended and still pushes: its result is the answer.
    const s = this.sessions.get(id) ?? this.finishing.get(id);
    if (!s) return { closed: false };
    if (asked) s.asked = true;
    s.closing = true;
    await this.hangUp(s);
    this.ended(s);
    return { closed: true, ...(await s.finishing) };
  }

  /** Closes terminals nobody used for their idle time; returns their ids. */
  async reap(): Promise<string[]> {
    const now = this.now;
    const idle = [...this.sessions.values()].filter(
      (s) => s.clients.size === 0 && now - s.lastUsed >= s.info.idle_minutes * 60_000,
    );
    for (const s of idle) await this.end(s.info.id, false).catch(() => undefined); // logged by ended()
    return idle.map((s) => s.info.id);
  }

  /**
   * Ends every terminal (node shutdown): workspace terminals commit what was left and push their branch like on a
   * close (task 498), and are reported to the master with the next list — also by the next node process. Waits for
   * those that were ending already.
   */
  async closeAll(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    // A failure is logged by ended(); the next node process salvages the checkout.
    for (const id of [...this.finishing.keys(), ...this.sessions.keys()]) {
      await this.end(id, false).catch(() => undefined);
    }
  }

  private async hangUp(s: Session): Promise<void> {
    if (s.ended) return;
    await s.pty.hangUp().catch(() => undefined);
    s.pty.socket.destroy();
  }

  private output(s: Session, chunk: Buffer): void {
    s.scrollback.push(chunk);
    s.scrollbackSize += chunk.length;
    const max = this.opts.scrollbackBytes ?? TERMINAL_SCROLLBACK_BYTES;
    while (s.scrollbackSize > max && s.scrollback.length > 0) {
      const first = s.scrollback[0]!;
      const over = s.scrollbackSize - max;
      if (first.length <= over) {
        s.scrollback.shift();
        s.scrollbackSize -= first.length;
      } else {
        s.scrollback[0] = first.subarray(over);
        s.scrollbackSize -= over;
      }
    }
    for (const c of s.clients) this.send(s, c, chunk);
  }

  private send(s: Session, client: Client, chunk: Buffer): void {
    client.inflight += chunk.length;
    client.sink.data(chunk);
    if (!s.paused && client.inflight >= (this.opts.window ?? 256 * 1024)) {
      s.paused = true;
      s.pty.socket.pause();
    }
  }

  private maybeResume(s: Session): void {
    if (!s.paused) return;
    const window = this.opts.window ?? 256 * 1024;
    for (const c of s.clients) if (c.inflight >= window) return;
    s.paused = false;
    s.pty.socket.resume();
  }

  private ended(s: Session): void {
    if (s.ended) return;
    s.ended = true;
    if (this.sessions.get(s.info.id) === s) this.sessions.delete(s.info.id);
    s.pty.socket.destroy();
    for (const c of s.clients) c.sink.end();
    s.clients.clear();
    // The shell exited on its own (or was closed): push the branch, stop the container, remove the checkout.
    if (!s.shell) return;
    this.finishing.set(s.info.id, s);
    s.finishing = this.finish(s, s.shell);
    s.finishing
      .catch((err: Error) => this.opts.log?.(`terminal ${s.info.id}: closing the workspace failed: ${err.message}`))
      .finally(() => this.finishing.delete(s.info.id));
  }

  /**
   * A workspace terminal's end becomes a report, whoever ended it. One whose clean-up failed is not reported: the
   * master would take it for closed and refuse the salvage its credentials.
   */
  private async finish(s: Session, shell: WorkspaceShell): Promise<TerminalEnd> {
    const { id, kind, project_id } = s.info;
    const end = await shell.close();
    for (const p of end.pushed) this.opts.log?.(`terminal ${id}: pushed ${p.branch} of ${p.repo}`);
    for (const e of end.errors) this.opts.log?.(`terminal ${id}: ${e}`);
    if (kind !== 'workspace') return end;
    return { ...end, report: this.reportEnded({ id, project_id, ...end, ...(s.asked ? { asked: true } : {}) }) };
  }
}

/** How long a node stop waits for its terminals to commit and push (task 498); the rest is salvaged on the next start. */
export const TERMINAL_CLOSE_ON_STOP_MS = 20_000;

/** Closes every terminal on node stop, at most `timeoutMs`; never throws. */
export async function closeTerminals(
  terminals: { closeAll?: () => Promise<void> } | undefined,
  log: (msg: string) => void,
  timeoutMs = TERMINAL_CLOSE_ON_STOP_MS,
): Promise<void> {
  if (!terminals?.closeAll) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    terminals.closeAll().catch((err: Error) => log(`closing terminals failed: ${err.message}`)),
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        log('terminals still closing at node stop; leftovers are salvaged on the next start');
        resolve();
      }, timeoutMs);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
}

/** `0`, `root`, `0:0`, `root:root`: the shell runs as uid 0. */
function isRootUser(user: string | null | undefined): boolean {
  return user === '0' || user === 'root' || /^(?:0|root):/.test(user ?? '');
}
