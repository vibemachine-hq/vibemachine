// Build stamp (task 371): one version across the monorepo, the stamp script, and /version reading it.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { VERSION } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { loadBuildInfo, releaseOfImage } from './build-info.js';

const root = join(import.meta.dirname, '../../..');
const version = (file: string) => (JSON.parse(readFileSync(join(root, file), 'utf8')) as { version?: string }).version;

describe('build info (task 371)', () => {
  it('every package and the VERSION constant carry the root package.json version (not 0.0.0)', () => {
    const v = version('package.json');
    expect(v).toMatch(/^\d+\.\d+\.\d+$/);
    expect(v).not.toBe('0.0.0');
    expect(VERSION).toBe(v);
    for (const p of ['shared', 'master', 'node', 'cli', 'web', 'agent-adapters']) {
      expect(version(`packages/${p}/package.json`), p).toBe(v);
    }
  });

  it('the stamp script takes the build args (image builds) and falls back to git', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vibem-build-info-'));
    try {
      const out = join(dir, 'a.json');
      execFileSync(process.execPath, [join(root, 'scripts/build-info.mjs'), out], {
        env: {
          ...process.env,
          VIBEM_BUILD_COMMIT: 'abc1234def',
          VIBEM_BUILD_DIRTY: '1',
          VIBEM_BUILD_TIME: '2026-11-27T03:00:00.000Z',
        },
      });
      expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({
        version: VERSION,
        commit: 'abc1234def',
        dirty: true,
        built_at: '2026-11-27T03:00:00.000Z',
        // Not a commit git knows here: unknown (VM-438).
        release: null,
      });
      // A release build (node auto-update channel stable, VM-438).
      const rel = join(dir, 'r.json');
      execFileSync(process.execPath, [join(root, 'scripts/build-info.mjs'), rel], {
        env: { ...process.env, VIBEM_BUILD_COMMIT: 'abc1234def', VIBEM_BUILD_RELEASE: '1' },
      });
      expect(JSON.parse(readFileSync(rel, 'utf8'))).toMatchObject({ release: true });
      // The build identity for image labels (VM-533): `<version>+<short sha>`, `-dirty` from a dirty tree.
      const ident = (env: Record<string, string>) =>
        execFileSync(process.execPath, [join(root, 'scripts/build-info.mjs'), '--ident'], {
          env: { ...process.env, ...env },
          encoding: 'utf8',
        }).trim();
      expect(ident({ VIBEM_BUILD_COMMIT: '3ecb144f0123', VIBEM_BUILD_DIRTY: '0' })).toBe(`${VERSION}+3ecb144f`);
      expect(ident({ VIBEM_BUILD_COMMIT: '3ecb144f0123', VIBEM_BUILD_DIRTY: '1' })).toBe(`${VERSION}+3ecb144f-dirty`);
      // A nightly is stamped with its own version (VM-1360).
      expect(
        ident({
          VIBEM_BUILD_COMMIT: '3ecb144f0123',
          VIBEM_BUILD_DIRTY: '0',
          VIBEM_BUILD_PACKAGE_VERSION: '0.5.1-nightly.20261209',
        }),
      ).toBe('0.5.1-nightly.20261209+3ecb144f');
      const fromGit = join(dir, 'b.json');
      const env = { ...process.env };
      delete env.VIBEM_BUILD_COMMIT;
      delete env.VIBEM_BUILD_DIRTY;
      delete env.VIBEM_BUILD_TIME;
      execFileSync(process.execPath, [join(root, 'scripts/build-info.mjs'), fromGit], { env });
      const b = JSON.parse(readFileSync(fromGit, 'utf8')) as {
        commit: string;
        dirty: boolean;
        built_at: string;
        release: boolean;
      };
      expect(b.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(typeof b.release).toBe('boolean');
      expect(typeof b.dirty).toBe('boolean');
      expect(Date.parse(b.built_at)).not.toBeNaN();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--restamp stamps a release bundle as the release; refuses anything but X.Y.Z[-rc.N] (VM-1589)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vibem-build-info-'));
    try {
      const file = join(dir, 'build-info.json');
      const stamp = {
        version: '0.5.2-nightly.20261211',
        commit: 'deadbeef',
        dirty: false,
        built_at: 't',
        release: false,
      };
      writeFileSync(file, JSON.stringify(stamp));
      const script = join(root, 'scripts/build-info.mjs');
      execFileSync(process.execPath, [script, '--restamp', file, '0.5.2']);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ ...stamp, version: '0.5.2', release: true });
      expect(loadBuildInfo({}, pathToFileURL(file))).toMatchObject({ version: '0.5.2', release: true });
      expect(() =>
        execFileSync(process.execPath, [script, '--restamp', file, '0.5.2+deadbeef'], { stdio: 'pipe' }),
      ).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a nightly image retagged as a release reports the release, a later one of the day too (VM-1589, VM-1949)', () => {
    expect(releaseOfImage('0.5.2-nightly.20261214', 'ghcr.io/vibemachine-hq/vibemachine:v0.5.2')).toBe('0.5.2');
    expect(releaseOfImage('0.5.2-nightly.20261214.1', 'ghcr.io/vibemachine-hq/vibemachine:v0.5.2')).toBe('0.5.2');
    expect(releaseOfImage('0.5.2-nightly.20261214.1', 'ghcr.io/vibemachine-hq/vibemachine:v0.5.3')).toBeNull();
    expect(
      releaseOfImage('0.5.2-nightly.20261214.1', 'ghcr.io/vibemachine-hq/vibemachine:0.5.2-nightly.20261214.1'),
    ).toBeNull();
  });

  it('loads the stamp, else falls back to the constants; the image comes from VIBEM_IMAGE', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vibem-build-info-'));
    try {
      const file = join(dir, 'build-info.json');
      writeFileSync(
        file,
        JSON.stringify({
          version: '9.9.9',
          commit: 'deadbeef',
          dirty: false,
          built_at: '2026-11-27T03:00:00.000Z',
          release: true,
        }),
      );
      expect(loadBuildInfo({ VIBEM_IMAGE: 'vibemachine:deploy-abc' }, pathToFileURL(file))).toEqual({
        version: '9.9.9',
        commit: 'deadbeef',
        dirty: false,
        built_at: '2026-11-27T03:00:00.000Z',
        image: 'vibemachine:deploy-abc',
        release: true,
      });
      // A release is its main build retagged (VM-1589): the nightly stamp runs as the release its image tag names.
      const nightly = (version: string) => {
        writeFileSync(file, JSON.stringify({ version, commit: 'deadbeef', dirty: false, release: false }));
        return (image: string) => loadBuildInfo({ VIBEM_IMAGE: image }, pathToFileURL(file));
      };
      const n = nightly('0.5.2-nightly.20261211');
      expect(n('ghcr.io/vibemachine-hq/vibemachine:v0.5.2')).toMatchObject({ version: '0.5.2', release: true });
      expect(n(`ghcr.io/vibemachine-hq/vibemachine:v0.5.2@sha256:${'a'.repeat(64)}`)).toMatchObject({
        version: '0.5.2',
        release: true,
      });
      expect(n('ghcr.io/vibemachine-hq/vibemachine:v0.6.0-rc.1')).toMatchObject({
        version: '0.5.2-nightly.20261211',
        release: false,
      });
      // Another version, a moving tag, a local image: the stamp as it is.
      for (const image of ['ghcr.io/x/vibemachine:v0.5.3', 'ghcr.io/x/vibemachine:latest', 'vibemachine:dev'])
        expect(n(image)).toMatchObject({ version: '0.5.2-nightly.20261211', release: false });
      expect(nightly('0.6.0-nightly.20261211')('x.io/v:v0.6.0-rc.1')).toMatchObject({ version: '0.6.0-rc.1' });
      // An image built as the release (before VM-1589) keeps its stamp.
      expect(nightly('0.5.1')('ghcr.io/x/vibemachine:v0.5.1')).toMatchObject({ version: '0.5.1' });
      expect(loadBuildInfo({}, pathToFileURL(join(dir, 'missing.json')))).toEqual({
        version: VERSION,
        commit: null,
        dirty: null,
        built_at: null,
        image: null,
        release: null,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
