// nixpkgs index (task 304): streaming packages.json into an index, search ranking, diffs, release lookup.
import { lstat, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  diffRevisions,
  nixosSource,
  NixpkgsError,
  NixpkgsIndex,
  releasePrefix,
  writeIndex,
  type NixpkgsSource,
} from './nixpkgs.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-nixpkgs-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/** packages.json as the channel publishes it (trimmed), delivered in awkward chunks. */
function packagesJson(pkgs: Record<string, [string, string]>, chunk = 7): AsyncIterable<Uint8Array> {
  const doc = JSON.stringify({
    packages: Object.fromEntries(
      Object.entries(pkgs).map(([attr, [version, description]]) => [
        attr,
        { meta: { available: true, description, license: { free: true } }, name: `${attr}-${version}`, version },
      ]),
    ),
    version: 2,
  });
  const bytes = new TextEncoder().encode(doc);
  return (async function* () {
    for (let i = 0; i < bytes.length; i += chunk) yield bytes.slice(i, i + chunk);
  })();
}

const REVS: Record<string, Record<string, [string, string]>> = {
  [A]: {
    ripgrep: ['15.1.0', 'Utility that combines the usability of The Silver Searcher with the raw speed of grep'],
    'ripgrep-all': ['0.10.9', 'Ripgrep, but also search in PDFs, E-Books'],
    ffmpeg: ['8.1.3', 'Complete, cross-platform solution to record, convert and stream audio and video'],
    hello: ['2.12.3', 'Program that produces a familiar, friendly greeting'],
    'python3Packages.requests': ['2.33.0', 'HTTP library for Python'],
    grepcidr: ['2.0', 'Filter IP addresses matching IPv4 CIDR\tspecification\n'],
  },
  [B]: {
    ripgrep: ['15.2.0', 'Utility that combines the usability of The Silver Searcher with the raw speed of grep'],
    ffmpeg: ['8.1.3', 'Complete, cross-platform solution to record, convert and stream audio and video'],
    hello: ['2.13.0', 'Program that produces a familiar, friendly greeting'],
  },
};

const fakeSource = (): NixpkgsSource & { downloads: string[] } => {
  const downloads: string[] = [];
  return {
    downloads,
    current: () => Promise.resolve({ revision: B, release: `rel/${B}` }),
    release: (_c, rev) => Promise.resolve(REVS[rev] ? `rel/${rev}` : null),
    packages: (release) => {
      downloads.push(release);
      return Promise.resolve(packagesJson(REVS[release.slice(4)]!));
    },
  };
};

describe('nixpkgs index (task 304)', () => {
  it('streams packages.json into attr/version/description lines (tabs and newlines flattened)', async () => {
    const file = join(tmp, 'index.tsv');
    expect(await writeIndex(packagesJson(REVS[A]!, 3), file)).toBe(6);
    const lines = (await readFile(file, 'utf8')).trim().split('\n');
    expect(lines).toContain('hello\t2.12.3\tProgram that produces a familiar, friendly greeting');
    expect(lines).toContain('grepcidr\t2.0\tFilter IP addresses matching IPv4 CIDR specification');
    await expect(writeIndex(packagesJson({}), join(tmp, 'empty.tsv'))).rejects.toThrow(/no packages/);
    await expect(readFile(join(tmp, 'empty.tsv'))).rejects.toThrow(); // no half-written index
  });

  // /dev/full answers every write with ENOSPC. An error nobody caught would fail the test run (and end a master).
  it.skipIf(process.platform !== 'linux')(
    'a full disk fails the index and removes the partial file (VM-2442)',
    async () => {
      const file = join(tmp, 'full.tsv');
      const partial = `${file}.tmp-${process.pid}`;
      await symlink('/dev/full', partial);
      await expect(writeIndex(packagesJson(REVS[A]!), file)).rejects.toThrow(/ENOSPC/);
      await new Promise((r) => setImmediate(r));
      await expect(lstat(partial)).rejects.toThrow(/ENOENT/);
      await expect(lstat(file)).rejects.toThrow(/ENOENT/);
    },
  );

  it('builds once per revision, searches by attribute then description, diffs listed packages', async () => {
    const source = fakeSource();
    const index = new NixpkgsIndex(join(tmp, 'nixpkgs'), source);
    expect(await index.has(A)).toBe(false);
    expect(await index.build('nixos-26.05', A)).toBe(6);
    expect(await index.build('nixos-26.05', A)).toBeNull();
    expect(source.downloads).toEqual([`rel/${A}`]);
    expect((await index.search(A, 'ripgrep')).map((e) => e.attr)).toEqual(['ripgrep', 'ripgrep-all']);
    expect((await index.search(A, 'requests'))[0]).toEqual({
      attr: 'python3Packages.requests',
      version: '2.33.0',
      description: 'HTTP library for Python',
    });
    // Attribute matches rank before description matches ("grep" is in ripgrep's description too).
    expect((await index.search(A, 'grep')).map((e) => e.attr)).toEqual(['grepcidr', 'ripgrep', 'ripgrep-all']);
    expect(await index.search(A, '   ')).toEqual([]);
    await expect(index.build('nixos-26.05', 'c'.repeat(40))).rejects.toThrow(/no nixos-26.05 release/);

    await index.build('nixos-26.05', B);
    const listed = new Map([
      ['ripgrep', ['shared']],
      ['ffmpeg', ['project:demo']],
      ['ripgrep-all', ['shared', 'project:demo']],
    ]);
    expect(await diffRevisions(index, A, B, listed)).toEqual({
      changes: [
        { attr: 'ripgrep', from: '15.1.0', to: '15.2.0', scopes: ['shared'] },
        { attr: 'ripgrep-all', from: '0.10.9', to: null, scopes: ['shared', 'project:demo'] },
      ],
      unchanged: 1,
    });
  });
});

describe('nixos release lookup (task 304)', () => {
  it("the channel's current revision, else the release bucket listing (paginated)", async () => {
    const calls: string[] = [];
    const page = (prefixes: string[], truncated: boolean, next?: string) =>
      `<?xml version="1.0"?><ListBucketResult><Prefix>nixos/26.05/</Prefix>${truncated ? '<IsTruncated>true</IsTruncated>' : '<IsTruncated>false</IsTruncated>'}${next ? `<NextMarker>${next}</NextMarker>` : ''}${prefixes.map((p) => `<CommonPrefixes><Prefix>${p}</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`;
    const f = (async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/nixos-26.05/git-revision')) {
        const res = new Response(`${B}\n`);
        Object.defineProperty(res, 'url', {
          value: `https://releases.nixos.org/nixos/26.05/nixos-26.05.15079.${B.slice(0, 12)}/git-revision`,
        });
        return res;
      }
      // The listing comes from the bucket's S3 endpoint (VM-925: releases.nixos.org serves an HTML page there).
      if (url.startsWith('https://releases.nixos.org/?')) return new Response('<!DOCTYPE html><html></html>');
      if (url.startsWith('https://nix-releases.s3.amazonaws.com/?') && url.includes('nixos%2F26.05%2Fnixos-26.05.')) {
        if (url.includes('marker='))
          return new Response(page([`nixos/26.05/nixos-26.05.1000.${A.slice(0, 12)}/`], false));
        return new Response(page(['nixos/26.05/nixos-26.05.1.0123456789ab/'], true, 'm1'));
      }
      if (url.startsWith('https://nix-releases.s3.amazonaws.com/?')) return new Response(page([], false));
      return new Response('nope', { status: 404 });
    }) as typeof fetch;
    const src = nixosSource(f);
    expect(await src.current('nixos-26.05')).toEqual({
      revision: B,
      release: `https://releases.nixos.org/nixos/26.05/nixos-26.05.15079.${B.slice(0, 12)}`,
    });
    expect(await src.release('nixos-26.05', B)).toBe(
      `https://releases.nixos.org/nixos/26.05/nixos-26.05.15079.${B.slice(0, 12)}`,
    );
    expect(await src.release('nixos-26.05', A)).toBe(
      `https://releases.nixos.org/nixos/26.05/nixos-26.05.1000.${A.slice(0, 12)}`,
    );
    expect(calls.some((c) => c.includes('marker=m1'))).toBe(true);
    expect(await src.release('nixpkgs-unstable', A)).toBeNull();
    expect(await src.release('my-own-channel', A)).toBeNull();
  });

  it('an HTML page instead of the bucket listing fails as unavailable, not as "no release" (VM-925)', async () => {
    const f = (async (input: string | URL) =>
      String(input).includes('git-revision')
        ? new Response('nope', { status: 503 })
        : new Response('<!DOCTYPE html><html>Channels for NixOS project(s)</html>')) as typeof fetch;
    const err = await nixosSource(f)
      .release('nixos-26.05', A)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NixpkgsError);
    expect(err).toMatchObject({ code: 'unavailable' });
  });

  it('maps channels to their bucket directory and release name prefix', () => {
    expect(releasePrefix('nixos-26.05')).toEqual({ dir: 'nixos/26.05/', name: 'nixos-26.05.' });
    expect(releasePrefix('nixos-26.05-small')).toEqual({ dir: 'nixos/26.05-small/', name: 'nixos-26.05.' });
    expect(
      releasePrefix('nixos-unstable', 'https://releases.nixos.org/nixos/unstable/nixos-27.05pre1133805.c555305170f8'),
    ).toEqual({ dir: 'nixos/unstable/', name: 'nixos-27.05pre' });
    expect(
      releasePrefix('nixpkgs-unstable', 'https://releases.nixos.org/nixpkgs/nixpkgs-27.05pre1133931.0239e8531fa8'),
    ).toEqual({ dir: 'nixpkgs/', name: 'nixpkgs-27.05pre' });
    expect(releasePrefix('nixpkgs-unstable')).toEqual({ dir: 'nixpkgs/', name: 'nixpkgs-' });
    expect(releasePrefix('nixos-24.11-darwin')).toBeNull();
  });
});
