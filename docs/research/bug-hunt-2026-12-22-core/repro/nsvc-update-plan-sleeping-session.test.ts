// VM-2222 (core bug hunt 2026-12-22): an update plan for a node's machine (POST /nodes/:id/update) waits for the node's
// *active* runs, else 409 `runs_active` (SPEC §17.36). The app counts `idle` sessions as active too, so a controller or
// chat that sleeps on the node (SPEC §10: "not ended … no node reservation") refuses every plan there, for ever: it
// never ends by itself. Everywhere else active means queued, starting or running (drain, node removal, node.update).
// Expected: the plan runs. Real app and route; only the probe on the machine is a stand-in.
import type { Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import type { ProbeSocket } from '../../../../packages/master/src/nodes/probes.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { PROBE_PROTOCOL } from '../../../../packages/shared/src/index.js';

/** The probe on the machine: every command succeeds. */
class FakeProbe implements ProbeSocket {
  private msg: ((d: unknown) => void)[] = [];
  readonly ran: string[] = [];
  send(raw: string): void {
    const m = JSON.parse(raw) as { type: string; request_id?: string; command?: { argv?: string[] } };
    if (m.type !== 'exec') return;
    if (m.command?.argv) this.ran.push(m.command.argv.join(' '));
    const result = {
      ok: true,
      exit_code: 0,
      signal: null,
      timed_out: false,
      stdout: '',
      stderr: '',
      truncated: false,
      error: null,
    };
    queueMicrotask(() => this.emit({ type: 'exec.result', request_id: m.request_id, result }));
  }
  close(): void {}
  on(event: 'message' | 'close', listener: (d?: unknown) => void): unknown {
    if (event === 'message') this.msg.push(listener);
    return this;
  }
  emit(m: object): void {
    for (const l of this.msg) l(JSON.stringify(m));
  }
}

let app: FastifyInstance;
let db: MasterDatabase;
let probe: FakeProbe;
let project: Project;
let nodeId: string;
let owner: string;

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
  });
  nodeId = db.repos.nodes.create({ name: 'pi', arch: 'arm64' }).id;
  project = db.repos.projects.create({ slug: 'alpha', name: 'Alpha' }) as Project;
});
afterEach(async () => {
  await app.close();
  db.close();
});

const auth = () => ({ authorization: `Bearer ${owner}` });
/** The owner ran the bootstrap line on the machine: its probe registers and connects. */
function bootstrap(): void {
  const hello = { hostname: 'pi', os: 'debian', arch: 'arm64', version: '1', proto: PROBE_PROTOCOL };
  const rec = db.repos.probes.create({ name: 'pi', ...hello, hash: 'h', provision_token_id: 't' } as never);
  probe = new FakeProbe();
  app.probes!.attach(rec.id, probe);
  probe.emit({ type: 'hello', hello });
}
const update = async () => {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/nodes/${nodeId}/update`,
    headers: auth(),
    payload: {
      reason: 'security updates',
      downtime: 'none',
      steps: [{ title: 'upgrade', command: { argv: ['apt-get', '-y', 'upgrade'] }, timeout_s: 60 }],
    },
  });
  const body = res.json() as { error?: { message: string }; ok?: boolean };
  return { status: res.statusCode, ok: body.ok ?? body.error?.message.slice(0, 60) };
};
const session = (mode: 'controller' | 'chat' | 'dev', status: 'idle' | 'running') =>
  db.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status,
    node_id: nodeId,
  } as never);

describe('VM-2222 an approved update plan for a machine', () => {
  it('control: runs on a node without sessions, and waits for a running one', async () => {
    bootstrap();
    const run = session('dev', 'running');
    expect((await update()).status).toBe(409);
    db.repos.runs.update(run.id, { status: 'succeeded' });
    expect(await update()).toEqual({ status: 200, ok: true });
    expect(probe.ran).toEqual(['apt-get -y upgrade']);
  });

  it('runs although a controller sleeps on the node', async () => {
    bootstrap();
    session('controller', 'idle');
    expect(app.nodes!.activeRuns(nodeId)).toBe(0); // what a drain of the same node waits for
    expect(await update()).toEqual({ status: 200, ok: true });
  });
});
