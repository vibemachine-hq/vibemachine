// A machine that was a node before joins again (VM-2465): the kept volume holds the old node's node.json, and the
// provisioning's node-service step, or another join token in the container's environment, replaces that identity; a
// restart with the same token does not. The real script and the real entrypoint.sh, with stand-ins for docker, node and
// the root commands.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nodeServiceScript } from './provision-agent.js';

const ENTRYPOINT = resolve(import.meta.dirname, '../../../../images/vibemachine/entrypoint.sh');
let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'vibem-rejoin-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const stub = (name: string, body: string) => {
  writeFileSync(join(dir, 'bin', name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, 'bin', name), 0o755);
};

/** Runs the node-service step on a machine; returns the commands the node container's `node` got. */
function nodeService(kept: Record<string, unknown> | null): string[] {
  for (const d of ['bin', 'etc', 'volume', 'data']) mkdirSync(join(dir, d));
  if (kept) writeFileSync(join(dir, 'volume', 'node.json'), JSON.stringify(kept));
  writeFileSync(join(dir, 'etc', 'probe.env'), 'VIBEM_MASTER=https://192.0.2.10:3100\n');
  writeFileSync(join(dir, 'passwd'), `vibem:x:${process.getuid!()}:${process.getgid!()}::/tmp:/bin/sh\n`);
  writeFileSync(join(dir, 'group'), `vibem:x:${process.getgid!()}:\n`);
  const log = join(dir, 'node.log');
  stub('node', `echo "$*" >> ${log}`);
  for (const c of ['chown', 'useradd', 'curl']) stub(c, 'exit 0');
  stub('id', 'echo 1000');
  stub('stat', 'echo 999');
  // `docker run -d … --name vibem-node … <image>` runs the image's entrypoint with its -e variables; /data = the volume.
  stub(
    'docker',
    [
      'case "$1 $2" in "run -d") ;; *) exit 0 ;; esac',
      'set -- "$@" end; envs=',
      'while [ "$1" != end ]; do if [ "$1" = -e ]; then export "$2"; shift; fi; shift; done',
      `export HOME=${dir}/volume VIBEM_NODE_CONFIG=${dir}/volume/node.json VIBEM_NODE_SPOOL_DIR=${dir}/volume/spool`,
      `export VIBEM_PASSWD_FILE=${dir}/passwd VIBEM_GROUP_FILE=${dir}/group`,
      `exec sh ${ENTRYPOINT}`,
    ].join('\n'),
  );
  const script = nodeServiceScript({
    image: 'vibemachine:dev',
    token: 'new-join-token',
    name: 'box',
    caFingerprint: 'sha256:aa',
  }) // secret-scan: allow (fake)
    .replaceAll('/var/lib/vibemachine/node', join(dir, 'data'))
    .replaceAll('/etc/vibemachine', join(dir, 'etc'));
  execFileSync('sh', ['-c', script], { env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}` }, stdio: 'pipe' });
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((l) => l.replace(/^\S*bin\.js /, ''));
}

const JOIN = 'join --master https://192.0.2.10:3100 --name box';

it('control: a fresh machine joins, then runs', () => {
  expect(nodeService(null)).toEqual([JOIN, 'run']);
});

it('a machine whose node was removed joins again with its new token', () => {
  const old = { master: 'https://192.0.2.10:3100', name: 'box', node_id: 'OLD', token: 'revoked' };
  expect(nodeService(old)).toEqual([JOIN, 'run']);
});

describe('the entrypoint with a stored identity', () => {
  const sha = (t: string) => createHash('sha256').update(t).digest('hex');
  /** Starts the container's entrypoint; the commands its `node` got. */
  function start(stored: Record<string, unknown>, env: Record<string, string>): string[] {
    mkdirSync(join(dir, 'bin'));
    const log = join(dir, 'node.log');
    stub('node', `echo "$*" >> ${log}`);
    writeFileSync(join(dir, 'node.json'), JSON.stringify(stored, null, 2));
    execFileSync('sh', [ENTRYPOINT], {
      env: {
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        HOME: dir,
        VIBEM_ROLE: 'node',
        VIBEM_NODE_CONFIG: join(dir, 'node.json'),
        VIBEM_MASTER_URL: 'https://192.0.2.10:3100',
        ...env,
      },
      stdio: 'pipe',
    });
    return readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((l) => l.replace(/^\S*bin\.js /, '').split(' ')[0]!);
  }
  const node = { master: 'https://192.0.2.10:3100', name: 'box', node_id: 'A', token: 't' };

  it.each([
    ['the same token', { ...node, join_token_sha256: sha('one') }, { VIBEM_JOIN_TOKEN: 'one' }, ['run']],
    [
      'the same token of the provisioning step',
      { ...node, join_token_sha256: sha('one') },
      { VIBEM_JOIN_TOKEN: 'one', VIBEM_JOIN_NEW: '1' },
      ['run'],
    ],
    ['another token', { ...node, join_token_sha256: sha('one') }, { VIBEM_JOIN_TOKEN: 'two' }, ['join', 'run']],
    ['no token', { ...node, join_token_sha256: sha('one') }, {}, ['run']],
    ['an identity from before the hash', node, { VIBEM_JOIN_TOKEN: 'one' }, ['run']],
  ] as const)('%s', (_name, stored, env, expected) => {
    expect(start(stored, env)).toEqual(expected);
  });
});
