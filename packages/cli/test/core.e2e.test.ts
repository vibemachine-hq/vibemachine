// CLI core e2e (task 193): status/whoami/login/logout against a real test master over HTTP; request headers
// (request id, traceparent, idempotency key, If-Match), errors and exit codes.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { Context, describeError } from '../src/context.js';
import { ApiError } from '@vibem/shared';
import { fakeIO } from './io.js';
import { startTestMaster, TEST_SETUP_CODE, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
});
afterAll(async () => {
  await m.close();
});

const env = (extra: Record<string, string> = {}) => ({ VIBEM_API: m.url, VIBEM_TOKEN: m.owner, ...extra });

describe('vibem status / whoami', () => {
  it('prints health, versions and the identity; --json is machine-readable', async () => {
    const io = fakeIO({ env: env() });
    expect(await main(['status'], io)).toBe(0);
    expect(io.stdout[0]).toMatch(new RegExp(`^${m.url}  ok  role master`));
    expect(io.stdout[1]).toMatch(/^master \S+ {2}protocol \d+ {2}api v1 {2}cli /);
    expect(io.stdout[2]).toBe('authenticated as owner via token');
    const j = fakeIO({ env: env() });
    expect(await main(['status', '--json'], j)).toBe(0);
    expect(JSON.parse(j.stdout.join('\n'))).toMatchObject({ health: { status: 'ok' }, auth: { scope: 'owner' } });
  });

  it('whoami without a valid token exits 1; a 401 on a protected call carries a login hint', async () => {
    const anon = fakeIO({ env: { VIBEM_API: m.url } });
    expect(await main(['whoami'], anon)).toBe(1);
    expect(anon.stdout).toEqual(['not authenticated']);
    const bad = fakeIO({ env: env({ VIBEM_TOKEN: 'vbm_nope' }) });
    expect(await main(['whoami'], bad)).toBe(1);
    const logout = fakeIO({ env: env({ VIBEM_TOKEN: 'vbm_nope' }) });
    logout.files.set('/home/test/.config/vibem/config.json', {
      content: JSON.stringify({ token: 'vbm_nope', token_id: '01ARZ3NDEKTSV4RRFFQ69G5FAV' }),
      mode: 0o600,
    });
    expect(await main(['logout'], logout)).toBe(0);
    // Task VM-177: a refusal only for taken resources points at --force.
    expect(
      describeError(
        new ApiError(409, 'conflict', 'no node can take the run: pi: not enough allocatable resources (…)', {
          reason: 'no_placement',
          forceable: true,
          force_node: 'pi',
        }),
      ).at(-1),
    ).toBe(
      '  hint: only the allocatable resources are taken; add --force to start it anyway on pi (overcommit, may be OOM-killed)',
    );
    expect(describeError(new ApiError(401, 'unauthorized', 'authentication required')).join('\n')).toMatch(
      /vibem login/,
    );
  });

  it('an unreachable master is a network error with a hint (after retries)', async () => {
    const io = fakeIO({ env: { VIBEM_API: 'http://127.0.0.1:1' } });
    expect(await main(['status'], io)).toBe(1);
    expect(io.stderr.join('\n')).toMatch(/is the master running/);
  });

  it('--api overrides the environment', async () => {
    const io = fakeIO({ env: { VIBEM_API: 'http://127.0.0.1:1', VIBEM_TOKEN: m.owner } });
    expect(await main(['status', '--api', m.url], io)).toBe(0);
  });
});

describe('vibem login / logout', () => {
  it('logs in with the password from stdin, stores an owner token 0600, logout revokes it', async () => {
    const setup = await fetch(`${m.url}/api/v1/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'correct horse battery staple', setup_code: TEST_SETUP_CODE }),
    });
    expect(setup.status).toBe(201);

    const wrong = fakeIO({ env: { VIBEM_API: m.url }, stdin: 'nope-nope-nope\n' });
    expect(await main(['login'], wrong)).toBe(1);
    expect(wrong.files.size).toBe(0);

    const io = fakeIO({ env: { VIBEM_API: m.url }, stdin: 'correct horse battery staple\n' });
    expect(await main(['login'], io)).toBe(0);
    const path = '/home/test/.config/vibem/config.json';
    const saved = io.files.get(path);
    expect(saved?.mode).toBe(0o600);
    const config = JSON.parse(saved!.content) as { api: string; token: string; token_id: string };
    expect(config.api).toBe(m.url);
    expect(config.token).toMatch(/^vbm_/);
    expect(io.stdout[0]).toMatch(/logged in: token vibem-cli@testhost saved/);
    expect(io.stdout.join('\n')).not.toContain(config.token);

    // The stored token works without VIBEM_TOKEN.
    const who = fakeIO({ env: { VIBEM_API: m.url } });
    who.files.set(path, saved!);
    expect(await main(['whoami'], who)).toBe(0);
    expect(who.stdout).toEqual(['authenticated as owner via token']);

    const out = fakeIO({ env: { VIBEM_API: m.url } });
    out.files.set(path, saved!);
    expect(await main(['logout'], out)).toBe(0);
    expect(JSON.parse(out.files.get(path)!.content)).toEqual({ api: m.url });
    expect(m.db.repos.apiTokens.list().some((t) => t.id === config.token_id)).toBe(false);
    expect(await main(['login'], fakeIO({ env: { VIBEM_API: m.url } }))).toBe(2);
  });
});

describe('request plumbing', () => {
  it('sends one request id and trace per invocation, an idempotency key per POST, If-Match from --if-version', async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const io = fakeIO({
      env: env(),
      fetch: (url, init) => {
        seen.push({ url, headers: init.headers });
        return globalThis.fetch(url, init);
      },
    });
    const command = {
      path: ['x'],
      summary: 'x',
      write: true,
      run: () => Promise.resolve(0),
    };
    const ctx = new Context(
      io,
      { api: m.url, token: m.owner, project: undefined, configPath: '/x' },
      command,
      { 'if-version': '1' },
      {},
    );
    await ctx.call('getHealth');
    const { token } = m.tokens.create({ scope: 'owner', name: 'a' });
    // VM-2948: a write without a version is refused before it is sent, unless a checked one went before it.
    await expect(ctx.call('createToken', { body: { scope: 'owner', name: 'x' } })).rejects.toThrow(
      /--if-version: POST \/tokens has no version to check; nothing was changed/,
    );
    expect(seen).toHaveLength(1);
    await ctx.call('patchToken', { params: { id: token.id }, body: { name: 'b' } });
    await ctx.call('createToken', { body: { scope: 'owner', name: 'c' } });
    expect(new Set(seen.map((s) => s.headers['x-request-id']))).toEqual(new Set([ctx.invocation]));
    expect(seen[0]?.headers.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(seen[1]?.headers['idempotency-key']).toBe(`${ctx.invocation}-2`);
    expect(seen[2]?.headers['idempotency-key']).toBe(`${ctx.invocation}-3`);
    expect(seen[1]?.headers['if-match']).toBe('"1"');
    expect(seen[2]?.headers['if-match']).toBeUndefined();
    expect(() =>
      new Context(io, ctx.settings, command, { 'if-version': 'x' }, {}).int('if-version', { min: 1 }),
    ).toThrow(/must be an integer/);
  });

  it('retries a failed POST once with the same idempotency key', async () => {
    const keys: string[] = [];
    let fail = true;
    const io = fakeIO({
      env: env(),
      fetch: (url, init) => {
        if (init.method === 'POST') keys.push(init.headers['idempotency-key'] ?? '');
        if (fail && init.method === 'POST') {
          fail = false;
          return Promise.reject(new Error('socket hang up'));
        }
        return globalThis.fetch(url, init);
      },
    });
    const command = { path: ['x'], summary: 'x', run: () => Promise.resolve(0) };
    const ctx = new Context(io, { api: m.url, token: m.owner, project: undefined, configPath: '/x' }, command, {}, {});
    const created = await ctx.call('createToken', { body: { scope: 'owner', name: 'retry' } });
    expect(created.token.name).toBe('retry');
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(m.db.repos.apiTokens.list().filter((t) => t.name === 'retry')).toHaveLength(1);
  });

  it('lists follow --all, translate --filter and print the next cursor', async () => {
    for (let i = 0; i < 5; i++) m.tokens.create({ scope: 'owner', name: `list-${i}` });
    const command = { path: ['x'], summary: 'x', list: true, run: () => Promise.resolve(0) };
    const make = (values: Record<string, string | boolean | string[]>) => {
      const io = fakeIO({ env: env() });
      return {
        io,
        ctx: new Context(io, { api: m.url, token: m.owner, project: undefined, configPath: '/x' }, command, values, {}),
      };
    };
    const page = make({ limit: '2' });
    await page.ctx.list(
      (q) => page.ctx.call('listTokens', { query: q as never }),
      (t) => t.name ?? t.id,
    );
    expect(page.io.stdout).toHaveLength(2);
    expect(page.io.stderr[0]).toMatch(/^more: --cursor /);
    const all = make({ limit: '2', all: true, filter: ['name[contains]=list-'] });
    const items = await all.ctx.list(
      (q) => all.ctx.call('listTokens', { query: q as never }),
      (t) => t.name ?? t.id,
    );
    expect(items.map((t) => t.name).sort()).toEqual(['list-0', 'list-1', 'list-2', 'list-3', 'list-4']);
    expect(all.io.stderr).toEqual([]);
    const bad = make({ filter: ['nonsense'] });
    expect(() => bad.ctx.listQuery()).toThrow(/expected field=value/);
  });

  it('describes validation errors with paths and version conflicts with the current version', () => {
    expect(
      describeError(
        new ApiError(400, 'validation_failed', 'invalid body', [{ path: 'body.title', message: 'Required' }]),
      ),
    ).toEqual(['error: validation_failed: invalid body', '  body.title: Required']);
    expect(describeError(new ApiError(409, 'version_conflict', 'stale version', { current: { version: 4 } }))[1]).toBe(
      '  current version: 4 (retry with --if-version 4)',
    );
  });
});
