/**
 * Built-in browser sessions (SPEC §14.1, task 165): one headless Chromium container per session, from the run image
 * with the node's `playwright` tool (its Chromium) on PATH, labelled `vibem.kind=browser`, memory-capped and closed
 * after `idle_minutes` without CDP traffic. Chromium listens on loopback only; a small forwarder in the container
 * exposes the DevTools protocol on {@link BROWSER_CDP_PORT} of the container address, which only the node reaches —
 * the owner uses it through the master → node tunnel (`tunnel.open.run_id` = `browser-<id>`). A persistent session
 * keeps its profile in `<data>/browser-profiles/<project>`; others start from an empty profile every time.
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BROWSER_CDP_PORT,
  browserTarget,
  VIBEM_LABELS,
  type NodeBrowserOpenMessage,
  type NodeBrowserSession,
  type Runtime,
  type RuntimeHandle,
} from '@vibem/shared';
import type { NodeDataDir } from './data-dir.js';
import type { TunnelResolver } from './tunnel.js';

/** Chromium's own (loopback) DevTools port inside the container. */
const INNER_CDP_PORT = 9223;
const FORWARDER_PATH = '/tmp/vibem-browser.mjs';
const PROFILE_PATH = '/vibem/profile';

/** Starts Chromium and forwards 0.0.0.0:9222 → 127.0.0.1:9223 (Chromium's DevTools stays on loopback). */
export const BROWSER_FORWARDER = `import { spawn } from 'node:child_process';
import net from 'node:net';
const chrome = spawn('chromium', [...process.argv.slice(2), '--remote-debugging-port=${INNER_CDP_PORT}'], { stdio: 'inherit' });
chrome.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => chrome.kill('SIGTERM'));
net
  .createServer((c) => {
    const u = net.connect(${INNER_CDP_PORT}, '127.0.0.1');
    c.pipe(u);
    u.pipe(c);
    c.on('error', () => u.destroy());
    u.on('error', () => c.destroy());
  })
  .listen(${BROWSER_CDP_PORT}, '0.0.0.0');
`;

export function chromiumArgs(profileDir: string): string[] {
  return [
    '--headless',
    // The container is the sandbox (no capabilities, no new privileges); Chromium's own needs user namespaces.
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    // Origin checks of DevTools WebSockets: access is already limited to the owner through the master.
    '--remote-allow-origins=*',
    `--user-data-dir=${profileDir}`,
    '--window-size=1280,800',
    'about:blank',
  ];
}

export interface BrowserManagerOptions {
  runtime: Runtime;
  image: string;
  dataDir: Pick<NodeDataDir, 'sessionData' | 'path'>;
  /** Installs the `playwright` tool (Chromium) when missing. */
  ensureTool: (name: string) => Promise<unknown>;
  /** Where a browser container's CDP port is reached (the Docker tunnel resolver). */
  resolve: TunnelResolver;
  /** Container user (the node user, so persistent profiles stay writable). */
  user?: string;
  nodeId?: string;
  now?: () => number;
  /** CDP probe (tests); default `fetch`. */
  fetch?: typeof fetch;
  /** How long a new browser may take to answer CDP (default 30 s). */
  readyMs?: number;
  log?: (msg: string) => void;
}

interface Entry {
  info: NodeBrowserSession;
  handle: RuntimeHandle;
  lastUsed: number;
}

export class BrowserManager {
  private readonly sessions = new Map<string, Entry>();
  private readonly starting = new Map<string, Promise<NodeBrowserSession>>();
  private readonly now: () => number;
  private sweeper: NodeJS.Timeout | undefined;

  constructor(private readonly opts: BrowserManagerOptions) {
    this.now = opts.now ?? Date.now;
  }

  list(): NodeBrowserSession[] {
    return [...this.sessions.values()].map((e) => this.view(e));
  }

  /** Starts the session (idempotent per id) and resolves once CDP answers. */
  open(spec: NodeBrowserOpenMessage['session']): Promise<NodeBrowserSession> {
    const existing = this.sessions.get(spec.id);
    if (existing) return Promise.resolve(this.view(existing));
    let pending = this.starting.get(spec.id);
    if (!pending) {
      pending = this.start(spec).finally(() => this.starting.delete(spec.id));
      this.starting.set(spec.id, pending);
    }
    return pending;
  }

  async close(id: string): Promise<{ closed: boolean }> {
    const entry = this.sessions.get(id);
    if (!entry) return { closed: false };
    this.sessions.delete(id);
    await entry.handle.stop(5000).catch(() => undefined);
    return { closed: true };
  }

  /** CDP traffic through the tunnel keeps a session alive. */
  touch(target: string): void {
    for (const e of this.sessions.values()) {
      if (browserTarget(e.info.id) === target) e.lastUsed = this.now();
    }
  }

  /** Closes sessions idle longer than their `idle_minutes`; returns their ids. */
  async sweep(): Promise<string[]> {
    const now = this.now();
    const idle = [...this.sessions.values()].filter((e) => now - e.lastUsed > e.info.idle_minutes * 60_000);
    for (const e of idle) {
      this.opts.log?.(`browser ${e.info.id}: closed after ${e.info.idle_minutes} idle minutes`);
      await this.close(e.info.id);
    }
    return idle.map((e) => e.info.id);
  }

  /** Sweeps every minute (unref'd). */
  startSweeper(intervalMs = 60_000): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => void this.sweep().catch(() => undefined), intervalMs);
    this.sweeper.unref?.();
  }

  async stopAll(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id)));
  }

  private view(e: Entry): NodeBrowserSession {
    return { ...e.info, last_used_at: new Date(e.lastUsed).toISOString() };
  }

  private async start(spec: NodeBrowserOpenMessage['session']): Promise<NodeBrowserSession> {
    await this.opts.ensureTool('playwright');
    const session = await this.opts.dataDir.sessionData({ projectId: spec.project_id });
    const mounts = [...session.mounts];
    if (spec.persistent) {
      const dir = join(this.opts.dataDir.path('browser-profiles'), spec.project_id);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      mounts.push({ source: dir, target: PROFILE_PATH, readonly: false });
    }
    const handle = await this.opts.runtime.start({
      runId: browserTarget(spec.id),
      image: this.opts.image,
      argv: ['node', FORWARDER_PATH, ...chromiumArgs(spec.persistent ? PROFILE_PATH : '/tmp/vibem-profile')],
      env: { ...session.env, HOME: '/tmp' },
      cwd: '/tmp',
      files: { [FORWARDER_PATH]: BROWSER_FORWARDER },
      mounts,
      limits: { memoryMb: spec.memory_mb, cpus: 2, pids: 1024 },
      labels: {
        [VIBEM_LABELS.kind]: 'browser',
        [VIBEM_LABELS.project]: spec.project_id,
        [VIBEM_LABELS.createdBy]: 'owner',
        ...(this.opts.nodeId ? { [VIBEM_LABELS.node]: this.opts.nodeId } : {}),
      },
      ...(this.opts.user ? { user: this.opts.user } : {}),
    });
    const output: string[] = [];
    void (async () => {
      for await (const line of handle.output()) {
        output.push(line);
        if (output.length > 40) output.shift();
      }
    })().catch(() => undefined);
    let browser: string | null;
    try {
      browser = await this.waitReady(spec.id, handle);
    } catch (err) {
      await handle.stop(2000).catch(() => undefined);
      const tail = output.slice(-5).join(' | ');
      throw new Error(`${(err as Error).message}${tail ? ` (${tail.slice(0, 600)})` : ''}`, { cause: err });
    }
    const at = this.now();
    const entry: Entry = {
      handle,
      lastUsed: at,
      info: {
        id: spec.id,
        project_id: spec.project_id,
        persistent: spec.persistent,
        memory_mb: spec.memory_mb,
        idle_minutes: spec.idle_minutes,
        started_at: new Date(at).toISOString(),
        last_used_at: new Date(at).toISOString(),
        browser,
      },
    };
    this.sessions.set(spec.id, entry);
    void handle.wait().then(() => {
      if (this.sessions.get(spec.id) === entry) {
        this.sessions.delete(spec.id);
        this.opts.log?.(`browser ${spec.id}: exited`);
      }
    });
    return this.view(entry);
  }

  /** Polls CDP `/json/version` until it answers; the `Browser` it reports. */
  private async waitReady(id: string, handle: RuntimeHandle): Promise<string | null> {
    const deadline = this.now() + (this.opts.readyMs ?? 30_000);
    let exited = false;
    void handle.wait().then(() => (exited = true));
    let last = 'no answer';
    while (this.now() < deadline && !exited) {
      try {
        const { host, port } = await this.opts.resolve(browserTarget(id), BROWSER_CDP_PORT);
        const res = await (this.opts.fetch ?? fetch)(`http://${host}:${port}/json/version`, {
          signal: AbortSignal.timeout(2000),
        });
        if (res.ok) return ((await res.json()) as { Browser?: string }).Browser ?? null;
        last = `HTTP ${res.status}`;
      } catch (err) {
        last = (err as Error).message;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error(exited ? 'the browser exited during start' : `the browser did not answer CDP in time: ${last}`);
  }
}
