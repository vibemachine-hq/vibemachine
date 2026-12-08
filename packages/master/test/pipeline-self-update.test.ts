/**
 * The self-update pipeline (task VM-1025) as a scenario on a throwaway master: the shipped template
 * (docs/pipelines/self-update.yaml) runs the real scripts/self-update.sh on "the host" (the ssh target is a local
 * shell here) against a fake `docker` CLI that records the master's image tag. Every `compose up` restarts the
 * throwaway master (a new app on the same database file and port, as a container recreate does), so the pipeline
 * must survive its own master's restart. Covered: a healthy update (real backup first, health and web checks after),
 * an unhealthy image (the script restores the backup and the previous tag by itself), and a failed smoke check (the
 * pipeline's rollback step puts the previous tag back).
 *
 * The port is held for the whole test by a front server that hands each request to the current app (VM-1343): a
 * restart re-binding the port left a gap in which another vitest worker could take it (EADDRINUSE 3101). Between a
 * close and the next app, connections are dropped, as a stopped container's are.
 */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { PipelineRun } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { createMasterDatabase, type MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import type { PipelineTargetRunner } from '../src/pipelines/targets.js';
import { HttpTarget } from '../src/pipelines/targets/http.js';
import { SecretVault } from '../src/secrets/index.js';
import { shellTarget } from './pipeline-targets.js';
import { listenServerOnTestPort } from './ports.js';

const REPO = resolve(import.meta.dirname, '../../..');
const TEMPLATE = readFileSync(join(REPO, 'docs/pipelines/self-update.yaml'), 'utf8');

/** A `docker` CLI for the script: the master container's image in `state/image`; `compose up` drops an `up-<n>` file. */
const DOCKER_SHIM = `#!/usr/bin/env bash
s="$(cd "$(dirname "$0")/.." && pwd)/docker-state"
echo "$*" >>"$s/calls.log"
img=$(cat "$s/image")
case "$1" in
  inspect)
    case "$*" in
      *Config.Image*) echo "$img" ;;
      *State.Health*) case "$img" in *bad*) echo unhealthy ;; *) echo healthy ;; esac ;;
      *working_dir*) echo "$s" ;;
      *config_files*) echo "$s/compose.yml" ;;
      *compose.project*) echo vibem-test-selfupdate ;;
    esac
    ;;
  compose)
    case "$*" in
      *" run "*)
        a="$*"
        echo "$VIBEM_TAG \${a##* restore }" >>"$s/restores.log"
        ;;
      *" up "*)
        echo "vibemachine:$VIBEM_TAG" >"$s/image"
        n=$(ls "$s" | grep -c '^up-' || true)
        touch "$s/up-$((n + 1))"
        # The new container is up once the old master is gone and the new one started (the test restarts it).
        for _ in $(seq 400); do [ -f "$s/restarted-$((n + 1))" ] && break; sleep 0.05; done
        ;;
    esac
    ;;
esac
`;

let root: string;
let host: string;
let shim: string;
let db: MasterDatabase;
let tokens: TokenService;
let vault: SecretVault;
let owner: string;
let port: number;
let front: Server;
let app: FastifyInstance | undefined;
let restarts = 0;
let watcher: NodeJS.Timeout | undefined;
let restarting: Promise<void> = Promise.resolve();
const savedPath = process.env.PATH;

async function boot(): Promise<FastifyInstance> {
  const ssh: PipelineTargetRunner = {
    ...shellTarget(host),
    dryRun: () => Promise.resolve([{ check: 'host key', status: 'ok', detail: 'pinned SHA256:fake-test-key' }]),
  };
  const a = await buildApp({
    env: loadEnv({
      VIBEM_ROLE: 'master',
      VIBEM_DATA_DIR: join(root, 'data'),
      VIBEM_DB_PATH: join(root, 'data', 'vibemachine.db'),
    }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault,
    webRoot: join(root, 'web'),
    pipelineTargets: { ssh, http: new HttpTarget() },
    // Retry waits are 1/100 of the configured delay.
    pipelineTiming: {
      sleep: (ms, signal) =>
        new Promise((done) => {
          const t = setTimeout(done, ms / 100);
          signal.addEventListener('abort', () => (clearTimeout(t), done()), { once: true });
        }),
    },
  });
  await a.ready();
  return a;
}

/** A container recreate: the master stops (graceful) and a new one starts on the same data. */
async function restart(): Promise<void> {
  await app?.close();
  app = undefined;
  app = await boot();
  restarts++;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'vibem-self-update-'));
  host = join(root, 'host');
  shim = join(root, 'host', 'docker-state');
  mkdirSync(join(root, 'host', 'bin'), { recursive: true });
  mkdirSync(shim);
  mkdirSync(join(root, 'data'));
  mkdirSync(join(root, 'web'));
  writeFileSync(join(root, 'web', 'index.html'), '<!doctype html><title>VibeMachine</title>');
  writeFileSync(join(root, 'host', 'bin', 'docker'), DOCKER_SHIM);
  chmodSync(join(root, 'host', 'bin', 'docker'), 0o755);
  writeFileSync(join(shim, 'image'), 'vibemachine:old\n');
  process.env.PATH = `${join(root, 'host', 'bin')}:${savedPath ?? '/usr/bin:/bin'}`;

  db = createMasterDatabase({ path: join(root, 'data', 'vibemachine.db') });
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner', name: 'owner' }).secret;
  vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  vault.put({ name: 'SELF_UPDATE_TOKEN', value: owner });
  vault.put({ name: 'SELF_UPDATE_SSH_KEY', value: 'not-a-real-ssh-key-0001' }); // secret-scan: allow (fake)
  front = createServer((req, res) => {
    if (app) app.routing(req, res);
    else res.socket?.destroy();
  });
  port = await listenServerOnTestPort(front);
  restarts = 0;
  app = await boot();
  // Restart the master on every `compose up` the script makes.
  let seen = 0;
  watcher = setInterval(() => {
    const ups = readdirSync(shim).filter((f) => f.startsWith('up-')).length;
    while (seen < ups) {
      seen++;
      const n = seen;
      restarting = restarting.then(restart).then(() => writeFileSync(join(shim, `restarted-${n}`), ''));
    }
  }, 50);
});
afterEach(async () => {
  clearInterval(watcher);
  await restarting;
  await app?.close();
  app = undefined;
  front.closeAllConnections();
  await new Promise<void>((done) => front.close(() => done()));
  db.close();
  process.env.PATH = savedPath;
  // Detached updates finish within a few seconds; wait for them before removing their directory.
  await new Promise((r) => setTimeout(r, 200));
  rmSync(root, { recursive: true, force: true });
});

const call = async (method: string, url: string, payload?: object) => {
  await restarting;
  const res = await app!.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
};

/** The template with this world's host, URLs and fast timings; `web` is the smoke check's path. */
async function addPipeline(web = '/'): Promise<void> {
  const def = parse(TEMPLATE) as {
    vars: Record<string, string>;
    steps: { name: string; target: { http?: { url: string } } }[];
  };
  Object.assign(def.vars, {
    SELF_UPDATE_SCRIPT: join(REPO, 'scripts/self-update.sh'),
    SELF_UPDATE_URL: `http://127.0.0.1:${port}`,
    SELF_UPDATE_PULL_IMAGE: '',
    SELF_UPDATE_CONTAINER: 'vibem-test-selfupdate-master-1',
    SELF_UPDATE_DIR: join(host, 'state'),
    SELF_UPDATE_APPLY_DELAY: '0.3',
    SELF_UPDATE_HEALTH_TIMEOUT: '2',
    SELF_UPDATE_HEALTH_POLL: '0.1',
    SELF_UPDATE_WAIT_POLL: '0.1',
    SELF_UPDATE_BACKUP_POLL: '0.1',
  });
  for (const s of def.steps) {
    if (s.target.http)
      s.target.http.url = s.target.http.url.replace('https://vibem.example.com', `http://127.0.0.1:${port}`);
  }
  def.steps.find((s) => s.name === 'web')!.target.http!.url = `http://127.0.0.1:${port}${web}`;
  const res = await call('POST', '/pipelines', def);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}

async function runTo(tag: string): Promise<PipelineRun> {
  const plan = await call('POST', '/pipelines/self-update/test', { vars: { TAG: tag } });
  expect(plan.body.ok, JSON.stringify(plan.body)).toBe(true);
  const started = await call('POST', '/pipelines/self-update/run', { vars: { TAG: tag } });
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  const id = (started.body as unknown as PipelineRun).id;
  const deadline = Date.now() + 40_000;
  for (;;) {
    await restarting;
    const r = db.repos.pipelineRuns.get(id)!;
    const job = r.job_id ? db.repos.jobs.get(r.job_id) : undefined;
    if (['succeeded', 'failed', 'cancelled'].includes(r.status) && job?.status !== 'running') return r;
    if (Date.now() > deadline) throw new Error(`run still ${r.status}: ${JSON.stringify(r.steps)}`);
    await new Promise((res) => setTimeout(res, 50));
  }
}

const image = () => readFileSync(join(shim, 'image'), 'utf8').trim();
const file = (f: string) => (existsSync(join(shim, f)) ? readFileSync(join(shim, f), 'utf8').trim() : '');
const statuses = (r: PipelineRun) => r.steps.map((s) => `${s.name}:${s.status}`);
const events = () =>
  (
    db.sqlite.prepare("SELECT type FROM events WHERE type LIKE 'pipeline.%' ORDER BY seq").all() as { type: string }[]
  ).map((e) => e.type);

async function until(probe: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  await restarting;
}

describe('self-update pipeline on a throwaway master (VM-1025)', () => {
  it(
    'backs up, updates, survives its own restart and passes the health and web checks',
    { timeout: 60_000 },
    async () => {
      await addPipeline();
      const run = await runTo('new');
      expect(run.status, JSON.stringify(run)).toBe('succeeded');
      expect(statuses(run)).toEqual([
        'backup:succeeded',
        'update:succeeded',
        'wait:succeeded',
        'health:succeeded',
        'web:succeeded',
        'restore:skipped',
      ]);
      expect(image()).toBe('vibemachine:new');
      expect(restarts).toBe(1);
      expect(events()).toContain('pipeline.resumed');
      // A real backup of the throwaway master, taken before the update.
      const backup = run.steps.find((s) => s.name === 'backup')!.outputs['backup'];
      expect(backup).toMatch(/vibem-backup-/);
      expect(existsSync(backup!)).toBe(true);
      expect(run.steps.find((s) => s.name === 'update')!.outputs).toEqual({ previous: 'old' });
      expect(file('restores.log')).toBe('');
    },
  );

  it(
    'an unhealthy image: the script restores the backup and the previous tag, the run fails at wait',
    {
      timeout: 60_000,
    },
    async () => {
      await addPipeline();
      const run = await runTo('bad');
      expect(run.status).toBe('failed');
      expect(statuses(run).slice(0, 3)).toEqual(['backup:succeeded', 'update:succeeded', 'wait:failed']);
      expect(image()).toBe('vibemachine:old');
      expect(restarts).toBe(2); // the bad image, then the previous one
      const backup = run.steps.find((s) => s.name === 'backup')!.outputs['backup'];
      expect(file('restores.log')).toBe(`old ${backup} --force`);
      expect(file('calls.log')).toMatch(/compose .* stop master/);
    },
  );

  it(
    'a failed smoke check: the rollback step puts the backup and the previous tag back',
    { timeout: 60_000 },
    async () => {
      await addPipeline('/no-such-page-anywhere.txt');
      const run = await runTo('new');
      expect(run.status).toBe('failed');
      expect(statuses(run)).toEqual([
        'backup:succeeded',
        'update:succeeded',
        'wait:succeeded',
        'health:succeeded',
        'web:failed',
        'restore:succeeded',
      ]);
      // The rollback runs detached on the host and restarts the master once more.
      await until(() => image() === 'vibemachine:old' && restarts === 2, 'the rollback');
      const backup = run.steps.find((s) => s.name === 'backup')!.outputs['backup'];
      expect(file('restores.log')).toBe(`old ${backup} --force`);
    },
  );
});
