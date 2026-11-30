// MCP checks on nodes (task 137): a real master (with vault) and a node agent built with `nodeCapabilities` whose
// check is faked — `POST /mcp/:name/check` sends the server with secrets resolved (loopback = secure channel) and
// `${VAR}` run-env references left out, stores the result per node, raises one inbox item for a failing enabled
// server, leaves failing servers out of a project's MCP list and sums the tool-schema tokens.
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpCheckList, ProjectMcp } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../master/src/app.js';
import { TokenService } from '../../master/src/auth/tokens.js';
import { loadEnv } from '../../master/src/env.js';
import { FakeGitProvider } from '../../master/src/git/index.js';
import { createLogger } from '../../master/src/logger.js';
import { Redactor } from '../../master/src/redact.js';
import { SecretVault } from '../../master/src/secrets/index.js';
import { memoryDb } from '../../master/test/db.js';
import { freeTestPort } from '../../master/test/ports.js';
import {
  NodeAgent,
  NodeDataDir,
  joinMaster,
  nodeCapabilities,
  nodeHello,
  type McpCheckResult,
  type McpCheckTarget,
} from '../src/index.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('MCP checks on nodes (task 137)', () => {
  it('checks, stores, raises a failing server once and excludes it from runs; tokens are summed', async () => {
    const db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    const owner = tokens.create({ scope: 'owner' }).secret;
    const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
    vault.put({ name: 'SENTRY_TOKEN', value: 'sntrys_abcdefghijklmnop' });
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: createLogger({ level: 'silent', redactor: new Redactor() }),
      db,
      tokens,
      vault,
      git: new FakeGitProvider(),
    });
    let port = await freeTestPort(3109);
    for (;;) {
      try {
        await app.listen({ port, host: '127.0.0.1' });
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || port >= 3119) throw err;
        port = await freeTestPort(port + 1);
      }
    }
    cleanups.push(async () => {
      await app.close();
      db.close();
    });
    const url = `http://127.0.0.1:${port}`;
    const call = async <T>(method: string, path: string, body?: unknown) => {
      const res = await fetch(`${url}/api/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${owner}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as T };
    };
    expect(
      (
        await call('POST', '/mcp', {
          name: 'sentry',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@sentry/mcp-server@0.20.0'],
          install: { kind: 'npx', package: '@sentry/mcp-server', version: '0.20.0' },
          env: { SENTRY_ACCESS_TOKEN: '{{secret:SENTRY_TOKEN}}', SENTRY_HOST: 'sentry.example.com', URL: '${VIBEM_X}' },
        })
      ).status,
    ).toBe(200);
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    db.repos.projects.update(project.id, { config_overrides: { mcp: { dev: ['sentry', 'context7'] } } });

    const seen: McpCheckTarget[] = [];
    const answers: McpCheckResult[] = [
      { name: 'sentry', ok: true, tools: ['list_issues', 'get_issue'], schema_tokens: 1200, ms: 900 },
      { name: 'sentry', ok: false, tools: [], schema_tokens: 0, ms: 50, error: 'npm ERR! 404' },
      { name: 'sentry', ok: false, tools: [], schema_tokens: 0, ms: 50, error: 'npm ERR! 404' },
      { name: 'context7', ok: true, tools: ['resolve', 'docs'], schema_tokens: 800, ms: 400 },
      { name: 'sentry', ok: true, tools: ['list_issues'], schema_tokens: 600, ms: 700 },
    ];
    const dir = await mkdtemp(join(tmpdir(), 'vibem-mcpcheck-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const jt = app.nodes!.createJoinToken({ name: 'pi' });
    const joined = await joinMaster({ master: url, joinToken: jt.secret, name: 'pi', hello: nodeHello() });
    const agent = new NodeAgent({
      master: url,
      token: joined.token,
      hello: () => nodeHello(),
      heartbeat: () => ({}),
      ...nodeCapabilities({
        dataDir: new NodeDataDir(join(dir, 'node')),
        env: {},
        inventory: () =>
          Promise.resolve({
            collected_at: new Date().toISOString(),
            containers: [],
            images: [],
            volumes: [],
            networks: [],
            truncated: false,
            error: null,
          }),
        dockerActions: () => Promise.resolve({ ok: false, error: { code: 'unsupported', message: 'test' } }),
        mcpCheck: (server) => {
          seen.push(server);
          return Promise.resolve(answers.shift()!);
        },
      }),
      initialBackoffMs: 20,
    });
    cleanups.push(() => agent.stop());
    agent.start();
    await until(() => agent.state === 'connected');

    const first = await call<McpCheckList>('POST', '/mcp/sentry/check', {});
    expect(first.status).toBe(200);
    expect(seen[0]).toMatchObject({
      name: 'sentry',
      command: 'npx',
      env: { SENTRY_ACCESS_TOKEN: 'sntrys_abcdefghijklmnop', SENTRY_HOST: 'sentry.example.com' },
    });
    expect(seen[0]!.env).not.toHaveProperty('URL');
    expect(first.body.checks).toEqual([
      expect.objectContaining({
        node_name: 'pi',
        ok: true,
        tools: ['list_issues', 'get_issue'],
        schema_tokens: 1200,
        skipped_env: ['env.URL'],
      }),
    ]);
    const mcpOf = async () => (await call<ProjectMcp>('GET', `/projects/shop/mcp?mode=dev`)).body;
    expect(await mcpOf()).toMatchObject({ failing: [], schema_tokens: 1200, unchecked: ['context7'] });

    // Failing twice: one inbox item, the server is left out of runs.
    await call('POST', '/mcp/sentry/check', { node: 'pi' });
    await call('POST', '/mcp/sentry/check', { node: 'pi' });
    const items = db.repos.inbox.list({ type: 'health' });
    expect(items.map((i) => i.title)).toEqual(['MCP server sentry fails its check on pi']);
    expect(items[0]?.dedup_key).toMatch(/^mcp:sentry@/);
    expect(items[0]?.context).toContain('npm ERR! 404');
    await call('POST', '/mcp/context7/check', {});
    expect(await mcpOf()).toMatchObject({ failing: ['sentry'], schema_tokens: 800, unchecked: [] });
    expect((await call<ProjectMcp>('GET', '/projects/shop/mcp?mode=dev&node=pi')).body.failing).toEqual(['sentry']);
    expect((await call<McpCheckList>('GET', '/mcp/sentry/checks')).body.checks[0]).toMatchObject({
      ok: false,
      error: 'npm ERR! 404',
    });
    // Changing how it starts forgets the checks.
    expect((await call('PATCH', '/mcp/sentry', { args: ['-y', '@sentry/mcp-server@0.21.0'] })).status).toBe(200);
    expect((await call<McpCheckList>('GET', '/mcp/sentry/checks')).body.checks).toEqual([]);
    expect((await mcpOf()).failing).toEqual([]);
    // The fixed version passes its check: the health item resolves itself (VM-166).
    await call('POST', '/mcp/sentry/check', { node: 'pi' });
    expect(db.repos.inbox.get(items[0]!.id)).toMatchObject({ status: 'resolved' });
    expect(db.repos.inbox.get(items[0]!.id)?.context).toMatch(/Recovered after .*: the check passes again on pi/);
  });
});
