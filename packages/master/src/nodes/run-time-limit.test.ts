/**
 * Task VM-87: controller and chat sessions start with `max_run_minutes: null` (no wall-clock limit). A node of protocol
 * 25 gets the null; a protocol-24 node, which refuses it, gets the longest limit it accepts.
 */
import {
  LEGACY_MAX_RUN_MINUTES,
  NO_TIME_LIMIT_PROTOCOL,
  PROTOCOL_VERSION,
  TASK_ATTACHMENTS_PROTOCOL,
  type NodeRunStartMessage,
} from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { NodeService, type NodeSocket } from './service.js';

class FakeSocket implements NodeSocket {
  sent: Record<string, unknown>[] = [];
  private msg: ((d: unknown) => void)[] = [];
  send(data: string): void {
    const m = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(m);
    if (m.type === 'run.start') {
      queueMicrotask(() => this.emit({ type: 'command.result', request_id: m.request_id, ok: true, result: {} }));
    }
  }
  close(): void {}
  on(event: 'message' | 'close', listener: (d: unknown) => void): unknown {
    if (event === 'message') this.msg.push(listener);
    return this;
  }
  emit(m: object): void {
    for (const l of this.msg) l(JSON.stringify(m));
  }
  hello(proto: number): void {
    this.emit({ type: 'hello', proto, vibem_version: '0.4.0', arch: 'arm64' });
  }
  starts(): NodeRunStartMessage['run'][] {
    return this.sent.filter((m) => m.type === 'run.start').map((m) => m.run as NodeRunStartMessage['run']);
  }
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

const RUN = {
  id: '01M8A0000000000000000000R1',
  project_id: '01M8A0000000000000000000P1',
  project_slug: 'alpha',
  mode: 'controller',
  provider: 'claude',
  model: 'claude-opus-5-5',
  effort: 'medium',
  as_root: false,
  prompt: 'hello',
  resume_session: null,
  branch: 'vibem/run-x',
  max_run_minutes: null,
  resources: { mem_limit_mb: 1024, cpus: 1, pids: 256 },
  network: { policy: 'full', allow: [] },
  account: null,
  repos: [],
} as unknown as NodeRunStartMessage['run'];

let mdb: MasterDatabase;
let svc: NodeService;

beforeEach(() => {
  mdb = memoryDb();
  svc = new NodeService({
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    events: new EventBus({ repos: mdb.repos }),
    helloTimeoutMs: 60_000,
  });
});
afterEach(() => {
  svc.stop();
  mdb.close();
});

describe('run.start time limit by node protocol (task VM-87)', () => {
  it('protocol 25 gets null; protocol 24 gets the longest limit it accepts; set limits pass unchanged', async () => {
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(NO_TIME_LIMIT_PROTOCOL);
    const current = mdb.repos.nodes.create({ name: 'new', arch: 'arm64' });
    const sockNew = new FakeSocket();
    svc.attach(current.id, sockNew);
    sockNew.hello(PROTOCOL_VERSION);
    await flush();
    await svc.startRun(current.id, RUN);
    expect(sockNew.starts()[0]!.max_run_minutes).toBeNull();

    // A protocol-24 node only connects while the master accepts it (N-1); from protocol 26 on it is cordoned.
    if (NO_TIME_LIMIT_PROTOCOL - 1 < PROTOCOL_VERSION - 1) return;
    const old = mdb.repos.nodes.create({ name: 'old', arch: 'arm64' });
    const sockOld = new FakeSocket();
    svc.attach(old.id, sockOld);
    sockOld.hello(NO_TIME_LIMIT_PROTOCOL - 1);
    await flush();
    await svc.startRun(old.id, RUN);
    await svc.startRun(old.id, { ...RUN, mode: 'dev', max_run_minutes: 120 });
    expect(sockOld.starts().map((r) => r.max_run_minutes)).toEqual([LEGACY_MAX_RUN_MINUTES, 120]);
  });
});

describe('run.start task files by node protocol (task VM-150)', () => {
  it('protocol 26 gets attachments/task-<KEY>/ files; protocol 25 only the message ones', async () => {
    const att = (path: string) => ({ path, mime: 'text/plain', kind: 'file' as const, data: 'aGk=' });
    const run = {
      ...RUN,
      attachments: [att('attachments/task-VM-7/101500-a.log'), att('attachments/2026-11-30/101500-b.log')],
    } as NodeRunStartMessage['run'];
    const current = mdb.repos.nodes.create({ name: 'n26', arch: 'arm64' });
    const s26 = new FakeSocket();
    svc.attach(current.id, s26);
    s26.hello(PROTOCOL_VERSION);
    await flush();
    await svc.startRun(current.id, run);
    expect(s26.starts()[0]!.attachments!.map((a) => a.path)).toEqual([
      'attachments/task-VM-7/101500-a.log',
      'attachments/2026-11-30/101500-b.log',
    ]);
    // A protocol-25 node only connects while the master accepts it (N-1); from protocol 27 on it is cordoned.
    if (TASK_ATTACHMENTS_PROTOCOL - 1 < PROTOCOL_VERSION - 1) return;
    const old = mdb.repos.nodes.create({ name: 'n25', arch: 'arm64' });
    const s25 = new FakeSocket();
    svc.attach(old.id, s25);
    s25.hello(TASK_ATTACHMENTS_PROTOCOL - 1);
    await flush();
    await svc.startRun(old.id, run);
    await svc.startRun(old.id, { ...run, attachments: [att('attachments/task-VM-7/101500-a.log')] });
    const starts = s25.starts();
    expect(starts[0]!.attachments!.map((a) => a.path)).toEqual(['attachments/2026-11-30/101500-b.log']);
    expect(starts[1]!.attachments).toBeUndefined();
  });
});
