// Run lifecycle over the node channel (task 268): `POST /projects/:id/runs` on a real master with its in-process
// node; the node's RunExecutor plays a recorded Codex run on a FakeRuntime → running → succeeded, transcript stored,
// usage recorded, run token revoked; `POST /runs/:id/stop` stops a hanging session.
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { NodeDataDir, type ToolInstaller } from '@vibem/node';
import type { Node, Run } from '@vibem/shared';
import { FakeRuntime } from '@vibem/shared/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { startLocalNode } from '../src/nodes/local.js';
import { buildApp } from '../src/app.js';
import { applyDataMigrations, DATA_MIGRATIONS } from '../src/db/data-migrations.js';
import { TokenService } from '../src/auth/tokens.js';
import { PROVISION_AGENT_REQUESTS } from '../src/nodes/provision-agent.js';
import { loadEnv } from '../src/env.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';
import { neutralProbe } from './neutral-probe.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

// 12 s: with every CPU running a test worker (VIBEM_TEST_WORKERS, task VM-530) the local node took > 8 s to connect.
async function until(cond: () => boolean, ms = 12_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const fixture = (name: string) =>
  readFileSync(
    join(import.meta.dirname, '..', '..', 'agent-adapters', 'test', 'fixtures', 'codex', `${name}.jsonl`),
    'utf8',
  )
    .split('\n')
    .filter(Boolean);

async function setup(
  opts: {
    imageInfo?: Parameters<typeof startLocalNode>[0]['imageInfo'];
    toolInstaller?: Parameters<typeof startLocalNode>[0]['toolInstaller'];
    toolRegistry?: Parameters<typeof startLocalNode>[0]['toolRegistry'];
    nodeEnv?: Record<string, string>;
    /** The in-process node's host runtime (task 472). */
    hostRuntime?: FakeRuntime;
    /** The workspace's `.vibemachine/setup.sh` (task VM-35): sessions get a real dir holding it. */
    repoSetup?: string;
    /** Apply the data migrations first, as a master start does (VM-1156: `/integrations` writes reach accounts). */
    dataMigrations?: boolean;
  } = {},
) {
  const tmp = await mkdtemp(join(tmpdir(), 'vibem-run-e2e-'));
  const dataDir = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
  await dataDir.init();
  // The codex-pi login below must exist on disk before the node starts: the node caches its account list for 5 min
  // from the first heartbeat, and a later heartbeat without it (12 s+ into a long test, sooner under load) drops the
  // node from the account's nodes[], so runs find no usable account (VM-567).
  await mkdir(join(dataDir.path('accounts'), 'codex-pi', 'codex'), { recursive: true });
  await writeFile(join(dataDir.path('accounts'), 'codex-pi', 'codex', 'auth.json'), '{}');
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  if (opts.dataMigrations) await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true });
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
  });
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  cleanups.push(async () => {
    await app.close();
    db.close();
    // Task 447: the local node's stop waits for run bookkeeping; runs still waiting for an account lease are abandoned
    // (task 471: one used to create its lock file after the stop → ENOTEMPTY here).
    await rm(tmp, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${port}`;
  const runtime = new FakeRuntime();
  const installs: string[] = [];
  const local = startLocalNode({
    probe: neutralProbe,
    nodes: app.nodes!,
    url,
    name: 'pi',
    dataDir,
    env: opts.nodeEnv ?? {},
    spoolDir: join(tmp, 'spool'),
    runtime,
    ...(opts.hostRuntime ? { hostRuntime: opts.hostRuntime } : {}),
    workspace: {
      prepare: async (input) => {
        let dir = `/work/${input.sessionId}`;
        if (opts.repoSetup !== undefined) {
          dir = join(tmp, 'ws', input.sessionId);
          await mkdir(join(dir, '.vibemachine'), { recursive: true });
          await writeFile(join(dir, '.vibemachine', 'setup.sh'), opts.repoSetup);
        }
        return {
          sessionId: input.sessionId,
          dir,
          // A real dir: opencode sessions keep their data beside it (VM-1154).
          metaDir: join(tmp, 'sessions', input.sessionId, 'meta'),
          mounts: [],
          user: input.asRoot ? '0:0' : '1000:1000',
          repos: [],
          env: {},
        };
      },
    },
    diskUsage: () =>
      Promise.resolve({
        measured_at: new Date().toISOString(),
        images_mb: 0,
        caches_mb: 0,
        workspaces_mb: 0,
        total_mb: 0,
        runs: {},
      }),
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
    dockerActions: () => Promise.resolve({ ok: false, error: { code: 'unsupported', message: 'test' } }) as never,
    imageInfo: opts.imageInfo ?? (() => Promise.reject(new Error('no docker in this test'))),
    // First use installs the provider CLI (task 259): offline fakes of the npm registry and the install container.
    toolRegistry: opts.toolRegistry ?? { latest: () => Promise.resolve('0.172.0') },
    toolInstaller: mcpAware(
      opts.toolInstaller ?? {
        async install(_pkg, version, dir) {
          installs.push(version);
          await mkdir(join(dir, 'bin'), { recursive: true });
          await writeFile(join(dir, 'bin', 'VERSION'), `codex-cli ${version}`);
        },
        smoke: (dir) => readFile(join(dir, 'bin', 'VERSION'), 'utf8'),
      },
    ),
    initialBackoffMs: 20,
  });
  cleanups.push(() => local.stop());
  await until(() => local.agent.state === 'connected');
  await until(() => db.repos.nodes.get(local.node.id)?.last_heartbeat !== null);
  const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
  db.repos.projects.update(project.id, {
    config_overrides: { modes: { dev: { provider: 'codex', model: 'gpt-6-luna', effort: 'low' } } },
  } as never);
  // A Codex node login on this node (task 41): the heartbeat reports it (its credential file is written before the
  // node starts), the master lists the node.
  const acc = db.repos.accounts.create({ provider: 'codex', name: 'codex-pi', kind: 'subscription' });
  db.repos.accounts.update(acc.id, { nodes: [local.node.id] });
  const call = async <T = Run>(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    path: string,
    body?: object,
    bearer = owner,
  ) => {
    const res = await fetch(`${url}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${bearer}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  const token = (scope: string) => tokens.create({ scope }).secret;
  return {
    db,
    app,
    call,
    token,
    runtime,
    node: local.node,
    agent: local.agent,
    account: acc,
    dataDir,
    project,
    installs,
  };
}

/**
 * MCP servers of the default dev config (context7, task 257) are installed on the node at run start through the same
 * installer: the fake writes `bin/<package basename>` (`bin/<command>` for binary installs such as gitea, task 291) for
 * `tools/mcp-*` dirs and leaves the CLI install log alone.
 */
function mcpAware(inner: ToolInstaller): ToolInstaller {
  return {
    async install(pkg, version, dir, o) {
      if (!dir.includes(`${sep}tools${sep}mcp-`)) return inner.install(pkg, version, dir, o);
      await mkdir(join(dir, 'bin'), { recursive: true });
      await writeFile(join(dir, 'bin', o?.bin ?? pkg.split('/').pop()!), '#!/bin/sh\n');
    },
    smoke: (dir, bin) => inner.smoke(dir, bin),
  };
}

describe('run lifecycle over the node channel (task 268)', () => {
  it('start → node runs the session → running → succeeded with transcript and usage', async () => {
    const t = await setup();
    t.runtime.script({ output: fixture('recorded-tool-call'), exitCode: 0 });
    const started = await t.call('POST', '/projects/demo/runs', { mode: 'dev' });
    expect(started.status).toBe(201);
    expect(started.body).toMatchObject({ node_id: t.node.id, account_id: t.account.id, provider: 'codex' });
    // The dev mode's context7 MCP server is installed on the node and on the session PATH (task 257).
    await until(() => t.runtime.started.length === 1);
    expect(await t.dataDir.currentTool('mcp-context7')).toBe('4.8.0');
    expect(t.runtime.started[0]!.env.PATH).toContain('/vibem/tools/mcp-context7/4.8.0/bin');
    const id = started.body.id;
    await until(() => !['queued', 'starting', 'running'].includes(t.db.repos.runs.get(id)!.status));
    expect(t.db.repos.runs.get(id)?.status).toBe('succeeded');
    const run = t.db.repos.runs.get(id)!;
    expect(run).toMatchObject({ reason: 'agent finished', session_ref: '01a213c3-68c5-7af1-88d5-b9fc019e06c2' });
    expect(run.started_at).not.toBeNull();
    expect(run.usage.output).toBe(41);
    const spec = t.runtime.started[0]!;
    // The run token is a session secret: not in the runtime's stored env (task 252).
    expect({ ...spec.env, ...spec.secretEnv }.VIBEM_RUN_ID).toBe(id);
    expect(spec.secretEnv?.VIBEM_TOKEN).toMatch(/^vbm_/);
    expect(spec.env.VIBEM_TOKEN).toBeUndefined();
    expect(spec.env.CODEX_HOME).toBe('/vibem/account/codex');
    // The run token died with the run.
    expect(t.db.repos.apiTokens.list({ scope: `run:${id}` })).toHaveLength(0);
    const transcript = await t.call<{ items: { events: { kind: string }[] }[] }>('GET', `/runs/${id}/transcript`);
    expect(transcript.body.items.flatMap((i) => i.events.map((e) => e.kind))).toContain('tool');
    const types = t.db.repos.events.list({ order: 'asc' }).map((e) => e.type);
    expect(types.filter((x) => x.startsWith('run.'))).toEqual([
      'run.queued',
      'run.context',
      'run.started',
      'run.ended',
    ]);
  });

  it('stop: the node interrupts the session and the run ends stopped by the owner', async () => {
    const t = await setup();
    t.runtime.script({ hang: true });
    const started = await t.call('POST', '/projects/demo/runs', {});
    const id = started.body.id;
    await until(() => t.db.repos.runs.get(id)?.status === 'running');
    const stop = await t.call('POST', `/runs/${id}/stop`);
    expect(stop.body.reason).toBe('stopped by owner');
    await until(() => t.db.repos.runs.get(id)?.status === 'stopped');
    expect(t.db.repos.runs.get(id)?.reason).toBe('stopped by owner');
  });

  it('a switched-off account (VM-739): the running run goes on, no new run is placed (forced or not), on again works', async () => {
    const t = await setup();
    t.runtime.script({ hang: true });
    const first = await t.call('POST', '/projects/demo/runs', { mode: 'dev' });
    expect(first.status).toBe(201);
    await until(() => t.db.repos.runs.get(first.body.id)?.status === 'running');
    const off = await t.call<{ enabled: boolean }>('PATCH', `/accounts/${t.account.id}`, { enabled: false });
    expect(off.status).toBe(200);
    expect(off.body.enabled).toBe(false);
    // Another run: refused, the reason names the switched-off account; force does not get past it.
    for (const body of [{ mode: 'dev' }, { mode: 'dev', force: true }]) {
      const refused = await t.call<{ details?: unknown; message?: string }>('POST', '/projects/demo/runs', body);
      expect(refused.status, JSON.stringify(body)).toBe(409);
      expect(JSON.stringify(refused.body)).toContain('codex-pi disabled');
    }
    // The running session is not stopped.
    await new Promise((r) => setTimeout(r, 200));
    expect(t.db.repos.runs.get(first.body.id)?.status).toBe('running');
    expect((await t.call('POST', `/runs/${first.body.id}/stop`)).status).toBe(200);
    await until(() => t.db.repos.runs.get(first.body.id)?.status === 'stopped');
    // On again: a run is placed on it.
    expect((await t.call('PATCH', `/accounts/${t.account.id}`, { enabled: true })).status).toBe(200);
    t.runtime.script({ hang: true });
    const again = await t.call('POST', '/projects/demo/runs', { mode: 'dev' });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.account_id).toBe(t.account.id);
    await t.call('POST', `/runs/${again.body.id}/stop`);
    await until(() => t.db.repos.runs.get(again.body.id)?.status === 'stopped');
  });
});

describe('Gemini end to end (VM-1156)', () => {
  const opencode = (name: string) =>
    readFileSync(
      join(import.meta.dirname, '..', '..', 'agent-adapters', 'test', 'fixtures', 'opencode', `${name}.jsonl`),
      'utf8',
    )
      .split('\n')
      .filter(Boolean);

  it('a dev task on a gemini integration: opencode installed and run with the key, usage on the account, task run done', async () => {
    const t = await setup({ dataMigrations: true });
    expect((await t.call('POST', '/secrets', { name: 'GEMINI_KEY', value: 'AIza-fake-gemini-key-0123' })).status).toBe(
      201,
    );
    const gem = await t.call<{ id: string }>('POST', '/integrations', {
      name: 'gem',
      provider: 'gemini',
      kinds: ['ai'],
      auth: { method: 'token', secret: 'GEMINI_KEY' },
    });
    expect(gem.status, JSON.stringify(gem.body)).toBe(201);
    t.db.repos.projects.update(t.project.id, {
      config_overrides: { modes: { dev: { provider: 'gemini', model: 'gemini-4-hydrogen', effort: 'low' } } },
    } as never);
    const task = await t.call<{ key: string; id: string }>('POST', '/projects/demo/tasks', {
      title: 'Write hi.txt',
      description: 'echo hello > hi.txt',
    });
    expect(task.status, JSON.stringify(task.body)).toBe(201);
    t.runtime.script({ output: opencode('recorded-tool-call'), exitCode: 0 });
    const started = await t.call('POST', '/projects/demo/runs', { mode: 'dev', task: task.body.key });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    // The gemini account (same id as its integration), never the codex login of the node.
    expect(started.body).toMatchObject({ provider: 'gemini', model: 'gemini-4-hydrogen', account_id: gem.body.id });
    const id = started.body.id;
    await until(() => !['queued', 'starting', 'running'].includes(t.db.repos.runs.get(id)!.status));
    const run = t.db.repos.runs.get(id)!;
    expect(run, run.reason ?? '').toMatchObject({ status: 'succeeded', session_ref: 'ses_db60fdd33ffe5rB57H7ofiZJii' });
    // opencode was installed on first use (the fake installer) and stamped.
    expect(await t.dataDir.currentTool('opencode')).toBe('0.172.0');
    const spec = t.runtime.started[0]!;
    expect(spec.argv.slice(0, 8)).toEqual([
      'opencode',
      'run',
      '--standalone',
      '--format',
      'json',
      '--auto',
      '--model',
      'google/gemini-4-hydrogen',
    ]);
    expect(spec.stdin).toContain('Write hi.txt');
    // The key comes with the session secrets only.
    expect(spec.secretEnv).toMatchObject({
      GEMINI_API_KEY: 'AIza-fake-gemini-key-0123',
      GOOGLE_GENERATIVE_AI_API_KEY: 'AIza-fake-gemini-key-0123',
    });
    expect(JSON.stringify(spec.env)).not.toContain('AIza-fake-gemini-key-0123');
    expect(spec.env.CODEX_HOME).toBeUndefined();
    // The dev mode's MCP server (context7) reaches opencode inline, installed on the node like for Codex.
    expect(JSON.parse(spec.env.OPENCODE_CONFIG_CONTENT!)).toMatchObject({
      autoupdate: false,
      share: 'disabled',
      mcp: { context7: { type: 'local', command: [expect.stringContaining('context7')], enabled: true } },
    });
    expect(spec.argv).not.toContain('--mcp-config');
    expect(run.task_ids).toEqual([task.body.id]);
    // Usage like any account run: two steps of 200 + 1000 cached in, 34 out.
    expect(run.usage).toMatchObject({ input: 400, output: 68, cache_read: 2000 });
    // Priced by the Gemini table (VM-1168): 400 × 1.5 + 68 × 7.5 + 2000 × 0.075 per 1M.
    expect(run.usage.cost_usd).toBeCloseTo(0.00126, 8);
    expect(t.db.repos.accounts.get(gem.body.id)!.usage_windows.five_hour).toMatchObject({ output: 68 });
    const transcript = await t.call<{ items: { events: { kind: string }[] }[] }>('GET', `/runs/${id}/transcript`);
    expect(transcript.body.items.flatMap((i) => i.events.map((e) => e.kind))).toEqual(
      expect.arrayContaining(['session', 'tool', 'text', 'usage', 'result']),
    );
  });
});

describe('OpenRouter end to end (VM-1315)', () => {
  const opencode = (name: string) =>
    readFileSync(
      join(import.meta.dirname, '..', '..', 'agent-adapters', 'test', 'fixtures', 'opencode', `${name}.jsonl`),
      'utf8',
    )
      .split('\n')
      .filter(Boolean);

  it('a dev task on an openrouter integration: opencode with the key and the declared model, OpenRouter cost on the account', async () => {
    const t = await setup({ dataMigrations: true });
    expect((await t.call('POST', '/secrets', { name: 'OR_KEY', value: 'sk-or-v1-fake-e2e-0123' })).status).toBe(201);
    const or = await t.call<{ id: string }>('POST', '/integrations', {
      name: 'or',
      provider: 'openrouter',
      kinds: ['ai'],
      auth: { method: 'token', secret: 'OR_KEY' },
      // OpenRouter routing (VM-1314): reaches opencode's provider.openrouter.options.
      settings: { provider_order: ['moonshotai', 'deepinfra/fp8'], data_collection: 'allow' },
    });
    expect(or.status, JSON.stringify(or.body)).toBe(201);
    const model = 'openrouter/moonshotai/kimi-k3';
    t.db.repos.projects.update(t.project.id, {
      config_overrides: { modes: { dev: { provider: 'openrouter', model, effort: 'low' } } },
    } as never);
    const task = await t.call<{ key: string; id: string }>('POST', '/projects/demo/tasks', {
      title: 'Write hi.txt',
      description: 'echo hello > hi.txt',
    });
    expect(task.status, JSON.stringify(task.body)).toBe(201);
    // Recorded with opencode 2.4.5's openrouter provider against a fake OpenRouter (agent-adapters fixtures README).
    t.runtime.script({ output: opencode('recorded-openrouter'), exitCode: 0 });
    const started = await t.call('POST', '/projects/demo/runs', { mode: 'dev', task: task.body.key });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    // The openrouter account (same id as its integration), never the codex login of the node.
    expect(started.body).toMatchObject({ provider: 'openrouter', model, account_id: or.body.id });
    const id = started.body.id;
    await until(() => !['queued', 'starting', 'running'].includes(t.db.repos.runs.get(id)!.status));
    const run = t.db.repos.runs.get(id)!;
    expect(run, run.reason ?? '').toMatchObject({ status: 'succeeded', session_ref: 'ses_daae2a433ffeDQiLuNvCzqBioV' });
    const spec = t.runtime.started[0]!;
    expect(spec.argv.slice(0, 8)).toEqual([
      'opencode',
      'run',
      '--standalone',
      '--format',
      'json',
      '--auto',
      '--model',
      model,
    ]);
    expect(spec.stdin).toContain('Write hi.txt');
    // The key comes with the session secrets only.
    expect(spec.secretEnv).toMatchObject({ OPENROUTER_API_KEY: 'sk-or-v1-fake-e2e-0123' });
    expect(JSON.stringify(spec.env)).not.toContain('sk-or-v1-fake-e2e-0123');
    expect(spec.env.CODEX_HOME).toBeUndefined();
    // opencode allows only the key's listed models plus declared ones: the run's model is declared (VM-1313).
    expect(JSON.parse(spec.env.OPENCODE_CONFIG_CONTENT!)).toMatchObject({
      provider: {
        openrouter: {
          options: { provider: { order: ['moonshotai', 'deepinfra/fp8'], data_collection: 'allow' } },
          models: { 'moonshotai/kimi-k3': {} },
        },
      },
      mcp: { context7: { type: 'local', enabled: true } },
    });
    expect(run.task_ids).toEqual([task.body.id]);
    // Usage like any account run; the cost is OpenRouter's billed usage.cost that opencode reports per step.
    expect(run.usage).toMatchObject({ input: 400, output: 68, cache_read: 2000 });
    expect(run.usage.cost_usd).toBeCloseTo(0.0246, 8);
    const account = t.db.repos.accounts.get(or.body.id)!;
    expect(account.usage_windows.five_hour).toMatchObject({ output: 68 });
    expect(account.usage_windows.five_hour.cost_usd).toBeCloseTo(0.0246, 8);
    const transcript = await t.call<{ items: { events: { kind: string }[] }[] }>('GET', `/runs/${id}/transcript`);
    expect(transcript.body.items.flatMap((i) => i.events.map((e) => e.kind))).toEqual(
      expect.arrayContaining(['session', 'tool', 'text', 'usage', 'result']),
    );
  });

  it('an anthropic/* model on an openrouter integration with harness claude runs Claude Code at OpenRouter (VM-1316)', async () => {
    const t = await setup({ dataMigrations: true });
    expect((await t.call('POST', '/secrets', { name: 'OR_KEY', value: 'sk-or-v1-fake-e2e-0456' })).status).toBe(201);
    const refused = await t.call('POST', '/integrations', {
      name: 'or-cc-deny',
      provider: 'openrouter',
      kinds: ['ai'],
      auth: { method: 'token', secret: 'OR_KEY' },
      settings: { harness: 'claude' },
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(400);
    const or = await t.call<{ id: string }>('POST', '/integrations', {
      name: 'or-cc',
      provider: 'openrouter',
      kinds: ['ai'],
      auth: { method: 'token', secret: 'OR_KEY' },
      settings: { harness: 'claude', data_collection: 'allow' },
    });
    expect(or.status, JSON.stringify(or.body)).toBe(201);
    const model = 'openrouter/anthropic/claude-sonnet-5.5';
    t.db.repos.projects.update(t.project.id, {
      config_overrides: { modes: { dev: { provider: 'openrouter', model, effort: 'low' } } },
    } as never);
    const task = await t.call<{ key: string }>('POST', '/projects/demo/tasks', {
      title: 'Write hi.txt',
      description: 'echo hello > hi.txt',
    });
    const claude = readFileSync(
      join(import.meta.dirname, '..', '..', 'agent-adapters', 'test', 'fixtures', 'claude', 'tool-call.jsonl'),
      'utf8',
    )
      .split('\n')
      .filter(Boolean);
    t.runtime.script({ output: claude, exitCode: 0 });
    const started = await t.call('POST', '/projects/demo/runs', { mode: 'dev', task: task.body.key });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(started.body).toMatchObject({ provider: 'openrouter', model, account_id: or.body.id });
    const id = started.body.id;
    await until(() => !['queued', 'starting', 'running'].includes(t.db.repos.runs.get(id)!.status));
    const run = t.db.repos.runs.get(id)!;
    expect(run, run.reason ?? '').toMatchObject({ status: 'succeeded' });
    const spec = t.runtime.started[0]!;
    // Claude Code with the model as OpenRouter's Anthropic API names it, not opencode.
    expect(spec.argv[0]).toBe('claude');
    expect(spec.argv).toEqual(expect.arrayContaining(['--model', 'claude-sonnet-5.5']));
    expect(spec.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://openrouter.ai/api',
      ANTHROPIC_API_KEY: '',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    });
    expect(spec.env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
    // The key as Claude Code's bearer token, with the session secrets only.
    expect(spec.secretEnv).toMatchObject({ ANTHROPIC_AUTH_TOKEN: 'sk-or-v1-fake-e2e-0456' });
    expect(JSON.stringify(spec.env)).not.toContain('sk-or-v1-fake-e2e-0456');
    // Another model on the same integration stays on opencode.
    t.db.repos.projects.update(t.project.id, {
      config_overrides: { modes: { dev: { provider: 'openrouter', model: 'openrouter/moonshotai/kimi-k3' } } },
    } as never);
    const task2 = await t.call<{ key: string }>('POST', '/projects/demo/tasks', { title: 'Second', description: 'x' });
    t.runtime.script({ output: opencode('recorded-openrouter'), exitCode: 0 });
    const second = await t.call('POST', '/projects/demo/runs', { mode: 'dev', task: task2.body.key });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    await until(() => t.runtime.started.length === 2);
    expect(t.runtime.started[1]!.argv[0]).toBe('opencode');
  });
});

describe("host runtime on the master's own node (task 472)", () => {
  it('the in-process node advertises the host runtime and a runtime-host run is placed and runs there', async () => {
    const host = new FakeRuntime();
    const t = await setup({ hostRuntime: host });
    await until(() => (t.db.repos.nodes.get(t.node.id)?.last_heartbeat?.runtimes ?? []).includes('host'));
    t.db.repos.projects.update(t.project.id, {
      config_overrides: {
        modes: { dev: { provider: 'codex', model: 'gpt-6-luna', effort: 'low' } },
        runtime: { dev: 'host' },
        network: { dev: { policy: 'full' } },
      },
    } as never);
    host.script({ output: [] });
    const started = await t.call('POST', '/projects/demo/runs', { mode: 'dev' });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(started.body).toMatchObject({ runtime: 'host' });
    await until(() => host.started.length === 1);
    expect(t.runtime.started).toHaveLength(0);
  }, 20_000);

  it('the host setup script runs once per node and script before the first host run; a failure fails the run (VM-33)', async () => {
    const host = new FakeRuntime();
    const t = await setup({ hostRuntime: host });
    await until(() => (t.db.repos.nodes.get(t.node.id)?.last_heartbeat?.runtimes ?? []).includes('host'));
    const configure = (hostSetup: string | null) =>
      t.db.repos.projects.update(t.project.id, {
        config_overrides: {
          modes: { dev: { provider: 'codex', model: 'gpt-6-luna', effort: 'low' } },
          runtime: { dev: 'host' },
          network: { dev: { policy: 'full' } },
          host_setup: hostSetup,
        },
      } as never);
    const hostRun = async () => {
      const started = await t.call('POST', '/projects/demo/runs', { mode: 'dev' });
      expect(started.status, JSON.stringify(started.body)).toBe(201);
      await until(() => !['queued', 'starting', 'running'].includes(t.db.repos.runs.get(started.body.id)!.status));
      return t.db.repos.runs.get(started.body.id)!;
    };
    const setups = () => host.started.filter((s) => s.runId.endsWith('-setup'));

    configure('set -e\napt-get install -y jq\n');
    host.script({ output: ['jq installed'], exitCode: 0 }).script({ output: fixture('recorded-tool-call') });
    const first = await hostRun();
    expect(first.status).toBe('succeeded');
    expect(setups()).toHaveLength(1);
    expect(setups()[0]!.files).toEqual({ '/tmp/vibem-host-setup.sh': 'set -e\napt-get install -y jq\n' });
    expect(setups()[0]!.argv).toEqual(['/bin/sh', '-e', '/tmp/vibem-host-setup.sh']);
    const log = await t.call<{ items: { step: string; state: string; detail?: string; output?: string }[] }>(
      'GET',
      `/runs/${first.id}/log`,
    );
    expect(log.body.items.find((e) => e.step === 'tools' && e.state === 'ok' && e.detail === 'ran')).toMatchObject({
      output: 'jq installed',
    });

    // The same script does not run again on this node.
    host.script({ output: fixture('recorded-tool-call') });
    expect((await hostRun()).status).toBe('succeeded');
    expect(setups()).toHaveLength(1);

    // A changed script runs again; its failure fails the run with the script's tail, before the session.
    configure('apt-get install -y jqq\n');
    const before = host.started.length;
    host.script({ output: ['E: Unable to locate package jqq'], exitCode: 100 });
    const failed = await hostRun();
    expect(failed.status).toBe('failed');
    expect(failed.reason).toBe('host setup script failed (exit 100): E: Unable to locate package jqq');
    expect(host.started.length).toBe(before + 1);

    // Docker runs never get it.
    t.db.repos.projects.update(t.project.id, {
      config_overrides: {
        modes: { dev: { provider: 'codex', model: 'gpt-6-luna', effort: 'low' } },
        host_setup: 'echo never',
      },
    } as never);
    t.runtime.script({ output: fixture('recorded-tool-call') });
    const docker = await hostRun();
    expect(docker.status).toBe('succeeded');
    expect(t.runtime.started.at(-1)!.files ?? {}).not.toHaveProperty('/tmp/vibem-host-setup.sh');
    expect(setups()).toHaveLength(2);
  }, 30_000);
});

describe('host root setup and the repo setup.sh (task VM-35)', () => {
  const hostConfig = (extra: Record<string, unknown>) => ({
    config_overrides: {
      modes: { dev: { provider: 'codex', model: 'gpt-6-luna', effort: 'low' } },
      runtime: { dev: 'host' },
      network: { dev: { policy: 'full' } },
      ...extra,
    },
  });

  it('root setup runs as root once per node (audited), the repo setup.sh as the run user; root runs run it as root', async () => {
    const host = new FakeRuntime();
    const t = await setup({ hostRuntime: host, repoSetup: 'npm i -g pnpm\n' });
    await until(() => (t.db.repos.nodes.get(t.node.id)?.last_heartbeat?.runtimes ?? []).includes('host'));
    t.db.repos.projects.update(t.project.id, hostConfig({ host_root_setup: 'apt-get install -y jq\n' }) as never);
    const hostRun = async () => {
      const started = await t.call('POST', '/projects/demo/runs', { mode: 'dev' });
      expect(started.status, JSON.stringify(started.body)).toBe(201);
      await until(() => !['queued', 'starting', 'running'].includes(t.db.repos.runs.get(started.body.id)!.status));
      return t.db.repos.runs.get(started.body.id)!;
    };
    const byId = (suffix: string) => host.started.filter((s) => s.runId.endsWith(suffix));

    host
      .script({ output: ['jq installed'], exitCode: 0 })
      .script({ output: ['pnpm installed'], exitCode: 0 })
      .script({ output: fixture('recorded-tool-call') });
    const first = await hostRun();
    expect(first.status, first.reason ?? '').toBe('succeeded');
    // Order: root setup, repo setup, session.
    expect(host.started.map((s) => s.runId.replace(first.id, ''))).toEqual(['-root-setup', '-repo-setup', '']);
    const [root, repo, session] = host.started;
    expect(root).toMatchObject({
      user: '0:0',
      cwd: '/',
      mounts: [],
      files: { '/tmp/vibem-root-setup.sh': 'apt-get install -y jq\n' },
    });
    expect(root).not.toHaveProperty('secretEnv');
    // The repo script runs as the run user (not root): the session's own user, with the session's mounts.
    expect(repo!.user).toBe(session!.user);
    expect(repo!.user).not.toBe('0:0');
    expect(repo).toMatchObject({
      argv: ['/bin/sh', '-e', '/tmp/vibem-repo-setup.sh'],
      files: { '/tmp/vibem-repo-setup.sh': 'npm i -g pnpm\n' },
    });
    const audit = t.db.repos.events.list({ type: 'run.root_setup' } as never) as unknown as {
      run_id: string;
      actor: string;
      data: { ok: boolean; sha256: string };
    }[];
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ run_id: first.id, actor: `node:${t.node.id}`, data: { ok: true } });
    const log = await t.call<{ items: { step: string; state: string; detail?: string }[] }>(
      'GET',
      `/runs/${first.id}/log`,
    );
    const tools = log.body.items
      .filter((e) => e.step === 'tools' && e.state === 'started' && /setup/.test(e.detail ?? ''))
      .map((e) => e.detail);
    expect(tools).toEqual([
      expect.stringMatching(/^host root setup script [0-9a-f]{12} \(as root\)$/),
      expect.stringMatching(/^\.vibemachine\/setup\.sh [0-9a-f]{12} \(as the run user\)$/),
    ]);

    // A second run: neither runs again, nothing new is audited.
    host.script({ output: fixture('recorded-tool-call') });
    expect((await hostRun()).status).toBe('succeeded');
    expect(byId('-setup')).toHaveLength(2);
    expect(t.db.repos.events.list({ type: 'run.root_setup' } as never)).toHaveLength(1);

    // A root project runs the repo setup.sh as root (once more: the user run's success does not cover root).
    t.db.repos.projects.update(
      t.project.id,
      hostConfig({
        host_root_setup: 'apt-get install -y jq\n',
        run_as: { dev: 'root' },
        prompt_builder: { dev: { forbid: [] } },
      }) as never,
    );
    host.script({ output: [] }).script({ output: fixture('recorded-tool-call') });
    const asRoot = await hostRun();
    expect(asRoot.status, asRoot.reason ?? '').toBe('succeeded');
    expect(asRoot.as_root).toBe(true);
    expect(byId('-repo-setup')).toHaveLength(2);
    expect(byId('-repo-setup')[1]!.user).toBe('0:0');
    expect(byId('-root-setup')).toHaveLength(1);
  }, 30_000);

  it('a failed root setup fails the run before the session and is audited as failed', async () => {
    const host = new FakeRuntime();
    const t = await setup({ hostRuntime: host });
    await until(() => (t.db.repos.nodes.get(t.node.id)?.last_heartbeat?.runtimes ?? []).includes('host'));
    t.db.repos.projects.update(t.project.id, hostConfig({ host_root_setup: 'apt-get install -y jqq\n' }) as never);
    host.script({ output: ['E: Unable to locate package jqq'], exitCode: 100 });
    const started = await t.call('POST', '/projects/demo/runs', { mode: 'dev' });
    await until(() => t.db.repos.runs.get(started.body.id)!.status === 'failed');
    expect(t.db.repos.runs.get(started.body.id)!.reason).toBe(
      'host root setup script failed (exit 100): E: Unable to locate package jqq',
    );
    expect(host.started).toHaveLength(1);
    const audit = t.db.repos.events.list({ type: 'run.root_setup' } as never) as unknown as { data: unknown }[];
    expect(audit.map((e) => e.data)).toEqual([expect.objectContaining({ ok: false, exit_code: 100 })]);
  }, 20_000);
});

describe('version stamping (task 156)', () => {
  // Three full runs: the default 5 s is too tight on a loaded Pi (6.3 s in dev session 51's gate).
  it(
    'records what shaped each run; prompt/config changes change the hashes; runs group by stamps',
    { timeout: 20_000 },
    async () => {
      const t = await setup({
        imageInfo: (image) =>
          Promise.resolve({
            digest: `sha256:${'a'.repeat(64)}`,
            labels: (image === 'vibemachine-run:latest'
              ? { 'io.vibemachine.versions': 'claude-code=2.1.332 codex=0.172.0' }
              : {}) as Record<string, string>,
          }),
      });
      const task = t.db.repos.tasks.create({
        project_id: t.project.id,
        key: 'DEMO-1',
        title: 'Add a greeting',
      } as never);
      const runOnce = async (body: object) => {
        t.runtime.script({ output: fixture('recorded-tool-call'), exitCode: 0 });
        const started = await t.call('POST', '/projects/demo/runs', body);
        expect(started.status).toBe(201);
        await until(() => !['queued', 'starting', 'running'].includes(t.db.repos.runs.get(started.body.id)!.status));
        return (await t.call('GET', `/runs/${started.body.id}`)).body;
      };

      // 1: first use installs the registry's latest Codex into the data dir (task 259: no CLI in the image).
      const first = await runOnce({ mode: 'dev', task: task.id });
      expect(t.installs).toEqual(['0.172.0']);
      expect(await t.dataDir.currentTool('codex')).toBe('0.172.0');
      expect(first.image_digest).toBe(`sha256:${'a'.repeat(64)}`);
      expect(first.stamps).toMatchObject({
        vibem_version: expect.any(String),
        node_version: expect.any(String),
        cli_version: '0.172.0',
        cli_source: 'tools',
        image: 'vibemachine-run:latest',
        prompt_hash: expect.stringMatching(/^[0-9a-f]{16}$/),
        config_hash: expect.stringMatching(/^[0-9a-f]{16}$/),
        prompt_blocks: [],
        skills: [
          expect.stringMatching(/^vibem-protocol@[0-9a-f]{16}$/),
          expect.stringMatching(/^ui-testing@[0-9a-f]{16}$/),
        ],
      });
      // Without a CLI bundle on the node the run used the image's own vibem (task 302).
      expect(first.stamps.vibem_cli).toBeNull();
      // The stamp lists the servers the run gets: no gitea MCP on the builtin git provider (task 343).
      expect(first.stamps.mcp.map((m) => m.name)).toEqual(['context7']);
      expect(first.stamps.mcp[0]).toMatchObject({ revision: expect.any(Number), tools: expect.any(Array) });

      // 2: same inputs → same hashes; a newer current Codex is used (no second first-use install).
      await t.dataDir.toolVersionDir('codex', '0.180.0');
      await t.dataDir.activateTool('codex', '0.180.0');
      // With the node's CLI bundle installed, the session runs it and the run stamps its hash (task 302).
      const bundle = join(t.dataDir.root, '..', 'cli-bundle');
      await mkdir(bundle, { recursive: true });
      await writeFile(join(bundle, 'vibem.mjs'), "await import('./main.mjs');\n");
      await writeFile(join(bundle, 'main.mjs'), 'export {};\n');
      const cliHash = await t.dataDir.installCli(bundle);
      const second = await runOnce({ mode: 'dev', task: task.id });
      expect(second.stamps).toMatchObject({ cli_version: '0.180.0', cli_source: 'tools', vibem_cli: cliHash });
      expect(t.runtime.started.at(-1)?.env?.PATH?.split(':')[0]).toBe('/vibem/cli');
      expect(second.stamps.config_hash).toBe(first.stamps.config_hash);
      expect(t.installs).toEqual(['0.172.0']);

      // 3: another task text changes the prompt hash; another model the config hash.
      t.db.repos.tasks.update(task.id, { description: 'Say hello in README.' } as never);
      t.db.repos.projects.update(t.project.id, {
        config_overrides: { modes: { dev: { provider: 'codex', model: 'gpt-6-sol', effort: 'low' } } },
      } as never);
      const third = await runOnce({ mode: 'dev', task: task.id });
      expect(third.stamps.config_hash).not.toBe(first.stamps.config_hash);

      // The prompt carries dynamic context (task 46: the previous run's summary, handoff), so every run here differs;
      // the new description changes it too. Determinism for equal inputs is covered by runs/context.test.ts.
      expect(second.stamps.prompt_hash).not.toBe(first.stamps.prompt_hash);
      expect(third.stamps.prompt_hash).not.toBe(second.stamps.prompt_hash);

      const stats = await t.call<{
        group_by: string[];
        total: number;
        groups: { key: Record<string, string>; runs: number; succeeded: number; output: number }[];
      }>('GET', '/runs/stats?group_by=model');
      expect(stats.status).toBe(200);
      expect(stats.body.total).toBe(3);
      expect(stats.body.groups).toEqual([
        expect.objectContaining({ key: { model: 'gpt-6-luna' }, runs: 2, succeeded: 2, output: 82 }),
        expect.objectContaining({ key: { model: 'gpt-6-sol' }, runs: 1, succeeded: 1, output: 41 }),
      ]);
      const byCli = await t.call<{ groups: { key: Record<string, string | null>; runs: number }[] }>(
        'GET',
        '/runs/stats?group_by=cli_version,cli_source',
      );
      expect(byCli.status).toBe(400);
      const byCli2 = await t.call<{ groups: { key: Record<string, string | null>; runs: number }[] }>(
        'GET',
        '/runs/stats?group_by=cli_version,config_hash&project=demo',
      );
      expect(byCli2.body.groups.map((g) => [g.key, g.runs])).toEqual(
        [
          [{ cli_version: '0.180.0', config_hash: third.stamps.config_hash }, 1],
          [{ cli_version: '0.180.0', config_hash: first.stamps.config_hash }, 1],
          [{ cli_version: '0.172.0', config_hash: first.stamps.config_hash }, 1],
        ].sort((a, b) => JSON.stringify(a[0]).localeCompare(JSON.stringify(b[0]))),
      );
      expect((await t.call('GET', '/runs/stats')).status).toBe(400);
      // A period's end (VM-1012): runs created before it only.
      const before = await t.call<{ total: number }>('GET', '/runs/stats?group_by=model&until=2000-01-01T00:00:00Z');
      expect(before.body.total).toBe(0);
      const upTo = await t.call<{ total: number }>('GET', '/runs/stats?group_by=model&until=2999-01-01T00:00:00Z');
      expect(upTo.body.total).toBe(3);
      const listed = await t.call<{ items: unknown[] }>('GET', '/runs?until=2000-01-01T00:00:00Z');
      expect(listed.body.items).toEqual([]);
    },
  );
});

describe('run resources (task 212)', () => {
  it('runs record requests/limits; limits are capped at the per-run max, requests checked against the allocatable left; Docker gets the limits', async () => {
    const t = await setup();
    t.db.repos.nodes.update(t.node.id, {
      resources: { allocatable: { cpus: 3, memory_mb: 4096 }, limits_per_run_max: { memory_mb: 3072 } },
    } as never);
    const configure = (resources: object) =>
      t.db.repos.projects.update(t.project.id, {
        config_overrides: { modes: { dev: { provider: 'codex', model: 'gpt-6-luna', effort: 'low' } }, resources },
      } as never);
    type Refusal = { error: { message: string; details: { reason: string } } };

    // Requests above what the active runs left of the allocatable memory.
    configure({ limits: { memory_mb: 2048, cpus: 1 }, requests: { memory_mb: 1536 } });
    const holder = t.db.repos.runs.create({
      project_id: t.project.id,
      mode: 'dev',
      provider: 'codex',
      model: 'x',
      effort: 'low',
      node_id: t.node.id,
      status: 'running',
      resources: {
        limits: { cpus: 1, memory_mb: 3072, pids: 1024, disk_gb: 20 },
        requests: { cpus: 1, memory_mb: 3000, pids: 1024, disk_gb: 20 },
      },
    });
    const full = await t.call<Refusal>('POST', '/projects/demo/runs', { mode: 'dev' });
    expect(full.status).toBe(409);
    expect(full.body.error.message).toContain(
      'not enough allocatable resources (memory: 3000 MB requested by 1 active run + 1536 MB > 4096 MB)',
    );
    // Task VM-177: only the requests sum refused, so the answer offers a forced start.
    expect(full.body.error.details).toMatchObject({ forceable: true, force_node: 'pi' });
    // Only the owner forces; a controller is refused.
    const ctl = t.token(`controller:${t.project.id}`);
    const notOwner = await t.call<Refusal>('POST', '/projects/demo/runs', { mode: 'dev', force: true }, ctl);
    expect(notOwner.status).toBe(403);
    // The owner starts it anyway: the run says what is short; the activity records it.
    t.runtime.script({ output: fixture('recorded-tool-call'), exitCode: 0 });
    const forced = await t.call('POST', '/projects/demo/runs', { mode: 'dev', force: true });
    expect(forced.status, JSON.stringify(forced.body)).toBe(201);
    expect(forced.body.stamps.overcommit).toBe(
      'not enough allocatable resources (memory: 3000 MB requested by 1 active run + 1536 MB > 4096 MB)',
    );
    const queued = t.db.repos.events.list({ type: 'run.queued', limit: 5 }).find((e) => e.run_id === forced.body.id)!;
    expect(queued.summary).toContain('started anyway by owner, node overcommitted: not enough allocatable resources');
    await until(() => !['queued', 'starting', 'running'].includes(t.db.repos.runs.get(forced.body.id)!.status));
    configure({ limits: { memory_mb: 2048, cpus: 1 }, requests: { memory_mb: 1536 } });

    // Once the holder ended, the run fits: it records its resources and the container gets the limits.
    t.db.repos.runs.update(holder.id, { status: 'succeeded' });
    t.runtime.script({ output: fixture('recorded-tool-call'), exitCode: 0 });
    const ok = await t.call('POST', '/projects/demo/runs', { mode: 'dev' });
    expect(ok.status).toBe(201);
    expect(ok.body.resources).toEqual({
      limits: { cpus: 1, memory_mb: 2048, pids: 4096, disk_gb: 20 },
      requests: { cpus: 1, memory_mb: 1536, pids: 1024, disk_gb: 20 },
    });
    await until(() => t.runtime.started.length > 0);
    expect(t.runtime.started[0]!.limits).toMatchObject({ memoryMb: 2048, cpus: 1, pids: 4096, diskGb: 20 });
    await until(() => !['queued', 'starting', 'running'].includes(t.db.repos.runs.get(ok.body.id)!.status));

    // A limit above the node's per-run max is capped with a note, never refused or left waiting (task VM-130).
    configure({ limits: { memory_mb: 4096 }, requests: { memory_mb: 1024 } });
    t.runtime.script({ output: fixture('recorded-tool-call'), exitCode: 0 });
    const capped = await t.call<{ id: string; resources: object }>('POST', '/projects/demo/runs', { mode: 'dev' });
    expect(capped.status).toBe(201);
    expect(capped.body.resources).toEqual({
      limits: { cpus: 3, memory_mb: 3072, pids: 4096, disk_gb: 20 },
      requests: { cpus: 1, memory_mb: 1024, pids: 1024, disk_gb: 20 },
      auto: ['cpus'],
      notes: ["memory limit 4096 MB capped at pi's per-run max 3072 MB"],
    });
    await until(() => !['queued', 'starting', 'running'].includes(t.db.repos.runs.get(capped.body.id)!.status));
  });
});

describe('node settings as a ceiling on the run spec the node builds (task VM-134)', () => {
  type Spec = FakeRuntime['started'][number];
  type Started = Run & { error?: { message: string; details: Record<string, unknown> } };
  /** Sets the node's settings over the API, starts a dev run and returns its run record and container spec. */
  async function runWith(t: Awaited<ReturnType<typeof setup>>, settings: Record<string, unknown>, config: object = {}) {
    const patched = await t.call('PATCH', `/nodes/${t.node.id}`, { settings });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    t.db.repos.projects.update(t.project.id, {
      config_overrides: { modes: { dev: { provider: 'codex', model: 'gpt-6-luna', effort: 'low' } }, ...config },
    } as never);
    const before = t.runtime.started.length;
    t.runtime.script({ output: fixture('recorded-tool-call'), exitCode: 0 });
    const started = await t.call<Started>('POST', '/projects/demo/runs', { mode: 'dev' });
    const reset = () =>
      t.call('PATCH', `/nodes/${t.node.id}`, {
        settings: Object.fromEntries(Object.keys(settings).map((k) => [k, null])),
      });
    if (started.status !== 201) {
      await reset();
      return { status: started.status, body: started.body, spec: null, run: null };
    }
    await until(() => t.runtime.started.length > before);
    await until(() => !['queued', 'starting', 'running'].includes(t.db.repos.runs.get(started.body.id)!.status));
    // Back to the defaults for the next case.
    await reset();
    return {
      status: started.status,
      body: started.body,
      spec: t.runtime.started[before]! as Spec,
      run: t.db.repos.runs.get(started.body.id)!,
    };
  }

  it('each run knob reaches the container spec; caps leave notes; refusals say which setting', async () => {
    const t = await setup();
    t.db.repos.nodes.update(t.node.id, { resources: { allocatable: { cpus: 3, memory_mb: 6144 } } } as never);

    // Defaults (task VM-130): no swap, memory.high 95 %, OOM score 800, CPU weight 256, the node's own image.
    const plain = await runWith(t, {}, { resources: { limits: { memory_mb: 2048 } } });
    expect(plain.spec!.limits).toMatchObject({ memoryMb: 2048, memoryHighMb: 1946, oomScoreAdj: 800, cpuShares: 256 });
    expect(plain.spec!.limits).not.toHaveProperty('swapMb');
    expect(plain.spec!.dns).toBeUndefined();
    expect(plain.run!.stamps.node_caps).toBeUndefined();

    // per_run_max.memory_mb: a project limit above it is capped, with a note on the run.
    const capped = await runWith(t, { 'per_run_max.memory_mb': 1536 }, { resources: { limits: { memory_mb: 4096 } } });
    expect(capped.spec!.limits!.memoryMb).toBe(1536);
    expect(capped.run!.resources!.notes).toEqual(["memory limit 4096 MB capped at pi's per-run max 1536 MB"]);

    // per_run_default: an automatic limit takes the node's default instead of its max.
    const preset = await runWith(t, { 'per_run_default.memory_mb': 1024, 'per_run_default.cpus': 1.5 });
    expect(preset.spec!.limits).toMatchObject({ memoryMb: 1024, cpus: 1.5 });

    // runs.swap_mb, runs.memory_high_pct, runs.oom_score_adj, runs.cpu_shares.
    const swap = await runWith(t, { 'runs.swap_mb': 512 }, { resources: { limits: { memory_mb: 2048 } } });
    expect(swap.spec!.limits!.swapMb).toBe(512);
    const high = await runWith(t, { 'runs.memory_high_pct': 80 }, { resources: { limits: { memory_mb: 2000 } } });
    expect(high.spec!.limits!.memoryHighMb).toBe(1600);
    const noHigh = await runWith(t, { 'runs.memory_high_pct': 100 }, { resources: { limits: { memory_mb: 2000 } } });
    expect(noHigh.spec!.limits).not.toHaveProperty('memoryHighMb');
    const oom = await runWith(t, { 'runs.oom_score_adj': 500 });
    expect(oom.spec!.limits!.oomScoreAdj).toBe(500);
    const weight = await runWith(t, { 'runs.cpu_shares': 128 });
    expect(weight.spec!.limits!.cpuShares).toBe(128);

    // runtime.run_image, runtime.dns, runtime.extra_hosts.
    const image = await runWith(t, { 'runtime.run_image': 'vibemachine-run:custom' });
    expect(image.spec!.image).toBe('vibemachine-run:custom');
    const dns = await runWith(t, {
      'runtime.dns': ['10.0.1.53'],
      'runtime.extra_hosts': ['gitea.example.com:10.0.1.5'],
    });
    expect(dns.spec!.dns).toEqual(['10.0.1.53']);
    expect(dns.spec!.extraHosts).toEqual(['gitea.example.com:10.0.1.5']);

    // runtime.network_ceiling: a full-network project is narrowed; the run says so.
    const net = await runWith(t, { 'runtime.network_ceiling': 'none' });
    expect(net.spec!.network).not.toBe('bridge');
    expect(net.run!.stamps.node_caps).toEqual(["network full narrowed to none by pi's network ceiling"]);

    // runtime.docker_in_run off / capped (the fake node has no Docker socket, so the run stamp shows the cap).
    const dind = { docker_in_run: { enabled: true, mem_limit_mb: 4096 } };
    const noDind = await runWith(t, { 'runtime.docker_in_run': false }, dind);
    expect(noDind.run!.stamps.node_caps).toEqual(['docker_in_run off: pi does not allow Docker in runs']);
    const capDind = await runWith(t, { 'runtime.docker_in_run_max_mb': 1024 }, dind);
    expect(capDind.run!.stamps.node_caps).toEqual(["docker_in_run memory 4096 MB capped at pi's 1024 MB"]);

    // Placement ceilings refuse with the setting's name.
    const modes = await runWith(t, { 'runtime.allowed_modes': ['test', 'chat'] });
    expect(modes.status).toBe(409);
    expect(modes.body.error!.message).toContain('dev runs not allowed (node setting runtime.allowed_modes)');
    const runtimes = await runWith(t, { 'runtime.allowed_runtimes': ['host'] });
    expect(runtimes.status).toBe(409);
    expect(runtimes.body.error!.message).toContain(
      'runtime docker not allowed (node setting runtime.allowed_runtimes)',
    );
    const perMode = await runWith(t, { 'max_runs_per_mode.dev': 0 });
    expect(perMode.status).toBe(409);
    expect(perMode.body.error!.message).toContain('at its dev run limit (max_runs_per_mode.dev 0)');

    // Every change was audited with its fields.
    const audit = t.db.repos.events.list({ type: 'node.updated', limit: 200 });
    expect(audit.some((e) => (e.data as { fields: string[] }).fields.includes('runs.swap_mb'))).toBe(true);
    // Newest first: the reset back to the default, then the change.
    const imageAudit = audit.filter((e) => (e.data as { fields: string[] }).fields.includes('runtime.run_image'));
    expect(
      imageAudit.map((e) => (e.data as { changes: Record<string, unknown> }).changes['runtime.run_image']),
    ).toEqual([
      { from: 'vibemachine-run:custom', to: null },
      { from: null, to: 'vibemachine-run:custom' },
    ]);
    expect(imageAudit[1]!.summary).toBe('node pi settings: runtime.run_image');
  }, 60_000);
});

describe('node mounts and env (task VM-135)', () => {
  type Spec = FakeRuntime['started'][number];
  async function devRun(t: Awaited<ReturnType<typeof setup>>, project = t.project) {
    const before = t.runtime.started.length;
    t.runtime.script({ output: fixture('recorded-tool-call'), exitCode: 0 });
    t.db.repos.projects.update(project.id, {
      config_overrides: { modes: { dev: { provider: 'codex', model: 'gpt-6-luna', effort: 'low' } } },
    } as never);
    const started = await t.call('POST', `/projects/${project.slug}/runs`, { mode: 'dev' });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    await until(() => !['queued', 'starting', 'running'].includes(t.db.repos.runs.get(started.body.id)!.status));
    return {
      run: t.db.repos.runs.get(started.body.id)!,
      spec: (t.runtime.started.length > before ? t.runtime.started[before] : null) as Spec | null,
    };
  }

  it('reach runs of their scope only (ro by default), stamped; secret refs only from the project; a missing required source refuses the run', async () => {
    const t = await setup();
    const shared = join(t.dataDir.root, '..', 'shared-data');
    const models = join(t.dataDir.root, '..', 'models');
    await mkdir(shared, { recursive: true });
    await mkdir(models, { recursive: true });
    const add = (body: object) =>
      t.call<Node & { error?: { message: string } }>('POST', `/nodes/${t.node.id}/mounts`, body);
    const a = await add({ source: shared, target: '/data/shared', required: true });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body.mounts).toEqual([
      { id: 'm1', source: shared, target: '/data/shared', mode: 'ro', scope: {}, required: true },
    ]);
    expect((await add({ source: models, target: '/srv/models', scope: { modes: ['test'] } })).status).toBe(201);
    expect((await add({ source: models, target: '/srv/other', scope: { projects: ['other'] } })).status).toBe(201);
    expect((await t.call('PUT', `/nodes/${t.node.id}/env/HF_HOME`, { value: '/srv/models' })).status).toBe(200);
    expect(
      (await t.call('PUT', `/nodes/${t.node.id}/env/ONLY_TEST`, { value: 'x', scope: { modes: ['test'] } })).status,
    ).toBe(200);
    // Secret refs: one scoped to the project, one that is not.
    const s1 = await t.call('POST', '/secrets', { name: 'HUB_TOKEN', value: 'hub-secret-1234', project_ids: ['demo'] });
    expect(s1.status, JSON.stringify(s1.body)).toBe(201);
    {
      expect((await t.call('POST', '/secrets', { name: 'OTHER_TOKEN', value: 'other-secret-5678' })).status).toBe(201);
      expect((await t.call('PUT', `/nodes/${t.node.id}/env/HF_TOKEN`, { secret: 'HUB_TOKEN' })).status).toBe(200);
      expect((await t.call('PUT', `/nodes/${t.node.id}/env/LEAK`, { secret: 'OTHER_TOKEN' })).status).toBe(200);
    }

    const dev = await devRun(t);
    expect(dev.run.status).toBe('succeeded');
    const devMounts = dev.spec!.mounts!.filter((m) => m.keepOwner);
    expect(devMounts).toEqual([{ source: shared, target: '/data/shared', readonly: true, keepOwner: true }]);
    expect(dev.spec!.env.HF_HOME).toBe('/srv/models');
    expect(dev.spec!.env).not.toHaveProperty('ONLY_TEST');
    {
      expect(dev.spec!.secretEnv?.HF_TOKEN ?? dev.spec!.env.HF_TOKEN).toBe('hub-secret-1234');
      expect({ ...dev.spec!.env, ...dev.spec!.secretEnv }).not.toHaveProperty('LEAK');
    }
    expect(dev.run.stamps.node_mounts).toEqual([{ source: shared, target: '/data/shared', mode: 'ro' }]);
    expect(dev.run.stamps.node_env).toEqual(expect.arrayContaining(['HF_HOME']));
    expect(dev.run.stamps.node_env).not.toContain('ONLY_TEST');
    const shown = await t.call<Run>('GET', `/runs/${dev.run.id}`);
    expect(shown.body.stamps.node_mounts).toEqual(dev.run.stamps.node_mounts);

    // A run of another project gets the mount scoped to it (and the unscoped ones), not the env of the test mode.
    const otherProject = t.db.repos.projects.create({ slug: 'other', name: 'Other' });
    const other = await devRun(t, otherProject);
    expect(other.run.status, other.run.reason ?? '').toBe('succeeded');
    expect(other.spec!.mounts!.filter((m) => m.keepOwner).map((m) => m.target)).toEqual(['/data/shared', '/srv/other']);
    expect(other.spec!.env).not.toHaveProperty('ONLY_TEST');
    expect({ ...other.spec!.env, ...other.spec!.secretEnv }).not.toHaveProperty('HF_TOKEN');

    // A required source that disappeared: the node refuses the run with the reason, no container.
    await rm(shared, { recursive: true });
    const gone = await devRun(t);
    expect(gone.spec).toBeNull();
    expect(gone.run.status).toBe('failed');
    expect(gone.run.reason).toMatch(/placement refused on this node: required mount .*shared-data.* is missing/);

    // Removal by id or target, and the audit.
    expect((await t.call<Node>('DELETE', `/nodes/${t.node.id}/mounts/m1`)).body.mounts!.map((m) => m.id)).toEqual([
      'm2',
      'm3',
    ]);
    expect((await t.call<Node>('DELETE', `/nodes/${t.node.id}/mounts/%2Fsrv%2Fother`)).body.mounts!.length).toBe(1);
    expect(
      (await t.call<Node>('DELETE', `/nodes/${t.node.id}/env/HF_HOME`)).body.env!.map((e) => e.name),
    ).not.toContain('HF_HOME');
    const audit = t.db.repos.events.list({ type: 'node.updated', limit: 50 }).map((e) => e.summary);
    expect(audit).toContain(`node pi: mount m1 added: ${shared} → /data/shared (ro)`);
    expect(audit).toContain('node pi: env HF_HOME removed');
  }, 60_000);
});

describe('provisioning agent requests (task VM-179)', () => {
  it('a light session with the provisioning requests starts while two dev runs occupy the node; a normal chat does not', async () => {
    const t = await setup();
    t.db.repos.nodes.update(t.node.id, { resources: { allocatable: { memory_mb: 6014 } } } as never);
    for (let i = 0; i < 2; i++) {
      t.db.repos.runs.create({
        project_id: t.project.id,
        mode: 'dev',
        provider: 'codex',
        model: 'x',
        effort: 'low',
        node_id: t.node.id,
        status: 'running',
        resources: {
          limits: { cpus: 2, memory_mb: 3072, pids: 1024, disk_gb: 20 },
          requests: { cpus: 1, memory_mb: 2048, pids: 1024, disk_gb: 20 },
        },
      });
    }
    const runs = t.app.runs!;
    const project = t.db.repos.projects.get(t.project.id) as never;
    await expect(runs.startChat(project, { text: 'hi' }, 'owner')).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining(
        'not enough allocatable resources (memory: 4096 MB requested by 2 active runs + 2048 MB > 6014 MB)',
      ),
    });
    t.runtime.script({ hang: true, output: [] });
    const light = await runs.startChat(project, { text: 'provision it' }, 'owner', {
      requests: PROVISION_AGENT_REQUESTS,
    });
    // Placement reserved the small request; the automatic memory limit is the node's per-run max whatever the other
    // runs hold (VM-303: only requests reserve).
    expect(light.resources?.requests).toMatchObject({ cpus: 0.5, memory_mb: 512 });
    expect(light.resources?.limits).toMatchObject({ memory_mb: 6014 });
    expect(light.stamps.overcommit ?? null).toBeNull();
    await runs.stop(light, 'owner');
  });
});

describe('pending device logins when the node reconnects (task 285)', () => {
  it('are reported failed so the owner knows to start them again', async () => {
    const t = await setup();
    t.runtime.script({
      output: ['   https://auth.openai.com/codex/device', '   QX7P-4F2K9'],
      hang: true,
    });
    expect((await t.call('POST', '/accounts/codex-pi/login', { node: 'pi' })).status).toBe(200);
    t.agent.stop();
    t.agent.start();
    await until(() => t.db.repos.events.list({ limit: 50 }).some((e) => e.type === 'account.login_failed'));
    const failed = t.db.repos.events.list({ limit: 50 }).find((e) => e.type === 'account.login_failed')!;
    expect(failed.summary).toMatch(/connection to the node was lost during the login/);
  });
});

describe('provider CLI on first use (task 259)', () => {
  it('a failed install fails the run before the session starts and raises one inbox item per tool and node', async () => {
    const t = await setup({ toolRegistry: { latest: () => Promise.reject(new Error('getaddrinfo ENOTFOUND')) } });
    const runOnce = async () => {
      const started = await t.call('POST', '/projects/demo/runs', { mode: 'dev' });
      expect(started.status).toBe(201);
      await until(() => !['queued', 'starting', 'running'].includes(t.db.repos.runs.get(started.body.id)!.status));
      return t.db.repos.runs.get(started.body.id)!;
    };
    const run = await runOnce();
    expect(run.status).toBe('failed');
    expect(run.reason).toMatch(/^installing codex failed: looking up @openai\/codex failed: getaddrinfo ENOTFOUND/);
    expect(t.runtime.started).toHaveLength(0);
    const items = () =>
      t.db.repos.inbox.list({ status: 'open' }).filter((i) => i.title === 'Installing codex failed on pi');
    expect(items()).toHaveLength(1);
    expect(items()[0]!.context).toContain('vibem tool update codex --node pi');
    expect(items()[0]).toMatchObject({ type: 'health', dedup_key: `tool-install:codex@${t.node.id}` });
    await runOnce();
    expect(items()).toHaveLength(1);
  });
});

describe('project tool pins (task 280)', () => {
  it('a pinned version is installed at run start and on the session PATH; current stays; stamps show it', async () => {
    const installs: string[] = [];
    const t = await setup({
      toolInstaller: {
        async install(pkg, version, dir) {
          installs.push(`${pkg}@${version}`);
          await mkdir(join(dir, 'bin'), { recursive: true });
          await writeFile(join(dir, 'bin', 'VERSION'), `codex-cli ${version}`);
        },
        smoke: (dir) => readFile(join(dir, 'bin', 'VERSION'), 'utf8'),
      },
    });
    await mkdir(join(await t.dataDir.toolVersionDir('codex', '0.180.0'), 'bin'), { recursive: true });
    await t.dataDir.activateTool('codex', '0.180.0');
    t.db.repos.projects.update(t.project.id, {
      config_overrides: {
        modes: { dev: { provider: 'codex', model: 'gpt-6-luna', effort: 'low' } },
        tools: { pins: { codex: '0.150.0' } },
      },
    } as never);
    t.runtime.script({ output: fixture('recorded-tool-call'), exitCode: 0 });
    const started = await t.call('POST', '/projects/demo/runs', { mode: 'dev' });
    expect(started.status).toBe(201);
    await until(() => !['queued', 'starting', 'running'].includes(t.db.repos.runs.get(started.body.id)!.status));
    expect(installs).toEqual(['@openai/codex@0.150.0']);
    expect(t.runtime.started[0]!.env.PATH).toMatch(/^\/vibem\/tools\/codex\/0\.150\.0\/bin:/);
    expect(await t.dataDir.currentTool('codex')).toBe('0.180.0');
    const run = (await t.call('GET', `/runs/${started.body.id}`)).body;
    expect(run.stamps).toMatchObject({ cli_version: '0.150.0', cli_source: 'tools' });
  });
});

describe('account device login on a node (task 281)', () => {
  it('relays URL + code, marks the node login ok on completion and resolves the re-login item', async () => {
    const t = await setup();
    // The login was refused in a run before: invalid pair + re-login item.
    t.db.repos.accounts.update(t.account.id, {
      nodes: [],
      node_states: { [t.node.id]: { state: 'invalid', reason: 'used', invalid_at: null, last_ok_at: null } },
    });
    const item = t.db.repos.inbox.create({
      project_id: null,
      type: 'blocked',
      title: `Re-login account codex-pi on node pi`,
      created_by: 'system',
    });
    t.runtime.script({
      output: [
        'Follow these steps to sign in with ChatGPT using device code authorization:',
        '   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m',
        '   \u001b[94mQX7P-4F2K9\u001b[0m',
        'Successfully logged in',
      ],
      exitCode: 0,
    });
    const hb0 = t.db.repos.nodes.get(t.node.id)!.last_heartbeat?.at;
    // What `codex login` leaves behind in the account's dir of the node data dir.
    await mkdir(join(t.dataDir.path('accounts'), 'codex-pi', 'codex'), { recursive: true });
    await writeFile(join(t.dataDir.path('accounts'), 'codex-pi', 'codex', 'auth.json'), '{}');
    const res = await t.call<Record<string, unknown>>('POST', '/accounts/codex-pi/login', { node: 'pi' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      account_id: t.account.id,
      node_name: 'pi',
      url: 'https://auth.openai.com/codex/device',
      code: 'QX7P-4F2K9',
    });
    expect(t.runtime.started.at(-1)!.argv).toEqual(['codex', 'login', '--device-auth']);
    await until(() => t.db.repos.accounts.get(t.account.id)!.node_states[t.node.id]?.state === 'ok');
    const account = t.db.repos.accounts.get(t.account.id)!;
    expect(account.nodes).toEqual([t.node.id]);
    expect(account.node_states[t.node.id]?.last_login_at).toEqual(expect.any(String));
    expect(t.db.repos.inbox.get(item.id)?.status).toBe('resolved');

    // The heartbeat sent right after the login keeps the node in nodes[] (task 281 reopen: a cached account list
    // dropped it for 5 min) and a run can start right away.
    const beats = () => t.db.repos.events.list({ limit: 200 }).filter((e) => e.type === 'account.updated').length;
    const before = beats();
    await until(() => t.db.repos.nodes.get(t.node.id)!.last_heartbeat?.at !== hb0);
    expect(t.db.repos.accounts.get(t.account.id)!.nodes).toEqual([t.node.id]);
    expect(beats()).toBe(before);
    t.runtime.script({ output: fixture('recorded-tool-call'), exitCode: 0 });
    const run = await t.call('POST', '/projects/demo/runs', { mode: 'dev' });
    expect(run.status).toBe(201);
    expect(run.body).toMatchObject({ node_id: t.node.id, account_id: t.account.id });
    await until(() => t.db.repos.runs.get(run.body.id)?.status === 'succeeded');

    // A vault account stores a fresh credential instead; a failed login is only recorded.
    expect((await t.call('POST', '/accounts/nope/login', { node: 'pi' })).status).toBe(404);
    t.runtime.script({
      output: ['   https://auth.openai.com/codex/device', '   ABCD-12345', 'Error: device code expired'],
      exitCode: 1,
    });
    expect((await t.call('POST', '/accounts/codex-pi/login', { node: 'pi' })).status).toBe(200);
    await until(() => t.db.repos.events.list({ limit: 50 }).some((e) => e.type === 'account.login_failed'));
    expect(t.db.repos.accounts.get(t.account.id)!.node_states[t.node.id]?.state).toBe('ok');
  });
});

const init = (sid: string) => JSON.stringify({ type: 'system', subtype: 'init', session_id: sid });
const result = (text: string) =>
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: 'S1' });

describe('interactive sessions (task 360)', () => {
  const echo = (line: string) => [
    result(`echo ${(JSON.parse(line) as { message: { content: string } }).message.content}`),
  ];

  it('compact (VM-79): /compact goes into the live session, the manual compaction shows, the context resets; Codex is refused', async () => {
    const t = await setup();
    t.db.repos.projects.update(t.project.id, {
      config_overrides: { modes: { dev: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' } } },
    } as never);
    const claude = t.db.repos.accounts.create({ provider: 'claude', name: 'claude-pi', kind: 'subscription' });
    t.db.repos.accounts.update(claude.id, { nodes: [t.node.id] });
    await until(() => t.agent.state === 'connected');
    // Claude Code's answer to `/compact` over stream-json input (as the mock CLI plays it): status, boundary, result.
    const status = (value: string | null) =>
      JSON.stringify({ type: 'system', subtype: 'status', status: value, session_id: 'S1' });
    const respond = (line: string) => {
      const text = (JSON.parse(line) as { message: { content: string } }).message.content;
      if (!text.startsWith('/compact')) return [result(`echo ${text}`)];
      return [
        status('compacting'),
        JSON.stringify({
          type: 'system',
          subtype: 'compact_boundary',
          session_id: 'S1',
          compact_metadata: { trigger: 'manual', pre_tokens: 120_000 },
        }),
        status(null),
        result(''),
      ];
    };
    t.runtime.script({ hang: true, output: [init('S1'), result('hello')], echo: respond });
    const project = t.db.repos.projects.get(t.project.id)!;
    const run = await t.app.runs!.start(project, {}, 'owner', { interactive: { mode: 'chat', message: 'hi there' } });
    const events = () =>
      t.app
        .transcripts!.read(run.id, { limit: 1000 })
        .items.flatMap((i) => (i as { events: { kind: string }[] }).events);
    await until(() => t.db.repos.runs.get(run.id)!.session_ref === 'S1' && events().some((e) => e.kind === 'result'));
    t.db.repos.runs.update(run.id, { context_tokens: 120_000 } as never);

    const compacted = await t.call('POST', `/runs/${run.id}/compact`, { instructions: 'keep the open tasks' });
    expect(compacted.status, JSON.stringify(compacted.body)).toBe(200);
    await until(() => events().some((e) => e.kind === 'compaction'));
    expect(events().find((e) => e.kind === 'compaction')).toMatchObject({ trigger: 'manual', preTokens: 120_000 });
    // The same run goes on; its current context is unknown until the next call reports it (VM-78).
    expect(t.db.repos.runs.get(run.id)).toMatchObject({ status: 'running', context_tokens: null });
    const input = t.db.repos.events
      .list({ order: 'asc' })
      .findLast((e) => e.type === 'run.input' && e.run_id === run.id);
    expect((input?.data as { text?: string }).text).toBe('/compact keep the open tasks');

    // A provider without in-place compaction is refused with a hint; other modes are not interactive.
    t.db.repos.runs.update(run.id, { provider: 'codex' } as never);
    const codex = await t.call<{ error: { reason?: string; message: string } }>('POST', `/runs/${run.id}/compact`, {});
    expect(codex.status).toBe(409);
    expect(JSON.stringify(codex.body)).toMatch(/not_supported/);
    expect(JSON.stringify(codex.body)).toMatch(/Fresh context/);
  }, 30_000);

  it('a chat answers messages, goes idle, and the next message resumes it in the same run', async () => {
    const t = await setup({ nodeEnv: { VIBEM_INTERACTIVE_IDLE_MS: '400' } });
    t.db.repos.projects.update(t.project.id, {
      config_overrides: { modes: { dev: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' } } },
    } as never);
    const claude = t.db.repos.accounts.create({ provider: 'claude', name: 'claude-pi', kind: 'subscription' });
    t.db.repos.accounts.update(claude.id, { nodes: [t.node.id] });
    await until(() => t.agent.state === 'connected');
    t.runtime.script({ hang: true, output: [init('S1'), result('hello')], echo });
    const project = t.db.repos.projects.get(t.project.id)!;
    const run = await t.app.runs!.start(project, {}, 'owner', { interactive: { mode: 'chat', message: 'hi there' } });
    expect(run).toMatchObject({ mode: 'chat', provider: 'claude' });
    const results = () =>
      t.app
        .transcripts!.read(run.id, { limit: 1000 })
        .items.flatMap((i) => (i as { events: { kind: string }[] }).events)
        .filter((e) => e.kind === 'result').length;
    await until(() => t.db.repos.runs.get(run.id)!.session_ref === 'S1' && results() === 1).catch((e: Error) => {
      const r = t.db.repos.runs.get(run.id)!;
      throw new Error(
        `${e.message}: ${r.status} ${r.reason} ${r.session_ref} results=${results()} started=${t.runtime.started.length}`,
      );
    });
    const first = t.runtime.started[0]!;
    // The session was started interactive with the first message after the assembled context.
    expect(first.stdinOpen).toBe(true);
    expect(first.stdin ?? '').toContain('hi there');

    const sent = await t.call('POST', `/runs/${run.id}/input`, { text: 'second question' });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    await until(() => results() === 2);

    // No input for the idle time: the node lets the session go; the run is idle (not ended), tokens revoked.
    await until(() => t.db.repos.runs.get(run.id)!.status === 'idle');
    expect(t.db.repos.runs.get(run.id)!.ended_at).toBeNull();
    expect(t.db.repos.apiTokens.list({ scope: `run:${run.id}` })).toHaveLength(0);
    const seqBefore = t.app.transcripts!.lastSeq(run.id);

    // The next message resumes it on its node with the provider session; the transcript continues.
    t.runtime.script({ hang: true, output: [init('S1'), result('welcome back')], echo });
    const resumed = await t.call('POST', `/runs/${run.id}/input`, { text: 'third, after a pause' });
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
    expect(resumed.body.status).toBe('starting');
    await until(() => t.runtime.started.length === 2);
    const second = t.runtime.started[1]!;
    expect(second.argv).toEqual(expect.arrayContaining(['--resume', 'S1']));
    expect(second.stdin ?? '').toContain('third, after a pause');
    await until(() => results() === 3);
    expect(t.app.transcripts!.lastSeq(run.id)).toBeGreaterThan(seqBefore);
    expect(t.db.repos.runs.get(run.id)!.status).toBe('running');

    // Other modes and states are refused; stopping an idle session ends it.
    await until(() => t.db.repos.runs.get(run.id)!.status === 'idle');
    expect((await t.call('POST', `/runs/${run.id}/stop`)).body.status).toBe('stopped');
    expect((await t.call('POST', `/runs/${run.id}/input`, { text: 'x' })).status).toBe(409);
    const types = t.db.repos.events.list({ order: 'asc' }).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['run.idle', 'run.input', 'run.ended']));
  }, 30_000);

  it('sleep (task VM-957): a chat put to sleep goes idle at once, frees the node, and the next message resumes it', async () => {
    const t = await setup();
    t.db.repos.projects.update(t.project.id, {
      config_overrides: { modes: { dev: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' } } },
    } as never);
    const claude = t.db.repos.accounts.create({ provider: 'claude', name: 'claude-pi', kind: 'subscription' });
    t.db.repos.accounts.update(claude.id, { nodes: [t.node.id] });
    await until(() => t.agent.state === 'connected');
    t.runtime.script({ hang: true, output: [init('S1'), result('hello')], echo });
    const project = t.db.repos.projects.get(t.project.id)!;
    const run = await t.app.runs!.start(project, {}, 'owner', { interactive: { mode: 'chat', message: 'hi there' } });
    await until(() => t.db.repos.runs.get(run.id)!.session_ref === 'S1');
    await until(() => t.db.repos.runs.get(run.id)!.status === 'running');

    // The default idle time is 30 min: only the sleep makes it idle now.
    const slept = await t.call('POST', `/runs/${run.id}/control`, { action: 'sleep' });
    expect(slept.status, JSON.stringify(slept.body)).toBe(200);
    await until(() => t.db.repos.runs.get(run.id)!.status === 'idle');
    expect(t.db.repos.runs.get(run.id)).toMatchObject({ status: 'idle', reason: 'put to sleep', ended_at: null });
    const audit = t.db.repos.events.list({ type: 'run.control' }).filter((e) => e.run_id === run.id);
    expect(audit.map((e) => e.summary)).toEqual([expect.stringMatching(/put to sleep by owner$/)]);
    // Asleep it cannot be put to sleep again; the next message wakes the same conversation.
    expect((await t.call('POST', `/runs/${run.id}/control`, { action: 'sleep' })).status).toBe(409);
    t.runtime.script({ hang: true, output: [init('S1'), result('welcome back')], echo });
    const woke = await t.call('POST', `/runs/${run.id}/input`, { text: 'are you there?' });
    expect(woke.status, JSON.stringify(woke.body)).toBe(200);
    await until(() => t.runtime.started.length === 2);
    expect(t.runtime.started[1]!.argv).toEqual(expect.arrayContaining(['--resume', 'S1']));
    await until(() => t.db.repos.runs.get(run.id)!.status === 'running');
    await t.call('POST', `/runs/${run.id}/stop`, { kill: true });
  }, 30_000);

  it('the project controller (task 76): started by a message, controller-scoped token, vibem MCP with its tools', async () => {
    const t = await setup();
    t.db.repos.projects.update(t.project.id, {
      config_overrides: { modes: { dev: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' } } },
    } as never);
    const claude = t.db.repos.accounts.create({ provider: 'claude', name: 'claude-pi', kind: 'subscription' });
    t.db.repos.accounts.update(claude.id, { nodes: [t.node.id] });
    await until(() => t.agent.state === 'connected');
    expect((await t.call('GET', '/projects/demo/controller')).status).toBe(404);
    t.runtime.script({ hang: true, output: [init('C1'), result('ready')], echo });
    const started = await t.call('POST', '/projects/demo/controller', { text: 'Plan the first milestone' });
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    expect(started.body).toMatchObject({ mode: 'controller' });
    await until(() => t.db.repos.runs.get(started.body.id)!.status === 'running');
    const spec = t.runtime.started[0]!;
    const env = { ...spec.env, ...spec.secretEnv };
    // The session acts with the controller scope of its project.
    const token = env.VIBEM_TOKEN!;
    const scopes = t.db.repos.apiTokens
      .list()
      .filter((x) => x.name === `run ${started.body.id}`)
      .map((x) => x.scope);
    expect(scopes).toEqual([`controller:${t.project.id}`]);
    // Its built-in vibem MCP server carries the controllers' small write set (task VM-854); the rest is the CLI.
    expect(env.VIBEM_MCP_TOOLS).toBe(
      'create_task,update_task,bulk_tasks,add_task_attachments,send_chat_files,create_memory,update_memory,create_inbox_item,' +
        'answer_inbox_item,add_inbox_message',
    );
    // What a controller does through vibem: milestones, tasks, config.
    const asController = async (method: string, path: string, body: object) => {
      return t.app.inject({
        method: method as never,
        url: `/api/v1${path}`,
        headers: { authorization: `Bearer ${token}` },
        payload: body as never,
      });
    };
    expect((await asController('POST', '/projects/demo/milestones', { title: 'MVP' })).statusCode).toBe(201);
    expect((await asController('POST', '/projects/demo/tasks', { title: 'Login page' })).statusCode).toBe(201);
    const cfg = await asController('PATCH', '/projects/demo/config', { modes: { dev: { effort: 'medium' } } });
    expect(cfg.statusCode, cfg.body).toBe(200);
    // The next message goes into the same session; GET shows it.
    const again = await t.call('POST', '/projects/demo/controller', { text: 'Now prioritise' });
    expect(again.body.id).toBe(started.body.id);
    expect((await t.call('GET', '/projects/demo/controller')).body.id).toBe(started.body.id);
    expect((await t.call('POST', `/runs/${started.body.id}/stop`)).status).toBe(200);
  }, 30_000);

  it('takeover (task 81): the run is interrupted but kept, messages resume its session, release ends and frees the loop', async () => {
    const t = await setup();
    t.db.repos.projects.update(t.project.id, {
      config_overrides: { modes: { dev: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' } } },
    } as never);
    const claude = t.db.repos.accounts.create({ provider: 'claude', name: 'claude-pi', kind: 'subscription' });
    t.db.repos.accounts.update(claude.id, { nodes: [t.node.id] });
    await until(() => t.agent.state === 'connected');
    t.runtime.script({ hang: true, output: [init('W1')] });
    const started = await t.call('POST', '/projects/demo/runs', { mode: 'dev' });
    const id = started.body.id as string;
    await until(() => t.db.repos.runs.get(id)!.status === 'running' && t.db.repos.runs.get(id)!.session_ref === 'W1');
    expect((await t.call('POST', `/runs/${id}/release`)).status).toBe(409);
    expect((await t.call('POST', `/runs/${id}/input`, { text: 'x' })).status).toBe(409);

    const taken = await t.call('POST', `/runs/${id}/takeover`);
    expect(taken.status, JSON.stringify(taken.body)).toBe(200);
    expect(taken.body).toMatchObject({ takeover: true, reason: 'taken over by owner' });
    // The node interrupts the agent and keeps the session: idle, not ended, no merge.
    await until(() => t.db.repos.runs.get(id)!.status === 'idle');
    expect(t.db.repos.runs.get(id)).toMatchObject({ takeover: true, ended_at: null });
    // The loop is paused: the scheduler sees the project busy (a second start is still the owner's choice).
    const busy = t.db.repos.runs.list({ status: 'idle' }).filter((r) => r.takeover && r.project_id === t.project.id);
    expect(busy).toHaveLength(1);

    // The owner's message resumes the same provider session, interactively.
    t.runtime.script({ hang: true, output: [init('W1'), result('I paused; what now?')], echo });
    const said = await t.call('POST', `/runs/${id}/input`, { text: 'Use the other approach' });
    expect(said.status, JSON.stringify(said.body)).toBe(200);
    await until(() => t.runtime.started.length === 2);
    const resumed = t.runtime.started[1]!;
    expect(resumed.argv).toEqual(expect.arrayContaining(['--resume', 'W1']));
    expect(resumed.stdinOpen).toBe(true);
    expect(resumed.stdin ?? '').toContain('Use the other approach');
    await until(() => t.db.repos.runs.get(id)!.status === 'running');

    const released = await t.call('POST', `/runs/${id}/release`);
    expect(released.status, JSON.stringify(released.body)).toBe(200);
    await until(() => t.db.repos.runs.get(id)!.status === 'stopped');
    expect(t.db.repos.runs.get(id)!.reason).toContain('released by owner');
    const types = t.db.repos.events.list({ order: 'asc' }).map((e) => e.type);
    expect(types).toEqual(
      expect.arrayContaining(['run.takeover', 'run.idle', 'run.input', 'run.released', 'run.ended']),
    );
    // Controller/chat sessions are not taken over.
    t.runtime.script({ hang: true, output: [init('C9'), result('ok')], echo });
    const chat = await t.call('POST', '/projects/demo/chats', { text: 'hi', provider: 'claude' });
    expect(chat.status, JSON.stringify(chat.body)).toBe(201);
    expect((await t.call('POST', `/runs/${chat.body.id}/takeover`)).status).toBe(409);
    // The global controller opens chats in workshops only (quick create, task 328).
    const global = t.token('controller:global');
    const refused = await t.call('POST', '/projects/demo/chats', { text: 'hi', provider: 'claude' }, global);
    expect(refused.status).toBe(403);
    t.db.repos.projects.update(t.project.id, { kind: 'workshop' });
    const opened = await t.call('POST', '/projects/demo/chats', { text: 'hi', provider: 'claude' }, global);
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    expect(t.db.repos.runs.get(opened.body.id)).toMatchObject({ mode: 'chat', project_id: t.project.id });
  }, 30_000);

  it('a message right after a refresh never lands in the old session while its stop is pending (VM-99)', async () => {
    const t = await setup({ nodeEnv: { VIBEM_INTERACTIVE_IDLE_MS: '400' } });
    t.db.repos.projects.update(t.project.id, {
      config_overrides: { modes: { dev: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' } } },
    } as never);
    const claude = t.db.repos.accounts.create({ provider: 'claude', name: 'claude-pi', kind: 'subscription' });
    t.db.repos.accounts.update(claude.id, { nodes: [t.node.id] });
    await until(() => t.agent.state === 'connected');
    t.runtime.script({ hang: true, output: [init('R1'), result('first')], echo });
    const first = await t.call('POST', '/projects/demo/controller', { text: 'hello' });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const firstId = first.body.id as string;
    // Refreshed mid-turn (the stop is on its way): when the node reports the turn's end, the session ends, not idles.
    await until(() => t.db.repos.runs.get(firstId)!.status === 'running');
    t.db.repos.runs.update(firstId, { reason: 'refreshed (by owner)' });
    await until(() => t.db.repos.runs.get(firstId)!.status === 'stopped');
    expect(t.db.repos.runs.get(firstId)!.reason).toBe('refreshed (by owner)');
    expect((await t.call('GET', '/projects/demo/controller')).status).toBe(404);

    t.runtime.script({ hang: true, output: [init('R1b'), result('first again')], echo });
    const again = await t.call('POST', '/projects/demo/controller', { text: 'hello again' });
    expect(again.body.id).not.toBe(firstId);
    const oldId = again.body.id as string;
    await until(() => t.db.repos.runs.get(oldId)!.status === 'idle');
    // An idle session marked refreshed (stored before this fix): the next message does not resume it either.
    t.db.repos.runs.update(oldId, { reason: 'refreshed (by owner)' });
    t.runtime.script({ hang: true, output: [init('R2'), result('second')], echo });
    const next = await t.call('POST', '/projects/demo/controller', { text: 'still there?' });
    expect(next.status, JSON.stringify(next.body)).toBe(200);
    expect(next.body.id).not.toBe(oldId);
    expect(t.db.repos.runs.get(oldId)).toMatchObject({ status: 'stopped', reason: 'refreshed (by owner)' });
    await until(() => t.runtime.started.length === 3);
    expect(t.runtime.started[2]!.argv).not.toContain('--resume');
    // Still running with the refresh on its way: the message starts a fresh session too.
    const secondId = next.body.id as string;
    await until(() => t.db.repos.runs.get(secondId)!.status === 'idle');
    t.db.repos.runs.update(secondId, { status: 'running', reason: 'refreshed (by owner)' } as never);
    t.runtime.script({ hang: true, output: [init('R3'), result('third')], echo });
    const third = await t.call('POST', '/projects/demo/controller', { text: 'and now?' });
    expect(third.status, JSON.stringify(third.body)).toBe(200);
    expect([firstId, oldId, secondId]).not.toContain(third.body.id);
  }, 30_000);

  it('controller refresh (task 78): a summary from the DB, a fresh session that gets it, automatic past refresh_after_tokens', async () => {
    const t = await setup({ nodeEnv: { VIBEM_INTERACTIVE_IDLE_MS: '400' } });
    t.db.repos.projects.update(t.project.id, {
      config_overrides: { modes: { dev: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' } } },
    } as never);
    const claude = t.db.repos.accounts.create({ provider: 'claude', name: 'claude-pi', kind: 'subscription' });
    t.db.repos.accounts.update(claude.id, { nodes: [t.node.id] });
    await until(() => t.agent.state === 'connected');
    expect((await t.call('POST', '/projects/demo/controller/refresh')).status).toBe(404);
    // What the DB knows: a decision, an unfinished task, an open inbox item.
    t.db.repos.memory.create({
      project_id: t.project.id,
      kind: 'decision',
      title: 'Store habits in Postgres',
      body: 'SQLite was too small for sync.',
      source: 'owner',
    });
    const reminder = await t.call('POST', '/projects/demo/tasks', { title: 'Reminder flow' });
    expect(reminder.status).toBe(201);
    t.db.repos.tasks.update(reminder.body.id as string, { status: 'in_progress' } as never);
    t.db.repos.inbox.create({ project_id: t.project.id, type: 'question', title: 'Which push service?' });

    t.runtime.script({ hang: true, output: [init('R1'), result('Postgres it is')], echo });
    const first = await t.call('POST', '/projects/demo/controller', { text: 'We pick Postgres for storage' });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const oldId = first.body.id as string;
    await until(() => t.db.repos.runs.get(oldId)!.status === 'idle');

    const refreshed = await t.call('POST', '/projects/demo/controller/refresh');
    expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
    expect(refreshed.body).toMatchObject({ id: oldId, status: 'stopped' });
    expect(refreshed.body.reason).toContain('refreshed');
    expect((await t.call('GET', '/projects/demo/controller')).status).toBe(404);
    const summary = t.db.repos.memory
      .list(t.project.id, { kind: 'run_summary', tag: 'refresh', current_only: true })
      .find((m) => m.tags.includes(`run:${oldId.toLowerCase()}`))!;
    expect(summary.tags).toContain('controller');
    expect(summary.body).toContain('We pick Postgres for storage');
    expect(summary.body).toContain('Postgres it is');
    expect(summary.body).toContain('Store habits in Postgres');
    expect(summary.body).toMatch(/\[in_progress\] Reminder flow/);
    expect(summary.body).toContain('Which push service?');
    // The after-run hook kept it (no generated summary on top).
    expect(
      t.db.repos.memory.list(t.project.id, {
        kind: 'run_summary',
        tag: `run:${oldId.toLowerCase()}`,
        current_only: true,
      }),
    ).toHaveLength(1);
    expect(t.db.repos.events.list({ type: 'run.refreshed' })).toHaveLength(1);

    // The next message starts a fresh session whose prompt carries the summary and the decision.
    t.runtime.script({ hang: true, output: [init('R2'), result('We chose Postgres earlier')], echo });
    const fresh = await t.call('POST', '/projects/demo/controller', { text: 'Which database did we choose?' });
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(200);
    expect(fresh.body.id).not.toBe(oldId);
    await until(() => t.runtime.started.length === 2);
    const stdin = t.runtime.started[1]!.stdin ?? '';
    expect(stdin).toContain('## Last controller run summary');
    expect(stdin).toContain('We pick Postgres for storage');
    expect(stdin).toContain('Store habits in Postgres');
    expect(stdin).toContain('Which database did we choose?');
    expect(t.runtime.started[1]!.argv).not.toContain('--resume');

    // Automatic: an idle session past the refresh threshold is refreshed by the next message. Task VM-78: the
    // threshold is a share of the session's window (default 0.8 × 1000 = 800) and the session's current context
    // (950) counts, not its cumulative usage.
    await until(() => t.db.repos.runs.get(fresh.body.id)!.status === 'idle');
    t.db.repos.runs.update(fresh.body.id, {
      usage: { input: 200_000, output: 300_000, cache_read: 900_000, cache_write: 400_000, cost_usd: 0 },
      context_tokens: 950,
      context_window: 1000,
    } as never);
    t.runtime.script({ hang: true, output: [init('R3'), result('fresh again')], echo });
    const third = await t.call('POST', '/projects/demo/controller', { text: 'Next step?' });
    expect(third.status, JSON.stringify(third.body)).toBe(200);
    expect(third.body.id).not.toBe(fresh.body.id);
    expect(t.db.repos.runs.get(fresh.body.id)).toMatchObject({ status: 'stopped' });
    expect(t.db.repos.runs.get(fresh.body.id)!.reason).toContain('automatic: ~950 context tokens ≥ 800');

    // An idle session without a provider session cannot be resumed: the message starts a fresh one (task 430).
    await until(() => t.db.repos.runs.get(third.body.id)!.status === 'idle');
    t.db.repos.runs.update(third.body.id, { session_ref: null } as never);
    t.runtime.script({ hang: true, output: [init('R4'), result('new session')], echo });
    const fourth = await t.call('POST', '/projects/demo/controller', { text: 'Still there?' });
    expect(fourth.status, JSON.stringify(fourth.body)).toBe(200);
    expect(fourth.body.id).not.toBe(third.body.id);
    expect(t.db.repos.runs.get(third.body.id)!.reason).toContain('could not be resumed');

    // No node can take a fresh session: the message is refused and the idle session stays (task 543).
    await until(() => t.db.repos.runs.get(fourth.body.id)!.status === 'idle');
    t.db.repos.runs.update(fourth.body.id, { session_ref: null } as never);
    t.agent.stop();
    await until(() => !t.app.nodes!.connected(t.node.id));
    const refused = await t.call('POST', '/projects/demo/controller', { text: 'Anyone?' });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(t.db.repos.runs.get(fourth.body.id)).toMatchObject({ status: 'idle' });
    expect((await t.call<{ id: string }>('GET', '/projects/demo/controller')).body.id).toBe(fourth.body.id);
  }, 30_000);

  it('the global controller (task 77): internal project, controller:global scope, global tool set and harness', async () => {
    const t = await setup();
    t.db.repos.config.put({ modes: { dev: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' } } });
    const claude = t.db.repos.accounts.create({ provider: 'claude', name: 'claude-pi', kind: 'subscription' });
    t.db.repos.accounts.update(claude.id, { nodes: [t.node.id] });
    await until(() => t.agent.state === 'connected');
    expect((await t.call('GET', '/controller')).status).toBe(404);
    t.runtime.script({ hang: true, output: [init('G1'), result('ready')], echo });
    const started = await t.call('POST', '/controller', { text: 'I want a habit tracker' });
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    expect(started.body).toMatchObject({ mode: 'controller' });
    const internal = t.db.repos.projects.list().find((p) => p.internal)!;
    expect(internal).toMatchObject({ name: 'Global controller' });
    // No git provider here: the internal project keeps no repo without a remote (it needs none).
    expect(t.db.repos.repos.list(internal.id)).toEqual([]);
    expect(started.body.project_id).toBe(internal.id);
    // Not one of the owner's projects.
    const listed = (await t.call<{ items: { id: string }[] }>('GET', '/projects')).body.items;
    expect(listed.map((p) => p.id)).not.toContain(internal.id);
    // …but `internal=true` names it for id → name lookups (task 419).
    const all = (
      await t.call<{ items: { id: string; name: string; internal: boolean }[] }>('GET', '/projects?internal=true')
    ).body.items;
    expect(all.find((p) => p.id === internal.id)).toMatchObject({ name: 'Global controller', internal: true });
    await until(() => t.db.repos.runs.get(started.body.id)!.status === 'running');
    const spec = t.runtime.started[0]!;
    const env = { ...spec.env, ...spec.secretEnv };
    const scopes = t.db.repos.apiTokens
      .list()
      .filter((x) => x.name === `run ${started.body.id}`)
      .map((x) => x.scope);
    expect(scopes).toEqual(['controller:global']);
    expect(env.VIBEM_PROJECT).toBeUndefined();
    expect(env.VIBEM_MCP_TOOLS).toBe(
      'create_task,update_task,bulk_tasks,add_task_attachments,send_chat_files,create_memory,update_memory,create_inbox_item,' +
        'answer_inbox_item,add_inbox_message',
    );
    // The global harness: proposal → owner OK → setup.
    expect(JSON.stringify([spec.stdin, spec.argv, spec.files])).toContain('# Global controller');
    // With its token it creates projects (after the owner's OK) and works in any of them.
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { authorization: `Bearer ${env.VIBEM_TOKEN!}` },
      payload: { name: 'Habit Tracker' },
    });
    expect(created.statusCode, created.body).toBe(201);
    // One session: the next message goes into it; the internal project is not created twice.
    const again = await t.call('POST', '/controller', { text: 'Yes, go ahead' });
    expect(again.body.id).toBe(started.body.id);
    expect((await t.call('GET', '/controller')).body.id).toBe(started.body.id);
    expect(t.db.repos.projects.list().filter((p) => p.internal)).toHaveLength(1);
    // The owner's side of the chat (task 406): both messages as run.input events of the session.
    // The type filter is a prefix: a message queued mid-turn also gets a `run.input.delivered` (VM-299) without text.
    // Whether "Yes, go ahead" is queued depends on whether the fake's first turn has ended yet (VM-436), so only the
    // `run.input` events themselves are the owner's messages.
    const ownerMessages = async () =>
      (
        await t.call<{ items: { type: string; data: { text: string } }[] }>(
          'GET',
          `/activity?run=${started.body.id}&type=run.input`,
        )
      ).body.items
        .filter((e) => e.type === 'run.input')
        .map((e) => e.data.text);
    expect((await ownerMessages()).sort()).toEqual(['I want a habit tracker', 'Yes, go ahead']);
    // Discussing a global inbox item hands it to the global controller's session (task 79).
    const item = t.db.repos.inbox.create({
      project_id: null,
      type: 'decision',
      title: 'Which node hosts the habit tracker?',
      context: 'pi5 is busy at night',
      options: [
        { key: 'pi5', label: 'pi5-master' },
        { key: 'x86', label: 'x86-box' },
      ],
      default_option: 'pi5',
      urgency: 'normal',
      blocking: false,
      task_ids: [],
      run_id: null,
      created_by: 'system',
    } as never);
    const discussed = await t.call<{ ok: true; run_id: string | null }>('POST', `/inbox/${item.id}/discuss`);
    expect(discussed.body).toEqual({ ok: true, run_id: started.body.id });
    const handed = (await ownerMessages()).find((x) => x.includes(item.id));
    expect(handed).toContain('Which node hosts the habit tracker?');
    expect(handed).toContain('- pi5: pi5-master (default)');
    expect(handed).toContain(`vibem inbox answer ${item.id} <option>`);
    expect((await t.call('POST', `/runs/${started.body.id}/stop`)).status).toBe(200);
  }, 30_000);
});

describe('node failure recovery (task VM-4)', () => {
  it(
    'pulling the plug: after the grace the run is lost and its task ready with the handoff; a node that comes back stops the session',
    { timeout: 30_000 },
    async () => {
      const t = await setup();
      const task = t.db.repos.tasks.create({
        project_id: t.project.id,
        key: 'DEMO-1',
        title: 'Add a greeting',
      } as never);
      t.db.repos.tasks.update(task.id, { handoff: 'half way: greeting added, test missing' } as never);
      t.runtime.script({ hang: true });
      const started = await t.call('POST', '/projects/demo/runs', { mode: 'dev', task: task.id });
      expect(started.status).toBe(201);
      await until(() => t.db.repos.runs.get(started.body.id)?.status === 'running');
      // The agent took the task (`vibem task start`).
      t.db.repos.tasks.update(task.id, { status: 'in_progress' } as never);

      // Unplug: no more heartbeats; the sweep marks the node unreachable, but its run waits out the grace.
      t.agent.stop();
      const beat = (minutesAgo: number) => {
        const hb = t.db.repos.nodes.get(t.node.id)!.last_heartbeat!;
        t.db.repos.nodes.recordHeartbeat(t.node.id, {
          ...hb,
          at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
        });
      };
      beat(2);
      await until(() => (t.app.nodes!.sweep(), t.db.repos.nodes.get(t.node.id)!.status === 'unreachable'));
      expect(t.db.repos.runs.get(started.body.id)!.status).toBe('running');

      beat(11);
      // (The master notices the closed socket a moment after the agent stopped.)
      await until(() => (t.app.nodes!.sweep(), t.db.repos.runs.get(started.body.id)!.status === 'lost'));
      const lost = t.db.repos.runs.get(started.body.id)!;
      expect(lost.status).toBe('lost');
      expect(lost.reason).toMatch(/^node pi unreachable for 11 min; the session is gone/);
      // The task goes back to ready with its handoff, so the scheduler continues it on a node that is up.
      const released = t.db.repos.tasks.get(task.id)!;
      expect(released.status).toBe('ready');
      expect(released.handoff).toContain('half way: greeting added, test missing');
      // Repeated sweeps change nothing.
      t.app.nodes!.sweep();
      expect(t.db.repos.runs.get(started.body.id)!.status).toBe('lost');

      // The node comes back with the session still alive: the master stops it there.
      const live = async () => (await t.runtime.list()).filter((i) => i.state !== 'exited').length;
      expect(await live()).toBe(1); // still running on the node while it was away
      t.agent.start();
      const deadline = Date.now() + 8000;
      while ((await live()) > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(await live()).toBe(0);
    },
  );
});

describe('full machine access (decision 67, task VM-36)', () => {
  const fullConfig = (runtime: 'docker' | 'host', extra: Record<string, unknown> = {}) => ({
    config_overrides: {
      modes: { dev: { provider: 'codex', model: 'gpt-6-luna', effort: 'low' } },
      runtime: { dev: runtime },
      // Narrow on purpose: full access widens the run's network and lifts every forbidden action.
      network: { dev: { policy: 'allowlist' } },
      prompt_builder: { dev: { forbid: ['sudo', 'system_packages', 'network'] } },
      full_access: true,
      ...extra,
    },
  });

  it('a node without allow_full_access refuses the mode; with it, Docker runs are root with default capabilities, audited', async () => {
    const t = await setup();
    t.db.repos.projects.update(t.project.id, fullConfig('docker') as never);
    // Default off: placement refuses with the setting named.
    const refused = await t.call<{ message: string; details: { placement?: string[] } }>(
      'POST',
      '/projects/demo/runs',
      {
        mode: 'dev',
      },
    );
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain('runtime.allow_full_access');
    expect(t.runtime.started).toHaveLength(0);

    // The owner allows it on the node: audited as node.full_access.
    expect(
      (await t.call('PATCH', `/nodes/${t.node.id}`, { settings: { 'runtime.allow_full_access': true } })).status,
    ).toBe(200);
    expect(t.db.repos.events.list({ type: 'node.full_access' } as never)).toEqual([
      expect.objectContaining({ actor: 'owner', data: expect.objectContaining({ allowed: true }) }),
    ]);
    t.runtime.script({ output: fixture('recorded-tool-call'), exitCode: 0 });
    const started = await t.call<Run>('POST', '/projects/demo/runs', { mode: 'dev' });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(started.body).toMatchObject({ full_access: true, as_root: true, runtime: 'docker' });
    await until(() => t.runtime.started.length === 1);
    const spec = t.runtime.started[0]!;
    expect(spec).toMatchObject({ fullAccess: true, user: '0:0' });
    // Network full: no egress allowlist proxy.
    expect(spec.egress).toBeUndefined();
    await until(() => !['queued', 'starting', 'running'].includes(t.db.repos.runs.get(started.body.id)!.status));
    const audit = t.db.repos.events.list({ type: 'run.full_access' } as never) as unknown as {
      run_id: string;
      data: { runtime: string; as_root: boolean; sudo: boolean };
    }[];
    expect(audit).toEqual([
      expect.objectContaining({ run_id: started.body.id, data: { runtime: 'docker', as_root: true, sudo: false } }),
    ]);
    // The prompt says so and forbids nothing.
    const queued = t.db.repos.events.list({ type: 'run.queued' } as never).at(-1) as unknown as { summary: string };
    expect(queued.summary).toContain('FULL MACHINE ACCESS');

    // Turned off on the node after the run was queued: the dispatch refuses, never downgrades.
    expect(
      (await t.call('PATCH', `/nodes/${t.node.id}`, { settings: { 'runtime.allow_full_access': null } })).status,
    ).toBe(200);
    expect((await t.call('POST', '/projects/demo/runs', { mode: 'dev' })).status).toBe(409);
  }, 20_000);

  it('host runs keep the run user and get sudo (no NoNewPrivileges, drop-in on the node); setup.sh inherits it', async () => {
    const host = new FakeRuntime();
    const t = await setup({ hostRuntime: host, repoSetup: 'sudo apt-get install -y jq\n' });
    await until(() => (t.db.repos.nodes.get(t.node.id)?.last_heartbeat?.runtimes ?? []).includes('host'));
    t.db.repos.nodes.update(t.node.id, { settings: { 'runtime.allow_full_access': true } } as never);
    t.db.repos.projects.update(t.project.id, fullConfig('host') as never);
    host.script({ output: ['jq installed'], exitCode: 0 }).script({ output: fixture('recorded-tool-call') });
    const started = await t.call<Run>('POST', '/projects/demo/runs', { mode: 'dev' });
    // The narrow network would refuse a host run; full access makes it full.
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(started.body).toMatchObject({ full_access: true, as_root: false, runtime: 'host' });
    await until(() => !['queued', 'starting', 'running'].includes(t.db.repos.runs.get(started.body.id)!.status));
    const [repo, session] = host.started;
    expect(repo).toMatchObject({ fullAccess: true, argv: ['/bin/sh', '-e', '/tmp/vibem-repo-setup.sh'] });
    expect(session).toMatchObject({ fullAccess: true });
    expect(session!.user).not.toBe('0:0');
    const audit = t.db.repos.events.list({ type: 'run.full_access' } as never) as unknown as {
      data: { sudo: boolean };
    }[];
    expect(audit.map((e) => e.data.sudo)).toEqual([true]);
  }, 20_000);

  it('a project without the mode never sends it, even on a node that allows it', async () => {
    const t = await setup();
    t.db.repos.nodes.update(t.node.id, { settings: { 'runtime.allow_full_access': true } } as never);
    t.db.repos.projects.update(t.project.id, {
      config_overrides: { modes: { dev: { provider: 'codex', model: 'gpt-6-luna', effort: 'low' } } },
    } as never);
    t.runtime.script({ output: fixture('recorded-tool-call'), exitCode: 0 });
    const started = await t.call<Run>('POST', '/projects/demo/runs', { mode: 'dev' });
    expect(started.body).toMatchObject({ full_access: false, as_root: false });
    await until(() => t.runtime.started.length === 1);
    expect(t.runtime.started[0]).not.toHaveProperty('fullAccess');
    expect(t.db.repos.events.list({ type: 'run.full_access' } as never)).toEqual([]);
  }, 20_000);
});
