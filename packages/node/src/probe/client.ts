/**
 * The provisioning probe (SPEC §17.36, task 503): a root service the bootstrap line installs. On first start it
 * registers with its one-time provisioning token (the master uses it up), stores its probe secret in a root-only state
 * file and removes the token from its env file; then it keeps a WebSocket to the master (HTTPS pinned to the master's
 * internal CA), says hello, reports its inventory, and runs commands as root — **only for a session the master opened
 * on this connection** (`session.open`); anything else is refused. Reconnects with back-off; a dead registration
 * (token used/expired and no state) ends with exit code 78, which the unit does not restart.
 */
import { spawn } from 'node:child_process';
import { request as httpsRequest } from 'node:https';
import { chmod, readFile, rename, writeFile } from 'node:fs/promises';
import {
  MasterToProbeMessage,
  PROBE_OUTPUT_MAX,
  PROBE_WS_CLOSE,
  type ProbeCommand,
  type ProbeExecResult,
  type ProbeHello,
  type ProbeRegistered,
  type ProbeToMasterMessage,
} from '@vibem/shared';
import type { WebSocketFactory, WebSocketLike } from '../agent.js';
import { collectInventory, type ProbeHost } from './inventory.js';

export const PROBE_EXIT_UNREGISTERED = 78;
/** Chunk size of live output sent to the master. */
const CHUNK = 16 * 1024;

export interface ProbeState {
  probe_id: string;
  secret: string;
}

/** Registration over HTTPS pinned to the CA (a fake in tests). */
export type ProbeRegisterFn = (
  master: string,
  body: { token: string; hello: ProbeHello },
) => Promise<{ status: number; body: unknown }>;

/** Runs one command as this (root) process (a fake in tests). */
export type ProbeRunFn = (
  command: ProbeCommand,
  timeoutS: number,
  onOutput: (stream: 'stdout' | 'stderr', data: string) => void,
) => Promise<ProbeExecResult>;

export interface ProbeClientOptions {
  master: string;
  /** The provisioning token (only needed until registered). */
  token?: string | undefined;
  statePath: string;
  /** The env file the token is removed from once registered. */
  envPath?: string | undefined;
  hello: () => ProbeHello;
  host: ProbeHost;
  connect: WebSocketFactory;
  register: ProbeRegisterFn;
  run: ProbeRunFn;
  log?: (msg: string) => void;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
}

export class ProbeClient {
  private socket: WebSocketLike | null = null;
  /** Sessions announced on the current connection: the only ones allowed to run commands. */
  private readonly sessions = new Set<string>();
  private stopped = false;
  private backoff: number;
  private retry: NodeJS.Timeout | undefined;
  private state: ProbeState | null = null;

  constructor(private readonly opts: ProbeClientOptions) {
    this.backoff = opts.initialBackoffMs ?? 1000;
  }

  private log(msg: string): void {
    this.opts.log?.(msg);
  }

  /** Loads the state or registers; returns false when it cannot register (no state, dead token). */
  async ensureRegistered(): Promise<boolean> {
    try {
      const raw = JSON.parse(await readFile(this.opts.statePath, 'utf8')) as Partial<ProbeState>;
      if (raw.probe_id && raw.secret) {
        this.state = { probe_id: raw.probe_id, secret: raw.secret };
        return true;
      }
    } catch {
      // not registered yet
    }
    if (!this.opts.token) {
      this.log('not registered and no provisioning token: run the bootstrap line again');
      return false;
    }
    const res = await this.opts.register(this.opts.master, { token: this.opts.token, hello: this.opts.hello() });
    if (res.status !== 201) {
      const msg = (res.body as { error?: { message?: string } } | null)?.error?.message ?? `HTTP ${res.status}`;
      this.log(`registration refused: ${msg}`);
      if (res.status === 401) return false;
      throw new Error(`registration failed: ${msg}`);
    }
    const reg = res.body as ProbeRegistered;
    this.state = { probe_id: reg.probe.id, secret: reg.secret };
    const tmp = `${this.opts.statePath}.tmp`;
    await writeFile(tmp, JSON.stringify(this.state), { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, this.opts.statePath);
    await this.dropToken();
    this.log(`registered as probe ${reg.probe.id} ("${reg.probe.name}")`);
    return true;
  }

  /** The used-up token has no business on disk any more (SPEC §17.36: one-time credentials are deleted). */
  private async dropToken(): Promise<void> {
    const path = this.opts.envPath;
    if (!path) return;
    try {
      const text = await readFile(path, 'utf8');
      const kept = text
        .split('\n')
        .filter((l) => !l.startsWith('VIBEM_PROVISION_TOKEN='))
        .join('\n');
      if (kept !== text) await writeFile(path, kept, { mode: 0o600 });
    } catch (err) {
      this.log(`could not remove the token from ${path}: ${(err as Error).message}`);
    }
  }

  /** Connects (and reconnects) until `stop()`. */
  start(): void {
    if (!this.state) throw new Error('register first');
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.socket?.close(1000, 'stopping');
  }

  private send(msg: ProbeToMasterMessage): void {
    if (this.socket?.readyState === 1) this.socket.send(JSON.stringify(msg));
  }

  private connect(): void {
    if (this.stopped || !this.state) return;
    const url = `${this.opts.master.replace(/^http/i, 'ws').replace(/\/+$/, '')}/api/v1/probes/ws`;
    const ws = this.opts.connect(url, { authorization: `Bearer ${this.state.secret}` });
    this.socket = ws;
    this.sessions.clear();
    ws.onopen = () => {
      this.backoff = this.opts.initialBackoffMs ?? 1000;
      this.send({ type: 'hello', hello: this.opts.hello() });
    };
    ws.onmessage = (ev) => {
      let msg: MasterToProbeMessage;
      try {
        msg = MasterToProbeMessage.parse(JSON.parse(String(ev.data)));
      } catch {
        this.log('ignored a malformed message');
        return;
      }
      void this.handle(msg);
    };
    ws.onclose = (ev) => {
      if (this.socket === ws) this.socket = null;
      this.sessions.clear();
      if (this.stopped) return;
      if (ev.code === PROBE_WS_CLOSE.protocol) {
        this.log(`the master needs another probe version (${ev.reason}); stopping`);
        this.stopped = true;
        return;
      }
      const wait = this.backoff;
      this.backoff = Math.min(this.backoff * 2, this.opts.maxBackoffMs ?? 30_000);
      this.retry = setTimeout(() => this.connect(), wait);
      this.retry.unref?.();
    };
    ws.onerror = () => undefined;
  }

  private async handle(msg: MasterToProbeMessage): Promise<void> {
    switch (msg.type) {
      case 'welcome':
      case 'inventory.request':
        if (msg.type === 'welcome') this.log(`connected as "${msg.name}"`);
        try {
          this.send({ type: 'inventory', inventory: await collectInventory(this.opts.host) });
        } catch (err) {
          this.log(`inventory failed: ${(err as Error).message}`);
        }
        return;
      case 'session.open':
        this.sessions.add(msg.session_id);
        this.log(`session ${msg.session_id} may run commands`);
        return;
      case 'session.close':
        this.sessions.delete(msg.session_id);
        this.log(`session ${msg.session_id} closed`);
        return;
      case 'exec': {
        if (!this.sessions.has(msg.session_id)) {
          this.log(`refused a command of session ${msg.session_id}: no such open session`);
          this.send({
            type: 'exec.result',
            request_id: msg.request_id,
            result: {
              ok: false,
              exit_code: null,
              signal: null,
              timed_out: false,
              stdout: '',
              stderr: '',
              truncated: false,
              error: 'refused: commands run only inside an open provisioning/diagnostic session',
            },
          });
          return;
        }
        const result = await this.opts.run(msg.command, msg.timeout_s, (stream, data) => {
          for (let i = 0; i < data.length; i += CHUNK) {
            this.send({ type: 'exec.output', request_id: msg.request_id, stream, data: data.slice(i, i + CHUNK) });
          }
        });
        this.send({ type: 'exec.result', request_id: msg.request_id, result });
        return;
      }
    }
  }
}

/** Runs a command as this process (root on the machine): no stdin, its own process group, killed at the timeout. */
export const runAsProbe: ProbeRunFn = (command, timeoutS, onOutput) =>
  new Promise((resolve) => {
    const [file, args] = 'argv' in command ? [command.argv[0]!, command.argv.slice(1)] : ['sh', ['-c', command.script]];
    const out = { stdout: '', stderr: '' };
    let truncated = false;
    let timedOut = false;
    const child = spawn(file, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      env: {
        PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        HOME: '/root',
        LANG: 'C.UTF-8',
        DEBIAN_FRONTEND: 'noninteractive',
      },
      cwd: '/',
    });
    const take = (stream: 'stdout' | 'stderr') => (d: Buffer) => {
      const text = d.toString('utf8');
      onOutput(stream, text);
      const room = PROBE_OUTPUT_MAX - out[stream].length;
      if (text.length > room) truncated = true;
      if (room > 0) out[stream] += text.slice(0, room);
    };
    child.stdout.on('data', take('stdout'));
    child.stderr.on('data', take('stderr'));
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, timeoutS * 1000);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, exit_code: null, signal: null, timed_out: false, ...out, truncated, error: err.message });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        ok: code === 0 && !timedOut,
        exit_code: code,
        signal: signal ?? null,
        timed_out: timedOut,
        ...out,
        truncated,
        error: null,
      });
    });
  });

/** `POST <master>/api/v1/probes/register` over HTTPS that trusts only the master's CA (no host name check). */
export function pinnedRegister(ca: string): ProbeRegisterFn {
  return (master, body) =>
    new Promise((resolve, reject) => {
      const url = new URL('/api/v1/probes/register', master);
      const data = JSON.stringify(body);
      const req = httpsRequest(
        url,
        {
          method: 'POST',
          ca,
          checkServerIdentity: () => undefined,
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
          timeout: 30_000,
        },
        (res) => {
          let text = '';
          res.on('data', (d: Buffer) => (text += d.toString()));
          res.on('end', () => {
            let parsed: unknown = null;
            try {
              parsed = JSON.parse(text);
            } catch {
              // not JSON
            }
            resolve({ status: res.statusCode ?? 0, body: parsed });
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('timed out')));
      req.on('error', reject);
      req.end(data);
    });
}
