// Tool updates over the node channel (task 211): `GET /nodes/:id/tools`, `POST /nodes/:id/tools/:name/update|rollback`
// on a real master with its in-process node; the node's ToolManager uses a fake registry and installer.
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  NodeDataDir,
  type ConformanceCall,
  type ConformanceRunner,
  type NixRunner,
  type ToolInstaller,
} from '@vibem/node';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { loadEnv } from '../src/env.js';
import { createLogger } from '../src/logger.js';
import { startLocalNode } from '../src/nodes/local.js';
import { ToolUpdateScheduler } from '../src/tools/updates.js';
import { Redactor } from '../src/redact.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';
import { neutralProbe } from './neutral-probe.js';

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

async function setup(
  opts: {
    env?: Record<string, string>;
    before?: (db: ReturnType<typeof memoryDb>) => void;
    failing?: string;
    conformanceRunner?: ConformanceRunner;
    nixRunner?: NixRunner;
  } = {},
) {
  const tmp = await mkdtemp(join(tmpdir(), 'vibem-tools-e2e-'));
  const dataDir = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
  await dataDir.init();
  let latest = '0.172.0';
  const installer: ToolInstaller = {
    async install(pkg, version, dir) {
      if (pkg === opts.failing) throw new Error('npm ERR! 404');
      await mkdir(join(dir, 'bin'), { recursive: true });
      await writeFile(join(dir, 'bin', 'VERSION'), version === '0.180.0' ? 'segfault' : `codex-cli ${version}`);
    },
    smoke: (dir) => readFile(join(dir, 'bin', 'VERSION'), 'utf8'),
  };
  const db = memoryDb();
  opts.before?.(db);
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', ...opts.env }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    // The master's registry (scheduled checks, task 279) and the node's (updates) answer the same.
    toolRegistry: { latest: () => Promise.resolve(latest) },
  });
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  const url = `http://127.0.0.1:${port}`;
  const local = startLocalNode({
    probe: neutralProbe,
    nodes: app.nodes!,
    url,
    name: 'pi',
    dataDir,
    env: {},
    spoolDir: join(tmp, 'spool'),
    toolRegistry: { latest: () => Promise.resolve(latest) },
    toolInstaller: installer,
    ...(opts.conformanceRunner ? { conformanceRunner: opts.conformanceRunner } : {}),
    ...(opts.nixRunner ? { nixRunner: opts.nixRunner } : {}),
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
    initialBackoffMs: 20,
  });
  cleanups.push(async () => {
    local.stop();
    await app.close();
    db.close();
    // The stopped node's background work may still write into it for a moment (ENOTEMPTY): rm retries.
    await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  await until(() => local.agent.state === 'connected');
  const call = async (method: 'GET' | 'POST' | 'PATCH', path: string, body?: object, anonymous = false) => {
    const res = await fetch(`${url}/api/v1${path}`, {
      method,
      headers: {
        ...(anonymous ? {} : { authorization: `Bearer ${owner}` }),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  return { call, app, db, dataDir, setLatest: (v: string) => (latest = v) };
}

describe('tool updates over the node channel (task 211)', () => {
  it('lists, updates (install + smoke + switch), refuses a broken version and rolls back; audited', async () => {
    const { call, db, dataDir, setLatest } = await setup();
    const empty = await call('GET', '/nodes/pi/tools');
    expect(empty.status).toBe(200);
    expect(empty.body.tools).toEqual([
      { name: 'axe', package: '@axe-core/cli', current: null, versions: [] },
      { name: 'claude', package: '@anthropic-ai/claude-code', current: null, versions: [] },
      { name: 'codex', package: '@openai/codex', current: null, versions: [] },
      { name: 'lighthouse', package: 'lighthouse', current: null, versions: [] },
      { name: 'opencode', package: '@opencode/cli', current: null, versions: [] },
      { name: 'playwright', package: 'playwright', current: null, versions: [] },
      { name: 'playwright-firefox', package: 'playwright', current: null, versions: [] },
      { name: 'playwright-webkit', package: 'playwright', current: null, versions: [] },
    ]);

    const first = await call('POST', '/nodes/pi/tools/codex/update', {});
    expect(first.body).toMatchObject({
      node_name: 'pi',
      name: 'codex',
      previous: null,
      current: '0.172.0',
      action: 'installed',
      smoke: 'codex-cli 0.172.0',
    });
    setLatest('0.175.0');
    expect((await call('POST', '/nodes/pi/tools/codex/update', {})).body).toMatchObject({ current: '0.175.0' });

    const broken = await call('POST', '/nodes/pi/tools/codex/update', { version: '0.180.0' });
    expect(broken.status).toBe(502);
    expect(JSON.stringify(broken.body)).toContain('smoke_failed');
    expect(await dataDir.currentTool('codex')).toBe('0.175.0');

    expect((await call('POST', '/nodes/pi/tools/codex/rollback', {})).body).toMatchObject({
      previous: '0.175.0',
      current: '0.172.0',
      action: 'switched',
    });
    expect((await call('POST', '/nodes/pi/tools/vim/update', {})).status).toBe(400);
    expect((await call('POST', '/nodes/pi/tools/codex/rollback', { version: '9.9.9' })).status).toBe(400);
    expect((await call('POST', '/nodes/pi/tools/codex/update', { version: 'latest' })).status).toBe(400);

    const listed = await call('GET', '/nodes/pi/tools');
    expect(listed.body.tools).toContainEqual({
      name: 'codex',
      package: '@openai/codex',
      current: '0.172.0',
      versions: ['0.172.0', '0.175.0'],
    });
    const audit = db.repos.events
      .list({ limit: 50 })
      .filter((e) => e.type === 'node.tool_changed')
      .map((e) => e.summary);
    expect(audit).toEqual(
      expect.arrayContaining([
        'codex on pi: none → 0.172.0 (update)',
        'codex on pi: 0.172.0 → 0.175.0 (update)',
        'codex on pi: 0.175.0 → 0.172.0 (rollback)',
      ]),
    );
  });

  it('Update packages (VM-489): tools to latest with apply, one grouped summary, the result card data and the audit event', async () => {
    const { call, db, dataDir, setLatest } = await setup();
    await call('POST', '/nodes/pi/tools/codex/update', {}); // 0.172.0
    // notify would only offer it: Update packages installs it anyway (apply), like Update all.
    expect((await call('PATCH', '/config', { tools: { policy: { codex: 'notify' } } })).status).toBe(200);
    setLatest('0.175.0');
    expect((await call('POST', '/nodes/pi/packages/update', { tools: false, nix: false })).status).toBe(400);
    const res = await call('POST', '/nodes/pi/packages/update', { nix: false });
    expect(res.status).toBe(202);
    const id = res.body.job_id as string;
    await until(() => ['succeeded', 'failed'].includes(db.repos.jobs.get(id)!.status));
    const job = db.repos.jobs.get(id)!;
    expect(job).toMatchObject({ kind: 'packages_update', status: 'succeeded' });
    expect(job.result).toMatchObject({
      node_name: 'pi',
      tools: { ran: true, updated: [{ name: 'codex', from: '0.172.0', to: '0.175.0' }], failed: [], error: null },
      nix: { ran: false },
    });
    expect(await dataDir.currentTool('codex')).toBe('0.175.0');
    const summary = db.repos.inbox.list({ type: 'update' }).filter((i) => i.dedup_key?.startsWith('updates-applied:'));
    expect(summary.map((i) => i.title)).toEqual(['Updated codex 0.172.0 → 0.175.0 on pi']);
    const ev = db.repos.events.list({ type: 'node.packages_updated' });
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ summary: 'Updated packages on pi: 1 tool updated', actor: 'owner' });
    // Every node at once: one job per connected ready node.
    const all = await call('POST', '/nodes/packages/update', { nix: false });
    expect(all.status).toBe(202);
    expect((all.body.jobs as { kind: string }[]).map((j) => j.kind)).toEqual(['packages_update']);
    const second = (all.body.jobs as { id: string }[])[0]!.id;
    await until(() => ['succeeded', 'failed'].includes(db.repos.jobs.get(second)!.status));
    expect(db.repos.jobs.get(second)!.result).toMatchObject({ tools: { updated: [], up_to_date: ['codex'] } });
  });

  it('scheduled tool_update jobs act on tools.policy: auto installs and reports per pass, notify lists in one item with Update all, failures keep the old version (VM-488)', async () => {
    const { call, app, db, dataDir, setLatest } = await setup();
    await call('POST', '/nodes/pi/tools/codex/update', {}); // 0.172.0 installed; claude stays uninstalled
    const check = async () => {
      const res = await call('POST', '/nodes/pi/tools/check');
      expect(res.status).toBe(202);
      const id = res.body.job_id as string;
      await until(() => ['succeeded', 'failed'].includes(db.repos.jobs.get(id)!.status));
      return db.repos.jobs.get(id)!.result as { tools: Record<string, { outcome: string; current: string | null }> };
    };
    const open = () => db.repos.inbox.list({ status: 'open' }).map((i) => i.title);
    const digest = () => db.repos.inbox.list({ status: 'open', type: 'update' });
    const items = (type: 'node' | 'health') => db.repos.inbox.list({ status: 'open', type });

    // auto (default for codex): the new version is installed; claude is left to its first use. The day's summary
    // of automatic updates (VM-486) gets the line — resolved, not a health item.
    setLatest('0.175.0');
    const auto = await check();
    expect(auto.tools.codex).toMatchObject({ outcome: 'updated', current: '0.175.0' });
    expect(auto.tools.claude).toMatchObject({ outcome: 'not_installed' });
    expect(await dataDir.currentTool('codex')).toBe('0.175.0');
    const summary = db.repos.inbox.list({ type: 'update' }).filter((i) => i.dedup_key?.startsWith('updates-applied:'));
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({ status: 'resolved', title: 'Updated codex 0.172.0 → 0.175.0 on pi' });
    expect(db.repos.inbox.list({ type: 'health' })).toEqual([]);

    // A broken release: the old version stays; one health item per node lists the failures, however many checks
    // (task VM-488).
    setLatest('0.180.0');
    expect((await check()).tools.codex?.outcome).toBe('failed');
    expect(await dataDir.currentTool('codex')).toBe('0.175.0');
    await check();
    const failedItems = items('health').filter((i) => i.title.startsWith('Tool updates failed on pi'));
    expect(failedItems.map((i) => i.title)).toEqual(['Tool updates failed on pi: codex']);
    expect(failedItems[0]!.context).toContain('- codex 0.180.0 (kept 0.175.0): ');
    expect(items('health')).toHaveLength(1);

    // Per-version failure items of earlier versions are retired by the next check (task VM-488).
    const node = db.repos.nodes.list().find((n) => n.name === 'pi')!;
    const legacy = db.repos.inbox.create({
      type: 'health',
      node_id: node.id,
      title: 'Tool update failed: playwright 1.65.2 on pi (kept 1.65.1)',
      context: 'The automatic update of playwright to 1.65.2 failed.',
      dedup_key: `tool-update-failed:playwright@1.65.2@${node.id}`,
    });

    // notify: a line of the one updates digest (type update, not health), nothing installed; the failure item
    // resolves (this check had no failed update).
    expect((await call('PATCH', '/config', { tools: { policy: { codex: 'notify' } } })).status).toBe(200);
    setLatest('0.176.0');
    expect((await check()).tools.codex?.outcome).toBe('notified');
    expect(db.repos.inbox.get(legacy.id)?.status).toBe('resolved');
    expect(items('health')).toEqual([]);
    expect((await check()).tools.codex?.outcome).toBe('notified');
    expect(digest()).toHaveLength(1);
    expect(digest()[0]).toMatchObject({ title: 'Updates available: codex 0.176.0 on pi', urgency: 'low' });
    expect(digest()[0]!.context).toContain('`vibem tool update codex --node pi --version 0.176.0`');
    expect(open().filter((t) => t.startsWith('Tool update: '))).toEqual([]);
    expect(await dataDir.currentTool('codex')).toBe('0.175.0');

    // A newer offer replaces the older one in the same item; installing it by hand empties the digest (resolved).
    setLatest('0.177.0');
    const first = digest()[0]!.id;
    expect((await check()).tools.codex?.outcome).toBe('notified');
    expect(digest().map((i) => [i.id, i.title])).toEqual([[first, 'Updates available: codex 0.177.0 on pi']]);
    expect((await call('POST', '/nodes/pi/tools/codex/update', { version: '0.177.0' })).status).toBe(200);
    expect(digest()).toEqual([]);
    expect(db.repos.inbox.get(first)!.status).toBe('resolved');
    await call('POST', '/nodes/pi/tools/codex/rollback', { version: '0.175.0' });

    // "Update all" installs the offered versions (smoke-tested) and the digest resolves itself.
    setLatest('0.177.0');
    await check();
    expect(digest()).toHaveLength(1);
    // The Tools tab's held updates (VM-1266); Skip (tools.skip) hides that version from it and from the digest, an
    // older skipped version does not.
    const held = await call('GET', '/updates/tools');
    expect(held.status).toBe(200);
    expect(held.body.items).toMatchObject([
      { tool: 'codex', latest: '0.177.0', nodes: [{ node_name: 'pi', current: '0.175.0' }] },
    ]);
    expect((await call('PATCH', '/config', { tools: { skip: { codex: '0.177.0' } } })).status).toBe(200);
    expect((await call('GET', '/updates/tools')).body.items).toEqual([]);
    expect(digest()).toEqual([]);
    expect((await call('PATCH', '/config', { tools: { skip: { codex: '0.176.0' } } })).status).toBe(200);
    expect((await call('GET', '/updates/tools')).body.items).toHaveLength(1);
    expect(digest()).toHaveLength(1);
    const applied = await call('POST', '/updates/apply');
    expect(applied.status).toBe(202);
    const jobs = applied.body.jobs as { id: string; params: { apply?: boolean } }[];
    expect(jobs.map((j) => j.params.apply)).toEqual([true]);
    await until(() => ['succeeded', 'failed'].includes(db.repos.jobs.get(jobs[0]!.id)!.status));
    expect(await dataDir.currentTool('codex')).toBe('0.177.0');
    expect(digest()).toEqual([]);
    expect((await call('POST', '/updates/apply')).status).toBe(409); // nothing offered any more
    await call('POST', '/nodes/pi/tools/codex/rollback', { version: '0.175.0' });

    // manual: only the owner updates.
    await call('PATCH', '/config', { tools: { policy: { codex: 'manual' } } });
    expect((await check()).tools.codex?.outcome).toBe('manual');

    // The scheduler queues a check per node once the interval since the last one has passed. Its clock follows the
    // test database's fake clock (memoryDb starts at 2026-11-24T10:00Z, +1 s per write).
    let clock = Date.parse('2026-11-24T11:00:00.000Z');
    const scheduler = new ToolUpdateScheduler({
      jobs: app.jobs!,
      nodes: app.nodes!,
      repos: db.repos,
      now: () => clock,
    });
    expect(app.toolUpdates).toBeInstanceOf(ToolUpdateScheduler);
    expect(scheduler.tick()).toEqual([]);
    clock += 24 * 3_600_000;
    const queued = scheduler.tick();
    expect(queued.map((j) => [j.kind, j.node_id, j.created_by])).toEqual([
      ['tool_update', expect.any(String), 'system'],
    ]);
    expect(scheduler.tick()).toEqual([]);
  });
});

describe('master-level tool preinstall list (task 266)', () => {
  const SETUP = { VIBEM_SETUP_CODE: 'abcd-efgh-ijkl-mnop' };
  const jobsOf = (db: ReturnType<typeof memoryDb>) => db.repos.jobs.list({ kind: 'tool_preinstall' });
  const settled = (db: ReturnType<typeof memoryDb>) =>
    jobsOf(db).length > 0 && jobsOf(db).every((j) => ['succeeded', 'failed'].includes(j.status));

  it('setup --tools installs the list on the connected node; list changes and exclusions apply', async () => {
    const { call, db, dataDir } = await setup({ env: SETUP });
    expect(jobsOf(db)).toEqual([]); // nothing on the list before setup
    // Wizard data (task 379): public before setup — catalog, default list, git provider.
    const info = await call('GET', '/auth/setup', undefined, true);
    expect(info.status).toBe(200);
    expect(info.body.tools).toContainEqual(expect.objectContaining({ name: 'playwright', recommended: true }));
    expect(info.body.default_tools).toEqual(expect.arrayContaining(['claude', 'codex', 'playwright']));
    expect(info.body).toMatchObject({ git: { provider: expect.any(String) } });
    const bad = await call(
      'POST',
      '/auth/setup',
      { password: 'correct horse battery', setup_code: SETUP.VIBEM_SETUP_CODE, tools: ['vim'] },
      true,
    );
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('unknown tool(s) vim');
    expect((await call('GET', '/auth/me', undefined, true)).body.setup_required).toBe(true);

    const ok = await call(
      'POST',
      '/auth/setup',
      { password: 'correct horse battery', setup_code: SETUP.VIBEM_SETUP_CODE, tools: ['claude', 'codex'] },
      true,
    );
    expect(ok.status).toBe(201);
    expect((await call('GET', '/auth/setup', undefined, true)).status).toBe(409);
    await until(() => settled(db));
    for (const t of ['claude', 'codex']) expect(await dataDir.currentTool(t)).toBe('0.172.0');
    const result = jobsOf(db)[0]!.result as { tools: Record<string, { outcome: string; version: string | null }> };
    expect(result.tools).toEqual({
      claude: { outcome: 'installed', version: '0.172.0' },
      codex: { outcome: 'installed', version: '0.172.0' },
    });
    const catalog = await call('GET', '/tools/catalog');
    expect(catalog.body.preinstall).toEqual(['claude', 'codex']);
    expect(catalog.body.tools).toContainEqual(
      expect.objectContaining({ name: 'playwright', category: 'browser', recommended: true, preinstall: false }),
    );

    // Adding a tool excluded on this node: the pass skips it; lifting the exclusion installs it.
    await call('PATCH', '/config', {
      tools: { preinstall: ['claude', 'codex', 'playwright'], exclude: { pi: ['playwright'] } },
    });
    await until(() => jobsOf(db).length === 2 && settled(db));
    expect(await dataDir.currentTool('playwright')).toBeUndefined();
    await call('PATCH', '/config', { tools: { exclude: { pi: null } } });
    await until(() => jobsOf(db).length === 3 && settled(db));
    expect(await dataDir.currentTool('playwright')).toBe('0.172.0');
    const last = jobsOf(db).find(
      (j) =>
        (j.result as { tools?: Record<string, { outcome: string }> } | null)?.tools?.playwright?.outcome ===
        'installed',
    );
    expect((last!.result as { tools: Record<string, { outcome: string }> }).tools.claude!.outcome).toBe('present');
    // Other config changes queue nothing.
    await call('PATCH', '/config', { tools: { policy: { codex: 'notify' } } });
    expect(jobsOf(db)).toHaveLength(3);
  });

  it('a node joining with a stored list installs it on connect; failures open one inbox item; none installs nothing', async () => {
    const { db, dataDir } = await setup({
      failing: 'playwright',
      before: (d) => d.repos.config.put({ tools: { preinstall: ['codex', 'playwright'] } }),
    });
    await until(() => settled(db));
    expect(await dataDir.currentTool('codex')).toBe('0.172.0');
    expect(await dataDir.currentTool('playwright')).toBeUndefined();
    expect(db.repos.inbox.list({ status: 'open' }).map((i) => i.title)).toContain(
      'Tool preinstall failed: playwright on pi',
    );

    const none = await setup({ env: { VIBEM_SETUP_CODE: 'abcd-efgh-ijkl-mnop', VIBEM_SETUP_TOOLS: 'none' } });
    const res = await none.call(
      'POST',
      '/auth/setup',
      { password: 'correct horse battery', setup_code: 'abcd-efgh-ijkl-mnop' },
      true,
    );
    expect(res.status).toBe(201);
    expect((await none.call('GET', '/tools/catalog')).body.preinstall).toEqual([]);
    expect(jobsOf(none.db)).toEqual([]);
  });
});

describe('format-drift conformance after tool updates (task 217)', () => {
  const FIXTURES = join(import.meta.dirname, '..', '..', 'agent-adapters', 'test', 'fixtures', 'codex');
  const recorded = readFileSync(join(FIXTURES, 'recorded-tool-call.jsonl'), 'utf8').trim().split('\n');
  /** What a codex release with a changed format prints: the usage field renamed. */
  const drifted = recorded.map((l) => l.replace('"input_tokens":', '"prompt_tokens":'));

  it('drift in the cheap real call opens one inbox item; no drift, no login or tools.conformance off: none', async () => {
    let output = recorded;
    const calls: ConformanceCall[] = [];
    // The fake stands in for the real CLI run (never a provider call in tests).
    const conformanceRunner: ConformanceRunner = {
      run: (call) => {
        calls.push(call);
        return Promise.resolve({ lines: output, exitCode: 0 });
      },
    };
    const { call, db, dataDir, setLatest } = await setup({ conformanceRunner });
    const drift = () => db.repos.inbox.list({ status: 'open' }).filter((i) => i.title.startsWith('Format drift:'));

    // No node login of codex yet: skipped, no call.
    const first = await call('POST', '/nodes/pi/tools/codex/update', {});
    expect(first.body.conformance).toEqual({ status: 'skipped', reason: 'no codex login on this node' });
    expect(calls).toEqual([]);

    await writeFile(join(await dataDir.providerDir('codex-pi', 'codex'), 'auth.json'), '{}');
    setLatest('0.173.0');
    const ok = await call('POST', '/nodes/pi/tools/codex/update', {});
    expect(ok.body.conformance).toEqual({ status: 'ok', account: 'codex-pi', events: 6 });
    expect(calls).toEqual([{ tool: 'codex', version: '0.173.0', account: 'codex-pi' }]);
    expect(drift()).toEqual([]);

    // A release whose output changed: the scheduled auto update reports drift → one inbox item (not repeated).
    output = drifted;
    setLatest('0.175.0');
    const check = async () => {
      const res = await call('POST', '/nodes/pi/tools/check');
      const id = res.body.job_id as string;
      await until(() => ['succeeded', 'failed'].includes(db.repos.jobs.get(id)!.status));
      return db.repos.jobs.get(id)!.result as { tools: Record<string, { outcome: string; conformance?: string }> };
    };
    expect((await check()).tools.codex).toMatchObject({ outcome: 'updated', conformance: 'drift' });
    expect(await dataDir.currentTool('codex')).toBe('0.175.0');
    expect(drift().map((i) => [i.title, i.type, i.urgency])).toEqual([
      ['Format drift: codex 0.175.0 on pi no longer matches the mock', 'health', 'normal'],
    ]);
    expect(drift()[0]!.context).toContain('missing usage.input_tokens (number) in turn.completed (line 6)');
    await call('POST', '/nodes/pi/tools/codex/rollback', {});
    expect((await call('POST', '/nodes/pi/tools/codex/update', { version: '0.175.0' })).body.conformance).toMatchObject(
      {
        status: 'drift',
      },
    );
    expect(drift()).toHaveLength(1);

    // tools.conformance: off — never a call.
    expect((await call('PATCH', '/config', { tools: { conformance: 'off' } })).status).toBe(200);
    setLatest('0.176.0');
    const off = await call('POST', '/nodes/pi/tools/codex/update', {});
    expect(off.body).toMatchObject({ current: '0.176.0', action: 'installed' });
    expect(off.body).not.toHaveProperty('conformance');
    expect(calls).toHaveLength(3);
  });
});

describe('Nix packages over the node channel (task 297)', () => {
  it('converge bootstraps and installs, list reports the profiles, gc collects; bad input is a 400', async () => {
    const scripts: string[] = [];
    let storeDir = '';
    const runner: NixRunner = {
      async run(script) {
        scripts.push(script);
        if (script.includes('--load-db')) {
          await mkdir(join(storeDir, 'var', 'nix', 'profiles'), { recursive: true });
          await symlink('/nix/store/x-env', join(storeDir, 'var', 'nix', 'profiles', 'default'));
          return 'nix (Nix) 2.31.2';
        }
        if (script.includes('nix profile add')) {
          const hash = 'h'.repeat(32);
          await mkdir(join(storeDir, 'store', `${hash}-profile`), { recursive: true });
          await writeFile(
            join(storeDir, 'store', `${hash}-profile`, 'manifest.json'),
            JSON.stringify({
              version: 3,
              elements: {
                ripgrep: {
                  attrPath: 'legacyPackages.aarch64-linux.ripgrep',
                  originalUrl: `github:NixOS/nixpkgs/${'c'.repeat(40)}`,
                  storePaths: [`/nix/store/${'r'.repeat(32)}-ripgrep-15.1.0`],
                },
              },
            }),
          );
          const profiles = join(storeDir, 'var', 'vibem', 'profiles');
          await mkdir(profiles, { recursive: true });
          await symlink(`/nix/store/${hash}-profile`, join(profiles, 'shared-1-link'));
          await symlink('shared-1-link', join(profiles, 'shared'));
          return 'VIBEM_ADD shared ripgrep';
        }
        return '12 store paths deleted, 3.50 MiB freed';
      },
    };
    const { app, dataDir } = await setup({ nixRunner: runner });
    storeDir = dataDir.path('nix');
    const rev = 'c'.repeat(40);
    expect(await app.nodes!.packages('pi', { type: 'packages.list' })).toEqual({ bootstrapped: false, profiles: [] });
    const res = await app.nodes!.packages('pi', {
      type: 'packages.converge',
      revision: rev,
      profiles: [{ scope: 'shared', attrs: ['ripgrep'] }],
    });
    expect(res).toMatchObject({
      revision: rev,
      profiles: [{ scope: 'shared', installed: ['ripgrep'], packages: [{ attr: 'ripgrep', version: '15.1.0' }] }],
    });
    expect(scripts).toHaveLength(2);
    expect(await app.nodes!.packages('pi', { type: 'packages.list' })).toMatchObject({
      bootstrapped: true,
      profiles: [{ scope: 'shared', packages: [{ attr: 'ripgrep', revision: rev }] }],
    });
    expect(await app.nodes!.packages('pi', { type: 'packages.gc' })).toEqual({ freed_mb: 3.5, deleted_paths: 12 });
    // The schema refuses a bad revision before it reaches the node; a node-side refusal is a 400 too.
    await expect(
      app.nodes!.packages('pi', { type: 'packages.converge', revision: 'main', profiles: [] }),
    ).rejects.toThrow();
    await expect(
      app.nodes!.packages('pi', {
        type: 'packages.converge',
        revision: rev,
        profiles: [{ scope: 'project', attrs: [] }],
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('Nix profiles of one node (VM-1267)', () => {
  it('GET /nodes/:id/packages lists the shared and project profiles with generation, versions, missing and failed packages', async () => {
    let storeDir = '';
    const rev = 'c'.repeat(40);
    /** Writes generation `n` of `profile` holding `pkgs` (attr → version), like `nix profile` does. */
    const profile = async (name: string, n: number, pkgs: Record<string, string>) => {
      const hash = `${name.replace(/[^a-z0-9]/g, '').slice(0, 20)}${n}`.padEnd(32, 'h');
      const dir = join(storeDir, 'store', `${hash}-profile`);
      await mkdir(dir, { recursive: true });
      const elements = Object.fromEntries(
        Object.entries(pkgs).map(([attr, v]) => [
          attr,
          {
            attrPath: `legacyPackages.aarch64-linux.${attr}`,
            originalUrl: `github:NixOS/nixpkgs/${rev}`,
            storePaths: [`/nix/store/${'r'.repeat(32)}-${attr}-${v}`],
          },
        ]),
      );
      await writeFile(join(dir, 'manifest.json'), JSON.stringify({ version: 3, elements }));
      const profiles = join(storeDir, 'var', 'vibem', 'profiles');
      await mkdir(profiles, { recursive: true });
      await symlink(`/nix/store/${hash}-profile`, join(profiles, `${name}-${n}-link`));
      await rm(join(profiles, name), { force: true });
      await symlink(`${name}-${n}-link`, join(profiles, name));
    };
    const runner: NixRunner = {
      async run(script) {
        if (script.includes('--load-db')) {
          await mkdir(join(storeDir, 'var', 'nix', 'profiles'), { recursive: true });
          await symlink('/nix/store/x-env', join(storeDir, 'var', 'nix', 'profiles', 'default'));
          return 'nix (Nix) 2.31.2';
        }
        return '';
      },
    };
    let shop = '';
    let gone = '';
    const { app, call, dataDir, db } = await setup({
      nixRunner: runner,
      before: (mdb) => {
        mdb.repos.config.put({ packages: { nixpkgs: rev, shared: ['ripgrep'] } } as never);
        shop = mdb.repos.projects.create({
          name: 'Shop',
          slug: 'shop',
          config_overrides: { packages: { project: ['gdb', 'protobuf'] } },
        } as never).id;
        gone = mdb.repos.projects.create({ name: 'Old', slug: 'old' } as never).id;
      },
    });
    storeDir = dataDir.path('nix');
    await app.nodes!.packages('pi', { type: 'packages.converge', revision: rev, profiles: [] });
    await profile('shared', 47, { ripgrep: '14.1.1' });
    await profile(`project-${shop}`, 12, { gdb: '16.3' });
    await profile(`project-${gone}`, 3, { crane: '0.20.6' });
    await writeFile(
      join(storeDir, 'var', 'vibem', 'failures.json'),
      JSON.stringify({
        [`project-${shop}`]: [
          { attr: 'protobuf', error: 'error: hash mismatch', log: 'error: hash mismatch\n  got: x', at: 'now' },
        ],
      }),
    );
    const res = await call('GET', '/nodes/pi/packages');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      node_name: 'pi',
      state: 'ok',
      bootstrapped: true,
      nixpkgs: rev,
      error: null,
      profiles: [
        {
          scope: 'shared',
          project_id: null,
          generation: 47,
          state: 'ok',
          wanted: ['ripgrep'],
          installed: [{ attr: 'ripgrep', version: '14.1.1', revision: rev }],
          missing: [],
          failed: [],
        },
        // Wanted by nothing (the project has no list) but still holding a package: the next sync empties it.
        { scope: 'project', project_id: gone, project_name: 'Old', generation: 3, state: 'stale', wanted: [] },
        {
          scope: 'project',
          project_id: shop,
          project_name: 'Shop',
          project_slug: 'shop',
          generation: 12,
          state: 'failed',
          wanted: ['gdb', 'protobuf'],
          installed: [{ attr: 'gdb', version: '16.3' }],
          missing: ['protobuf'],
          failed: [{ attr: 'protobuf', error: 'error: hash mismatch', log: 'error: hash mismatch\n  got: x' }],
        },
      ],
    });
    // The newest package_sync job of the node is named.
    const sync = await call('POST', '/packages/sync', { node: 'pi' });
    expect(sync.status).toBe(202);
    const again = await call('GET', '/nodes/pi/packages');
    expect((again.body.sync as { job_id: string } | null)?.job_id).toBe(
      db.repos.jobs.list({ kind: 'package_sync' })[0]!.id,
    );
    expect((await call('GET', '/nodes/nope/packages')).status).toBe(404);
  });
});
