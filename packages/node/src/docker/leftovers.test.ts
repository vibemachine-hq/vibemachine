// Docker leftovers (VM-3077): what counts as one on a machine that is used for other things too, and what a removal takes.
import { describe, expect, it } from 'vitest';
import { BuildHolds } from './build-holds.js';
import { DockerLeftovers, DOCKER_DF_MAX_AGE_MS, dockerUsage, type SystemDf } from './leftovers.js';

const NOW = Date.parse('2026-12-27T20:00:00Z');
const MB = 1024 * 1024;
const OLD = NOW / 1000 - 14 * 86_400;
const FRESH = NOW / 1000 - 3600;
const iso = (s: number) => new Date(s * 1000).toISOString();
const hex = (c: string) => c.repeat(64);
const id = (c: string) => `sha256:${hex(c)}`;

const image = (c: string, over: object = {}) => ({
  Id: id(c),
  RepoTags: ['<none>:<none>'],
  RepoDigests: ['<none>@<none>'],
  Created: OLD,
  Size: 100 * MB,
  SharedSize: 40 * MB,
  Labels: null,
  ...over,
});
const step = (name: string, over: object = {}) => ({
  Id: name,
  Names: [`/${name}`],
  Image: id('5'),
  ImageID: id('5'),
  Command: '/bin/sh -c make',
  State: 'exited',
  Created: OLD,
  SizeRw: 2000 * MB,
  Labels: {},
  Mounts: [],
  ...over,
});
const volume = (c: string, over: object = {}) => ({
  Name: hex(c),
  Driver: 'local',
  CreatedAt: iso(OLD),
  Labels: null,
  UsageData: { RefCount: 0, Size: MB },
  ...over,
});
const cache = (ID: string, over: object = {}) => ({
  ID,
  Description: `mount / from exec ${ID}`,
  InUse: false,
  Shared: false,
  Size: 10 * MB,
  CreatedAt: iso(OLD),
  LastUsedAt: iso(OLD),
  ...over,
});

function setup(
  df: SystemDf,
  opts: { config?: Record<string, string>; api?: string; fail?: Record<string, number> } = {},
) {
  const calls: string[] = [];
  let now = NOW;
  const holds = new BuildHolds();
  const engine = {
    json: <T>(method: string, path: string): Promise<T> => {
      calls.push(`${method} ${decodeURIComponent(path)}`);
      const answer = (v: unknown) => Promise.resolve(structuredClone(v) as T);
      if (path === '/version') return answer({ ApiVersion: opts.api ?? '1.45' });
      if (path.endsWith('/system/df')) return answer(df);
      const inspect = /^\/containers\/([^/]+)\/json$/.exec(path);
      if (inspect) return answer({ Config: { Image: opts.config?.[inspect[1]!] ?? id('5') } });
      if (path.startsWith('/build/prune')) {
        df.BuildCache = [];
        return answer({ CachesDeleted: ['a', 'b'], SpaceReclaimed: 20 * MB });
      }
      const target = decodeURIComponent(path.split('/')[2]!.split('?')[0]!);
      const status = opts.fail?.[target];
      if (status) return Promise.reject(Object.assign(new Error(`DELETE ${path}: in use`), { status }));
      df.Images = df.Images?.filter((i) => i.Id !== target);
      df.Containers = df.Containers?.filter((c) => c.Id !== target);
      df.Volumes = df.Volumes?.filter((v) => v.Name !== target);
      return answer(undefined);
    },
  };
  const leftovers = new DockerLeftovers({ engine: engine as never, holds, now: () => now });
  const group = async (kind: string) =>
    (await leftovers.run({ dry_run: true, kinds: [] })).groups.find((g) => g.kind === kind)!;
  return { leftovers, calls, holds, group, tick: (ms: number) => (now += ms) };
}

describe('Docker leftovers', () => {
  it('lists the four kinds apart, with sizes, and deletes nothing', async () => {
    const t = setup({
      Images: [image('a'), image('b', { Size: 540 * MB })],
      Containers: [step('loving_lamarr')],
      Volumes: [volume('1'), volume('2')],
      BuildCache: [cache('x'), cache('y', { Shared: true })],
    });
    const r = await t.leftovers.run({ dry_run: true, kinds: [] });
    expect(r.groups.map((g) => [g.kind, g.count, g.size_mb, g.recent, g.blocked])).toEqual([
      ['containers', 1, 2000, 0, null],
      ['images', 2, 560, 0, null],
      ['build_cache', 2, 10, 0, null],
      ['volumes', 2, 2, 0, null],
    ]);
    // Largest first.
    expect(r.groups[1]!.items.map((i) => i.label)).toEqual(['b'.repeat(12), 'a'.repeat(12)]);
    expect(t.calls.filter((c) => !c.startsWith('GET'))).toEqual([]);
  });

  it('images: not one with a name, a digest, a label, a container or a live run; young ones stay', async () => {
    const t = setup({
      Images: [
        image('a'),
        image('b', { RepoTags: ['postgres:16'] }),
        image('c', { RepoDigests: [`postgres@${id('c')}`] }),
        image('d', { Labels: { 'vibem.managed': 'true' } }),
        image('e', { Labels: { 'org.opencontainers.image.title': 'vibemachine-run' } }),
        image('f'),
        image('0'),
        image('1', { Created: FRESH }),
      ],
      Containers: [step('user', { Image: 'web:1', ImageID: id('f') })],
    });
    t.holds.hold('RUN', '0'.repeat(12), true);
    const g = await t.group('images');
    expect(g.items.map((i) => i.target)).toEqual([id('a')]);
    expect(g.recent).toBe(1);
  });

  it('images: none while a build step runs', async () => {
    const df = { Images: [image('a')], Containers: [step('busy_bee', { State: 'running', Created: FRESH })] };
    const t = setup(df);
    expect(await t.group('images')).toMatchObject({ count: 0, blocked: 'a build is running (container busy_bee)' });
    const r = await t.leftovers.run({ dry_run: false, kinds: ['images', 'containers'] });
    expect(r.removed.map((x) => x.count)).toEqual([0, 0]);
    expect(t.calls.filter((c) => c.startsWith('DELETE'))).toEqual([]);
  });

  it('containers: only build steps, not what a user ran', async () => {
    const t = setup(
      {
        Containers: [
          step('step'),
          step('named', { Image: 'busybox:1' }),
          // Its tag moved on: the listing shows an id, its own config the name.
          step('retagged'),
          step('compose', { Labels: { 'com.docker.compose.project': 'shop' } }),
          step('bind', { Mounts: [{ Type: 'bind', Name: '' }] }),
          step('data', { Mounts: [{ Type: 'volume', Name: 'pgdata' }] }),
          step('ours', { Labels: { 'vibem.run': 'R' } }),
          step('young', { Created: FRESH }),
        ],
      },
      { config: { retagged: 'busybox:1' } },
    );
    const g = await t.group('containers');
    expect(g.items.map((i) => i.target)).toEqual(['step']);
    expect(g.recent).toBe(1);
  });

  it('volumes: only unused ones without a name; cache: none in use, age by last use', async () => {
    const t = setup({
      Volumes: [
        volume('1'),
        volume('2', { Name: 'pgdata' }),
        volume('3', { UsageData: { RefCount: 1, Size: MB } }),
        volume('4', { UsageData: null }),
        volume('5', { Labels: { 'vibem.managed': 'true' } }),
        volume('6', { CreatedAt: undefined }),
      ],
      BuildCache: [cache('x'), cache('used', { InUse: true }), cache('warm', { LastUsedAt: iso(FRESH) })],
    });
    expect((await t.group('volumes')).items.map((i) => i.target)).toEqual([hex('1')]);
    expect(await t.group('build_cache')).toMatchObject({ count: 1, recent: 1 });
  });

  it('removes only the chosen kinds, forces nothing and lists what is left', async () => {
    const t = setup(
      {
        LayersSize: 500 * MB,
        Images: [image('a'), image('b')],
        Containers: [step('s')],
        Volumes: [volume('1')],
        BuildCache: [cache('x')],
      },
      { fail: { [id('b')]: 409 } },
    );
    const r = await t.leftovers.run({ dry_run: false, kinds: ['images', 'build_cache'] });
    expect(r.removed).toEqual([
      { kind: 'images', count: 1, freed_mb: 60, failed: 1, error: 'in use' },
      { kind: 'build_cache', count: 2, freed_mb: 20, failed: 0 },
    ]);
    expect(t.calls.filter((c) => !c.startsWith('GET'))).toEqual([
      `DELETE /images/${id('a')}`,
      `DELETE /images/${id('b')}`,
      'POST /build/prune?all=true&filters={"until":{"24h":true}}',
    ]);
    expect(r.groups.map((g) => g.count)).toEqual([1, 1, 0, 1]);
    expect(r.before_mb - r.after_mb).toBe(10);
  });
});

describe('Docker use as docker system df counts it', () => {
  const df: SystemDf = {
    LayersSize: 300 * MB,
    Images: [image('a')],
    Containers: [step('s', { SizeRw: 5 * MB }), step('t', { SizeRw: undefined })],
    Volumes: [volume('1', { UsageData: { RefCount: 1, Size: 7 * MB } }), volume('2', { UsageData: { Size: -1 } })],
    BuildCache: [cache('x'), cache('y', { Shared: true })],
  };

  it('counts layers once and cache shared with images not at all', () => {
    expect(dockerUsage(df)).toEqual({
      images_mb: 300,
      containers_mb: 5,
      volumes_mb: 7,
      build_cache_mb: 10,
      total_mb: 322,
    });
  });

  it('measures in the background and reuses the answer', async () => {
    const t = setup(df);
    const asked = () => t.calls.filter((c) => c.endsWith('/system/df')).length;
    expect(t.leftovers.usage()).toBeUndefined();
    t.leftovers.usage();
    await expect.poll(() => t.leftovers.usage()?.total_mb).toBe(322);
    expect(asked()).toBe(1);
    t.tick(DOCKER_DF_MAX_AGE_MS);
    expect(t.leftovers.usage()?.total_mb).toBe(322);
    await expect.poll(asked).toBe(2);
  });

  it('asks a newer Docker for the API that still has these lists', async () => {
    const t = setup(df, { api: '1.52' });
    await t.group('images');
    expect(t.calls).toContain('GET /v1.51/system/df');
  });
});
