/**
 * The provisioning probe (SPEC §17.36, task 503): a root service the bootstrap line installs. On first start it
 * registers with its one-time provisioning token (the master uses it up), stores its probe secret in a root-only state
 * file and removes the token from its env file; then it keeps a WebSocket to the master (HTTPS pinned to the master's
 * internal CA), says hello, reports its inventory, and runs commands as root — **only for a session the master opened
 * on this connection** (`session.open`); anything else is refused. Reconnects with back-off, also when the connection
 * died without a close: it pings the master and ends a silent connection (VM-2434). A dead registration
 * (token used/expired and no state) ends with exit code 78, which the unit does not restart.
 */
import { spawn } from 'node:child_process';
import { request as httpsRequest } from 'node:https';
import { chmod, readFile, rename, writeFile } from 'node:fs/promises';
import type { ProbeCommand, ProbeExecResult, ProbeHello, ProbeRegistered, ProbeToMasterMessage } from '@vibem/shared';
import { MasterToProbeMessage, PROBE_OUTPUT_MAX, PROBE_WS_CLOSE } from '@vibem/shared/node';
import type { WebSocketLike } from '../agent.js';
import { collectInventory, type ProbeHost } from './inventory.js';

export const PROBE_EXIT_UNREGISTERED = 78;
/** Chunk size of live output sent to the master. */
const CHUNK = 16 * 1024;

/** The probe pings the master this often (any WebSocket server answers a ping, so older masters do too). */
const PING_MS = 30_000;
/** After this many intervals without a word from the master the connection is dead (VM-2434). */
const MAX_SILENT_PINGS = 3;

/** The probe's socket (`ws`): the WHATWG part plus the ping frames and the hard end. */
export interface ProbeWebSocket extends WebSocketLike {
  ping(): void;
  /** Ends the connection without waiting for the other side's close. */
  terminate(): void;
  on(event: 'ping' | 'pong', listener: () => void): unknown;
}

export type ProbeWebSocketFactory = (url: string, headers: Record<string, string>) => ProbeWebSocket;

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
  connect: ProbeWebSocketFactory;
  register: ProbeRegisterFn;
  run: ProbeRunFn;
  log?: (msg: string) => void;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
}

export class ProbeClient {
  private socket: ProbeWebSocket | null = null;
  /** Sessions announced on the current connection: the only ones allowed to run commands. */
  private readonly sessions = new Set<string>();
  private stopped = false;
  private backoff: number;
  private retry: NodeJS.Timeout | undefined;
  private state: ProbeState | null = null;
  /** The last connection error (`ws` reports a refused upgrade only there: "Unexpected server response: 401"). */
  private lastError = '';
  /** Repeated identical close logs are rate-limited (task VM-176). */
  private lastCloseLog = { text: '', at: 0 };
  private finish: (code: number) => void = () => undefined;
  /**
   * Resolves with an exit code when the probe cannot go on by itself (task VM-176): 78 when the master does not know
   * it and there is no token to register again, or when the master needs another probe version.
   */
  readonly exited: Promise<number> = new Promise((resolve) => (this.finish = resolve));

  constructor(private readonly opts: ProbeClientOptions) {
    this.backoff = opts.initialBackoffMs ?? 1000;
  }

  private fatal(code: number, msg: string): void {
    this.log(msg);
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.finish(code);
  }

  private log(msg: string): void {
    this.opts.log?.(msg);
  }

  /**
   * Registers with the provisioning token when there is one (a token on disk means a bootstrap line ran after the last
   * registration, which drops the token: it wins over an older state, task VM-176), else loads the state. Returns false
   * when it cannot register (no state, dead token).
   */
  async ensureRegistered(): Promise<boolean> {
    let saved: ProbeState | null = null;
    try {
      const raw = JSON.parse(await readFile(this.opts.statePath, 'utf8')) as Partial<ProbeState>;
      if (raw.probe_id && raw.secret) saved = { probe_id: raw.probe_id, secret: raw.secret };
    } catch {
      // not registered yet
    }
    if (!this.opts.token) {
      if (saved) {
        this.state = saved;
        return true;
      }
      this.log('not registered and no provisioning token: run the bootstrap line again');
      return false;
    }
    if (await this.registerWithToken(this.opts.token)) return true;
    // The token is used up (e.g. a restart before it was dropped from the env file): the saved identity, if any.
    if (saved) {
      this.log(`using the saved registration (probe ${saved.probe_id})`);
      this.state = saved;
      return true;
    }
    return false;
  }

  /** Registers with the token and saves the state; false when the master refuses the token (used or expired). */
  private async registerWithToken(token: string): Promise<boolean> {
    const res = await this.opts.register(this.opts.master, { token, hello: this.opts.hello() });
    if (res.status !== 201) {
      const msg = (res.body as { error?: { message?: string } } | null)?.error?.message ?? `HTTP ${res.status}`;
      this.log(`registration refused: ${msg}`);
      if (res.status === 401) {
        await this.dropToken();
        return false;
      }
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
    const watch = this.watch(ws);
    ws.onopen = () => {
      this.backoff = this.opts.initialBackoffMs ?? 1000;
      this.send({ type: 'hello', hello: this.opts.hello() });
    };
    ws.onmessage = (ev) => {
      watch.heard();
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
      watch.end();
      if (this.socket === ws) this.socket = null;
      this.sessions.clear();
      if (this.stopped) return;
      const error = this.lastError;
      this.lastError = '';
      if (ev.code === PROBE_WS_CLOSE.protocol) {
        this.fatal(PROBE_EXIT_UNREGISTERED, `the master needs another probe version (${ev.reason}); stopping`);
        return;
      }
      const wait = this.backoff;
      this.backoff = Math.min(this.backoff * 2, this.opts.maxBackoffMs ?? 30_000);
      this.logClose(
        `connection closed (code ${ev.code}${ev.reason ? `, ${ev.reason}` : ''}${error ? `; ${error}` : ''})`,
      );
      // The master does not know this probe's secret (removed there, another master): register again with a token.
      if (/\b401\b/.test(error)) {
        void this.reRegister().then((ok) => {
          if (ok) this.schedule(wait);
        });
        return;
      }
      this.schedule(wait);
    };
    ws.onerror = (ev) => {
      const msg =
        (ev as { message?: unknown; error?: { message?: unknown } } | null)?.message ??
        (ev as { error?: { message?: unknown } } | null)?.error?.message;
      this.lastError = typeof msg === 'string' ? msg : 'connection error';
    };
  }

  /**
   * Ends a connection the master has been silent on, also one that never opens (VM-2434). It counts its own pings, not
   * the clock: a machine back from suspend first gets to ask, so a live connection and its running command stay.
   */
  private watch(ws: ProbeWebSocket): { heard: () => void; end: () => void } {
    let silent = 0;
    const heard = () => void (silent = 0);
    ws.on('ping', heard);
    ws.on('pong', heard);
    const timer = setInterval(() => {
      if (silent >= MAX_SILENT_PINGS) {
        clearInterval(timer);
        this.lastError = `the master was silent for ${(MAX_SILENT_PINGS * PING_MS) / 1000} s`;
        ws.terminate();
        return;
      }
      silent += 1;
      if (ws.readyState === 1) ws.ping();
    }, PING_MS);
    return { heard, end: () => clearInterval(timer) };
  }

  /**
   * The next connection attempt. The timer keeps the process alive (task VM-176: an `unref`ed one let the probe end
   * with exit 0 while it had nothing else to do).
   */
  private schedule(wait: number): void {
    if (this.stopped) return;
    this.retry = setTimeout(() => this.connect(), wait);
  }

  /** Logs a close, the same text at most once a minute. */
  private logClose(text: string): void {
    const now = Date.now();
    if (text === this.lastCloseLog.text && now - this.lastCloseLog.at < 60_000) return;
    this.lastCloseLog = { text, at: now };
    this.log(text);
  }

  /** The master rejected the saved secret: register with the token, or end with 78 when there is none. */
  private async reRegister(): Promise<boolean> {
    if (!this.opts.token) {
      this.fatal(
        PROBE_EXIT_UNREGISTERED,
        `the master does not know this probe (probe ${this.state?.probe_id ?? '?'}): run a new bootstrap line from Nodes > Add node`,
      );
      return false;
    }
    try {
      if (await this.registerWithToken(this.opts.token)) return true;
      this.fatal(PROBE_EXIT_UNREGISTERED, 'the master refused the provisioning token: run a new bootstrap line');
      return false;
    } catch (err) {
      this.log(`registering again failed: ${(err as Error).message}; retrying`);
      return true;
    }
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
    const take = (stream: 'stdout' | 'stderr') => (text: string) => {
      onOutput(stream, text);
      const room = PROBE_OUTPUT_MAX - out[stream].length;
      if (text.length > room) truncated = true;
      if (room > 0) out[stream] += text.slice(0, room);
    };
    // Characters split across reads of the pipe are decoded whole (VM-2326).
    child.stdout.setEncoding('utf8').on('data', take('stdout'));
    child.stderr.setEncoding('utf8').on('data', take('stderr'));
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
          res.setEncoding('utf8').on('data', (d: string) => (text += d));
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
