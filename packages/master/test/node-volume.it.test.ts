// The node-service script's volume on a machine whose vibem user is not uid 1000, in real Docker (task VM-293):
//   VIBEM_IT_DOCKER=1 [VIBEM_IT_NODE_IMAGE=vibemachine:<tag>] pnpm vitest run packages/master/test/node-volume.it.test.ts
// The script runs under sh with fake `id` (vibem = 988:977), `useradd` and `stat` and the real `docker`; container
// and volume get throwaway `vibem-test-` names, the host bind mounts (Docker socket, node data dir) are left out (a
// run's Docker proxy refuses them) and the master is unreachable, so the node gets as far as its join and stops there
// instead of at EACCES on /data. Needs the image locally (default vibemachine:dev). Memory-capped, removed afterwards.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { nodeServiceScript } from '../src/nodes/provision-agent.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const IMAGE = process.env.VIBEM_IT_NODE_IMAGE || 'vibemachine:dev';
const suffix = `${process.pid}-${Date.now().toString(36)}`;
const VOLUME = `vibem-test-vm293-${suffix}`;
const BARE = `vibem-test-vm293-bare-${suffix}`;
const CTR = `vibem-test-vm293-node-${suffix}`;
const dir = enabled ? mkdtempSync(join(tmpdir(), 'vibem-volume-it-')) : '';

const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8', timeout: 120_000 });

afterAll(() => {
  if (!enabled) return;
  docker('rm', '-f', CTR);
  docker('volume', 'rm', '-f', VOLUME, BARE);
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!enabled)('node volume for a vibem uid other than 1000 (task VM-293)', () => {
  it('without preparing it the volume belongs to the image uid 1000, and uid 988 cannot write it', () => {
    expect(docker('volume', 'create', BARE).status).toBe(0);
    const res = docker(
      'run',
      '--rm',
      '--memory',
      '64m',
      '--user',
      '988:977',
      '--entrypoint',
      'sh',
      '-v',
      `${BARE}:/data`,
      IMAGE,
      '-c',
      'stat -c %u /data; touch /data/node.json',
    );
    expect(res.stdout.trim()).toBe('1000');
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/Permission denied/);
  });

  it('the script hands the volume to vibem; the node gets past /data to its join', () => {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const fake = (name: string, body: string) =>
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    fake('id', 'case "$1" in -g) echo 977 ;; *) echo 988 ;; esac');
    fake('useradd', 'exit 0');
    fake('stat', 'echo 999');
    const env = join(dir, 'probe.env');
    // Nothing listens there: the join fails at the connection, after the node checked it can write /data.
    writeFileSync(env, 'VIBEM_MASTER=http://127.0.0.1:9\n');
    const data = '/var/lib/vibemachine/node';
    const script = nodeServiceScript({ image: IMAGE, token: 'vbm_it_not_a_token', name: 'vm293', caFingerprint: null })
      .replace('. /etc/vibemachine/probe.env', `. '${env}'`)
      .replace(`mkdir -p ${data} && chown vibem: ${data}`, 'true')
      .replaceAll('vibem-node-data', VOLUME)
      .replace('docker rm -f vibem-node ', `docker rm -f ${CTR} `)
      .replace('--name vibem-node --restart unless-stopped', `--name ${CTR} --restart no`)
      .replace(' -v /var/run/docker.sock:/var/run/docker.sock', '')
      .replace(`-v ${data}:${data} `, '')
      .replace(`VIBEM_NODE_DATA=${data}`, 'VIBEM_NODE_DATA=/data/node-data');
    const res = spawnSync('sh', ['-c', script], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
      timeout: 180_000,
    });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(docker('wait', CTR).stdout.trim()).not.toBe('0');
    const logs = docker('logs', CTR);
    const out = logs.stdout + logs.stderr;
    expect(out).not.toMatch(/EACCES|cannot write/);
    expect(out).toMatch(/join failed/);
    // The node ran as 988:977 and the volume is theirs, also when it is mounted again while still empty.
    expect(execFileSync('docker', ['inspect', '-f', '{{.Config.User}}', CTR], { encoding: 'utf8' }).trim()).toBe(
      '988:977',
    );
    const owner = docker(
      'run',
      '--rm',
      '--memory',
      '64m',
      '--user',
      '988:977',
      '--entrypoint',
      'sh',
      '-v',
      `${VOLUME}:/data:nocopy`,
      IMAGE,
      '-c',
      'stat -c %u:%g /data && touch /data/node.json',
    );
    expect(owner.status, owner.stderr).toBe(0);
    expect(owner.stdout.trim()).toBe('988:977');
  }, 240_000);
});
