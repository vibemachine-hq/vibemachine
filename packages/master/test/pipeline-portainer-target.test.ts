/**
 * The portainer pipeline target (task VM-850): its real script (sh, curl, jq) run here by a fake node against a fake
 * Portainer API (stacks in memory). Covers create, update with the previous file recorded, rollback to it, rollback of
 * a created stack (removed), an environment by name, the token only in the header, API errors and save-time checks.
 * The real Portainer CE: test/pipeline-portainer.it.test.ts.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PipelineStep } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PipelineStepContext, PipelineStepResult } from '../src/pipelines/targets.js';
import { PortainerTarget, type PortainerIntegration } from '../src/pipelines/targets/portainer.js';
import { MarkerSplitter, outputMarker, wrapCommand } from '../src/pipelines/targets/shell.js';
import { listenServerOnTestPort } from './ports.js';
import { stepContext } from './pipeline-step-context.js';

const TOKEN = 'ptr_fake_token_value_123';

interface Stack {
  Id: number;
  Name: string;
  EndpointId: number;
  Env: { name: string; value: string }[];
  file: string;
}

let dir: string;
let server: Server;
let url: string;
let stacks: Stack[];
let requests: { method: string; path: string; key: string | undefined }[];
let failNext: number | null;
/** Milliseconds a PUT waits before it answers (a hanging Portainer). */
let putDelay: number;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-portainer-target-'));
  stacks = [];
  requests = [];
  failNext = null;
  putDelay = 0;
  let nextId = 7;
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const u = new URL(req.url ?? '/', 'http://x');
      requests.push({ method: req.method ?? '', path: u.pathname + u.search, key: req.headers['x-api-key'] as string });
      const send = (code: number, v: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(v));
      };
      if (req.headers['x-api-key'] !== TOKEN) return send(401, { message: 'Unauthorized' });
      if (failNext !== null) {
        const code = failNext;
        failNext = null;
        return send(code, { message: 'boom' });
      }
      const m = u.pathname.match(/^\/api\/stacks\/(\d+)(\/file)?$/);
      const stack = m ? stacks.find((s) => s.Id === Number(m[1])) : undefined;
      if (req.method === 'GET' && u.pathname === '/api/endpoints') return send(200, [{ Id: 1, Name: 'local' }]);
      if (req.method === 'GET' && u.pathname === '/api/stacks') return send(200, stacks);
      if (req.method === 'POST' && u.pathname === '/api/stacks/create/standalone/string') {
        const b = JSON.parse(body) as { name: string; stackFileContent: string; env: Stack['Env'] };
        const s = {
          Id: nextId++,
          Name: b.name,
          EndpointId: Number(u.searchParams.get('endpointId')),
          Env: b.env,
          file: b.stackFileContent,
        };
        stacks.push(s);
        return send(200, s);
      }
      if (!stack) return send(404, { message: 'not found' });
      if (req.method === 'GET' && m?.[2]) return send(200, { StackFileContent: stack.file });
      if (req.method === 'PUT') {
        const b = JSON.parse(body) as { stackFileContent: string; env: Stack['Env']; prune: boolean };
        expect(b.prune).toBe(true);
        stack.file = b.stackFileContent;
        stack.Env = b.env;
        if (putDelay) return void setTimeout(() => send(200, stack), putDelay);
        return send(200, stack);
      }
      if (req.method === 'DELETE') {
        stacks = stacks.filter((s) => s !== stack);
        return send(204, null);
      }
      send(405, {});
    });
  });
  url = `http://127.0.0.1:${await listenServerOnTestPort(server)}`;
});
afterEach(async () => {
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true });
});

/**
 * A node that runs the command here, in `dir` (the "checkout"), with the session env, like script.run does; with
 * `killAfterMs` it kills the step then and throws like NodeTarget on a timed-out step.
 */
function fakeNode(seen: { env: Record<string, string>; display: string }[] = [], killAfterMs?: number) {
  return {
    async runOnNode(
      ctx: PipelineStepContext,
      _t: object,
      extra: { env?: Record<string, string>; command?: { script: string; display: string } } = {},
    ): Promise<PipelineStepResult> {
      const env = { ...ctx.env, ...extra.env };
      seen.push({ env, display: extra.command?.display ?? '' });
      const marker = outputMarker();
      const split = new MarkerSplitter(marker, (text) => ctx.log(text));
      const child = spawn('sh', ['-c', wrapCommand('eval "$VIBEM_STEP_COMMAND"', marker)], {
        cwd: dir,
        env: { PATH: process.env.PATH ?? '', HOME: dir, ...env, VIBEM_STEP_COMMAND: extra.command?.script ?? 'true' },
      });
      child.stdout.on('data', (c: Buffer) => split.write(c.toString()));
      child.stderr.on('data', (c: Buffer) => ctx.log(c.toString()));
      let killed = false;
      const timer = killAfterMs
        ? setTimeout(() => {
            killed = true;
            child.kill('SIGKILL');
          }, killAfterMs)
        : undefined;
      const code = await new Promise<number>((r) => child.on('close', (c) => r(c ?? 1)));
      clearTimeout(timer);
      const output = split.end();
      if (killed) throw new Error('timed out on node test after 60 s');
      return { exit_code: code, ...(output ? { output } : {}) };
    },
  };
}

const integration = (over: Partial<PortainerIntegration> = {}): PortainerIntegration => ({
  provider: 'portainer',
  url,
  secret: 'PORTAINER_TOKEN',
  enabled: true,
  ...over,
});

function step(t: Partial<NonNullable<PipelineStep['target']['portainer']>> = {}): PipelineStep {
  return {
    name: 'deploy',
    target: { portainer: { integration: 'portainer', endpoint: 1, stack: 'shop', ...t } },
  } as PipelineStep;
}

function target(
  row: PortainerIntegration | null = integration(),
  seen?: { env: Record<string, string>; display: string }[],
) {
  return new PortainerTarget({ node: fakeNode(seen), integration: () => row ?? undefined });
}

const ctxFor = (s: PipelineStep, phase: 'main' | 'rollback' = 'main', runId = '01JRUN00000000000000000000') => ({
  ...stepContext(s, { secrets: { PORTAINER_TOKEN: TOKEN }, run: { id: runId } }),
  phase,
});

describe('portainer target (VM-850)', () => {
  it('creates a missing stack, and a rollback of the run removes it', async () => {
    writeFileSync(join(dir, 'docker-compose.yml'), 'services:\n  web:\n    image: app:v1\n');
    const seen: { env: Record<string, string>; display: string }[] = [];
    const t = target(integration(), seen);
    const ctx = ctxFor(step());
    const res = await t.run(ctx);
    expect(res.exit_code, ctx.logged()).toBe(0);
    expect(stacks).toMatchObject([{ Name: 'shop', EndpointId: 1, file: 'services:\n  web:\n    image: app:v1\n' }]);
    expect(res.output).toContain('stack_id=7');
    expect(res.output).toContain('endpoint_id=1');
    expect(res.output).not.toContain('previous_stack_b64');
    expect(ctx.logged()).toContain('created stack shop (id 7)');
    expect(ctx.logged()).not.toContain(TOKEN);
    expect(seen[0]!.display).toBe('portainer: deploy stack shop from docker-compose.yml');
    // The token reaches curl in a header file only; every request carried it.
    expect(requests.every((r) => r.key === TOKEN)).toBe(true);

    const rb = ctxFor(step(), 'rollback');
    expect((await t.run(rb)).exit_code, rb.logged()).toBe(0);
    expect(rb.logged()).toContain('removed stack shop (id 7), which this run created');
    expect(stacks).toEqual([]);
  });

  it('updates an existing stack keeping its env, and the rollback restores the file it replaced', async () => {
    stacks.push({ Id: 3, Name: 'shop', EndpointId: 1, Env: [{ name: 'A', value: '1' }], file: 'v1 file\n' });
    stacks.push({ Id: 4, Name: 'shop', EndpointId: 2, Env: [], file: 'other env\n' });
    writeFileSync(join(dir, 'stack.yml'), 'v2 file\n');
    const t = target();
    const ctx = ctxFor(step({ file: 'stack.yml', endpoint: 'local' }));
    const res = await t.run(ctx);
    expect(res.exit_code, ctx.logged()).toBe(0);
    expect(stacks[0]).toMatchObject({ file: 'v2 file\n', Env: [{ name: 'A', value: '1' }] });
    expect(stacks[1]!.file).toBe('other env\n');
    expect(res.output).toContain('stack_id=3');
    expect(ctx.logged()).toContain('updated stack shop (id 3) on environment 1');

    // A second deploy in the same run keeps the first recorded version.
    writeFileSync(join(dir, 'stack.yml'), 'v3 file\n');
    expect((await t.run(ctxFor(step({ file: 'stack.yml', endpoint: 'local' })))).exit_code).toBe(0);
    expect(stacks[0]!.file).toBe('v3 file\n');

    const rb = ctxFor(step({ file: 'stack.yml', endpoint: 'local' }), 'rollback');
    expect((await t.run(rb)).exit_code, rb.logged()).toBe(0);
    expect(rb.logged()).toContain('rolling back stack shop to the version before this run');
    expect(stacks[0]).toMatchObject({ file: 'v1 file\n', Env: [{ name: 'A', value: '1' }] });

    // Another run has nothing recorded: its rollback step deploys its file; cleanup forgets the run.
    await t.cleanup('01JRUN00000000000000000000');
    const other = ctxFor(step({ file: 'stack.yml', endpoint: 'local' }), 'rollback');
    expect((await t.run(other)).exit_code).toBe(0);
    expect(stacks[0]!.file).toBe('v3 file\n');
  });

  it('a step killed at its timeout while Portainer hangs still records the version for the rollback (VM-1286)', async () => {
    stacks.push({ Id: 3, Name: 'shop', EndpointId: 1, Env: [], file: 'v1 file\n' });
    writeFileSync(join(dir, 'stack.yml'), 'v2 file\n');
    const seen: { env: Record<string, string>; display: string }[] = [];
    const t = new PortainerTarget({ node: fakeNode(seen, 1000), integration: () => integration() });
    putDelay = 2500;
    const ctx = ctxFor(step({ file: 'stack.yml' }));
    await expect(t.run(ctx)).rejects.toThrow(/timed out/);
    expect(ctx.logged()).not.toContain('previous_stack_b64'); // the record line stays out of the log
    // Every API call ends within the step (curl --max-time: the step's timeout less 20 s).
    expect(seen[0]!.env.VIBEM_PORTAINER_MAX_TIME).toBe(String(15 * 60 - 20));
    putDelay = 0;
    expect(stacks[0]!.file).toBe('v2 file\n'); // Portainer took the update before it hung
    const rb = ctxFor(step({ file: 'stack.yml' }), 'rollback');
    expect((await t.run(rb)).exit_code, rb.logged()).toBe(0);
    expect(seen.at(-1)!.env.VIBEM_PORTAINER_RESTORE).toBe(Buffer.from('v1 file\n').toString('base64'));
    expect(stacks[0]!.file).toBe('v1 file\n');
  });

  it('fails with the API answer, a missing file and an unknown environment', async () => {
    const t = target();
    const noFile = ctxFor(step());
    expect((await t.run(noFile)).exit_code).not.toBe(0);
    expect(noFile.logged()).toContain('no compose file docker-compose.yml in the checkout');

    writeFileSync(join(dir, 'docker-compose.yml'), 'x\n');
    const env = ctxFor(step({ endpoint: 'prod' }));
    expect((await t.run(env)).exit_code).not.toBe(0);
    expect(env.logged()).toContain('no environment named prod');

    failNext = 500;
    const api = ctxFor(step());
    expect((await t.run(api)).exit_code).not.toBe(0);
    expect(api.logged()).toContain('GET /stacks: HTTP 500');

    const bad = new PortainerTarget({ node: fakeNode(), integration: () => integration({ secret: 'WRONG' }) });
    const unauth = { ...stepContext(step(), { secrets: { WRONG: 'nope' } }), phase: 'main' as const };
    expect((await bad.run(unauth)).exit_code).not.toBe(0);
    expect(unauth.logged()).toContain('HTTP 401');
  });

  it('checks the integration before running and when the pipeline is saved', async () => {
    const pipeline = { id: 'P', project_id: 'X', name: 'deploy' };
    expect(target().validate(step(), pipeline)).toEqual([]);
    expect(target().validate(step(), { ...pipeline, project_id: null })).toEqual([
      'a portainer step needs a project (it deploys a file of its checkout)',
    ]);
    expect(target(integration({ provider: 'gitea', url: null, secret: null })).validate(step(), pipeline)).toEqual([
      'integration: portainer is a gitea integration, not portainer',
      'integration: portainer has no url',
      'integration: portainer has no API token (auth.secret)',
    ]);
    await expect(target(null).run(ctxFor(step()))).rejects.toThrow(
      'integration portainer not found (or not allowed for this project)',
    );
    await expect(target(integration({ enabled: false })).run(ctxFor(step()))).rejects.toThrow(
      'integration portainer is disabled',
    );
    expect(requests).toEqual([]);
  });
});

describe('portainer dry-run login (VM-2192)', () => {
  const pipeline = { id: 'P1', project_id: 'PRJ', name: 'x' };
  const signal = () => new AbortController().signal;
  const read =
    (secrets: Record<string, string> = { PORTAINER_TOKEN: TOKEN }) =>
    (name: string) => {
      if (!(name in secrets)) throw new Error(`secret ${name} not found`);
      return secrets[name]!;
    };

  it('lists the environments with the token and finds the step one by id or name; runs nothing', async () => {
    const t = new PortainerTarget({
      node: { runOnNode: () => Promise.reject(new Error('the dry-run runs nothing')) },
      integration: () => integration(),
    });
    expect(await t.dryRun(step(), pipeline, signal(), read())).toEqual([
      { check: 'login', status: 'ok', detail: `Portainer ${url} accepts the token; environment local (id 1)` },
    ]);
    expect(await t.dryRun(step({ endpoint: 'local' }), pipeline, signal(), read())).toMatchObject([{ status: 'ok' }]);
    expect(requests).toEqual([
      { method: 'GET', path: '/api/endpoints', key: TOKEN },
      { method: 'GET', path: '/api/endpoints', key: TOKEN },
    ]);
    const other = await t.dryRun(step({ endpoint: 'prod' }), pipeline, signal(), read());
    expect(other[1]).toMatchObject({ check: 'environment', status: 'error' });
    expect(other[1]!.detail).toContain('no environment prod the token may see; it sees local (1). Fix:');
    // Without a secret reader (the old callers) there is no login.
    expect(await t.dryRun(step(), pipeline, signal())).toEqual([]);
  });

  it('a refused token, a missing or external secret, a wrong url and an unreachable Portainer', async () => {
    const t = target();
    const refused = await t.dryRun(step(), pipeline, signal(), read({ PORTAINER_TOKEN: 'wrong' }));
    expect(refused).toMatchObject([{ check: 'login', status: 'error' }]);
    expect(refused[0]!.detail).toContain('Portainer refused the API token PORTAINER_TOKEN (HTTP 401: Unauthorized)');
    expect(refused[0]!.detail).toContain('Fix: create an access token in Portainer');
    expect(refused[0]!.detail).not.toContain('wrong');
    expect(await t.dryRun(step(), pipeline, signal(), read({}))).toEqual([
      { check: 'login', status: 'error', detail: 'secret PORTAINER_TOKEN not found' },
    ]);
    expect(await t.dryRun(step(), pipeline, signal(), () => null)).toMatchObject([
      { status: 'warn', detail: expect.stringContaining('external ref') },
    ]);
    const wrongUrl = await target(integration({ url: `${url}/api` })).dryRun(step(), pipeline, signal(), read());
    expect(wrongUrl[0]).toMatchObject({ status: 'error', detail: expect.stringContaining('HTTP 404') });
    expect(wrongUrl[0]!.detail).toContain('without /api');
    const away = await target(integration({ url: 'http://127.0.0.1:1' })).dryRun(step(), pipeline, signal(), read());
    expect(away[0]).toMatchObject({ status: 'warn', detail: expect.stringContaining('the master cannot reach') });
  });
});
