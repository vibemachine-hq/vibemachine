/**
 * The `self` pipeline target (task VM-1345): the self-update of an install.sh install on the master's own Docker.
 * The target against a fake Docker (backup, a detached helper with the install dir and the socket, never twice, wait
 * for its exit code and log, rollback), and the helper script's flow with stub `docker`, `wget` and per-release
 * install.sh files: a good update, a bad one rolled back (previous files, backup restored, previous started).
 * `VIBEM_IT_SELF_UPDATE_DOCKER=1` also runs the flow inside the real helper image (busybox; needs Docker).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DockerApiError } from '@vibem/node';
import type { PipelineStep } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SELF_UPDATE_HELPER_IMAGE,
  helperName,
  SELF_UPDATE_HELPER_SCRIPT,
  SelfTarget,
  type SelfTargetOptions,
} from '../src/pipelines/targets/self.js';
import { installSelfUpdateDefinition, ensureSelfUpdatePipeline } from '../src/updates/self-update-pipeline.js';
import { stepContext } from './pipeline-step-context.js';

const step = (action: 'backup' | 'update' | 'wait' | 'rollback'): PipelineStep =>
  ({ name: action, target: { self: { action } } }) as PipelineStep;
const RUN = '01JRUN00000000000000000000';
const GLOBAL = { id: null, project_id: null, name: 'self-update' };

type Body = { Env?: string[] } | undefined;

function fakeDocker() {
  const calls: string[] = [];
  const containers = new Map<string, { status: string; exit: number; body?: unknown }>();
  let polls = 0;
  const docker: SelfTargetOptions['docker'] & { calls: string[]; containers: typeof containers; finishAfter: number } =
    {
      calls,
      containers,
      finishAfter: 2,
      json: async <T>(method: string, path: string, body?: unknown): Promise<T> => {
        calls.push(`${method} ${path}`);
        const create = /^\/containers\/create\?name=(.+)$/.exec(path);
        if (method === 'POST' && create) {
          containers.set(decodeURIComponent(create[1]!), { status: 'created', exit: 0, body });
          return { Id: decodeURIComponent(create[1]!) } as T;
        }
        const start = /^\/containers\/([^/]+)\/start$/.exec(path);
        if (start) {
          containers.get(start[1]!)!.status = 'running';
          return {} as T;
        }
        const inspect = /^\/containers\/([^/]+)\/json$/.exec(path);
        if (method === 'GET' && inspect) {
          const name = decodeURIComponent(inspect[1]!);
          if (name === 'master-cid') {
            return { Mounts: [{ Source: '/run/user-docker.sock', Destination: '/var/run/docker.sock' }] } as T;
          }
          const c = containers.get(name);
          if (!c) throw new DockerApiError(404, `no such container: ${name}`);
          if (c.status === 'running' && ++polls >= docker.finishAfter) c.status = 'exited';
          return { State: { Status: c.status, ExitCode: c.exit }, Config: { Env: (c.body as Body)?.Env ?? [] } } as T;
        }
        if (method === 'DELETE') {
          containers.delete(decodeURIComponent(path.split('/')[2]!.split('?')[0]!));
          return {} as T;
        }
        throw new Error(`unexpected ${method} ${path}`);
      },
      imageExists: async () => false,
      imagePull: async (ref: string) => void calls.push(`pull ${ref}`),
      logs: async () => 'self-update: healthy on v0.5.0\n',
    };
  return docker;
}

function target(over: Partial<SelfTargetOptions> = {}) {
  const docker = fakeDocker();
  const t = new SelfTarget({
    install: { method: 'install.sh', dir: '/opt/vibemachine' },
    docker,
    backup: async (log) => (log('backing up'), '/data/backups/vibem-backup-1'),
    currentTag: () => 'v0.4.0',
    selfContainer: 'master-cid',
    pollMs: 1,
    ...over,
  });
  return { t, docker };
}

describe('self target (VM-1345)', () => {
  it('only global pipelines of an install.sh install', () => {
    expect(target().t.validate(step('update'), GLOBAL)).toEqual([]);
    expect(target().t.validate(step('update'), { ...GLOBAL, project_id: 'p' })).toEqual([
      'only global pipelines update this master',
    ]);
    expect(target({ install: null }).t.validate(step('update'), GLOBAL)[0]).toContain('not installed with install.sh');
    expect(target({ install: { method: 'install.sh', dir: null } }).t.validate(step('update'), GLOBAL)).toEqual([
      'the install directory is not known (VIBEM_INSTALL_DIR)',
    ]);
  });

  it('backup: the master’s own backup, its path as output', async () => {
    const ctx = stepContext(step('backup'));
    expect(await target().t.run(ctx)).toEqual({ exit_code: 0, output: 'backup=/data/backups/vibem-backup-1\n' });
    expect(ctx.logged()).toContain('backing up');
  });

  it('update: a detached helper with the socket, the install dir and the backup; previous as output; never twice', async () => {
    const { t, docker } = target();
    const ctx = stepContext(step('update'), {
      env: { TAG: 'v0.5.0', VIBEM_STEP_BACKUP_BACKUP: '/data/backups/vibem-backup-1' },
    });
    expect(await t.run(ctx)).toEqual({ exit_code: 0, output: 'previous=v0.4.0\n' });
    const name = helperName(RUN);
    expect(name).toBe('vibem-self-update-01jrun00000000000000000000');
    expect(docker.calls).toContain(`pull ${DEFAULT_SELF_UPDATE_HELPER_IMAGE}`);
    const body = docker.containers.get(name)!.body as {
      Image: string;
      Entrypoint: string[];
      Env: string[];
      Labels: Record<string, string>;
      HostConfig: { Binds: string[]; Memory: number; RestartPolicy: { Name: string } };
    };
    expect(body.Image).toBe('docker:27-cli');
    expect(body.Entrypoint).toEqual(['sh', '-c', SELF_UPDATE_HELPER_SCRIPT]);
    expect(body.HostConfig.Binds).toEqual([
      '/run/user-docker.sock:/var/run/docker.sock',
      '/opt/vibemachine:/opt/vibemachine',
    ]);
    expect(body.HostConfig.Memory).toBe(256 * 1024 * 1024);
    expect(body.HostConfig.RestartPolicy).toEqual({ Name: 'no' });
    expect(body.Labels).toMatchObject({ 'vibem.managed': 'true', 'vibem.kind': 'self-update' });
    expect(body.Env).toEqual(
      expect.arrayContaining([
        'MODE=update',
        'TAG=v0.5.0',
        'PREVIOUS=v0.4.0',
        'DIR=/opt/vibemachine',
        'METHOD=install.sh',
        'BACKUP=/data/backups/vibem-backup-1',
        'RAW_URL=https://raw.githubusercontent.com/vibemachine-hq/vibemachine',
      ]),
    );
    // A retried step finds the helper and starts no second one.
    const again = stepContext(step('update'), { env: { TAG: 'v0.5.0' } });
    await t.run(again);
    expect(docker.calls.filter((c) => c.startsWith('POST /containers/create'))).toHaveLength(1);
    expect(again.logged()).toContain('exists already');
  });

  it('update with DIGEST (VM-1393): the helper gets it and the running pin; previous_digest as output', async () => {
    const D_NEW = `sha256:${'a'.repeat(64)}`;
    const D_OLD = `sha256:${'b'.repeat(64)}`;
    const { t, docker } = target({ currentDigest: () => D_OLD });
    const ctx = stepContext(step('update'), { env: { TAG: 'v0.5.0', DIGEST: D_NEW } });
    expect(await t.run(ctx)).toEqual({ exit_code: 0, output: `previous=v0.4.0\nprevious_digest=${D_OLD}\n` });
    expect(ctx.logged()).toContain(`pinned to ${D_NEW}`);
    const env = (docker.containers.get(helperName(RUN))!.body as { Env: string[] }).Env;
    expect(env).toEqual(expect.arrayContaining([`DIGEST=${D_NEW}`, `PREVIOUS_DIGEST=${D_OLD}`]));
    // Unpinned running image, no DIGEST: empty values, no previous_digest output.
    const plain = target();
    expect(await plain.t.run(stepContext(step('update'), { env: { TAG: 'v0.5.0' } }))).toEqual({
      exit_code: 0,
      output: 'previous=v0.4.0\n',
    });
    expect((plain.docker.containers.get(helperName(RUN))!.body as { Env: string[] }).Env).toEqual(
      expect.arrayContaining(['DIGEST=', 'PREVIOUS_DIGEST=']),
    );
    await expect(
      target().t.run(stepContext(step('update'), { env: { TAG: 'v0.5.0', DIGEST: 'sha256:abc;reboot' } })),
    ).rejects.toThrow('DIGEST is not an image digest');
  });

  it('update refuses a TAG that is no image tag', async () => {
    await expect(target().t.run(stepContext(step('update'), { env: { TAG: 'v1;reboot' } }))).rejects.toThrow(
      'TAG is not an image tag',
    );
  });

  it('wait: the helper’s exit code and log; the helper is removed', async () => {
    const { t, docker } = target();
    await t.run(stepContext(step('update'), { env: { TAG: 'v0.5.0' } }));
    const ctx = stepContext(step('wait'));
    expect(await t.run(ctx)).toEqual({ exit_code: 0, output: 'result=updated\n' });
    expect(ctx.logged()).toContain('healthy on v0.5.0');
    expect(docker.containers.has(helperName(RUN))).toBe(false);

    await t.run(stepContext(step('update'), { env: { TAG: 'v0.6.0' } }));
    docker.containers.get(helperName(RUN))!.exit = 1;
    const failed = stepContext(step('wait'));
    expect(await t.run(failed)).toEqual({
      exit_code: 1,
      output: 'result=rolled_back\n',
      error: 'the update to v0.6.0 failed and was rolled back to v0.4.0',
    });
    expect(failed.logged()).toContain('rolled back');

    await t.run(stepContext(step('update'), { env: { TAG: 'v0.7.0', VIBEM_STEP_BACKUP_BACKUP: '/data/b' } }));
    docker.containers.get(helperName(RUN))!.exit = 2;
    expect((await t.run(stepContext(step('wait')))).error).toBe(
      'the update to v0.7.0 failed and could not be rolled back: see the step log',
    );

    // Exit 3 (VM-1393): install.sh refused the tag (not the approved digest); nothing changed, nothing rolled back.
    const d = `sha256:${'c'.repeat(64)}`;
    await t.run(stepContext(step('update'), { env: { TAG: 'v0.8.0', DIGEST: d } }));
    docker.containers.get(helperName(RUN))!.exit = 3;
    expect(await t.run(stepContext(step('wait')))).toEqual({
      exit_code: 3,
      output: 'result=refused\n',
      error: `the update to v0.8.0 was refused: the tag no longer points at the approved image ${d}; nothing changed`,
    });
  });

  it('reconcile (VM-1395): a rewound run resumes at wait with the outputs from the helper’s env', async () => {
    const { t, docker } = target();
    const def = { ...installSelfUpdateDefinition(3100), id: 'p', version: 1, project_id: null } as never;
    const run = stepContext(step('wait')).run;
    expect(await t.reconcile(run, def)).toBeNull(); // no helper: nothing known
    await t.run(
      stepContext(step('update'), { env: { TAG: 'v0.5.0', VIBEM_STEP_BACKUP_BACKUP: '/data/backups/vibem-backup-1' } }),
    );
    expect(await t.reconcile(run, def)).toEqual({
      resume_at: 'wait',
      outputs: { backup: { backup: '/data/backups/vibem-backup-1' }, update: { previous: 'v0.4.0' } },
      note: expect.stringContaining(helperName(RUN)),
    });
    // A pinned previous image: previous_digest comes back too (VM-1393).
    const D = `sha256:${'f'.repeat(64)}`;
    const pinned = target({ currentDigest: () => D });
    await pinned.t.run(stepContext(step('update'), { env: { TAG: 'v0.5.0' } }));
    expect(await pinned.t.reconcile(run, def)).toMatchObject({
      outputs: { update: { previous: 'v0.4.0', previous_digest: D } },
    });
    // Another step before wait: its result is unknown, so no plan.
    const other = installSelfUpdateDefinition(3100);
    other.steps!.splice(1, 0, { name: 'note', target: { http: { url: 'http://x/' } } } as never);
    expect(await t.reconcile(run, { ...other, id: 'p', version: 1, project_id: null } as never)).toBeNull();
    expect(await target({ install: null }).t.reconcile(run, def)).toBeNull();
    expect(docker.containers.has(helperName(RUN))).toBe(true);
  });

  it('wait without a helper fails clearly', async () => {
    await expect(target().t.run(stepContext(step('wait')))).rejects.toThrow('the update step did not start one');
  });

  it('rollback: a detached rollback helper to the recorded previous version', async () => {
    const { t, docker } = target();
    const ctx = stepContext(step('rollback'), {
      env: {
        TAG: 'v0.5.0',
        VIBEM_FAILED_STEP: 'health',
        VIBEM_STEP_UPDATE_PREVIOUS: 'v0.4.0',
        VIBEM_STEP_BACKUP_BACKUP: '/data/backups/b',
      },
    });
    expect((await t.run(ctx)).exit_code).toBe(0);
    const body = docker.containers.get(helperName(RUN, true))!.body as { Env: string[] };
    expect(body.Env).toEqual(
      expect.arrayContaining([
        'MODE=rollback',
        'PREVIOUS=v0.4.0',
        'BACKUP=/data/backups/b',
        'PREVIOUS_DIGEST=',
        'UPDATE=v0.5.0',
        'FAILED_STEP=health',
      ]),
    );
  });

  it('rollback keeps the previous pin (VM-1393): the update step’s previous_digest, else the running image’s', async () => {
    const D = `sha256:${'d'.repeat(64)}`;
    const recorded = target({ currentDigest: () => `sha256:${'e'.repeat(64)}` });
    await recorded.t.run(
      stepContext(step('rollback'), {
        env: { VIBEM_STEP_UPDATE_PREVIOUS: 'v0.4.0', VIBEM_STEP_UPDATE_PREVIOUS_DIGEST: D },
      }),
    );
    const env = (recorded.docker.containers.get(helperName(RUN, true))!.body as { Env: string[] }).Env;
    expect(env).toEqual(expect.arrayContaining(['PREVIOUS=v0.4.0', `PREVIOUS_DIGEST=${D}`]));
    const running = target({ currentDigest: () => D });
    await running.t.run(stepContext(step('rollback')));
    const env2 = (running.docker.containers.get(helperName(RUN, true))!.body as { Env: string[] }).Env;
    expect(env2).toEqual(expect.arrayContaining(['PREVIOUS=v0.4.0', `PREVIOUS_DIGEST=${D}`]));
  });
});

describe('the self-update pipeline of an install.sh install (VM-1345)', () => {
  it('is created once for an install.sh install, never for others or after a delete', () => {
    const created: unknown[] = [];
    let marked = false;
    const deps = {
      pipelines: { create: (b: unknown) => (created.push(b), {}) as never },
      exists: () => created.length > 0,
      install: { method: 'install.sh', dir: '/opt/vibemachine' },
      port: 3100,
      createdBefore: () => marked,
      markCreated: () => void (marked = true),
    };
    expect(ensureSelfUpdatePipeline({ ...deps, install: null })).toBe('not_install_sh');
    expect(ensureSelfUpdatePipeline(deps)).toBe('created');
    expect(ensureSelfUpdatePipeline(deps)).toBe('exists');
    created.length = 0;
    expect(ensureSelfUpdatePipeline(deps)).toBe('deleted');
  });

  it('backup, update, a resumable wait, a health check that rolls back, approval on', () => {
    const d = installSelfUpdateDefinition(3100);
    expect(d.approval).toBe(true);
    expect(d.steps!.map((s) => s.name)).toEqual(['backup', 'update', 'wait', 'health']);
    expect(d.steps!.find((s) => s.name === 'wait')!.resume_after_restart).toBe(true);
    expect(d.steps!.find((s) => s.name === 'health')!.on_failure).toBe('rollback');
    expect(d.rollback_steps![0]!.target).toEqual({ self: { action: 'rollback' } });
  });
});

/** Stubs for the helper: `wget` copies from a local tree, `docker` records, install.sh per release records or fails. */
const STUBS = String.raw`
set -e
S=$(mktemp -d)
mkdir -p "$S/bin" "$S/raw/v-old" "$S/raw/v-new" "$S/raw/v-bad" "$S/inst"
cat >"$S/bin/wget" <<'X'
#!/bin/sh
# wget -qO <file> <url>: $2 = file, $3 = url
cp "$RAW/${'$'}{3#http://raw.test/}" "$2"
X
cat >"$S/bin/docker" <<'X'
#!/bin/sh
echo "docker $*" >>"$CALLS"
X
for t in v-old v-new; do
  printf '#!/bin/sh\necho "install %s $* uid=$SUDO_UID:$SUDO_GID project=$VIBEM_INSTALL_PROJECT extra=$VIBEM_INSTALL_EXTRA_COMPOSE raw=$VIBEM_INSTALL_RAW_URL" >>"$CALLS"\n' "$t" >"$S/raw/$t/install.sh"
done
printf '#!/bin/sh\necho "install v-bad $*" >>"$CALLS"\nexit 1\n' >"$S/raw/v-bad/install.sh"
mkdir -p "$S/raw/v-moved"
printf '#!/bin/sh\necho "install v-moved $*" >>"$CALLS"\nexit 3\n' >"$S/raw/v-moved/install.sh"
for t in v-old v-new; do
  printf '#!/bin/sh\necho "verify=$VIBEM_INSTALL_VERIFY_DIGEST" >>"$CALLS"\n' >>"$S/raw/$t/install.sh"
done
chmod +x "$S/bin/wget" "$S/bin/docker"
printf 'COMPOSE_PROJECT_NAME=vibem-x\nCOMPOSE_FILE=docker-compose.yml:docker-compose.release.yml:/x/override.yml\nVIBEM_UID=1001\nVIBEM_GID=1002\n' >"$S/inst/.env"
export PATH="$S/bin:$PATH" CALLS="$S/calls" RAW="$S/raw" DIR="$S/inst" RAW_URL=http://raw.test METHOD=install.sh SELF_UPDATE_APPLY_DELAY=0
: >"$CALLS"
set +e
`;

const flow = (vars: string) => `${STUBS}\nenv ${vars} sh -c "$HELPER"; echo "exit=$?"; cat "$CALLS"; rm -rf "$S"`;

function runLocal(vars: string): string {
  const r = spawnSync('sh', ['-c', flow(vars)], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HELPER: SELF_UPDATE_HELPER_SCRIPT, TMPDIR: tmpdir() },
  });
  return r.stdout + r.stderr;
}

const GOOD = 'MODE=update TAG=v-new PREVIOUS=v-old BACKUP=/data/backups/b';
const BAD = 'MODE=update TAG=v-bad PREVIOUS=v-old BACKUP=/data/backups/b';

function expectGood(out: string) {
  expect(out).toContain('exit=0');
  expect(out).toContain('healthy on v-new');
  expect(out).toMatch(
    /install v-new --dir \S+ --version v-new uid=1001:1002 project=vibem-x extra=\/x\/override.yml raw=http:\/\/raw.test/,
  );
  expect(out).not.toContain('docker compose');
}

function expectRolledBack(out: string) {
  expect(out).toContain('exit=1');
  const calls = out.split('\n').filter((l) => l.startsWith('install ') || l.startsWith('docker '));
  expect(calls.map((l) => l.replace(/ uid=.*$/, '').replace(/--dir \S+ /, ''))).toEqual([
    'install v-bad --version v-bad',
    'install v-old --version v-old --no-start',
    'docker compose stop master',
    'docker compose run --rm --no-deps -T master vibem-master restore /data/backups/b --force',
    'install v-old --version v-old',
  ]);
}

describe('the self-update helper script (VM-1345)', () => {
  let dir: string | undefined;
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

  it('a good update runs install.sh of the release as the install’s user, project and extra compose file', () => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-self-helper-'));
    expectGood(runLocal(GOOD));
  });

  it('a failed update: the previous release’s files, the backup restored, the previous release started', () => {
    expectRolledBack(runLocal(BAD));
  });

  it('DIGEST (VM-1393): install.sh --digest; refused (3) = nothing changed; the rollback keeps the previous pin', () => {
    const dn = `sha256:${'1'.repeat(64)}`;
    const dp = `sha256:${'2'.repeat(64)}`;
    const good = runLocal(`${GOOD} DIGEST=${dn}`);
    expect(good).toContain('exit=0');
    expect(good).toMatch(new RegExp(`install v-new --dir \\S+ --version v-new --digest ${dn} uid=`));
    expect(good).toContain('verify=\n');

    const refused = runLocal(`MODE=update TAG=v-moved PREVIOUS=v-old DIGEST=${dn} BACKUP=/data/backups/b`);
    expect(refused).toContain('exit=3');
    expect(refused).toContain('nothing changed');
    expect(refused).not.toContain('install v-old');
    expect(refused).not.toContain('docker compose');

    const back = runLocal(`${BAD} DIGEST=${dn} PREVIOUS_DIGEST=${dp}`);
    expect(back).toContain('exit=1');
    const calls = back.split('\n').filter((l) => l.startsWith('install ') || l.startsWith('verify='));
    expect(calls.map((l) => l.replace(/ uid=.*$/, '').replace(/--dir \S+ /, ''))).toEqual([
      `install v-bad --version v-bad --digest ${dn}`,
      `install v-old --version v-old --no-start --digest ${dp}`,
      'verify=0',
      `install v-old --version v-old --digest ${dp}`,
      'verify=0',
    ]);
  });

  it('a failed rollback exits 2', () => {
    const out = runLocal('MODE=update TAG=v-bad PREVIOUS=v-gone BACKUP=');
    expect(out).toContain('could not download install.sh of v-gone');
    expect(out).toContain('exit=2');
  });

  it.runIf(process.env.VIBEM_IT_SELF_UPDATE_DOCKER === '1')('the same flow in the real helper image', () => {
    const run = (vars: string) => {
      const r = spawnSync(
        'docker',
        [
          'run',
          '--rm',
          '--memory',
          '64m',
          '--name',
          `vibem-test-self-helper-${process.pid}`,
          '-e',
          'HELPER',
          '--entrypoint',
          'sh',
          DEFAULT_SELF_UPDATE_HELPER_IMAGE,
          '-c',
          flow(vars),
        ],
        { encoding: 'utf8', env: { ...process.env, HELPER: SELF_UPDATE_HELPER_SCRIPT }, timeout: 120_000 },
      );
      return r.stdout + r.stderr;
    };
    expectGood(run(GOOD));
    expectRolledBack(run(BAD));
  });
});
