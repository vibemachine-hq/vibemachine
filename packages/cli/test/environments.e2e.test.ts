// CLI environments and deployments (task 160): env add/ls/show/set/rm, deploy, deployment ls against a test master.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[], project: string | null = 'shop', stdin?: string) {
  const io = fakeIO({
    env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, ...(project ? { VIBEM_PROJECT: project } : {}) },
    ...(stdin !== undefined ? { stdin } : {}),
  });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('vibem env / deploy', () => {
  it('add, ls, show, set, deploy (gated), deployment ls, rm', async () => {
    m.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const add = await vibem([
      'env',
      'add',
      'prod',
      '--command',
      'scripts/deploy.sh',
      '--url',
      'https://shop.example',
      '--gate',
      'approval',
      '--health',
      'https://shop.example/health',
    ]);
    expect(add.code, add.err.join('\n')).toBe(0);
    expect((await vibem(['env', 'add', 'dev'])).code).toBe(2); // --command is required
    expect((await vibem(['env', 'ls'])).out.join('\n')).toMatch(
      /prod\s+gated\s+https:\/\/shop.example\s+scripts\/deploy.sh/,
    );
    const set = await vibem(['env', 'set', 'prod', '--url', '']);
    expect(set.out).toEqual(['prod: version 2']);
    // A rename (task VM-103): the old name still finds it, with a hint on stderr; a taken name is 409.
    expect((await vibem(['env', 'add', 'stage', '--command', 'true'])).code).toBe(0);
    expect((await vibem(['env', 'set', 'prod', '--name', 'stage'])).err.join('\n')).toMatch(/already exists/);
    expect((await vibem(['env', 'rm', 'stage'])).code).toBe(0);
    const renamed = await vibem(['env', 'set', 'prod', '--name', 'live']);
    expect(renamed.out).toEqual(['live: version 3']);
    const old = await vibem(['env', 'show', 'prod']);
    expect(old.out.join('\n')).toMatch(/name:\s+live/);
    expect(old.err).toEqual([
      'note: environment prod was renamed to live; use the new name (the old one may stop working)',
    ]);
    expect((await vibem(['env', 'set', 'live', '--name', 'prod'])).out).toEqual(['prod: version 4']);
    const show = (await vibem(['env', 'show', 'prod'])).out.join('\n');
    expect(show).toMatch(/health:\s+https:\/\/shop.example\/health → 200/);
    const deploy = await vibem(['deploy', 'prod']);
    expect(deploy.code, deploy.err.join('\n')).toBe(0);
    expect(deploy.out[0]).toMatch(/waits for approval/);
    expect((await vibem(['deployment', 'ls'])).out.join('\n')).toMatch(/prod\s+pending_approval/);
    expect((await vibem(['deploy', 'nope'])).code).toBe(2);
    expect((await vibem(['env', 'rm', 'prod'])).out).toEqual(['removed prod']);
  });

  it('deploy --branch/--tag/--commit/--deployment sends the source; the listing shows it (VM-255)', async () => {
    const project = m.db.repos.projects.create({ slug: 'src', name: 'Src' });
    m.db.repos.repos.create({
      provider_access: true,
      project_id: project.id,
      name: 'app',
      role: 'workspace',
      remote: 'http://git/app.git',
    } as never);
    const run = (argv: string[]) => vibem([...argv, '-p', 'src'], null);
    expect((await run(['env', 'add', 'live', '--command', 'x', '--gate', 'approval'])).code).toBe(0);
    const sha = 'b'.repeat(40);
    const deployed = await run(['deploy', 'live', '--commit', sha, '--json']);
    expect(deployed.code, deployed.err.join('\n')).toBe(0);
    const d = JSON.parse(deployed.out.join('\n')) as { id: string; source: unknown };
    expect(d.source).toEqual({ commit: { app: sha } });
    expect((await run(['deployment', 'ls'])).out.join('\n')).toMatch(/live\s+pending_approval\s+.*\scommit/);
    expect((await run(['env', 'show', 'live'])).out.join('\n')).toMatch(
      /last deployment:\s+pending_approval .*\(commit\)/,
    );
    // One kind at a time; malformed commits and unknown repos are refused.
    expect((await run(['deploy', 'live', '--tag', 'v1', '--branch', 'main'])).code).toBe(2);
    expect((await run(['deploy', 'live', '--commit', 'nothex'])).code).toBe(2);
    const unknown = await run(['deploy', 'live', '--commit', `lib=${sha}`]);
    expect(unknown.err.join('\n')).toMatch(/the project has no repo lib \(repos: app\)/);
    // The previous deployment never checked out (still pending): nothing to re-deploy.
    expect((await run(['deploy', 'live', '--deployment', d.id])).err.join('\n')).toMatch(/recorded no commits/);
  });

  it('rollback restores an earlier succeeded deployment; nothing earlier is a clear error (VM-256)', async () => {
    m.db.repos.projects.create({ slug: 'rb', name: 'Rb' });
    const run = (argv: string[]) => vibem([...argv, '-p', 'rb'], null);
    expect((await run(['env', 'add', 'dev', '--command', 'x', '--gate', 'approval'])).code).toBe(0);
    const env = m.db.repos.environments.list(m.db.repos.projects.resolve('rb')!.id)[0]!;
    const none = await run(['rollback', 'dev']);
    expect(none.code).not.toBe(0);
    expect(none.err.join('\n')).toMatch(/dev has no earlier succeeded deployment to roll back to \(none\)/);
    // Two succeeded deployments (as the job would leave them).
    const done = [1, 2].map((i) => {
      const d = m.db.repos.environments.createDeployment({
        project_id: env.project_id,
        environment_id: env.id,
        environment: 'dev',
        status: 'queued',
        triggered_by: 'owner',
      });
      return m.db.repos.environments.updateDeployment(d.id, {
        status: 'succeeded',
        commits: { app: String(i).repeat(40) },
        environment_version: 1,
      })!;
    });
    const back = await run(['rollback', 'dev']);
    expect(back.code, back.err.join('\n')).toBe(0);
    expect(back.out[0]).toMatch(new RegExp(`rollback \\S+ to ${done[0]!.id} waits for approval`));
    expect((await run(['deployment', 'ls'])).out.join('\n')).toMatch(new RegExp(`rollback:${done[0]!.id}`));
    // Its versions by name.
    expect((await run(['env', 'set', 'dev', '--url', 'http://dev.example'])).code).toBe(0);
    const hist = await run(['history', 'environment', 'dev']);
    expect(hist.code, hist.err.join('\n')).toBe(0);
    expect(hist.out.join('\n')).toMatch(/2\s+update[\s\S]*1\s+create/);
  });

  it('--check-http/--check-command set node health checks; set keeps them unless replaced (VM-258)', async () => {
    m.db.repos.projects.create({ slug: 'hc', name: 'Hc' });
    const run = (argv: string[]) => vibem([...argv, '-p', 'hc'], null);
    const add = await run([
      'env',
      'add',
      'dev',
      '--command',
      'x',
      '--check-http',
      'http://127.0.0.1:3100/api/v1/health',
      '--check-command',
      'docker compose ps',
    ]);
    expect(add.code, add.err.join('\n')).toBe(0);
    let show = (await run(['env', 'show', 'dev'])).out.join('\n');
    expect(show).toMatch(
      /health:\s+on the node: GET http:\/\/127.0.0.1:3100\/api\/v1\/health, on the node: `docker compose ps`/,
    );
    expect((await run(['env', 'set', 'dev', '--health', 'http://dev.lan/h'])).code).toBe(0);
    show = (await run(['env', 'show', 'dev'])).out.join('\n');
    expect(show).toMatch(/health:\s+http:\/\/dev.lan\/h → 200, on the node: GET/);
    expect((await run(['env', 'set', 'dev', '--no-checks'])).code).toBe(0);
    show = (await run(['env', 'show', 'dev'])).out.join('\n');
    expect(show).toMatch(/health:\s+http:\/\/dev.lan\/h → 200$/m);
  });

  it('--var/--unset-var and environment-scoped secrets by name (VM-259)', async () => {
    m.db.repos.projects.create({ slug: 'vars', name: 'Vars' });
    const run = (argv: string[], stdin?: string) => vibem([...argv, '-p', 'vars'], null, stdin);
    expect(
      (await run(['env', 'add', 'prod', '--command', 'x', '--var', 'APP_MODE=prod', '--var', 'REGION=eu'])).code,
    ).toBe(0);
    expect((await run(['env', 'set', 'prod', '--var', 'REGION=us', '--unset-var', 'APP_MODE'])).code).toBe(0);
    expect((await run(['env', 'add', 'bad', '--command', 'x', '--var', 'DOCKER_HOST=x'])).code).not.toBe(0);
    const secret = await run(['secret', 'set', 'PROD_DB', '--env', 'prod'], 'prod-db-value\n');
    expect(secret.code, secret.err.join('\n')).toBe(0);
    const show = (await run(['env', 'show', 'prod'])).out.join('\n');
    expect(show).toMatch(/vars:\s+REGION=us$/m);
    expect(show).toMatch(/secrets:\s+PROD_DB$/m);
    expect(show).not.toContain('prod-db-value');
    expect((await run(['secret', 'set', 'X', '--env', 'nope'], 'v\n')).err.join('\n')).toMatch(/no environment nope/);
  });

  it('deployment record stores an external deployment; listed as external (VM-261)', async () => {
    const project = m.db.repos.projects.create({ slug: 'ext', name: 'Ext' });
    m.db.repos.repos.create({
      provider_access: true,
      project_id: project.id,
      name: 'app',
      role: 'workspace',
      remote: 'http://git/app.git',
    } as never);
    const run = (argv: string[]) => vibem([...argv, '-p', 'ext'], null);
    expect((await run(['env', 'add', 'prod', '--command', 'exit 1', '--gate', 'approval'])).code).toBe(0);
    const sha = 'f'.repeat(40);
    const rec = await run(['deployment', 'record', 'prod', '--commit', sha, '--artifact', 'vibemachine:prod-ffff']);
    expect(rec.code, rec.err.join('\n')).toBe(0);
    expect(rec.out[0]).toMatch(/^recorded \S+ \(prod, succeeded\)$/);
    expect((await run(['deployment', 'ls'])).out.join('\n')).toMatch(
      /prod\s+succeeded.*external:vibemachine:prod-ffff/,
    );
    expect((await run(['deployment', 'record', 'prod'])).code).toBe(2);
    expect((await run(['deployment', 'record', 'prod', '--commit', sha, '--status', 'odd'])).code).toBe(2);
  });

  it('--target names a node deploy target; set changes or clears it and keeps the rest (VM-231)', async () => {
    m.db.repos.projects.create({ slug: 'deck', name: 'Deck' });
    const run = (argv: string[]) => vibem([...argv, '-p', 'deck'], null);
    const add = await run([
      'env',
      'add',
      'dev',
      '--command',
      'docker compose up -d',
      '--target',
      'dev',
      '--timeout',
      '20',
    ]);
    expect(add.code, add.err.join('\n')).toBe(0);
    expect((await run(['env', 'ls'])).out.join('\n')).toMatch(/dev\s+target dev\s+docker compose up -d/);
    expect((await run(['env', 'show', 'dev'])).out.join('\n')).toMatch(/target:\s+dev/);
    expect((await run(['env', 'set', 'dev', '--target', 'staging'])).code).toBe(0);
    const env = m.db.repos.environments.getByName(m.db.repos.projects.resolve('deck')!.id, 'dev')!;
    expect(env.deploy).toEqual({
      kind: 'script',
      command: 'docker compose up -d',
      timeout_minutes: 20,
      target: 'staging',
    });
    expect((await run(['env', 'set', 'dev', '--target', ''])).code).toBe(0);
    expect(m.db.repos.environments.get(env.id)!.deploy).toEqual({
      kind: 'script',
      command: 'docker compose up -d',
      timeout_minutes: 20,
    });
    expect((await run(['env', 'show', 'dev'])).out.join('\n')).toMatch(/target:\s+— \(any node, no Docker\)/);
    // An invalid name is the API's 400.
    expect((await run(['env', 'set', 'dev', '--target', 'Dev Box'])).code).not.toBe(0);
    expect((await run(['env', 'rm', 'dev'])).code).toBe(0);
  });

  it('a run deploys with --wait: progress on stderr, result with URL and health; refused where runs may not (VM-260)', async () => {
    const project = m.db.repos.projects.create({ slug: 'runs', name: 'Runs' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const owner = (argv: string[]) => vibem([...argv, '-p', 'runs'], null);
    expect(
      (await owner(['env', 'add', 'dev', '--command', 'x', '--url', 'http://dev.example', '--gate', 'approval'])).code,
    ).toBe(0);
    expect((await owner(['env', 'show', 'dev'])).out.join('\n')).toMatch(
      /runs may deploy:\s+no \(default of the gate\)/,
    );
    const io = fakeIO({
      env: { VIBEM_API: m.url, VIBEM_TOKEN: m.tokens.create({ scope: `run:${run.id}` }).secret, VIBEM_RUN_ID: run.id },
    });
    // Gated, default off: refused with the reason.
    expect(await main(['deploy', 'dev', '--wait', '-p', 'runs'], io)).not.toBe(0);
    expect(io.stderr.join('\n')).toMatch(/runs may not deploy dev \(gate approval/);
    expect((await owner(['env', 'set', 'dev', '--runs-may-deploy', 'on'])).code).toBe(0);
    expect((await owner(['env', 'show', 'dev'])).out.join('\n')).toMatch(/runs may deploy:\s+yes$/m);
    expect((await owner(['env', 'set', 'dev', '--runs-may-deploy', 'maybe'])).code).toBe(2);
    // Allowed: it waits for the approval; the owner side finishes the deployment meanwhile.
    io.stderr.length = 0;
    const waiting = main(['deploy', 'dev', '--wait', '-p', 'runs'], io);
    const env = m.db.repos.environments.getByName(project.id, 'dev')!;
    let pending: ReturnType<typeof m.db.repos.environments.deployments>[number] | undefined;
    for (let i = 0; i < 500 && !pending; i++) {
      await new Promise((r) => setTimeout(r, 10));
      pending = m.db.repos.environments.deployments({ environment_id: env.id, status: ['pending_approval'] })[0];
    }
    expect(pending?.triggered_by).toBe(`run:${run.id}`);
    m.db.repos.environments.updateDeployment(pending!.id, {
      status: 'succeeded',
      commits: { app: 'c'.repeat(40) },
      health: [
        {
          by: 'node',
          kind: 'http',
          target: 'http://127.0.0.1:8080/health',
          ok: true,
          detail: 'HTTP 200',
          duration_ms: 12,
        },
        {
          by: 'master',
          kind: 'http',
          target: 'http://dev.example/health',
          ok: true,
          detail: 'HTTP 200',
          duration_ms: 30,
        },
      ],
      ended_at: new Date().toISOString(),
    });
    expect(await waiting, io.stderr.join('\n')).toBe(0);
    expect(io.stderr[0]).toMatch(/^waiting for the owner to approve deployment \S+ \(inbox item \S+\)…$/);
    expect(io.stdout).toEqual([
      `deployment ${pending!.id} succeeded (dev, heads)`,
      'url: http://dev.example',
      `commits: app@${'c'.repeat(12)}`,
      'health 2/2:',
      '  ✓ node http http://127.0.0.1:8080/health — HTTP 200 (12 ms)',
      '  ✓ master http http://dev.example/health — HTTP 200 (30 ms)',
    ]);
    // Still pending at --wait-timeout: exit 1, the deployment stays.
    io.stdout.length = 0;
    io.stderr.length = 0;
    expect(await main(['deploy', 'dev', '--wait', '--wait-timeout', '10', '-p', 'runs'], io)).toBe(1);
    expect(io.stderr.at(-1)).toMatch(/is still pending approval after the wait; check back later/);
    expect(io.stdout[0]).toMatch(/^deployment \S+ pending_approval \(dev, heads\)$/);
  });

  it('every env/deploy/controller command takes -p/--project without $VIBEM_PROJECT (task 408)', async () => {
    m.db.repos.projects.create({ slug: 'cafe', name: 'Cafe' });
    const run = (argv: string[]) => vibem(argv, null);
    expect((await run(['env', 'ls'])).err.join('\n')).toMatch(/no project: pass --project/);
    const add = await run(['env', 'add', 'dev', '--command', 'true', '--project', 'cafe']);
    expect(add.code, add.err.join('\n')).toBe(0);
    expect((await run(['env', 'ls', '-p', 'cafe'])).out.join('\n')).toMatch(/dev\s/);
    expect((await run(['env', 'show', 'dev', '-p', 'cafe'])).out.join('\n')).toMatch(/name:\s+dev/);
    expect((await run(['env', 'set', 'dev', '--url', 'http://cafe.test', '-p', 'cafe'])).code).toBe(0);
    const deploy = await run(['deploy', 'dev', '--project', 'cafe']);
    expect(deploy.code, deploy.err.join('\n')).toBe(0);
    expect((await run(['deployment', 'ls', '-p', 'cafe'])).out.join('\n')).toMatch(/dev\s/);
    expect((await run(['env', 'rm', 'dev', '-p', 'cafe'])).out).toEqual(['removed dev']);
    // controller show: the option parses (no controller yet → API error, not a usage error).
    const show = await run(['controller', 'show', '-p', 'cafe']);
    expect(show.err.join('\n')).not.toMatch(/Unknown option|no project/);
    // --global needs no project (task 77): the master answers that there is no session yet.
    const global = await run(['controller', 'show', '--global']);
    expect(global.code).not.toBe(0);
    expect(global.err.join('\n')).toMatch(/global controller has no session/);
    // controller refresh (task 78) and chat new (task 80) reach the master (no session / no node → API errors).
    expect((await run(['controller', 'refresh', '-p', 'cafe'])).err.join('\n')).toMatch(/no session to refresh/);
    expect((await run(['controller', 'refresh', '--global'])).err.join('\n')).toMatch(/no session to refresh/);
    const chat = await run(['chat', 'new', 'hello', '-p', 'cafe', '--provider', 'codex', '--effort', 'low']);
    expect(chat.code).not.toBe(0);
    expect(chat.err.join('\n')).not.toMatch(/Unknown option|no project|usage/i);
    expect((await run(['chat', 'new', 'hi', '-p', 'cafe', '--effort', 'loud'])).err.join('\n')).toMatch(/effort/);
    // run takeover|release (task 81) reach the master: an unknown run is a 404, not a usage error.
    expect((await run(['run', 'takeover', '01M8A0000000000000000000XX'])).err.join('\n')).toMatch(/not found/);
    expect((await run(['run', 'release', '01M8A0000000000000000000XX'])).err.join('\n')).toMatch(/not found/);
    const help = await run(['env', 'ls', '--help']);
    expect([...help.out, ...help.err].join('\n')).toMatch(/-p, --project <slug>/);
  });
});
