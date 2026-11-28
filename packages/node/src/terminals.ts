/**
 * Terminals on a node (SPEC §14.1, task 480): a shell started with a TTY `docker exec` in a run's container or in a
 * managed container. Docker allocates the PTY, so the node needs no native module. Every terminal keeps the last
 * {@link TERMINAL_SCROLLBACK_BYTES} of output; clients (tunnel streams from the master) attach and detach at will and
 * get the scrollback first, so a page reload or a dropped connection loses nothing. A terminal ends when its shell
 * exits, when it is closed, or after `idle_minutes` without any attached client.
 *
 * Flow control: output goes to every attached client; when one has more than its window unacknowledged, the exec
 * stream is paused (the shell blocks like on a slow real terminal) until that client catches up.
 */
import type { Duplex } from 'node:stream';
import {
  TERMINAL_SCROLLBACK_BYTES,
  VIBEM_LABELS,
  type NodeTerminal,
  type NodeTerminalOpenMessage,
} from '@vibem/shared';
import { DockerApiError, type DockerEngine } from './docker/engine.js';
import { runContainerName } from './docker/runtime.js';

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
  log?: (msg: string) => void;
}

interface Client {
  sink: TerminalSink;
  inflight: number;
}

interface Session {
  info: Omit<NodeTerminal, 'clients' | 'last_used_at'>;
  containerId: string;
  user: string | undefined;
  execId: string;
  socket: Duplex;
  scrollback: Buffer[];
  scrollbackSize: number;
  clients: Set<Client>;
  lastUsed: number;
  paused: boolean;
  ended: boolean;
}

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** The shell: bash when the image has it, else sh; its pid is recorded so `close` can hang it up. */
const shellCommand = (id: string) => [
  '/bin/sh',
  '-c',
  `echo $$ > ${pidFile(id)} 2>/dev/null; command -v bash >/dev/null 2>&1 && exec bash -l; exec sh -l`,
];
const pidFile = (id: string) => `/tmp/.vibem-term-${id.toLowerCase()}.pid`;

export class TerminalManager {
  private readonly sessions = new Map<string, Session>();
  private readonly timer: NodeJS.Timeout | undefined;

  constructor(private readonly opts: TerminalManagerOptions) {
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

  async open(spec: TerminalSpec): Promise<NodeTerminal> {
    const existing = this.sessions.get(spec.id);
    if (existing) return this.view(existing);
    const target = spec.kind === 'run' ? runContainerName(spec.run_id ?? '') : spec.container;
    if (!target || (spec.kind === 'run' && !spec.run_id)) {
      throw new TerminalError('bad_request', 'a run terminal needs run_id, a container terminal a container');
    }
    let inspect: {
      Id: string;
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
    const labels = inspect.Config?.Labels ?? {};
    if (labels[VIBEM_LABELS.managed] !== 'true' && !(spec.kind === 'container' && spec.allow_unmanaged)) {
      throw new TerminalError('forbidden', `container ${target} is not managed by VibeMachine`);
    }
    if (!inspect.State?.Running) throw new TerminalError('conflict', `container ${target} is not running`);
    const runLabel = labels[VIBEM_LABELS.run]?.toUpperCase();
    const runId = spec.kind === 'run' ? spec.run_id : runLabel && ULID.test(runLabel) ? runLabel : null;
    const projectLabel = labels[VIBEM_LABELS.project]?.toUpperCase();
    const user = spec.user ?? undefined;
    const { execId, socket } = await this.opts.engine
      .execTty(inspect.Id, shellCommand(spec.id), {
        ...(user ? { user } : {}),
        env: ['TERM=xterm-256color', 'COLORTERM=truecolor', 'LANG=C.UTF-8'],
        cols: spec.cols,
        rows: spec.rows,
      })
      .catch((err: Error) => {
        throw new TerminalError('failed', err.message);
      });
    const now = this.now;
    const session: Session = {
      info: {
        id: spec.id,
        kind: spec.kind,
        run_id: runId,
        project_id: projectLabel && ULID.test(projectLabel) ? projectLabel : null,
        container: (inspect.Name ?? target).replace(/^\//, ''),
        cols: spec.cols,
        rows: spec.rows,
        idle_minutes: spec.idle_minutes,
        started_at: new Date(now).toISOString(),
      },
      containerId: inspect.Id,
      user,
      execId,
      socket,
      scrollback: [],
      scrollbackSize: 0,
      clients: new Set(),
      lastUsed: now,
      paused: false,
      ended: false,
    };
    this.sessions.set(spec.id, session);
    socket.on('data', (chunk: Buffer) => this.output(session, chunk));
    socket.on('end', () => this.ended(session));
    socket.on('close', () => this.ended(session));
    socket.on('error', (err) => {
      this.opts.log?.(`terminal ${spec.id}: ${err.message}`);
      this.ended(session);
    });
    return this.view(session);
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
        if (!s.ended && s.clients.has(client) && data.length > 0) s.socket.write(data);
      },
      resize: (cols, rows) => {
        if (s.ended || !s.clients.has(client)) return;
        s.info.cols = cols;
        s.info.rows = rows;
        void this.opts.engine.resizeExec(s.execId, cols, rows).catch(() => undefined);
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

  async close(id: string): Promise<{ closed: boolean }> {
    const s = this.sessions.get(id);
    if (!s) return { closed: false };
    await this.hangUp(s);
    this.ended(s);
    return { closed: true };
  }

  /** Closes terminals nobody used for their idle time; returns their ids. */
  async reap(): Promise<string[]> {
    const now = this.now;
    const idle = [...this.sessions.values()].filter(
      (s) => s.clients.size === 0 && now - s.lastUsed >= s.info.idle_minutes * 60_000,
    );
    for (const s of idle) await this.close(s.info.id);
    return idle.map((s) => s.info.id);
  }

  /** Ends every terminal (node shutdown). */
  async closeAll(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (const id of [...this.sessions.keys()]) await this.close(id);
  }

  /** Sends SIGHUP to the shell's process group (best effort), then drops the exec connection. */
  private async hangUp(s: Session): Promise<void> {
    if (s.ended) return;
    const file = pidFile(s.info.id);
    await this.opts.engine
      .exec(
        s.containerId,
        [
          'sh',
          '-c',
          `p=$(cat ${file} 2>/dev/null) && { kill -HUP -"$p" 2>/dev/null || kill -HUP "$p"; }; rm -f ${file}`,
        ],
        s.user ? { user: s.user } : {},
      )
      .catch(() => undefined);
    s.socket.destroy();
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
      s.socket.pause();
    }
  }

  private maybeResume(s: Session): void {
    if (!s.paused) return;
    const window = this.opts.window ?? 256 * 1024;
    for (const c of s.clients) if (c.inflight >= window) return;
    s.paused = false;
    s.socket.resume();
  }

  private ended(s: Session): void {
    if (s.ended) return;
    s.ended = true;
    if (this.sessions.get(s.info.id) === s) this.sessions.delete(s.info.id);
    s.socket.destroy();
    for (const c of s.clients) c.sink.end();
    s.clients.clear();
  }
}
