// Claude "Log in here" (task 545): a real master and a joined node agent whose setup-token handler is the real
// SetupTokenLogins over a fake runtime playing the CLI's pty screen; the token goes straight into the vault.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Account, SetupTokenPrompt } from '@vibem/shared';
import { FakeRuntime } from '@vibem/shared/testing';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { probeAccount } from '../../node/src/account-probe.js';
import { SetupTokenLogins } from '../../node/src/setup-token.js';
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
  root = mkdtempSync(join(tmpdir(), 'vibem-setup-token-api-'));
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
  // Retries EADDRINUSE: another worker may take the port between the check and the bind (VM-730).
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
    accountProbe: (input, secrets) =>
      probeAccount(input, secrets, { runtime, image: 'vibemachine-run:dev', dataDir: data, locks }),
    setupToken: new SetupTokenLogins({ runtime, image: 'vibemachine-run:dev', dataDir: data, codeTimeoutMs: 500 }),
  });
  agent.start();
  const end = Date.now() + 8000;
  while (agent.state !== 'connected' && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
});
afterAll(async () => {
  agent?.stop();
  await app?.close();
  db?.close();
  rmSync(root, { recursive: true, force: true });
});

const URL =
  'https://claude.com/cai/oauth/authorize?code=true&client_id=mock&response_type=code&redirect_uri=x&state=s1';
const TOKEN = `sk-ant-oat01-${'E2eToken_-'.repeat(8)}endAA`;
const SCREEN = [
  'Welcome\u001b[1Cto\u001b[1CClaude\u001b[1CCode\r',
  `\u001b]8;id=a;${URL}\u0007${URL}\u001b]8;;\u0007\r`,
  'Paste\u001b[1Ccode\u001b[1Chere\u001b[1Cif\u001b[1Cprompted\u001b[1C>\r',
];
/** The next `claude setup-token`: the screen, then the token after Enter when the code has a `#`. */
function cli(accept = true): void {
  let typed = '';
  runtime.script({
    output: SCREEN,
    hang: true,
    echo: (d) => {
      if (d !== '\r') {
        typed += d;
        return [];
      }
      return accept && typed.includes('#')
        ? ['Your\u001b[1COAuth\u001b[1Ctoken:', TOKEN]
        : ['OAuth error: Invalid code'];
    },
  });
}
const okLine = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'OK', session_id: 's' });

describe('Claude "Log in here" — /accounts/setup-token (task 545)', () => {
  it('start → URL from the node; finish with create → a Claude account whose vault credential is the token', async () => {
    cli();
    const start = await call<SetupTokenPrompt>('POST', '/accounts/setup-token', {});
    expect(start.status).toBe(200);
    expect(start.body).toMatchObject({ url: URL, node_name: 'pi' });
    expect(runtime.started.at(-1)!.argv[0]).toBe('script');
    const done = await call<Account>('POST', `/accounts/setup-token/${start.body.login_id}`, {
      code: 'abc#def',
      create: { name: 'claude-here', priority: 3 },
    });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ provider: 'claude', kind: 'subscription', name: 'claude-here', priority: 3 });
    expect(done.body.secret).toMatch(/^VIBEM_ACCOUNT_/);
    expect(JSON.stringify(done.body)).not.toContain('sk-ant');
    // The token is the account's credential: a limits refresh hands it to the session env.
    runtime.script({ output: [okLine], exitCode: 0 });
    expect((await call('POST', '/accounts/claude-here/refresh-limits', {})).status).toBe(200);
    expect(runtime.started.at(-1)!.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    // Nothing recorded the token.
    const events = db.repos.events.list({ limit: 100 });
    expect(events.map((e) => e.type)).toEqual(
      expect.arrayContaining(['account.setup_token_started', 'account.setup_token_done', 'account.created']),
    );
    expect(JSON.stringify(events)).not.toContain(TOKEN);
    // The login is used up.
    expect(
      (await call('POST', `/accounts/setup-token/${start.body.login_id}`, { code: 'a#b', create: { name: 'x' } }))
        .status,
    ).toBe(404);
  });

  it('re-login of an existing Claude account replaces its credential; a refused code is 400 bad_code', async () => {
    // Its own account: the tests of this file share one master and run in any order (VM-1528).
    db.repos.accounts.create({ provider: 'claude', name: 'claude-relogin', kind: 'subscription' });
    cli(false);
    const first = await call<SetupTokenPrompt>('POST', '/accounts/setup-token', { node: 'pi' });
    const refused = await call<{ error: { message: string } }>('POST', `/accounts/setup-token/${first.body.login_id}`, {
      code: 'no-hash',
      account: 'claude-relogin',
    });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain('bad_code');
    expect(refused.body.error.message).toContain('Invalid code');

    cli();
    const again = await call<SetupTokenPrompt>('POST', '/accounts/setup-token', {});
    const ok = await call<Account>('POST', `/accounts/setup-token/${again.body.login_id}`, {
      code: 'x#y',
      account: 'claude-relogin',
    });
    expect(ok.status).toBe(200);
    expect(ok.body.state).toBe('ok');
  });

  it('targets are checked before the code is spent; body needs exactly one target; cancel', async () => {
    db.repos.accounts.create({ provider: 'claude', name: 'claude-taken', kind: 'subscription' });
    cli();
    const s = await call<SetupTokenPrompt>('POST', '/accounts/setup-token', {});
    const id = s.body.login_id;
    expect(
      (await call('POST', `/accounts/setup-token/${id}`, { code: 'a#b', create: { name: 'claude-taken' } })).status,
    ).toBe(409);
    expect((await call('POST', `/accounts/setup-token/${id}`, { code: 'a#b', account: 'nope' })).status).toBe(404);
    expect((await call('POST', `/accounts/setup-token/${id}`, { code: 'a#b' })).status).toBe(400);
    const codex = await call<Account>('POST', '/accounts', {
      provider: 'codex',
      name: 'codex-x',
      kind: 'subscription',
    });
    expect(codex.status).toBe(201);
    expect((await call('POST', `/accounts/setup-token/${id}`, { code: 'a#b', account: 'codex-x' })).status).toBe(400);
    // Nothing was typed into the CLI so far.
    const input = [...runtime.input.values()].at(-1)!;
    expect(input.data).toEqual([]);
    expect((await call('DELETE', `/accounts/setup-token/${id}`)).status).toBe(200);
    expect((await call('POST', `/accounts/setup-token/${id}`, { code: 'a#b', create: { name: 'late' } })).status).toBe(
      404,
    );
    expect((await call('POST', '/accounts/setup-token', { node: 'nope' })).status).toBe(404);
  });
});
