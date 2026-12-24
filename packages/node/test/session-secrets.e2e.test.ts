// Session secrets over the node channel (task 214, SPEC §17.30.1): a real master and node agent. The node fetches a
// run's env, the values never reach the node's disk (spool, data dir) and are redacted from the transcript; ended
// runs, other nodes, insecure channels and re-joined (revoked) nodes get nothing; wipe-accounts removes logins.
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../master/src/app.js';
import { TokenService } from '../../master/src/auth/tokens.js';
import { loadEnv } from '../../master/src/env.js';
import { FakeGitProvider } from '../../master/src/git/index.js';
import { createLogger } from '../../master/src/logger.js';
import { Redactor } from '../../master/src/redact.js';
import { SecretVault } from '../../master/src/secrets/index.js';
import { memoryDb } from '../../master/test/db.js';
import { listenOnTestPort } from '../../master/test/ports.js';
import { AccountLocks, NodeDataDir } from '../src/data-dir.js';
import { NodeAgent, SecretsError, TranscriptSpool, joinMaster, nodeHello } from '../src/index.js';

const SECRET = 'demo-api-key-0123456789';
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(cond: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Every file below `dir` (recursively) as text. */
async function allText(dir: string): Promise<string> {
  let out = '';
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) out += await readFile(join(e.parentPath, e.name), 'utf8');
  }
  return out;
}

const lanIp = () =>
  Object.values(networkInterfaces())
    .flat()
    .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;

async function setup(opts: { host?: string } = {}) {
  const tmp = await mkdtemp(join(tmpdir(), 'vibem-secrets-'));
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const redactor = new Redactor();
  const vault = new SecretVault({ repos: db.repos, key: randomBytes(32), redactor });
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor }),
    db,
    tokens,
    vault,
    git: new FakeGitProvider(),
  });
  // Bound with a retry: another vitest worker may take a probed port before the bind (EADDRINUSE, task VM-713).
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: opts.host ?? '127.0.0.1' }));
  cleanups.push(async () => {
    await app.close();
    db.close();
    await rm(tmp, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${port}`;
  const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
  vault.put({ name: 'API_KEY', value: SECRET, project_ids: [project.id] });
  const jt = app.nodes!.createJoinToken({ name: 'pi' });
  const joined = await joinMaster({ master: url, joinToken: jt.secret, name: 'pi', hello: nodeHello() });
  const dataDir = new NodeDataDir(join(tmp, 'data'), { homes: [] });
  await dataDir.init();
  const spoolDir = join(tmp, 'spool');
  const agent = (master: string, extra: Partial<ConstructorParameters<typeof NodeAgent>[0]> = {}) => {
    const a = new NodeAgent({
      master,
      token: joined.token,
      hello: () => nodeHello(),
      heartbeat: () => ({}),
      spool: new TranscriptSpool(spoolDir),
      wipeAccounts: () => dataDir.wipeAccounts(new AccountLocks(dataDir.path('locks'))),
      initialBackoffMs: 20,
      ...extra,
    });
    cleanups.push(() => a.stop());
    return a;
  };
  const run = (status: 'running' | 'succeeded' = 'running') =>
    db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      node_id: joined.node.id,
      provider: 'claude',
      model: 'haiku',
      effort: 'low',
      status,
    });
  return { app, db, url, port, joined, tmp, dataDir, spoolDir, agent, run, project, vault };
}

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (err: unknown) => (err instanceof SecretsError ? err.code : String(err)),
  );

describe('session secrets over the node channel (task 214)', () => {
  it('delivers the env of an active run; values stay off the node disk and out of the transcript', async () => {
    const t = await setup();
    const a = t.agent(t.url);
    a.start();
    await until(() => a.state === 'connected');
    const run = t.run();
    const env = await a.requestSecrets(run.id);
    // Vault secrets plus the run's identity and a fresh run token (task 268).
    expect(env).toEqual({
      API_KEY: SECRET,
      VIBEM_TOKEN: expect.stringMatching(/^vbm_/),
      VIBEM_RUN_ID: run.id,
      VIBEM_NODE: run.node_id,
      VIBEM_PROJECT: t.project.slug,
      // A dev run preloads the e2e guard (task VM-1031).
      VIBEM_E2E_GUARD: '1',
      // First secrets request without in-memory dispatch state (VM-2013). Both proxy aliases use one grant.
      VIBEM_GIT_PROXY: '/git-proxy',
      VIBEM_GIT_USER: 'vibem-run',
      VIBEM_GIT_TOKEN: expect.stringMatching(/^vgr_/),
      VIBEM_GIT_READ_PROXY: '/git-proxy',
      VIBEM_GIT_READ_PROXY_SSH: '1',
      VIBEM_GIT_READ_TOKEN: env.VIBEM_GIT_TOKEN,
      VIBEM_GIT_PUSH_BRANCH: `vibem/run-${run.id}`,
    });
    // Asking again replaces the run token (no pile-up of live tokens).
    const live = t.db.repos.apiTokens.list({ scope: `run:${run.id}` }).length;
    const again = await a.requestSecrets(run.id);
    const grant = env.VIBEM_GIT_READ_TOKEN!;
    expect(again.VIBEM_GIT_READ_TOKEN).toBe(grant);
    expect(again.VIBEM_TOKEN).not.toBe(env.VIBEM_TOKEN);
    expect(t.db.repos.apiTokens.list({ scope: `run:${run.id}` })).toHaveLength(live);

    // The agent prints the secret: the spool and the master's transcript get [REDACTED].
    await a.runEvent(run.id, `export API_KEY=${SECRET}; echo ${SECRET} git=${grant}`, [
      { kind: 'text', text: `key ${SECRET} git=${grant}` },
    ]);
    const spooled = await allText(t.spoolDir);
    expect(spooled).toContain('[REDACTED]');
    expect(spooled).not.toContain(SECRET);
    expect(spooled).toContain('git=[REDACTED]');
    expect(spooled).not.toContain(grant);
    await until(() => t.app.transcripts!.read(run.id, { format: 'raw' }).items.length === 1);
    const transcript = JSON.stringify(t.app.transcripts!.read(run.id, { format: 'raw' }));
    expect(transcript).not.toContain(SECRET);
    expect(transcript).toContain('git=[REDACTED]');
    expect(transcript).not.toContain(grant);
    // Identity values stay readable (task 273); the run token is still redacted.
    await a.runEvent(run.id, `RUN=${run.id} NODE=${run.node_id} P=${t.project.slug} T=${again.VIBEM_TOKEN}`, []);
    const spooled2 = await allText(t.spoolDir);
    expect(spooled2).toContain(`RUN=${run.id} NODE=${run.node_id} P=${t.project.slug} T=[REDACTED]`);
    expect(spooled2).not.toContain(again.VIBEM_TOKEN);
    await a.closeRun(run.id);
    const disk = await allText(t.dataDir.root);
    expect(disk).not.toContain(SECRET);
    expect(disk).not.toContain(grant);

    // The delivery is audited by name.
    const audit = t.db.repos.events.list({ limit: 50 }).filter((e) => JSON.stringify(e).includes('secrets.delivered'));
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit[0])).toContain('API_KEY');
    expect(JSON.stringify(audit[0])).toContain('VIBEM_TOKEN');
    expect(JSON.stringify(audit[0])).toContain('VIBEM_GIT_READ_TOKEN');
    expect(JSON.stringify(audit)).not.toContain(grant);
    expect(JSON.stringify(audit)).not.toContain(SECRET);
    expect(JSON.stringify(audit)).not.toContain(again.VIBEM_TOKEN);

    // Ended runs and runs of another node get nothing.
    expect(await refusal(a.requestSecrets(t.run('succeeded').id))).toBe('forbidden');
    const foreign = t.db.repos.runs.create({
      project_id: t.project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'haiku',
      effort: 'low',
      status: 'running',
    });
    expect(await refusal(a.requestSecrets(foreign.id))).toBe('not_found');
  });

  it("adds the vault secrets the run's MCP servers reference (task 136), not other global ones", async () => {
    const t = await setup();
    t.vault.put({ name: 'SENTRY_TOKEN', value: 'sntrys-value-0123456', project_ids: [] });
    t.vault.put({ name: 'GITEA_ADMIN_TOKEN', value: 'admin-token-0123456', project_ids: [] });
    t.db.repos.mcpCatalog.upsert({
      name: 'sentry',
      transport: 'stdio',
      command: 'sentry-mcp',
      env: { SENTRY_ACCESS_TOKEN: '{{secret:SENTRY_TOKEN}}' },
    });
    t.db.repos.projects.update(t.project.id, { config_overrides: { mcp: { dev: ['sentry'] } } });
    const a = t.agent(t.url);
    a.start();
    await until(() => a.state === 'connected');
    expect(await a.requestSecrets(t.run().id)).toMatchObject({ API_KEY: SECRET, SENTRY_TOKEN: 'sntrys-value-0123456' });
  });

  it('a re-joined (revoked) node token loses the channel and gets no secrets', async () => {
    const t = await setup();
    const a = t.agent(t.url);
    a.start();
    await until(() => a.state === 'connected');
    const jt = t.app.nodes!.createJoinToken({ name: 'pi' });
    await joinMaster({ master: t.url, joinToken: jt.secret, name: 'pi', hello: nodeHello() });
    await until(() => a.state !== 'connected');
    expect(await refusal(a.requestSecrets(t.run().id))).toBe('disconnected');
  });

  it('plain ws:// to a LAN address: the node refuses without the opt-in, the master refuses the channel', async (ctx) => {
    const ip = lanIp();
    if (!ip) ctx.skip();
    const t = await setup({ host: '0.0.0.0' });
    const lan = `http://${ip}:${t.port}`;
    expect(await refusal(t.agent(lan).requestSecrets(t.run().id))).toBe('insecure');
    const opted = t.agent(lan, { allowInsecureSecrets: true });
    opted.start();
    await until(() => opted.state === 'connected');
    expect(await refusal(opted.requestSecrets(t.run().id))).toBe('forbidden');
  });

  it('wipe-accounts removes node-local logins except those a session holds', async () => {
    const t = await setup();
    const a = t.agent(t.url);
    a.start();
    await until(() => a.state === 'connected');
    for (const id of ['codex-pi', 'claude-max']) {
      await mkdir(join(t.dataDir.root, 'accounts', id, 'codex'), { recursive: true });
      await writeFile(join(t.dataDir.root, 'accounts', id, 'codex', 'auth.json'), '{"refresh_token":"x"}');
    }
    const locks = new AccountLocks(t.dataDir.path('locks'));
    expect(await locks.tryAcquire('claude-max', 'session-1')).toBe(true);
    const nodeId = t.db.repos.nodes.getByName('pi')!.id;
    const account = (name: string) =>
      t.db.repos.accounts.create({ provider: 'codex', name, kind: 'subscription', nodes: [nodeId] } as never).id;
    const [gone, held] = [account('codex-pi'), account('claude-max')];
    const owner = new TokenService({ repos: t.db.repos }).create({ scope: 'owner' }).secret;
    const res = await fetch(`${t.url}/api/v1/nodes/pi/wipe-accounts`, {
      method: 'POST',
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ node_name: 'pi', removed: ['codex-pi'], busy: ['claude-max'] });
    // The Accounts page shows the deleted login as missing at once (VM-2830).
    expect(t.db.repos.accounts.get(gone)!.nodes).toEqual([]);
    expect(t.db.repos.accounts.get(held)!.nodes).toEqual([nodeId]);
    await expect(stat(join(t.dataDir.root, 'accounts', 'codex-pi'))).rejects.toThrow();
    expect((await stat(join(t.dataDir.root, 'accounts', 'claude-max'))).isDirectory()).toBe(true);
    // Controllers may not wipe.
    const ctl = new TokenService({ repos: t.db.repos }).create({ scope: 'controller:global' }).secret;
    const denied = await fetch(`${t.url}/api/v1/nodes/pi/wipe-accounts`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctl}` },
    });
    expect(denied.status).toBe(403);
  });
});
