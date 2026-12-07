/**
 * stdio MCP sidecars (SPEC §17.44.6, task VM-1058): the stdio form of "MCP for agents". An integration's MCP server
 * runs here in a memory-capped container of the run image, outside every run container, with the integration's
 * credential in its env (handed over like session secrets, never in the container config). The master forwards each
 * JSON-RPC message of its proxy (`POST /integrations/:ref/mcp`) as `mcp.sidecar`; the answer goes back in
 * `command.result`.
 *
 * One sidecar per integration (`key`), shared by every run that uses it: the sidecar initializes the server itself once
 * and answers each caller's `initialize` from that result (`notifications/initialized` is not forwarded again), request
 * ids are mapped to its own so callers never collide, and requests the server sends back (sampling, roots) are refused.
 * A changed spec (command, env, credential, memory) replaces the container; an idle one is stopped after
 * `idle_s`; one that exited is started again by the next message.
 */
import { createHash } from 'node:crypto';
import type { Runtime, RuntimeHandle } from '@vibem/shared';
import { managedLabels } from '@vibem/shared/node';

export interface McpSidecarSpec {
  /** The integration id: one sidecar per key. */
  key: string;
  /** Integration name (labels, messages). */
  name: string;
  command: string;
  args: readonly string[];
  /** Plain env of the server process. */
  env: Readonly<Record<string, string>>;
  /** The credential (and other secrets) in the server's env, never in the container config. */
  secret_env: Readonly<Record<string, string>>;
  memory_mb: number;
  /** Stopped after this long without a message. */
  idle_s: number;
}

export interface McpSidecarOptions {
  runtime: Runtime;
  /** The node's run image (read per start). */
  image: () => string;
  /** This node's ULID (container label). */
  nodeId?: string;
  /** Budget of the server's own `initialize` at start. */
  initTimeoutMs?: number;
  log?: (line: string) => void;
}

type Rpc = {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};

const PROTOCOL = '2025-06-18';
const STDERR_LINES = 20;
/** JSON-RPC "method not found": requests the server sends to the client. */
const METHOD_NOT_FOUND = -32601;

interface Pending {
  resolve: (answer: Rpc) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class Sidecar {
  readonly pending = new Map<number, Pending>();
  readonly stderr: string[] = [];
  init: unknown = null;
  exited: string | null = null;
  idle: ReturnType<typeof setTimeout> | undefined;
  private next = 1;

  constructor(
    readonly fingerprint: string,
    readonly spec: McpSidecarSpec,
    readonly handle: RuntimeHandle,
  ) {}

  /** Sends a request with an id of its own; resolves with the server's answer. */
  request(method: string, params: unknown, timeoutMs: number): Promise<Rpc> {
    if (this.exited) return Promise.reject(new Error(this.exited));
    const id = this.next++;
    return new Promise<Rpc>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`the MCP server of ${this.spec.name} did not answer ${method} in time`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      const msg: Rpc = { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
      if (!this.write(msg)) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`the MCP server of ${this.spec.name} takes no input`));
      }
    });
  }

  write(msg: Rpc): boolean {
    return this.handle.write?.(`${JSON.stringify(msg)}\n`) ?? false;
  }

  /** One line of the server's output: an answer, a request to the client, or a log line. */
  onLine(line: string): void {
    const t = line.trim();
    if (!t) return;
    let msg: Rpc | null = null;
    if (t.startsWith('{')) {
      try {
        const v = JSON.parse(t) as unknown;
        if (v && typeof v === 'object' && (v as Rpc).jsonrpc === '2.0') msg = v as Rpc;
      } catch {
        msg = null;
      }
    }
    if (!msg) {
      this.stderr.push(t.slice(0, 500));
      if (this.stderr.length > STDERR_LINES) this.stderr.shift();
      return;
    }
    if (typeof msg.method === 'string') {
      // A request to the client (sampling, roots, elicitation): the proxy offers none. Notifications are dropped.
      if (msg.id !== undefined && msg.id !== null) {
        this.write({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: METHOD_NOT_FOUND, message: `${msg.method} is not offered by the VibeMachine proxy` },
        });
      }
      return;
    }
    if (typeof msg.id !== 'number') return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    p.resolve(msg);
  }

  /** The process ended: every waiting caller gets the reason. */
  ended(reason: string): void {
    this.exited = reason;
    if (this.idle) clearTimeout(this.idle);
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
  }
}

export class McpSidecars {
  private readonly sidecars = new Map<string, Promise<Sidecar>>();

  constructor(private readonly opts: McpSidecarOptions) {}

  /** Keys of the sidecars running (or starting) now. */
  keys(): string[] {
    return [...this.sidecars.keys()];
  }

  /**
   * Forwards one JSON-RPC message to the integration's sidecar (started or replaced as needed) and resolves with the
   * answer to a request (its id as the caller sent it), null for a notification.
   */
  async send(spec: McpSidecarSpec, message: unknown, timeoutMs: number): Promise<unknown> {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      throw new Error('expected one JSON-RPC message');
    }
    const msg = message as Rpc;
    const sidecar = await this.sidecarFor(spec);
    this.touch(sidecar);
    const scrub = (s: string) => scrubSecrets(s, spec.secret_env);
    if (typeof msg.method !== 'string') return null; // an answer to a request the server never sent
    const isRequest = msg.id !== undefined && msg.id !== null;
    if (msg.method === 'initialize' && isRequest) {
      return { jsonrpc: '2.0', id: msg.id, result: sidecar.init };
    }
    if (!isRequest) {
      if (msg.method !== 'notifications/initialized' && !sidecar.write(msg)) {
        throw new Error(`the MCP server of ${spec.name} takes no input`);
      }
      return null;
    }
    try {
      const answer = await sidecar.request(msg.method, msg.params, timeoutMs);
      const out: Rpc = { jsonrpc: '2.0', id: msg.id };
      if (answer.error !== undefined) out.error = answer.error;
      else out.result = answer.result;
      return out;
    } catch (err) {
      throw new Error(scrub((err as Error).message), { cause: err });
    } finally {
      this.touch(sidecar);
    }
  }

  /** Stops the sidecar of `key` (toggle off, integration removed); false when none runs. */
  async stop(key: string): Promise<boolean> {
    const pending = this.sidecars.get(key);
    if (!pending) return false;
    this.sidecars.delete(key);
    const sidecar = await pending.catch(() => null);
    if (sidecar) await this.halt(sidecar, 'stopped');
    return true;
  }

  /** Stops every sidecar (node shutdown). */
  async stopAll(): Promise<void> {
    await Promise.all(this.keys().map((k) => this.stop(k)));
  }

  private touch(sidecar: Sidecar): void {
    if (sidecar.idle) clearTimeout(sidecar.idle);
    sidecar.idle = setTimeout(() => {
      if (sidecar.pending.size > 0) return this.touch(sidecar);
      void this.stopIf(sidecar, 'idle');
    }, sidecar.spec.idle_s * 1000);
    sidecar.idle.unref?.();
  }

  private async stopIf(sidecar: Sidecar, why: string): Promise<void> {
    const current = this.sidecars.get(sidecar.spec.key);
    if (current && (await current.catch(() => null)) === sidecar) this.sidecars.delete(sidecar.spec.key);
    await this.halt(sidecar, why);
  }

  private async halt(sidecar: Sidecar, why: string): Promise<void> {
    if (!sidecar.exited) {
      this.opts.log?.(`MCP sidecar of ${sidecar.spec.name} ${why}`);
      sidecar.ended(`the MCP server of ${sidecar.spec.name} was ${why === 'idle' ? 'stopped (idle)' : why}`);
    }
    sidecar.handle.endInput?.();
    await sidecar.handle.stop(2000).catch(() => undefined);
  }

  private async sidecarFor(spec: McpSidecarSpec): Promise<Sidecar> {
    const fingerprint = fingerprintOf(spec);
    const current = this.sidecars.get(spec.key);
    if (current) {
      const sidecar = await current.catch(() => null);
      if (sidecar && !sidecar.exited && sidecar.fingerprint === fingerprint) return sidecar;
      // Exited, failed to start or changed: replace it (a concurrent caller may already have).
      if (this.sidecars.get(spec.key) === current) {
        this.sidecars.delete(spec.key);
        if (sidecar && !sidecar.exited) await this.halt(sidecar, 'replaced (changed spec)');
      } else {
        return this.sidecarFor(spec);
      }
    }
    const starting = this.start(spec, fingerprint);
    this.sidecars.set(spec.key, starting);
    starting.catch(() => {
      if (this.sidecars.get(spec.key) === starting) this.sidecars.delete(spec.key);
    });
    return starting;
  }

  private async start(spec: McpSidecarSpec, fingerprint: string): Promise<Sidecar> {
    const handle = await this.opts.runtime.start({
      runId: `mcp-sidecar-${spec.key.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`,
      // The run image: its entrypoint takes the secrets from the first stdin line (session secrets, task 252).
      image: this.opts.image(),
      argv: [spec.command, ...spec.args],
      env: { ...spec.env },
      ...(Object.keys(spec.secret_env).length ? { secretEnv: { ...spec.secret_env } } : {}),
      cwd: '/tmp',
      stdinOpen: true,
      limits: { memoryMb: spec.memory_mb, cpus: 1, pids: 256 },
      labels: {
        ...managedLabels({
          kind: 'mcp_sidecar',
          createdBy: 'system',
          ...(this.opts.nodeId ? { node: this.opts.nodeId } : {}),
        }),
        'vibem.mcp': spec.name,
        'vibem.mcp_sidecar': spec.key,
      },
    });
    const sidecar = new Sidecar(fingerprint, spec, handle);
    void (async () => {
      try {
        for await (const line of handle.output()) sidecar.onLine(line);
      } catch {
        // the stream broke: the exit below says why
      }
      const exit = await handle.wait().catch(() => null);
      if (!sidecar.exited) {
        const tail = sidecar.stderr.slice(-5).join(' | ');
        sidecar.ended(
          scrubSecrets(
            `the MCP server of ${spec.name} exited (${exit?.exitCode ?? exit?.signal ?? '?'})${tail ? `: ${tail}` : ''}`,
            spec.secret_env,
          ),
        );
        this.opts.log?.(`MCP sidecar of ${spec.name} exited`);
      }
      if (this.sidecars.has(spec.key)) {
        const mine = await this.sidecars.get(spec.key)!.catch(() => null);
        if (mine === sidecar) this.sidecars.delete(spec.key);
      }
    })();
    try {
      const init = await sidecar.request(
        'initialize',
        { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'vibem-mcp-proxy', version: '1' } },
        this.opts.initTimeoutMs ?? 60_000,
      );
      if (init.error !== undefined) {
        throw new Error(`initialize failed: ${JSON.stringify(init.error).slice(0, 500)}`);
      }
      sidecar.init = init.result ?? {};
      sidecar.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    } catch (err) {
      await this.halt(sidecar, 'stopped (start failed)');
      throw new Error(scrubSecrets((err as Error).message, spec.secret_env), { cause: err });
    }
    this.opts.log?.(`MCP sidecar of ${spec.name} started (${spec.memory_mb} MB)`);
    return sidecar;
  }
}

/** What makes two specs the same server (idle time aside); secrets only as a hash. */
export function fingerprintOf(spec: McpSidecarSpec): string {
  const { idle_s: _idle, ...rest } = spec;
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex');
}

/** Replaces secret values (6+ characters) in text going back to the master. */
export function scrubSecrets(text: string, secrets: Readonly<Record<string, string>>): string {
  let out = text;
  for (const v of Object.values(secrets)) if (v.length >= 6) out = out.split(v).join('***');
  return out;
}
