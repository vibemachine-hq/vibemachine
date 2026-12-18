import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  activeSkip,
  isSkipped,
  fileStateStore,
  githubReleaseSource,
  isNewer,
  MasterReleaseCheck,
  memoryStateStore,
  newestPrerelease,
  newestStable,
  parseBearerChallenge,
  prereleaseTag,
  type ReleaseSource,
  type SourceCommit,
  type UpdatesConfig,
} from './release-check.js';

const T0 = Date.parse('2026-12-08T12:00:00Z');
const SHA = (c: string) => c.repeat(40).slice(0, 40);

function fakeSource(over: Partial<ReleaseSource> = {}): ReleaseSource & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    tags: async () => (
      calls.push('tags'),
      ['v0.4.0', 'v0.5.0', 'v0.10.0-rc.1', 'latest', 'main', `sha-${SHA('b').slice(0, 8)}`]
    ),
    release: async (tag) => (
      calls.push(`release ${tag}`),
      {
        notes: `## ${tag}\n- fixes`,
        url: `https://github.com/x/y/releases/tag/${tag}`,
        published_at: '2026-12-08T10:00:00Z',
        commit: null,
      }
    ),
    commit: async (ref) => (calls.push(`commit ${ref}`), null),
    compare: async () => null,
    ...over,
  };
}

function checker(opts: {
  source?: ReleaseSource | null;
  config?: Partial<UpdatesConfig>;
  build?: { version: string; commit: string | null };
  now?: () => number;
}) {
  const config: UpdatesConfig = {
    check: true,
    channel: 'stable',
    interval_hours: 6,
    command: null,
    ...opts.config,
  };
  const store = memoryStateStore();
  const onChange = vi.fn();
  const c = new MasterReleaseCheck({
    config: () => config,
    source: opts.source === undefined ? fakeSource() : opts.source,
    store,
    build: opts.build ?? { version: '0.4.0', commit: SHA('a') },
    now: opts.now ?? (() => T0),
    onChange,
  });
  return { c, config, store, onChange };
}

describe('newestStable / isNewer', () => {
  it('takes the highest vX.Y.Z and ignores pre-releases and moving tags', () => {
    expect(newestStable(['v0.9.0', 'v0.10.0', 'v0.10.0-rc.1', 'latest', 'main', 'sha-1234abcd'])).toEqual({
      tag: 'v0.10.0',
      version: '0.10.0',
    });
    expect(newestStable(['main', 'latest'])).toBeNull();
  });

  it('compares by version; build metadata is ignored', () => {
    const stable = {
      version: '0.5.0',
      tag: 'v0.5.0',
      channel: 'stable' as const,
      kind: 'release' as const,
      nightly: null,
      commit: null,
      published_at: null,
      notes: null,
      url: null,
    };
    expect(isNewer(stable, null, { version: '0.4.0', commit: null })).toBe(true);
    expect(isNewer(stable, null, { version: '0.5.0', commit: null })).toBe(false);
    const nightly = {
      ...stable,
      version: '0.5.1-nightly.20261209',
      tag: '0.5.1-nightly.20261209',
      channel: 'prerelease' as const,
      kind: 'nightly' as const,
      nightly: '2026-12-09',
    };
    // A nightly is newer than the release it follows and older than the next one.
    expect(isNewer(nightly, null, { version: '0.5.0', commit: SHA('a') })).toBe(true);
    expect(isNewer(nightly, null, { version: '0.5.1-nightly.20261208+aaaaaaaa', commit: SHA('a') })).toBe(true);
    expect(isNewer(nightly, null, { version: '0.5.1-nightly.20261209+bbbbbbbb', commit: SHA('b') })).toBe(false);
    expect(isNewer(nightly, null, { version: '0.5.1', commit: null })).toBe(false);
    // A later pre-release of the same day (VM-1949): newer than the day's first, older than the next day's.
    const later = { ...nightly, version: '0.5.1-nightly.20261209.1', tag: '0.5.1-nightly.20261209.1' };
    expect(isNewer(later, null, { version: '0.5.1-nightly.20261209+bbbbbbbb', commit: SHA('b') })).toBe(true);
    expect(isNewer(later, null, { version: '0.5.1-nightly.20261209.1+cccccccc', commit: SHA('c') })).toBe(false);
    expect(isNewer(later, null, { version: '0.5.1-nightly.20261210+dddddddd', commit: SHA('d') })).toBe(false);
    const tenth = { ...nightly, version: '0.5.1-nightly.20261209.10', tag: '0.5.1-nightly.20261209.10' };
    expect(isNewer(tenth, null, { version: '0.5.1-nightly.20261209.9+eeeeeeee', commit: SHA('e') })).toBe(true);
  });
});

describe('skip this version (VM-2125)', () => {
  const build = { version: '0.5.0', commit: null };
  const rel = (version: string) => ({ version });
  it('a release up to the skipped version is skipped; a newer one is not', () => {
    expect(isSkipped(rel('0.5.1'), '0.5.1')).toBe(true);
    expect(isSkipped(rel('0.5.1'), '0.5.2')).toBe(true);
    expect(isSkipped(rel('0.5.2'), '0.5.1')).toBe(false);
    expect(isSkipped(rel('0.5.1'), null)).toBe(false);
    expect(isSkipped(null, '0.5.1')).toBe(false);
    // Nightlies: a later day (or a later build of the same day) is newer.
    expect(isSkipped(rel('0.5.1-nightly.20261210'), '0.5.1-nightly.20261209')).toBe(false);
    expect(isSkipped(rel('0.5.1-nightly.20261209.1'), '0.5.1-nightly.20261209')).toBe(false);
    expect(isSkipped(rel('0.5.1-nightly.20261209'), '0.5.1-nightly.20261209')).toBe(true);
  });
  it('the running build reaching the skipped version spends the skip', () => {
    expect(activeSkip('0.5.1', build)).toBe('0.5.1');
    expect(activeSkip('0.5.0', build)).toBeNull();
    expect(activeSkip('0.4.9', build)).toBeNull();
    expect(activeSkip(null, build)).toBeNull();
    expect(
      activeSkip('0.5.1-nightly.20261209', { version: '0.5.1-nightly.20261209+1a2b3c4d', commit: null }),
    ).toBeNull();
  });
});

describe('the prerelease channel (VM-1360)', () => {
  it('knows releases, release candidates and nightlies; other tags are not releases', () => {
    expect(prereleaseTag('v0.6.0')).toEqual({ tag: 'v0.6.0', version: '0.6.0', kind: 'release', nightly: null });
    expect(prereleaseTag('v0.6.0-rc.2')).toMatchObject({ version: '0.6.0-rc.2', kind: 'rc' });
    expect(prereleaseTag('0.6.1-nightly.20261209')).toEqual({
      tag: '0.6.1-nightly.20261209',
      version: '0.6.1-nightly.20261209',
      kind: 'nightly',
      nightly: '2026-12-09',
    });
    expect(prereleaseTag('0.6.1-nightly.20261209.2')).toEqual({
      tag: '0.6.1-nightly.20261209.2',
      version: '0.6.1-nightly.20261209.2',
      kind: 'nightly',
      nightly: '2026-12-09',
    });
    for (const t of [
      'nightly',
      'latest',
      'main',
      'sha-1234abcd',
      'v0.6.0-beta.1',
      '0.6.0',
      'v0.6.0-nightly.20261209',
      '0.6.1-nightly.20261209.0',
      '0.6.1-nightly.20261209.x',
    ])
      expect(prereleaseTag(t), t).toBeNull();
  });

  it('the newest by semver: never older than the newest release, rc above its own nightlies', () => {
    const v = (tags: string[]) => newestPrerelease(tags)?.tag;
    expect(v(['v0.5.0', '0.5.1-nightly.20261209', '0.5.1-nightly.20261210', 'nightly', 'sha-1234abcd'])).toBe(
      '0.5.1-nightly.20261210',
    );
    // The release that follows the nightlies wins over them.
    expect(v(['v0.5.0', '0.5.1-nightly.20261210', 'v0.5.1'])).toBe('v0.5.1');
    // A release candidate is newer than the nightlies of its version (semver: nightly < rc), older than the release.
    expect(v(['v0.5.0', '0.6.0-nightly.20261211', 'v0.6.0-rc.1'])).toBe('v0.6.0-rc.1');
    expect(v(['v0.6.0-rc.1', 'v0.6.0-rc.10', 'v0.6.0-rc.2'])).toBe('v0.6.0-rc.10');
    expect(v(['v0.6.0-rc.2', 'v0.6.0'])).toBe('v0.6.0');
    // Dates compare as numbers, across months and years.
    expect(v(['0.5.1-nightly.20261231', '0.5.1-nightly.20270101'])).toBe('0.5.1-nightly.20270101');
    // Later pre-releases of one day (VM-1949): after the day's first, before the next day's, N as a number.
    expect(v(['0.5.1-nightly.20261214', '0.5.1-nightly.20261214.1'])).toBe('0.5.1-nightly.20261214.1');
    expect(v(['0.5.1-nightly.20261214.1', '0.5.1-nightly.20261215'])).toBe('0.5.1-nightly.20261215');
    expect(v(['0.5.1-nightly.20261214.9', '0.5.1-nightly.20261214.10'])).toBe('0.5.1-nightly.20261214.10');
    expect(v(['main', 'latest'])).toBeUndefined();
  });

  it('a nightly without pre-release notes: its commit from its own tag, notes from the compare, the date', async () => {
    const compare = vi.fn(async () => ({
      status: 'ahead' as const,
      commits: [
        { sha: SHA('d'), message: 'feat: older', date: null, url: null },
        { sha: SHA('b'), message: 'fix(web): a fix (VM-1)', date: null, url: null },
      ],
      url: 'https://github.com/x/y/compare/a...b',
    }));
    const commit = vi.fn(async (): Promise<SourceCommit> => ({
      sha: SHA('b'),
      message: 'fix(web): a fix (VM-1)\n\nbody',
      date: '2026-12-09T01:10:00Z',
      url: 'https://github.com/x/y/commit/b',
    }));
    const { c } = checker({
      config: { channel: 'prerelease' },
      source: fakeSource({
        tags: async () => ['v0.5.0', '0.5.1-nightly.20261208', '0.5.1-nightly.20261209', 'sha-bbbbbbbb'],
        // No GitHub pre-release of the nightly (yet).
        release: async () => null,
        commit,
        compare,
      }),
      build: { version: '0.5.0+aaaaaaaa', commit: SHA('a') },
    });
    const s = await c.check();
    // The nightly's own immutable tag, never a moving `nightly` tag (VM-1588).
    expect(commit).toHaveBeenCalledWith('0.5.1-nightly.20261209');
    expect(commit).not.toHaveBeenCalledWith('nightly');
    expect(compare).toHaveBeenCalledWith(SHA('a'), SHA('b'));
    expect(s.latest).toMatchObject({
      version: '0.5.1-nightly.20261209',
      tag: '0.5.1-nightly.20261209',
      channel: 'prerelease',
      kind: 'nightly',
      nightly: '2026-12-09',
      commit: SHA('b'),
      url: 'https://github.com/x/y/compare/a...b',
    });
    expect(s.latest?.notes).toBe('- fix(web): a fix (VM-1) (bbbbbbbb)\n- feat: older (dddddddd)');
    expect(c.available()?.tag).toBe('0.5.1-nightly.20261209');
  });

  it('a nightly with a GitHub pre-release shows its notes: the changes since the previous pre-release (VM-1477)', async () => {
    const source = fakeSource({
      tags: async () => ['v0.5.0', '0.5.1-nightly.20261209', '0.5.1-nightly.20261210'],
      commit: async (ref) =>
        ref === '0.5.1-nightly.20261210' ? { sha: SHA('c'), message: 'x', date: null, url: null } : null,
      compare: vi.fn(async () => null),
    });
    const { c } = checker({ config: { channel: 'prerelease' }, source, build: { version: '0.5.0', commit: SHA('a') } });
    const s = await c.check();
    expect(s.latest).toMatchObject({
      tag: '0.5.1-nightly.20261210',
      kind: 'nightly',
      nightly: '2026-12-10',
      commit: SHA('c'),
      notes: '## 0.5.1-nightly.20261210\n- fixes',
      url: 'https://github.com/x/y/releases/tag/0.5.1-nightly.20261210',
      published_at: '2026-12-08T10:00:00Z',
    });
    expect(source.calls).toContain('release 0.5.1-nightly.20261210');
    expect(source.compare).not.toHaveBeenCalled();
  });

  it('a release candidate on prerelease has its GitHub release; stable never offers it', async () => {
    const tags = async () => ['v0.5.0', 'v0.6.0-rc.1', '0.5.1-nightly.20261209'];
    const pre = checker({ config: { channel: 'prerelease' }, source: fakeSource({ tags }) });
    expect((await pre.c.check()).latest).toMatchObject({
      tag: 'v0.6.0-rc.1',
      kind: 'rc',
      channel: 'prerelease',
      notes: '## v0.6.0-rc.1\n- fixes',
    });
    const stable = checker({ source: fakeSource({ tags }) });
    expect((await stable.c.check()).latest).toMatchObject({ tag: 'v0.5.0', kind: 'release', channel: 'stable' });
  });

  it('the old channel name main is read as prerelease', async () => {
    const { c } = checker({ config: { channel: 'main' }, source: fakeSource({ tags: async () => ['v0.5.0'] }) });
    expect((await c.check()).channel).toBe('prerelease');
    expect(c.available()?.tag).toBe('v0.5.0');
    expect(c.due()).toBe(false);
  });
});

describe('MasterReleaseCheck', () => {
  it('finds a newer stable release with its notes and tells the digest', async () => {
    const { c, onChange } = checker({});
    const s = await c.check();
    expect(s.latest).toMatchObject({ version: '0.5.0', tag: 'v0.5.0', channel: 'stable', notes: '## v0.5.0\n- fixes' });
    expect(s.error).toBeNull();
    expect(c.available()?.tag).toBe('v0.5.0');
    expect(onChange).toHaveBeenCalledOnce();
  });

  it('records the image digest of the found tag; the digest of another tag is unknown (VM-62)', async () => {
    const digest = `sha256:${'d'.repeat(64)}`;
    const { c } = checker({ source: fakeSource({ digest: async (tag) => (tag === 'v0.5.0' ? digest : null) }) });
    const s = await c.check();
    expect(s.latest?.digest).toBe(digest);
    expect(c.digestOf('v0.5.0')).toBe(digest);
    expect(c.digestOf('v0.4.0')).toBeNull();
    // A source that cannot tell (or fails) leaves it null; the release is still found.
    const failing = checker({ source: fakeSource({ digest: () => Promise.reject(new Error('503')) }) });
    expect((await failing.c.check()).latest).toMatchObject({ tag: 'v0.5.0', digest: null });
    expect((await checker({}).c.check()).latest?.digest).toBeNull();
  });

  it('offers nothing when the running build is the newest', async () => {
    const { c } = checker({ build: { version: '0.5.0', commit: null } });
    await c.check();
    expect(c.state().latest?.tag).toBe('v0.5.0');
    expect(c.available()).toBeNull();
  });

  it('keeps the earlier find when a check fails, with the error', async () => {
    let fail = false;
    const source = fakeSource({
      tags: async () => {
        if (fail) throw new Error('ghcr.io answered 503 for the tags of vibemachine-hq/vibemachine');
        return ['v0.5.0'];
      },
    });
    const { c } = checker({ source });
    await c.check();
    fail = true;
    const s = await c.check();
    expect(s.error).toContain('503');
    expect(c.available()?.tag).toBe('v0.5.0');
  });

  it('without a source the check fails clearly', async () => {
    const { c } = checker({ source: null });
    expect((await c.check()).error).toBe('no release source on this master');
  });

  it('is due at once, then after the interval, and never with the check off', async () => {
    let now = T0;
    const { c, config } = checker({ now: () => now });
    expect(c.due()).toBe(true);
    await c.check();
    expect(c.due()).toBe(false);
    expect(c.nextCheckAt()).toBe('2026-12-08T18:00:00.000Z');
    now = T0 + 6 * 3_600_000;
    expect(c.due()).toBe(true);
    config.check = false;
    expect(c.due()).toBe(false);
    expect(c.nextCheckAt()).toBeNull();
  });

  it('a changed channel hides the old find and is due again', async () => {
    const { c, config } = checker({});
    await c.check();
    config.channel = 'prerelease';
    expect(c.available()).toBeNull();
    expect(c.due()).toBe(true);
  });

  it('one check at a time', async () => {
    const source = fakeSource();
    const { c } = checker({ source });
    await Promise.all([c.check(), c.check()]);
    expect(source.calls.filter((x) => x === 'tags')).toHaveLength(1);
  });

  it('the file store survives a restart', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'vibem-update-check-')), 'update-check.json');
    const store = fileStateStore(file);
    expect(store.read()).toBeNull();
    const c = new MasterReleaseCheck({
      config: () => ({ check: true, channel: 'stable', interval_hours: 6, command: null }),
      source: fakeSource(),
      store,
      build: { version: '0.4.0', commit: null },
      now: () => T0,
    });
    await c.check();
    expect(JSON.parse(readFileSync(file, 'utf8')).latest.tag).toBe('v0.5.0');
    expect(fileStateStore(file).read()?.checked_at).toBe('2026-12-08T12:00:00.000Z');
  });
});

describe('githubReleaseSource', () => {
  it('parses a bearer challenge', () => {
    expect(
      parseBearerChallenge('Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:a/b:pull"'),
    ).toEqual({ realm: 'https://ghcr.io/token', service: 'ghcr.io', scope: 'repository:a/b:pull' });
    expect(parseBearerChallenge('Basic realm="x"')).toBeNull();
  });

  it('lists GHCR tags with an anonymous token, following pages', async () => {
    const seen: string[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push(`${url} ${(init?.headers as Record<string, string>)?.authorization ?? '-'}`);
      if (url.startsWith('https://ghcr.io/token')) return Response.json({ token: 'anon' });
      const auth = (init?.headers as Record<string, string>).authorization;
      if (!auth) {
        return new Response('', {
          status: 401,
          headers: {
            'www-authenticate':
              'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:vibemachine-hq/vibemachine:pull"',
          },
        });
      }
      if (url.includes('last=')) return Response.json({ tags: ['v0.5.0'] });
      return Response.json(
        { tags: ['main', 'v0.4.0'] },
        { headers: { link: '</v2/vibemachine-hq/vibemachine/tags/list?last=v0.4.0&n=1000>; rel="next"' } },
      );
    });
    const tags = await githubReleaseSource({ fetch }).tags();
    expect(tags).toEqual(['main', 'v0.4.0', 'v0.5.0']);
    expect(seen).toEqual([
      'https://ghcr.io/v2/vibemachine-hq/vibemachine/tags/list?n=1000 -',
      'https://ghcr.io/token?service=ghcr.io&scope=repository%3Avibemachine-hq%2Fvibemachine%3Apull -',
      'https://ghcr.io/v2/vibemachine-hq/vibemachine/tags/list?n=1000 Bearer anon',
      'https://ghcr.io/v2/vibemachine-hq/vibemachine/tags/list?last=v0.4.0&n=1000 Bearer anon',
    ]);
  });

  it('reads the manifest digest of a tag, multi-arch index first (VM-62)', async () => {
    const digest = `sha256:${'e'.repeat(64)}`;
    const seen: { url: string; accept: string | undefined }[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      seen.push({ url, accept: headers.accept });
      if (url.includes('/manifests/v9.9.9')) return new Response('', { status: 404 });
      if (url.includes('/manifests/bad')) return new Response('', { headers: { 'docker-content-digest': 'md5:x' } });
      return new Response('', { headers: { 'docker-content-digest': digest } });
    });
    const source = githubReleaseSource({ fetch });
    expect(await source.digest!('v0.5.0')).toBe(digest);
    expect(seen[0]!.url).toBe('https://ghcr.io/v2/vibemachine-hq/vibemachine/manifests/v0.5.0');
    expect(seen[0]!.accept?.split(', ')[0]).toBe('application/vnd.oci.image.index.v1+json');
    expect(await source.digest!('v9.9.9')).toBeNull();
    expect(await source.digest!('bad')).toBeNull();
    expect(await githubReleaseSource({ fetch, image: 'localhost:3115/x/vibemachine' }).digest!('v1')).toBe(digest);
    expect(seen.at(-1)!.url).toBe('http://localhost:3115/v2/x/vibemachine/manifests/v1');
  });

  it('reads a GitHub release; a missing one is null', async () => {
    const fetch = vi.fn(async (url: string) =>
      url.endsWith('/releases/tags/v0.5.0')
        ? Response.json({
            body: 'notes',
            html_url: 'https://github.com/r',
            published_at: '2026-12-08T10:00:00Z',
            target_commitish: 'main',
          })
        : new Response('{}', { status: 404 }),
    );
    const source = githubReleaseSource({ fetch, api: 'https://api.example.com/' });
    expect(await source.release('v0.5.0')).toEqual({
      notes: 'notes',
      url: 'https://github.com/r',
      published_at: '2026-12-08T10:00:00Z',
      commit: null,
    });
    expect(fetch.mock.calls[0]![0]).toBe(
      'https://api.example.com/repos/vibemachine-hq/vibemachine/releases/tags/v0.5.0',
    );
    expect(await source.release('v9.9.9')).toBeNull();
  });

  it('an unreachable host names the host and the cause', async () => {
    const fetch = vi.fn(async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    });
    await expect(githubReleaseSource({ fetch }).tags()).rejects.toThrow('ghcr.io unreachable: ECONNREFUSED');
  });

  it('a GitHub error is an error, not "no release"', async () => {
    const fetch = vi.fn(async () => new Response('rate limited', { status: 403 }));
    await expect(githubReleaseSource({ fetch }).commit('0.5.1-nightly.20261209')).rejects.toThrow('answered 403');
  });

  it('a ref that does not exist is null', async () => {
    const fetch = vi.fn(async (url: string) =>
      url.endsWith('/commits/0.5.1-nightly.20261209')
        ? new Response('{}', { status: 422 })
        : Response.json({ sha: SHA('b'), html_url: 'u', commit: { message: 'm', committer: { date: 'd' } } }),
    );
    const source = githubReleaseSource({ fetch });
    expect(await source.commit('0.5.1-nightly.20261209')).toBeNull();
    expect(await source.commit('develop')).toEqual({ sha: SHA('b'), message: 'm', date: 'd', url: 'u' });
  });
});
