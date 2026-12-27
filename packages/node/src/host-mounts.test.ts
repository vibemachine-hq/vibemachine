// Mount sources of a containerised node (task VM-3074): looked up on the Docker host. The fake Docker runs the lookup
// script for real, with a temp dir as the host's `/`.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HostInspectDocker } from './host-inspect.js';
import { HostMountSources, MOUNT_PRESENCE_TTL_MS, MountPresence } from './host-mounts.js';
import { checkNodeMounts, type NodeMountFs } from './node-mounts.js';

let host: string;
beforeEach(() => {
  host = mkdtempSync(join(tmpdir(), 'vibem-host-'));
});
afterEach(() => rmSync(host, { recursive: true, force: true }));

const dir = (path: string) => mkdirSync(join(host, path), { recursive: true });
const link = (to: string, path: string) => symlinkSync(to, join(host, path));

interface Body {
  Image: string;
  User: string;
  Entrypoint: string[];
  Cmd: string[];
  HostConfig: { Binds: string[]; CapDrop: string[]; CapAdd?: string[] };
}

function fakeDocker(mounts: object[] = [], fail?: string) {
  const created: Body[] = [];
  let out = '';
  const docker: HostInspectDocker = {
    json: <T>(method: string, path: string, body?: unknown) => {
      if (path === '/containers/self/json') return Promise.resolve({ Image: 'sha256:node', Mounts: mounts } as T);
      if (path.startsWith('/containers/create')) {
        if (fail) return Promise.reject(new Error(fail));
        const b = body as Body;
        created.push(b);
        out = execFileSync(
          process.execPath,
          b.Cmd.map((a) => (a === '/host' ? host : a)),
          { encoding: 'utf8' },
        );
        return Promise.resolve({ Id: 'c1' } as T);
      }
      return Promise.resolve((path.endsWith('/wait') ? { StatusCode: 0 } : undefined) as T);
    },
    logsSplit: () => Promise.resolve({ stdout: out, stderr: '', truncated: false }),
  };
  return { docker, created };
}

/** The node's container has nothing of the host. */
const emptyFs: NodeMountFs = {
  realpath: () => Promise.reject(new Error('ENOENT')),
  isDirectoryOrFile: () => Promise.resolve(false),
  entries: () => Promise.resolve([]),
};
const DATA = '/var/lib/vibemachine/node';

/** The problem per source, null = it would be mounted. */
async function check(sources: string[], docker: HostInspectDocker, ownFs = emptyFs) {
  const hostMounts = new HostMountSources({ docker, selfContainer: 'self', privateDirs: [DATA, '/data'], ownFs });
  const r = await checkNodeMounts(
    sources.map((source, i) => ({ source, target: `/mounted/${i}`, readonly: true, required: false })),
    { dataDir: DATA, view: (s) => hostMounts.view(s) },
  );
  return Object.fromEntries(sources.map((s) => [s, r.skipped.find((x) => x.source === s)?.problem ?? null]));
}

describe('HostMountSources', () => {
  it('finds what the host has, reports what it has not, in one confined container of the node image', async () => {
    dir('srv/gamedata');
    writeFileSync(join(host, 'srv/file.bin'), 'x');
    const { docker, created } = fakeDocker();
    expect(await check(['/srv/gamedata', '/srv/file.bin', '/srv/gone', '/srv/file.bin/x'], docker)).toEqual({
      '/srv/gamedata': null,
      '/srv/file.bin': null,
      '/srv/gone': 'source /srv/gone is missing on this node',
      '/srv/file.bin/x': 'source /srv/file.bin/x is missing on this node',
    });
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      Image: 'sha256:node',
      User: '0:0',
      Entrypoint: ['node'],
      HostConfig: { Binds: ['/:/host:ro'], CapDrop: ['ALL'], CapAdd: ['DAC_READ_SEARCH'] },
    });
  });

  it('follows links on the host: allowed targets pass, /etc, logins and link loops do not', async () => {
    dir('mnt/disk/games');
    dir('etc/ssl');
    dir('srv/me/.claude');
    link('/mnt/disk', 'srv/abs');
    link('../mnt/disk/games', 'srv/rel');
    link('/etc/ssl', 'srv/ssl');
    link('/srv/loop', 'srv/loop');
    const r = await check(['/srv/abs/games', '/srv/rel', '/srv/ssl', '/srv/me', '/srv/loop'], fakeDocker().docker);
    expect(r).toMatchObject({ '/srv/abs/games': null, '/srv/rel': null });
    expect(r['/srv/ssl']).toMatch(/resolves to \/etc\/ssl: .*forbidden/);
    expect(r['/srv/me']).toMatch(/holds \.claude/);
    expect(r['/srv/loop']).toMatch(/missing/);
  });

  it("never mounts the node's data dir or the master's by their host paths", async () => {
    dir('home/vibe/node/cache');
    dir('home/vibe/games');
    dir('srv/master/db');
    dir('var/lib/vibemachine');
    link('/home/vibe/node', 'var/lib/vibemachine/node');
    const { docker } = fakeDocker([
      { Type: 'bind', Source: DATA, Destination: DATA },
      { Type: 'bind', Source: '/srv/master', Destination: '/data' },
    ]);
    const r = await check(['/home/vibe/node/cache', '/srv/master/db', '/srv', '/home/vibe/games'], docker);
    expect(r['/home/vibe/node/cache']).toMatch(/never mounted/);
    expect(r['/srv/master/db']).toMatch(/never mounted/);
    expect(r['/srv']).toMatch(/never mounted/);
    expect(r['/home/vibe/games']).toBeNull();
  });

  it("Docker Desktop: a path shared with the node's container at the same path counts, one only in the container does not", async () => {
    const ownFs: NodeMountFs = {
      realpath: (p) => Promise.resolve(p),
      isDirectoryOrFile: () => Promise.resolve(true),
      entries: () => Promise.resolve([]),
    };
    const { docker } = fakeDocker([
      { Type: 'bind', Source: '/host_mnt/Users/me/games', Destination: '/Users/me/games' },
      { Type: 'volume', Source: '/var/lib/docker/volumes/x/_data', Destination: '/data' },
    ]);
    const r = await check(['/Users/me/games/one', '/app/master'], docker, ownFs);
    expect(r['/Users/me/games/one']).toBeNull();
    expect(r['/app/master']).toMatch(/missing/);
  });

  it('a host that cannot be read is said so, not "missing"', async () => {
    const r = await check(['/srv/gamedata'], fakeDocker([], 'daemon is busy').docker);
    expect(r['/srv/gamedata']).toMatch(/could not be checked on the host: .*daemon is busy/);
  });
});

describe('MountPresence (heartbeat)', () => {
  it('asks for all sources at once, reuses the result, and renews it in the background', async () => {
    let now = 0;
    let missing = true;
    const asked: string[][] = [];
    const p = new MountPresence(
      (sources) => {
        asked.push(sources);
        return Promise.resolve(new Map(sources.map((s) => [s, s === '/b' && missing ? 'gone' : null])));
      },
      undefined,
      () => now,
    );
    const beat = () => Promise.all(['/a', '/b'].map((s) => p.problem(s)));
    expect(await beat()).toEqual([null, 'gone']);
    missing = false;
    expect(await beat()).toEqual([null, 'gone']);
    expect(asked).toEqual([['/a', '/b']]);
    now += MOUNT_PRESENCE_TTL_MS;
    await beat();
    expect(await beat()).toEqual([null, null]);
    expect(asked).toHaveLength(2);
  });

  it('a failed lookup is unknown, or the last result', async () => {
    let now = 0;
    let fail = true;
    const p = new MountPresence(
      (s) => (fail ? Promise.reject(new Error('docker away')) : Promise.resolve(new Map(s.map((x) => [x, null])))),
      undefined,
      () => now,
    );
    expect(await p.problem('/a')).toBeUndefined();
    fail = false;
    expect(await p.problem('/a')).toBeNull();
    fail = true;
    now += MOUNT_PRESENCE_TTL_MS;
    await p.problem('/a');
    expect(await p.problem('/a')).toBeNull();
  });
});
