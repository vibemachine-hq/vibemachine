// Docker-in-run with real Docker (task 97): a run container gets the proxy socket as /var/run/docker.sock and the
// host's docker CLI + compose plugin (mounted read-only — the run image carries no Docker tools); it brings up a
// compose stack, reaches it by service name (it joined the stack's network), sees only its own containers, and every
// way out is refused. cleanup() removes the stack. Gate: VIBEM_IT_DOCKER=1; needs vibemachine-run:dev.
// Containers/networks: vibem-test-dir-*, vibem-run-<id>, memory-capped, removed afterwards.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runContainerName } from '../src/docker/runtime.js';
import { RunDockerProxy } from '../src/docker/socket-proxy.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const IMAGE = 'vibemachine-run:dev';
const RUN_ID =
  '01M8DIRTEST0000000000000' +
  Math.random()
    .toString(36)
    .slice(2, 4)
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, 'X');
const NET = 'vibem-test-dir-net';
const FOREIGN = 'vibem-test-dir-foreign';
const RUN = runContainerName(RUN_ID);
const COMPOSE_PLUGIN = '/usr/libexec/docker/cli-plugins/docker-compose';
const sh = promisify(execFile);
const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
/** Best effort (removing what may not exist). */
const quietly = (...args: string[]) => {
  try {
    execFileSync('docker', args, { stdio: 'ignore' });
  } catch {
    // not there
  }
};

/** A command in the run container, through the proxy (async: the proxy runs in this process). */
async function inRun(script: string): Promise<{ code: number; out: string }> {
  try {
    const { stdout, stderr } = await sh('docker', ['exec', RUN, 'sh', '-c', script], { timeout: 240_000 });
    return { code: 0, out: stdout + stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : -1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

describe.skipIf(!enabled || !existsSync(COMPOSE_PLUGIN))('docker-in-run through the socket proxy (task 97)', () => {
  let dir: string;
  let proxy: RunDockerProxy;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-dir-'));
    for (const c of [RUN, FOREIGN]) quietly('rm', '-f', c);
    quietly('network', 'rm', NET);
    docker('network', 'create', '--label', 'vibem.managed=true', NET);
    // Someone else's container on the same daemon: the run must not see or touch it.
    docker('run', '-d', '--name', FOREIGN, '--memory', '32m', '--entrypoint', 'sleep', IMAGE, '600');
    proxy = new RunDockerProxy({
      daemonSocket: '/var/run/docker.sock',
      socketPath: join(dir, 'docker.sock'),
      run: { runId: RUN_ID, projectId: '01M8DIRPROJECT000000000000', network: NET, restricted: false, memLimitMb: 512 },
      runContainer: RUN,
    });
    await proxy.start();
    const uid = `${process.getuid!()}:${process.getgid!()}`;
    writeFileSync(
      join(dir, 'compose.yml'),
      [
        'services:',
        '  web:',
        `    image: ${IMAGE}`,
        '    entrypoint: ["node", "-e", "require(\'http\').createServer((q,s)=>s.end(\'stack ok\')).listen(8080)"]',
        '    mem_limit: 128m',
        '    volumes: ["webdata:/data"]',
        'volumes:',
        '  webdata: {}',
        '',
      ].join('\n'),
    );
    docker(
      'run',
      '-d',
      '--name',
      RUN,
      // Labelled like a real run container (tasks 506/507): it carries the run label but is not the run's to touch.
      '--label',
      'vibem.managed=true',
      '--label',
      `vibem.run=${RUN_ID}`,
      '--label',
      'vibem.kind=run',
      '--memory',
      '512m',
      '--network',
      NET,
      '--user',
      uid,
      '-e',
      'HOME=/tmp',
      '-e',
      'DOCKER_BUILDKIT=0',
      '-v',
      `${join(dir, 'docker.sock')}:/var/run/docker.sock`,
      '-v',
      '/usr/bin/docker:/usr/local/bin/docker:ro',
      '-v',
      `${COMPOSE_PLUGIN}:/usr/local/lib/docker/cli-plugins/docker-compose:ro`,
      '-v',
      `${join(dir, 'compose.yml')}:/work/compose.yml:ro`,
      '-w',
      '/work',
      '--entrypoint',
      'sleep',
      IMAGE,
      '900',
    );
  }, 120_000);

  afterAll(async () => {
    await proxy?.cleanup().catch(() => undefined);
    await proxy?.close().catch(() => undefined);
    for (const c of [RUN, FOREIGN]) quietly('rm', '-f', c);
    quietly('network', 'rm', NET);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it(
    'a compose stack comes up labelled, reachable by name, isolated; escapes are refused; cleanup removes it',
    { timeout: 300_000 },
    async () => {
      const up = await inRun('docker compose -p stack up -d 2>&1');
      expect(up.code, up.out).toBe(0);
      // Labels injected; memory capped as asked; ports never on the LAN.
      const web = docker(
        'ps',
        '-q',
        '--filter',
        `label=vibem.run=${RUN_ID}`,
        '--filter',
        'label=com.docker.compose.service=web',
      );
      expect(web).not.toBe('');
      const labels = JSON.parse(docker('inspect', '-f', '{{json .Config.Labels}}', web)) as Record<string, string>;
      expect(labels).toMatchObject({
        'vibem.run': RUN_ID,
        'vibem.kind': 'test_stack',
        'vibem.created_by': 'agent',
        'vibem.managed': 'true',
      });
      expect(docker('inspect', '-f', '{{.HostConfig.Memory}}', web)).toBe(String(128 * 1024 * 1024));
      // The run container joined the stack network: the service answers by name.
      let reach = await inRun(
        'for i in 1 2 3 4 5 6 7 8 9 10; do curl -fsS -m 2 http://web:8080 && exit 0; sleep 1; done; exit 1',
      );
      expect(reach.out).toContain('stack ok');
      // Only its own containers are visible; the foreign one does not exist for it.
      const ps = await inRun('docker ps -a --format "{{.Names}}"');
      expect(ps.out.trim().split('\n')).toEqual(['stack-web-1']);
      const foreign = await inRun(`docker stop ${FOREIGN} 2>&1`);
      expect(foreign.code).not.toBe(0);
      expect(foreign.out).toMatch(/No such container/);
      expect(docker('inspect', '-f', '{{.State.Running}}', FOREIGN)).toBe('true');
      // Ways out.
      for (const [cmd, why] of [
        [`docker run --rm --privileged ${IMAGE} true`, /privileged/],
        [`docker run --rm -v /:/host ${IMAGE} true`, /host path/],
        [`docker run --rm --network host ${IMAGE} true`, /network host/],
        [`docker run --rm --pid host ${IMAGE} true`, /PidMode=host/],
        [`docker run --rm --label vibem.run=other ${IMAGE} true`, /label vibem.run/],
        [`docker run --rm -m 1g ${IMAGE} true`, /above what is left/],
        ['docker system prune -f', /not allowed|prune/],
        [`docker rmi ${IMAGE}`, /images are shared/],
      ] as const) {
        const r = await inRun(`${cmd} 2>&1`);
        expect(r.code, cmd).not.toBe(0);
        expect(r.out, cmd).toMatch(why);
      }
      // exec into its own container works (hijacked stream through the proxy), also as root (task 506: the stack is
      // the run's; run_as only binds the run container).
      reach = await inRun('docker exec stack-web-1 node -e "console.log(\'inside\')"');
      expect(reach.out).toContain('inside');
      reach = await inRun('docker exec -u 0 stack-web-1 id -u');
      expect(reach.out.trim()).toBe('0');
      // The run container itself does not exist for the run (task 506): no root exec, no inspect (its env), no stop.
      for (const cmd of [`docker exec -u 0 ${RUN} id -u`, `docker inspect ${RUN}`, `docker stop ${RUN}`]) {
        const r = await inRun(`${cmd} 2>&1`);
        expect(r.code, cmd).not.toBe(0);
        expect(r.out, cmd).toMatch(/No such (container|object)|not allowed for runs/i);
      }
      // The memory budget counts only the stack (task 507): the run container's 512 MB are not part of it, so a
      // sibling without -m gets what web (128 MB) left of the 512 MB budget.
      const made = await inRun(`docker create --name stack-extra ${IMAGE} true 2>&1`);
      expect(made.code, made.out).toBe(0);
      expect(docker('inspect', '-f', '{{.HostConfig.Memory}}', 'stack-extra')).toBe(String(384 * 1024 * 1024));
      const full = await inRun(`docker create ${IMAGE} true 2>&1`);
      expect(full.code).not.toBe(0);
      expect(full.out).toMatch(/used up|above what is left/);
      // `docker run -d` on a network of the run's own returns at once (VM-109: CLI 29+ waits for the headers of
      // `POST /containers/{id}/wait` before the start; the proxy held them back and the container stayed `created`),
      // and the run removes that network again although its own container joined it.
      const detached = await inRun(
        `docker rm -f stack-extra >/dev/null && docker network create it-net >/dev/null && ` +
          `timeout 30 docker run -d --name it-detached -m 32m --network it-net ${IMAGE} sleep 60 2>&1`,
      );
      expect(detached.code, detached.out).toBe(0);
      expect(docker('inspect', '-f', '{{.State.Running}}', 'it-detached')).toBe('true');
      const netGone = await inRun('docker rm -f it-detached >/dev/null && docker network rm it-net 2>&1');
      expect(netGone.code, netGone.out).toBe(0);
      const removed = await proxy.cleanup();
      expect(removed).toMatchObject({ containers: 1, networks: 1, volumes: 1, errors: [] });
      expect(
        docker('ps', '-aq', '--filter', `label=vibem.run=${RUN_ID}`, '--filter', 'label=vibem.kind=test_stack'),
      ).toBe('');
      // cleanup() never removes the run container itself.
      expect(docker('inspect', '-f', '{{.State.Running}}', RUN)).toBe('true');
      expect(docker('volume', 'ls', '-q', '--filter', `label=vibem.run=${RUN_ID}`)).toBe('');
    },
  );
});
