/**
 * Provisioning probes on the master (SPEC §17.36, task 503). A probe registers once with its provisioning token (used
 * up) and gets a secret; it then holds a WebSocket (`/api/v1/probes/ws`, bearer = that secret), says `hello`, reports
 * its inventory and runs commands as root — **only inside a session** the master opened on it (a provisioning or
 * diagnostic session, tasks 421/424). The master refuses commands outside an open session, the probe refuses them too
 * (it only knows the sessions announced to it on this connection), and every command is audited (`probe.exec`).
 * Sessions live in memory: a master restart closes them (their owner re-opens them).
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  MasterToProbeMessage,
  PROBE_PROTOCOL,
  PROBE_WS_CLOSE,
  ProbeToMasterMessage,
  type Probe,
  type ProbeCommand,
  type ProbeExecResult,
  type ProbeRegistered,
  type ProbeRegisterRequest,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { ProbeRecord } from '../db/repositories/system.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { ProvisionService } from './provision.js';

export const PROBE_SECRET_PREFIX = 'vbm_probe_';
const HELLO_TIMEOUT_MS = 10_000;
/** Every probe connection is pinged this often; one silent for {@link MAX_SILENT_PINGS} pings is ended (VM-2434). */
const PING_MS = 30_000;
const MAX_SILENT_PINGS = 3;
/** Extra wait for a result beyond the command's own timeout (the probe kills it at its timeout). */
const RESULT_GRACE_MS = 15_000;

export interface ProbeSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  ping(): void;
  terminate(): void;
  on(event: 'pong', listener: () => void): unknown;
  on(event: 'message', listener: (data: unknown) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
}

export interface ProbeServiceOptions {
  repos: Pick<Repositories, 'probes'>;
  provision: Pick<ProvisionService, 'consume'>;
  events?: EventBus;
  now?: () => number;
  /** Hello deadline (tests). */
  helloTimeoutMs?: number;
}

interface Pending {
  probeId: string;
  resolve: (r: ProbeExecResult) => void;
  timer: NodeJS.Timeout;
  onOutput?: ((stream: 'stdout' | 'stderr', data: string) => void) | undefined;
}

const hashOf = (secret: string) => createHash('sha256').update(secret).digest('hex');

/** How a command is shown in the audit (scripts: first line + size; never more than 500 characters). */
export function describeCommand(c: ProbeCommand): string {
  if ('argv' in c) return c.argv.join(' ').slice(0, 500);
  const first = c.script.split('\n').find((l) => l.trim()) ?? '';
  return `sh -c ${JSON.stringify(first.slice(0, 200))}${c.script.length > first.length + 1 ? ` (+${c.script.length} bytes)` : ''}`.slice(
    0,
    500,
  );
}

export class ProbeService {
  private readonly now: () => number;
  private readonly sockets = new Map<string, ProbeSocket>();
  private readonly sessions = new Map<string, Set<string>>();
  private readonly pending = new Map<string, Pending>();
  private seq = 0;

  constructor(private readonly opts: ProbeServiceOptions) {
    this.now = opts.now ?? Date.now;
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  private shown(r: ProbeRecord): Probe {
    return {
      id: r.id,
      name: r.name,
      hostname: r.hostname,
      arch: r.arch,
      os: r.os,
      version: r.version,
      status: this.sockets.has(r.id) ? 'connected' : 'disconnected',
      inventory: r.inventory ?? null,
      sessions: [...(this.sessions.get(r.id) ?? [])],
      created_at: r.created_at,
      last_seen_at: r.last_seen_at,
      test_machine: r.test_run_id && r.test_machine_id ? { run_id: r.test_run_id, id: r.test_machine_id } : null,
    };
  }

  private audit(
    type: string,
    probe: ProbeRecord,
    actor: string,
    summary: string,
    data: Record<string, unknown>,
    nodeId?: string,
  ) {
    this.opts.events?.publish({
      type,
      actor,
      summary,
      ...(nodeId ? { node_id: nodeId } : {}),
      data: { probe_id: probe.id, name: probe.name, ...data },
    });
  }

  /** `POST /probes/register` (public): uses the provisioning token up; the probe secret is returned once. */
  register(req: ProbeRegisterRequest): ProbeRegistered {
    const token = this.opts.provision.consume(req.token);
    if (!token) throw new HttpError(401, 'unauthorized', 'invalid, used or expired provisioning token');
    const secret = PROBE_SECRET_PREFIX + randomBytes(24).toString('hex');
    const rec = this.opts.repos.probes.create({
      name: token.name,
      hostname: req.hello.hostname,
      arch: req.hello.arch,
      os: req.hello.os,
      version: req.hello.version,
      hash: hashOf(secret),
      provision_token_id: token.id,
      // A token bound to a run's test machine binds its probe (task VM-535).
      test_run_id: token.test_run_id,
      test_machine_id: token.test_machine_id,
    });
    this.audit(
      'probe.registered',
      rec,
      'system',
      `probe "${rec.name}" registered (${rec.hostname}, ${rec.os}, ${rec.arch})`,
      {
        hostname: rec.hostname,
      },
    );
    return { probe: this.shown(rec), secret };
  }

  /** The probe a secret belongs to. */
  authenticate(secret: string | undefined): ProbeRecord | undefined {
    if (!secret?.startsWith(PROBE_SECRET_PREFIX)) return undefined;
    return this.opts.repos.probes.byHash(hashOf(secret));
  }

  list(): Probe[] {
    return this.opts.repos.probes.list().map((r) => this.shown(r));
  }

  get(id: string): Probe {
    const r = this.opts.repos.probes.get(id);
    if (!r) throw HttpError.notFound('probe not found');
    return this.shown(r);
  }

  connected(id: string): boolean {
    return this.sockets.has(id);
  }

  private send(id: string, msg: MasterToProbeMessage): boolean {
    const s = this.sockets.get(id);
    if (!s) return false;
    s.send(JSON.stringify(MasterToProbeMessage.parse(msg)));
    return true;
  }

  /** The probe's WebSocket after authentication: hello within the deadline, then inventory and command results. */
  attach(probeId: string, socket: ProbeSocket): void {
    let helloDone = false;
    const deadline = setTimeout(() => {
      if (!helloDone) socket.close(PROBE_WS_CLOSE.noHello, 'no hello');
    }, this.opts.helloTimeoutMs ?? HELLO_TIMEOUT_MS);
    deadline.unref?.();
    // A connection that died without a close (power, network change, a router) must not show as connected (VM-2434).
    let silent = 0;
    const ping = setInterval(() => {
      if (silent >= MAX_SILENT_PINGS) return void socket.terminate();
      silent += 1;
      socket.ping();
    }, PING_MS);
    ping.unref?.();
    socket.on('pong', () => (silent = 0));
    socket.on('message', (raw) => {
      silent = 0;
      let msg: ProbeToMasterMessage;
      try {
        msg = ProbeToMasterMessage.parse(JSON.parse(String(raw)));
      } catch {
        socket.close(PROBE_WS_CLOSE.badMessage, 'bad message');
        return;
      }
      const rec = this.opts.repos.probes.get(probeId);
      if (!rec) return void socket.close(PROBE_WS_CLOSE.badMessage, 'unknown probe');
      if (!helloDone) {
        if (msg.type !== 'hello') return void socket.close(PROBE_WS_CLOSE.noHello, 'hello first');
        if (msg.hello.proto !== PROBE_PROTOCOL) {
          return void socket.close(PROBE_WS_CLOSE.protocol, `probe protocol ${PROBE_PROTOCOL} needed`);
        }
        helloDone = true;
        clearTimeout(deadline);
        const previous = this.sockets.get(probeId);
        if (previous && previous !== socket) previous.close(PROBE_WS_CLOSE.replaced, 'replaced');
        this.sockets.set(probeId, socket);
        this.opts.repos.probes.update(probeId, {
          hostname: msg.hello.hostname,
          os: msg.hello.os,
          version: msg.hello.version,
          arch: msg.hello.arch,
          last_seen_at: this.iso(),
        });
        this.send(probeId, { type: 'welcome', probe_id: probeId, name: rec.name });
        // Sessions opened before (or while it was away) are announced again: the probe only trusts this connection's.
        for (const s of this.sessions.get(probeId) ?? []) this.send(probeId, { type: 'session.open', session_id: s });
        this.audit('probe.connected', rec, 'system', `probe "${rec.name}" connected`, {});
        return;
      }
      switch (msg.type) {
        case 'inventory':
          this.opts.repos.probes.update(probeId, { inventory: msg.inventory, last_seen_at: this.iso() });
          break;
        case 'exec.output':
          this.pending.get(msg.request_id)?.onOutput?.(msg.stream, msg.data);
          break;
        case 'exec.result': {
          const p = this.pending.get(msg.request_id);
          if (p) {
            this.pending.delete(msg.request_id);
            clearTimeout(p.timer);
            p.resolve(msg.result);
          }
          break;
        }
        case 'hello':
          break;
      }
    });
    socket.on('close', () => {
      clearTimeout(deadline);
      clearInterval(ping);
      if (this.sockets.get(probeId) !== socket) return;
      this.sockets.delete(probeId);
      // Commands in flight lose their result with the connection.
      for (const [id, p] of this.pending) {
        if (p.probeId !== probeId) continue;
        this.pending.delete(id);
        clearTimeout(p.timer);
        p.resolve(failed('the probe disconnected before the command finished'));
      }
      try {
        this.opts.repos.probes.update(probeId, { last_seen_at: this.iso() });
        const rec = this.opts.repos.probes.get(probeId);
        if (rec) this.audit('probe.disconnected', rec, 'system', `probe "${rec.name}" disconnected`, {});
      } catch {
        // the master is shutting down (database closed)
      }
    });
  }

  /** Allows a session (provisioning/diagnostics) to run commands on the probe; announced to it when connected. */
  openSession(probeId: string, sessionId: string, actor: string): void {
    const rec = this.opts.repos.probes.get(probeId);
    if (!rec) throw HttpError.notFound('probe not found');
    const set = this.sessions.get(probeId) ?? new Set<string>();
    if (set.has(sessionId)) return;
    set.add(sessionId);
    this.sessions.set(probeId, set);
    this.send(probeId, { type: 'session.open', session_id: sessionId });
    this.audit('probe.session', rec, actor, `probe "${rec.name}": session ${sessionId} may run commands`, {
      session_id: sessionId,
      open: true,
    });
  }

  closeSession(probeId: string, sessionId: string, actor: string): void {
    const set = this.sessions.get(probeId);
    if (!set?.delete(sessionId)) return;
    this.send(probeId, { type: 'session.close', session_id: sessionId });
    const rec = this.opts.repos.probes.get(probeId);
    if (rec) {
      this.audit('probe.session', rec, actor, `probe "${rec.name}": session ${sessionId} closed`, {
        session_id: sessionId,
        open: false,
      });
    }
  }

  /**
   * Forgets a probe (task 511: after its machine became a node): its sessions end, its connection closes and its record
   * — with the hash of its secret — is deleted, so the secret on the machine no longer authenticates.
   */
  remove(probeId: string, actor: string): boolean {
    const rec = this.opts.repos.probes.get(probeId);
    if (!rec) return false;
    for (const s of [...(this.sessions.get(probeId) ?? [])]) this.closeSession(probeId, s, actor);
    this.sessions.delete(probeId);
    const socket = this.sockets.get(probeId);
    this.sockets.delete(probeId);
    socket?.close(1000, 'probe removed');
    this.opts.repos.probes.delete(probeId);
    this.audit('probe.removed', rec, actor, `probe "${rec.name}" removed`, {});
    return true;
  }

  /** Asks a connected probe for a fresh inventory (it answers with an `inventory` message). */
  requestInventory(probeId: string): boolean {
    return this.send(probeId, { type: 'inventory.request' });
  }

  /**
   * Runs a command as root on the probe for an open session (409 otherwise, 503 when it is not connected). Resolves
   * with the result (a refusal or a lost connection is a result with `error`); `onOutput` gets live chunks.
   */
  async exec(
    probeId: string,
    sessionId: string,
    command: ProbeCommand,
    opts: {
      timeout_s: number;
      actor: string;
      /** The node on the probe's machine, when the call named one: its page lists the command (VM-2841). */
      node_id?: string | undefined;
      onOutput?: ((stream: 'stdout' | 'stderr', data: string) => void) | undefined;
      /** The job that runs the command: it keeps the output (VM-3036). */
      job_id?: string | undefined;
    },
  ): Promise<ProbeExecResult> {
    const rec = this.opts.repos.probes.get(probeId);
    if (!rec) throw HttpError.notFound('probe not found');
    if (!this.sessions.get(probeId)?.has(sessionId)) {
      throw new HttpError(409, 'conflict', `session ${sessionId} is not open on probe "${rec.name}"`, {
        reason: 'no_session',
      });
    }
    if (!this.sockets.has(probeId)) {
      throw new HttpError(503, 'unavailable', `probe "${rec.name}" is not connected`);
    }
    const requestId = `x${++this.seq}-${randomBytes(4).toString('hex')}`;
    const shown = describeCommand(command);
    const result = await new Promise<ProbeExecResult>((resolve) => {
      const timer = setTimeout(
        () => {
          this.pending.delete(requestId);
          resolve(failed('no result from the probe (connection lost or timed out)'));
        },
        opts.timeout_s * 1000 + RESULT_GRACE_MS,
      );
      timer.unref?.();
      this.pending.set(requestId, { probeId, resolve, timer, onOutput: opts.onOutput });
      this.send(probeId, {
        type: 'exec',
        request_id: requestId,
        session_id: sessionId,
        command,
        timeout_s: opts.timeout_s,
      });
    });
    this.audit(
      'probe.exec',
      rec,
      opts.actor,
      `probe "${rec.name}" [${sessionId}]: ${shown} → ${result.error ?? (result.timed_out ? 'timed out' : `exit ${result.exit_code ?? result.signal}`)}`,
      {
        session_id: sessionId,
        command: shown,
        exit_code: result.exit_code,
        timed_out: result.timed_out,
        error: result.error,
        ...(opts.job_id ? { job_id: opts.job_id } : {}),
      },
      opts.node_id,
    );
    return result;
  }
}

function failed(error: string): ProbeExecResult {
  return {
    ok: false,
    exit_code: null,
    signal: null,
    timed_out: false,
    stdout: '',
    stderr: '',
    truncated: false,
    error,
  };
}
