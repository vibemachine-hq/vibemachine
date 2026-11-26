// nixpkgs index (task 304): streaming packages.json into an index, search ranking, diffs, release lookup.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { diffRevisions, nixosSource, NixpkgsIndex, writeIndex, type NixpkgsSource } from './nixpkgs.js';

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
      if (url.includes('marker='))
        return new Response(page([`nixos/26.05/nixos-26.05.1000.${A.slice(0, 12)}/`], false));
      if (url.includes('delimiter='))
        return new Response(page(['nixos/26.05/nixos-26.05.1.0123456789ab/'], true, 'm1'));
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
  });
});
