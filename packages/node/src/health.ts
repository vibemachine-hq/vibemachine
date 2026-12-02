/**
 * Local health of the node agent (task VM-454). `vibem-node run` keeps a small state file up to date (agent state, when
 * it was last connected to the master, whether Docker answers); `vibem-node health` reads it and exits 0 or 1. The
 * image's HEALTHCHECK uses it in the node role, where no master HTTP port exists to probe.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AgentState } from './agent.js';
import { nodeConfigPath } from './config.js';

export interface NodeHealthState {
  version: 1;
  pid: number;
  started_at: string;
  /** Last write; a stale file means the agent stalled or is gone. */
  updated_at: string;
  state: AgentState;
  state_since: string;
  /** Last moment the agent was seen connected to the master; null = not yet since the start. */
  last_connected_at: string | null;
  /** Docker reachability (`GET /_ping`); null = the node does not use Docker (test replay mode). */
  docker: { ok: boolean; checked_at: string; error?: string } | null;
}

/** `$VIBEM_NODE_HEALTH_FILE`, else `node-health.json` next to the node config (`/data/node-health.json` in the image). */
export function nodeHealthPath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return env.VIBEM_NODE_HEALTH_FILE || join(dirname(nodeConfigPath(env)), 'node-health.json');
}

export interface NodeHealthWriterOptions {
  path: string;
  /** Resolves when Docker answers, rejects otherwise; null = the node does not use Docker. */
  dockerPing: (() => Promise<void>) | null;
  now?: () => number;
  /** Write interval (default 15 s). */
  tickMs?: number;
  log?: (msg: string) => void;
}

export const HEALTH_TICK_MS = 15_000;

/** Keeps the health file of a running node agent current: on every state change and every tick. */
export class NodeHealthWriter {
  private readonly now: () => number;
  private readonly startedAt: number;
  private state: AgentState = 'idle';
  private stateSince: number;
  private lastConnected: number | null = null;
  private docker: NodeHealthState['docker'] = null;
  private timer: NodeJS.Timeout | undefined;
  private writing: Promise<void> = Promise.resolve();
  private failedOnce = false;

  constructor(private readonly opts: NodeHealthWriterOptions) {
    this.now = opts.now ?? Date.now;
    this.startedAt = this.now();
    this.stateSince = this.startedAt;
  }

  onState(state: AgentState): void {
    if (state === this.state) return;
    if (this.state === 'connected') this.lastConnected = this.now();
    this.state = state;
    this.stateSince = this.now();
    void this.write();
  }

  /** Checks Docker and writes the file now, then every tick (the timer does not hold the process). */
  start(): Promise<void> {
    if (!this.timer) {
      this.timer = setInterval(() => void this.tick(), this.opts.tickMs ?? HEALTH_TICK_MS);
      this.timer.unref();
    }
    return this.tick();
  }

  stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    return this.writing;
  }

  async tick(): Promise<void> {
    if (this.opts.dockerPing) {
      const at = new Date(this.now()).toISOString();
      try {
        await this.opts.dockerPing();
        this.docker = { ok: true, checked_at: at };
      } catch (err) {
        this.docker = { ok: false, checked_at: at, error: (err as Error).message.slice(0, 200) };
      }
    }
    await this.write();
  }

  snapshot(): NodeHealthState {
    const now = this.now();
    if (this.state === 'connected') this.lastConnected = now;
    return {
      version: 1,
      pid: process.pid,
      started_at: new Date(this.startedAt).toISOString(),
      updated_at: new Date(now).toISOString(),
      state: this.state,
      state_since: new Date(this.stateSince).toISOString(),
      last_connected_at: this.lastConnected === null ? null : new Date(this.lastConnected).toISOString(),
      docker: this.docker,
    };
  }

  /** Writes serialised and atomically (temp file + rename), so a reader never sees half a file. */
  write(): Promise<void> {
    const body = `${JSON.stringify(this.snapshot())}\n`;
    this.writing = this.writing.then(async () => {
      const tmp = `${this.opts.path}.${process.pid}.tmp`;
      try {
        await mkdir(dirname(this.opts.path), { recursive: true });
        await writeFile(tmp, body, { mode: 0o644 });
        await rename(tmp, this.opts.path);
        this.failedOnce = false;
      } catch (err) {
        if (!this.failedOnce) this.opts.log?.(`health file ${this.opts.path} not written: ${(err as Error).message}`);
        this.failedOnce = true;
      }
    });
    return this.writing;
  }
}

export interface HealthLimits {
  /** The file is older than this: the agent stalled or is gone (default 90 s = 6 ticks). */
  staleMs?: number;
  /** Not connected to the master for longer than this is unhealthy (default 5 min: covers master restarts). */
  disconnectedMs?: number;
}

export const HEALTH_STALE_MS = 90_000;
export const HEALTH_DISCONNECTED_MS = 5 * 60_000;

export interface HealthVerdict {
  ok: boolean;
  /** One line for `docker inspect` / the owner. */
  detail: string;
}

/** Healthy = the file is fresh, Docker answers (when used) and the agent is connected or reconnecting since ≤ N s. */
export function evaluateNodeHealth(h: NodeHealthState, now: number, limits: HealthLimits = {}): HealthVerdict {
  const stale = limits.staleMs ?? HEALTH_STALE_MS;
  const offline = limits.disconnectedMs ?? HEALTH_DISCONNECTED_MS;
  const age = now - Date.parse(h.updated_at);
  const s = (ms: number) => `${Math.round(ms / 1000)} s`;
  if (!Number.isFinite(age) || age > stale) {
    return { ok: false, detail: `unhealthy: the node agent has not updated its health for ${s(age)} (stalled?)` };
  }
  if (h.docker && !h.docker.ok) {
    return { ok: false, detail: `unhealthy: Docker unreachable (${h.docker.error ?? 'no answer'})` };
  }
  if (h.state === 'incompatible') {
    return { ok: false, detail: "unhealthy: the master refused this node's protocol version (update the node)" };
  }
  if (h.state === 'stopped') return { ok: false, detail: 'unhealthy: the node agent is stopping' };
  if (h.state === 'connected') return { ok: true, detail: `healthy: connected to the master since ${h.state_since}` };
  const since = Date.parse(h.last_connected_at ?? h.started_at);
  const away = now - since;
  if (away > offline) {
    return {
      ok: false,
      detail: `unhealthy: not connected to the master for ${s(away)} (${h.state} since ${h.state_since})`,
    };
  }
  return {
    ok: true,
    detail: h.last_connected_at
      ? `healthy: reconnecting to the master (${h.state}; last connected ${s(away)} ago)`
      : `healthy: connecting to the master (${h.state}; started ${s(away)} ago)`,
  };
}

/** `vibem-node health`: reads the file and judges it; never throws. */
export async function checkNodeHealth(path: string, now: number, limits: HealthLimits = {}): Promise<HealthVerdict> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
    return {
      ok: false,
      detail: missing
        ? `unhealthy: no health file at ${path} (the node agent is not running yet)`
        : `unhealthy: cannot read ${path}: ${(err as Error).message}`,
    };
  }
  let h: NodeHealthState;
  try {
    h = JSON.parse(text) as NodeHealthState;
    if (h?.version !== 1 || typeof h.updated_at !== 'string') throw new Error('unknown format');
  } catch (err) {
    return { ok: false, detail: `unhealthy: bad health file ${path}: ${(err as Error).message}` };
  }
  return evaluateNodeHealth(h, now, limits);
}
