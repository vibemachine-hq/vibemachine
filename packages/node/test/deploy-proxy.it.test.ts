// The deploy-target Docker socket with the real docker CLI and compose (VM-232): what deploy-dev.sh does in a
// deployment container — a classic build from a classic copy of a BuildKit Dockerfile (scripts/lib/classic-dockerfile.sh),
// the detached one-off root `compose run` of compose_host_chown_data (scripts/lib/compose-host.sh), `compose up -d`,
// logs, inspect, tag/rmi of its own tags — works through DeployDockerProxy, and everything outside the target is refused
// (other tags, containers without the project label, other containers). Gate: VIBEM_IT_DOCKER=1 (inside a run the
// daemon is the run's Docker proxy). Names: vibem-test-deploy-*, images vibem-test-deploy:it-*; memory-capped, removed.
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeployDockerProxy } from '../src/docker/deploy-proxy.js';
import type { DeployTarget } from '../src/docker/deploy-targets.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const ROOT = resolve(import.meta.dirname, '../../..');
const SFX = Math.random().toString(36).slice(2, 8);
const PROJECT = `vibem-test-deploy-${SFX}`;
const VOLUME = `vibem-test-deploy-data-${SFX}`;
const REPO = 'vibem-test-deploy';
const daemonSocket = (process.env.DOCKER_HOST ?? 'unix:///var/run/docker.sock').replace(/^unix:\/\//, '');
const sh = promisify(execFile);

/** Best effort straight to the daemon (cleanup). */
const quietly = (...args: string[]) => {
  try {
    execFileSync('docker', args, { stdio: 'ignore', env: { ...process.env, DOCKER_HOST: `unix://${daemonSocket}` } });
  } catch {
    // not there
  }
};

describe.skipIf(!enabled)('deploy target Docker socket with real docker + compose (VM-232)', () => {
  let dir: string;
  let proxy: DeployDockerProxy;
  let env: NodeJS.ProcessEnv;

  /** A shell script against the proxy (async: the proxy runs in this process). */
  const run = async (script: string): Promise<{ code: number; out: string }> => {
    try {
      const { stdout, stderr } = await sh('bash', ['-c', script], { cwd: dir, env, timeout: 280_000 });
      return { code: 0, out: stdout + stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { code: typeof e.code === 'number' ? e.code : 1, out: (e.stdout ?? '') + (e.stderr ?? '') };
    }
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-deploy-it-'));
    mkdirSync(join(dir, 'scripts/lib'), { recursive: true });
    for (const lib of ['classic-dockerfile.sh', 'compose-host.sh']) {
      execFileSync('cp', [join(ROOT, 'scripts/lib', lib), join(dir, 'scripts/lib', lib)]);
    }
    writeFileSync(
      join(dir, 'Dockerfile'),
      [
        '# syntax=docker/dockerfile:1',
        'FROM busybox:1.36',
        'RUN --mount=type=cache,target=/cache echo built > /built',
        'COPY --chmod=755 hello.sh /usr/local/bin/hello',
        'USER 1000:1000',
        '',
      ].join('\n'),
    );
    writeFileSync(join(dir, 'hello.sh'), '#!/bin/sh\necho "hello $(cat /data/.owner)"\nexec sleep 300\n');
    writeFileSync(
      join(dir, 'compose.yml'),
      [
        'services:',
        '  master:',
        '    image: vibem-test-deploy:it-${VIBEM_TAG:-1}',
        '    build:',
        '      context: .',
        '      dockerfile: ${VIBEM_DOCKERFILE:-Dockerfile}',
        '    command: ["hello"]',
        '    user: "${VIBEM_UID}:${VIBEM_GID}"',
        '    mem_limit: 32m',
        '    volumes: ["data:/data"]',
        'volumes:',
        '  data:',
        `    name: ${VOLUME}`,
        '',
      ].join('\n'),
    );
    const target: DeployTarget = {
      name: 'it',
      composeProject: PROJECT,
      ports: [],
      binds: [],
      volumes: [VOLUME],
      imageRepos: [`${REPO}:it-*`],
      env: {},
    };
    proxy = new DeployDockerProxy({ daemonSocket, socketPath: join(dir, 'docker.sock'), target });
    await proxy.start();
    env = {
      ...process.env,
      DOCKER_HOST: `unix://${proxy.socketPath}`,
      DOCKER_BUILDKIT: '0',
      COMPOSE_DOCKER_CLI_BUILD: '0',
      COMPOSE_BAKE: 'false',
      COMPOSE_PROJECT_NAME: PROJECT,
      VIBEM_UID: '1000',
      VIBEM_GID: '1000',
    };
    // The base image straight from the daemon (a pull through the proxy works too, but not every run can reach a registry).
    quietly('pull', 'busybox:1.36');
  }, 120_000);

  afterAll(async () => {
    if (!dir) return;
    await proxy?.close();
    for (const id of execFileSync('docker', ['ps', '-aq', '--filter', `label=com.docker.compose.project=${PROJECT}`], {
      encoding: 'utf8',
      env: { ...process.env, DOCKER_HOST: `unix://${daemonSocket}` },
    })
      .split('\n')
      .filter(Boolean)) {
      quietly('rm', '-f', id);
    }
    quietly('volume', 'rm', '-f', VOLUME);
    quietly('network', 'rm', `${PROJECT}_default`);
    for (const tag of ['it-1', 'it-2']) quietly('rmi', `${REPO}:${tag}`);
    rmSync(dir, { recursive: true, force: true });
  });

  it(
    'builds classic, runs the detached chown, starts, retags and prunes its own tags',
    { timeout: 300_000 },
    async () => {
      const build = await run(
        'set -e; . scripts/lib/classic-dockerfile.sh; mkdir -p .vibem-build; ' +
          'classic_dockerfile Dockerfile .vibem-build/Dockerfile; ' +
          'VIBEM_DOCKERFILE=.vibem-build/Dockerfile docker compose -f compose.yml build master',
      );
      expect(build.out).toMatch(/Successfully tagged vibem-test-deploy:it-1/);
      expect(build.code).toBe(0);

      // compose_host_chown_data: a detached root one-off (the proxy refuses attach), waited for and removed.
      const chown = await run(
        'set -e; . scripts/lib/compose-host.sh; compose_host_chown_data docker compose -f compose.yml; ' +
          'echo "left: $(docker ps -aq | wc -l)"',
      );
      expect(chown.code, chown.out).toBe(0);
      expect(chown.out).toMatch(/left: 0/);

      const up = await run(
        'set -e; docker compose -f compose.yml up -d master; sleep 2; docker compose -f compose.yml logs master; ' +
          `docker inspect ${PROJECT}-master-1 --format '{{.State.Running}} {{.Config.User}}'`,
      );
      expect(up.code, up.out).toBe(0);
      expect(up.out).toMatch(/hello 1000:1000/);
      expect(up.out).toMatch(/true 1000:1000/);

      const tags = await run(
        `set -e; docker tag ${REPO}:it-1 ${REPO}:it-2; docker images ${REPO} --format '{{.Tag}}' | sort`,
      );
      expect(tags.code, tags.out).toBe(0);
      expect(tags.out).toMatch(/it-1\nit-2/);
      // The deploy proxy forwards the removal of its own tag; inside a run the run's Docker proxy below refuses it.
      const rmi = await run(`docker rmi ${REPO}:it-2`);
      if (rmi.code !== 0) expect(rmi.out).toMatch(/images are shared by the node/);
      expect(rmi.out).not.toMatch(/deploy target/);
    },
  );

  it('refuses what is not the target’s', { timeout: 120_000 }, async () => {
    // Other tags: build -t, docker tag, rmi.
    const otherTag = await run(`docker tag ${REPO}:it-1 ${REPO}:prod-1`);
    expect(otherTag.code).not.toBe(0);
    expect(otherTag.out).toMatch(/not in deploy target it's image_repos/);
    const otherBuild = await run(`docker build -q -t ${REPO}:prod-1 -f .vibem-build/Dockerfile .`);
    expect(otherBuild.code).not.toBe(0);
    expect(otherBuild.out).toMatch(/build tag vibem-test-deploy:prod-1/);
    expect((await run('docker rmi busybox:1.36')).out).toMatch(/not a tag of deploy target it/);
    // A container outside the compose project, attach/exec on its own container.
    const plain = await run('docker run --rm -m 32m busybox:1.36 true');
    expect(plain.code).not.toBe(0);
    expect(plain.out).toMatch(/compose project/);
    const exec = await run(`docker exec ${PROJECT}-master-1 true`);
    expect(exec.code).not.toBe(0);
    // Listings show the project only.
    const ps = await run('docker ps -a --format "{{.Names}}"');
    expect(ps.out.trim().split('\n')).toEqual([`${PROJECT}-master-1`]);
  });

  it('compose down removes the stack through the proxy', { timeout: 120_000 }, async () => {
    const down = await run('docker compose -f compose.yml down -v && echo "left: $(docker ps -aq | wc -l)"');
    expect(down.code, down.out).toBe(0);
    expect(down.out).toMatch(/left: 0/);
    expect(down.out).toMatch(/Volume vibem-test-deploy-data-\w+ +Removed/);
  });
});
