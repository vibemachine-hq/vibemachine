// Limits refresh (task 541): a real master and a joined node agent whose `account.probe` handler is the real
// probeAccount over a fake runtime — the vault credential travels by `secrets.request` on the probe id only, the
// reported windows land in the account's provider_limits, node choice and errors.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Account, AccountLoginCheckResult, AccountRefreshResult } from '@vibem/shared';
import { FakeRuntime } from '@vibem/shared/testing';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { probeAccount } from '../../node/src/account-probe.js';
import { AccountLocks, NodeDataDir } from '../../node/src/data-dir.js';
import { NodeAgent, joinMaster, nodeHello } from '../../node/src/index.js';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

let root: string;
let app: FastifyInstance;
let db: MasterDatabase;
let url: string;
let owner: string;
let agent: NodeAgent;
let runtime: FakeRuntime;
const secretsAsked: string[] = [];

const rateLine = (five: number) =>
  JSON.stringify({
    type: 'rate_limit_event',
    rate_limit_info: {
      status: 'allowed',
      unifiedWindows: {
        five_hour: { utilization: five, resetsAt: 1795620871, status: 'allowed' },
        seven_day: { utilization: 0.24, resetsAt: 1795907388, status: 'allowed' },
      },
    },
  });
const okLine = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'OK', session_id: 's' });

async function call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${url}/api/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${owner}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as T };
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'vibem-probe-api-'));
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: join(root, 'master') }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    git: new FakeGitProvider(),
  });
  // Another worker may take the port between the check and the bind (VM-663: EADDRINUSE failed the whole file).
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  url = `http://127.0.0.1:${port}`;

  const data = new NodeDataDir(join(root, 'node'), { homes: [join(root, 'home')] });
  await data.init();
  const locks = new AccountLocks(data.path('locks'));
  runtime = new FakeRuntime();
  const join_ = app.nodes!.createJoinToken({ name: 'pi' });
  const joined = await joinMaster({ master: url, joinToken: join_.secret, name: 'pi', hello: nodeHello() });
  agent = new NodeAgent({
    master: url,
    token: joined.token,
    hello: () => nodeHello({ arch: 'arm64' }),
    heartbeat: () => ({ cpu: 1 }),
    // VM-2209: the node's login check answers by account name (the real one reads the login's credential file).
    accountAuthCheck: async ({ account }) =>
      account.name.includes('revoked') ? { status: 'refused', reason: 'HTTP 401' } : { status: 'ok' },
    accountProbe: (input, secrets) =>
      probeAccount(
        input,
        () => {
          secretsAsked.push(input.probeId);
          return secrets();
        },
        { runtime, image: 'vibemachine-run:dev', dataDir: data, locks },
      ),
  });
  agent.start();
  const end = Date.now() + 30_000;
  while (agent.state !== 'connected' && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  if (agent.state !== 'connected') throw new Error(`node agent did not connect within 30 s (state ${agent.state})`);
  // Master start, node join and connect under a fully loaded host (VM-663) outgrow the default 10 s hook timeout.
}, 60_000);
afterAll(async () => {
  agent?.stop();
  await app?.close();
  db?.close();
  rmSync(root, { recursive: true, force: true });
});

describe('POST /accounts/:id/refresh-limits (task 541)', () => {
  it('vault account: one cheap call with the credential, windows stored as provider limits', async () => {
    expect((await call('POST', '/secrets', { name: 'CLAUDE_MAIN_TOKEN', value: 'sk-ant-oat01-probe' })).status).toBe(
      201,
    );
    const created = await call<Account>('POST', '/accounts', {
      provider: 'claude',
      name: 'claude-main',
      kind: 'subscription',
      secret: 'CLAUDE_MAIN_TOKEN',
    });
    expect(created.status).toBe(201);
    runtime.script({ output: [rateLine(0.16), okLine], exitCode: 0 });
    const asked = secretsAsked.length;
    const res = await call<AccountRefreshResult>('POST', '/accounts/claude-main/refresh-limits', {});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', reason: null, node_name: 'pi' });
    expect(res.body.windows.map((w) => [w.name, w.utilization])).toEqual([
      ['five_hour', 0.16],
      ['seven_day', 0.24],
    ]);
    expect(res.body.account.provider_limits?.windows).toHaveLength(2);
    // The credential reached the container only through secrets.request on the probe id.
    expect(secretsAsked).toHaveLength(asked + 1);
    expect(runtime.started.at(-1)!.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('sk-ant-oat01-probe');
    const stored = await call<Account>('GET', '/accounts/claude-main');
    expect(stored.body.provider_limits?.windows.find((w) => w.name === 'five_hour')?.utilization).toBe(0.16);
    const audit = db.repos.events.list({ limit: 50 }).map((e) => e.type);
    expect(audit).toEqual(expect.arrayContaining(['account.limits_refreshed', 'secrets.delivered']));
  });

  it('a refused credential: failed with the reason, nothing stored', async () => {
    // Its own account: the tests of this file share one master and run in any order (VM-1528).
    expect(
      (await call('POST', '/secrets', { name: 'CLAUDE_REFUSED_TOKEN', value: 'sk-ant-oat01-refused' })).status,
    ).toBe(201);
    const created = await call<Account>('POST', '/accounts', {
      provider: 'claude',
      name: 'claude-refused',
      kind: 'subscription',
      secret: 'CLAUDE_REFUSED_TOKEN',
    });
    expect(created.status).toBe(201);
    runtime.script({
      output: [
        JSON.stringify({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          result: 'Invalid API key · Please run /login',
        }),
      ],
      exitCode: 1,
    });
    const res = await call<AccountRefreshResult>('POST', '/accounts/claude-refused/refresh-limits', {});
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('failed');
    expect(res.body.reason).toMatch(/Invalid API key/);
    expect(res.body.windows).toEqual([]);
    expect((await call<Account>('GET', '/accounts/claude-refused')).body.provider_limits ?? null).toBeNull();
  });

  it('a node login that is on no node: 409 node_unavailable; an unknown node: 404', async () => {
    const created = await call<Account>('POST', '/accounts', {
      provider: 'codex',
      name: 'codex-pi',
      kind: 'subscription',
    });
    expect(created.status).toBe(201);
    const res = await call<{ error: { details?: { reason?: string } } }>(
      'POST',
      '/accounts/codex-pi/refresh-limits',
      {},
    );
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain('node_unavailable');
    expect((await call('POST', '/accounts/claude-main/refresh-limits', { node: 'nope' })).status).toBe(404);
  });

  it('secrets.request for an id that is no pending probe gets nothing', async () => {
    // A well-formed id (a malformed one is a bad message: the master drops the connection and the node reconnects,
    // which failed the next test of this file under --sequence.shuffle, VM-1528).
    await expect(agent.requestSecrets('01PRBE0000000000000000000X')).rejects.toThrow();
    expect(agent.state).toBe('connected');
  });
});

describe('POST /accounts/:id/check-login (VM-2209)', () => {
  const nodeLogin = async (name: string) => {
    const created = await call<Account>('POST', '/accounts', { provider: 'codex', name, kind: 'subscription' });
    expect(created.status).toBe(201);
    const node = db.repos.nodes.list().find((n) => n.name === 'pi')!;
    db.repos.accounts.update(created.body.id, { nodes: [node.id] });
    return node;
  };

  it('asks each connected node holding the login and answers the outcome with the account; a refusal invalidates it', async () => {
    const node = await nodeLogin('codex-check-ok');
    const ok = await call<AccountLoginCheckResult>('POST', '/accounts/codex-check-ok/check-login');
    expect(ok.status).toBe(200);
    expect(ok.body.checks).toEqual([{ node_id: node.id, node_name: 'pi', status: 'ok', reason: null }]);
    expect(ok.body.account.node_states[node.id]?.state).not.toBe('invalid');
    await nodeLogin('codex-check-revoked');
    const bad = await call<AccountLoginCheckResult>('POST', '/accounts/codex-check-revoked/check-login');
    expect(bad.status).toBe(200);
    expect(bad.body.checks).toMatchObject([{ status: 'refused', reason: 'HTTP 401' }]);
    expect(bad.body.account.node_states[node.id]?.state).toBe('invalid');
  });

  it('an unknown account: 404', async () => {
    expect((await call('POST', '/accounts/nope-nope/check-login')).status).toBe(404);
  });
});
