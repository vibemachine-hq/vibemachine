/**
 * Built-in browser sessions (SPEC §14.1, task 165): one headless Chromium container per session, from the run image
 * with the node's `playwright` tool (its Chromium) on PATH, labelled `vibem.kind=browser`, memory-capped and closed
 * after `idle_minutes` without CDP traffic. Chromium listens on loopback only; a small forwarder in the container
 * exposes the DevTools protocol on {@link BROWSER_CDP_PORT} of the container address and only answers requests carrying
 * the session's token, which only the node adds (task 361) — the owner uses it through the master → node tunnel (`tunnel.open.run_id` = `browser-<id>`). A persistent session
 * keeps its profile in `<data>/browser-profiles/<project>`; others start from an empty profile every time.
 */
import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { NodeBrowserOpenMessage, NodeBrowserSession, Runtime, RuntimeHandle } from '@vibem/shared';
import { BROWSER_CDP_PORT, browserTarget, projectNetworkName, VIBEM_LABELS } from '@vibem/shared/node';
import { SESSION_PATHS, type NodeDataDir } from './data-dir.js';
import { NIX_MOUNT } from './nix.js';
import type { TunnelResolver, TunnelTarget } from './tunnel.js';

/** Chromium's own (loopback) DevTools port inside the container. */
const INNER_CDP_PORT = 9223;
const FORWARDER_PATH = '/tmp/vibem-browser.mjs';
const PROFILE_PATH = '/vibem/profile';

/** Header carrying a browser session's forwarder token; only the node adds it (task 361). */
export const BROWSER_TOKEN_HEADER = 'x-vibem-browser-token';

/**
 * Starts Chromium and forwards 0.0.0.0:9222 → 127.0.0.1:9223 (Chromium's DevTools stays on loopback). Every
 * connection must open with an HTTP request carrying {@link BROWSER_TOKEN_HEADER} = `VIBEM_BROWSER_TOKEN` (task 361):
 * the container sits on a shared Docker bridge, so without it any other container (a run of another project) could
 * drive the browser. The node passes the token as a session secret (stdin, never Docker Env — task 389, so container
 * inspect cannot reveal it); it is removed from the environment before Chromium starts. `VIBEM_BROWSER_PORTS`
 * (`<listen>:<inner>`) overrides the ports for tests.
 */
export const BROWSER_FORWARDER = `import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import net from 'node:net';
const token = Buffer.from(process.env.VIBEM_BROWSER_TOKEN ?? '');
delete process.env.VIBEM_BROWSER_TOKEN;
if (token.length < 32) {
  console.error('vibem-browser: VIBEM_BROWSER_TOKEN missing');
  process.exit(2);
}
const [listen, inner] = (process.env.VIBEM_BROWSER_PORTS ?? '${BROWSER_CDP_PORT}:${INNER_CDP_PORT}').split(':').map(Number);
delete process.env.VIBEM_BROWSER_PORTS;
const chrome = spawn('chromium', [...process.argv.slice(2), '--remote-debugging-port=' + inner], { stdio: 'inherit' });
chrome.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => chrome.kill('SIGTERM'));
const ipHost = (h) => /^(\\[[0-9a-f:.]+\\]|\\d{1,3}(\\.\\d{1,3}){3}|localhost)(:\\d+)?$/i.test(h);
const authorized = (head) => {
  for (const line of head.split('\\r\\n').slice(1)) {
    const i = line.indexOf(':');
    if (i > 0 && line.slice(0, i).trim().toLowerCase() === '${BROWSER_TOKEN_HEADER}') {
      const v = Buffer.from(line.slice(i + 1).trim());
      return v.length === token.length && timingSafeEqual(v, token);
    }
  }
  return false;
};
net
  .createServer((c) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => c.destroy(), 10000);
    c.on('error', () => c.destroy());
    c.on('close', () => clearTimeout(timer));
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf('\\r\\n\\r\\n');
      if (end < 0) {
        if (buf.length > 32768) c.destroy();
        return;
      }
      c.off('data', onData);
      clearTimeout(timer);
      if (!authorized(buf.subarray(0, end).toString('latin1'))) {
        c.end('HTTP/1.1 403 Forbidden\\r\\ncontent-length: 0\\r\\nconnection: close\\r\\n\\r\\n');
        return;
      }
      const lines = buf.subarray(0, end).toString('latin1').split('\\r\\n');
      const hostAt = lines.findIndex((l, i) => i > 0 && /^host\\s*:/i.test(l));
      const host = hostAt > 0 ? lines[hostAt].slice(lines[hostAt].indexOf(':') + 1).trim() : '';
      const u = net.connect(inner, '127.0.0.1');
      u.on('error', () => c.destroy());
      c.on('error', () => u.destroy());
      if (!host || ipHost(host)) {
        u.write(buf);
        c.pipe(u);
        u.pipe(c);
        return;
      }
      // Chromium answers only an IP or localhost Host (DNS-rebinding guard), but a restricted run reaches it by the
      // egress sidecar's name (task 358): Chromium sees a placeholder Host, and the URLs it builds from it come back
      // with the name.
      const fake = '127.0.0.1:' + listen;
      lines[hostAt] = 'Host: ' + fake;
      const upgrade = lines.some((l) => /^upgrade\\s*:/i.test(l));
      u.write(Buffer.concat([Buffer.from(lines.join('\\r\\n'), 'latin1'), buf.subarray(end)]));
      c.pipe(u);
      if (upgrade) {
        u.pipe(c);
        return;
      }
      let res = Buffer.alloc(0);
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        const at = res.indexOf('\\r\\n\\r\\n');
        if (at < 0) return void c.end(res);
        const body = Buffer.from(res.subarray(at + 4).toString('utf8').split(fake).join(host), 'utf8');
        const head = res
          .subarray(0, at)
          .toString('latin1')
          .replace(/\\r\\ncontent-length:[^\\r]*/i, '\\r\\nContent-Length: ' + body.length);
        c.end(Buffer.concat([Buffer.from(head + '\\r\\n\\r\\n', 'latin1'), body]));
        u.destroy();
      };
      u.on('data', (d) => {
        res = Buffer.concat([res, d]);
        const at = res.indexOf('\\r\\n\\r\\n');
        const len = at < 0 ? null : /\\r\\ncontent-length:\\s*(\\d+)/i.exec(res.subarray(0, at).toString('latin1'));
        if (len && res.length - at - 4 >= Number(len[1])) finish();
      });
      u.on('end', finish);
    };
    c.on('data', onData);
  })
  .listen(listen, '0.0.0.0');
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
  /** Runs attached to it (task 358): the idle sweep keeps a held session open. */
  holds: number;
}

/** A browser session handed to a run (task 358): where its CDP is reached from the node and the header it needs. */
export interface BrowserAttachment {
  id: string;
  host: string;
  port: number;
  /** `x-vibem-browser-token: <token>` — a secret of the run. */
  header: string;
  /** The run ended: the session may idle out again. */
  release(): void;
}

export class BrowserManager {
  private readonly sessions = new Map<string, Entry>();
  private readonly starting = new Map<string, Promise<NodeBrowserSession>>();
  /** Forwarder token per session id (task 361), set while starting and dropped on close/exit. */
  private readonly tokens = new Map<string, string>();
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
    this.tokens.delete(id);
    await entry.handle.stop(5000).catch(() => undefined);
    return { closed: true };
  }

  /** Where a session's CDP is reached from the node, with the token header its forwarder requires (task 361). */
  resolveTarget = async (target: string, port: number): Promise<TunnelTarget> => {
    const id = [...this.tokens.keys()].find((k) => browserTarget(k) === target);
    if (id === undefined) throw new Error(`no browser session ${target} on this node`);
    const t = await this.opts.resolve(target, port);
    return { ...t, headers: { ...t.headers, [BROWSER_TOKEN_HEADER]: this.tokens.get(id)! } };
  };

  /**
   * The project's open browser session for a run (task 358): the most recently used one, held open until `release`.
   * Null when the project has none on this node — sessions are never opened for a run.
   */
  async attach(projectId: string): Promise<BrowserAttachment | null> {
    const entry = [...this.sessions.values()]
      .filter((e) => e.info.project_id === projectId)
      .sort((a, b) => b.lastUsed - a.lastUsed)[0];
    if (!entry) return null;
    const { host, port, headers } = await this.resolveTarget(browserTarget(entry.info.id), BROWSER_CDP_PORT);
    entry.holds++;
    let released = false;
    return {
      id: entry.info.id,
      host,
      port,
      header: `${BROWSER_TOKEN_HEADER}: ${headers?.[BROWSER_TOKEN_HEADER] ?? ''}`,
      release: () => {
        if (released) return;
        released = true;
        entry.holds = Math.max(0, entry.holds - 1);
        entry.lastUsed = this.now();
      },
    };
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
    const idle = [...this.sessions.values()].filter(
      (e) => e.holds === 0 && now - e.lastUsed > e.info.idle_minutes * 60_000,
    );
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
    // No project cache, account or config (task 361): the browser only needs the tools (its Chromium) and nix.
    const session = await this.opts.dataDir.sessionData({});
    const mounts = session.mounts.filter(
      (m) => m.readonly && (m.target === SESSION_PATHS.tools || m.target === NIX_MOUNT),
    );
    const token = randomBytes(32).toString('hex');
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
      // Over stdin like session secrets (task 389): Docker Env is readable through container inspect.
      secretEnv: { VIBEM_BROWSER_TOKEN: token },
      cwd: '/tmp',
      files: { [FORWARDER_PATH]: BROWSER_FORWARDER },
      mounts,
      limits: { memoryMb: spec.memory_mb, cpus: 2, pids: 1024 },
      // The project's own network (task 364): its runs reach the browser, other projects' runs do not.
      network: projectNetworkName(spec.project_id),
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
    this.tokens.set(spec.id, token);
    try {
      browser = await this.waitReady(spec.id, handle);
    } catch (err) {
      this.tokens.delete(spec.id);
      await handle.stop(2000).catch(() => undefined);
      const tail = output.slice(-5).join(' | ');
      throw new Error(`${(err as Error).message}${tail ? ` (${tail.slice(0, 600)})` : ''}`, { cause: err });
    }
    const at = this.now();
    const entry: Entry = {
      handle,
      lastUsed: at,
      holds: 0,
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
        this.tokens.delete(spec.id);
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
        const { host, port, headers } = await this.resolveTarget(browserTarget(id), BROWSER_CDP_PORT);
        const res = await (this.opts.fetch ?? fetch)(`http://${host}:${port}/json/version`, {
          signal: AbortSignal.timeout(2000),
          ...(headers ? { headers } : {}),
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
