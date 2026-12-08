// scripts/image-release.mjs (VM-61): GHCR tags and build stamp per git ref.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { imageRelease } from './image-release.mjs';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), 'image-release.mjs');
const now = new Date('2026-12-05T12:00:00Z');

describe('image release metadata (VM-61)', () => {
  it('a main push publishes sha-<short> and main', () => {
    const r = imageRelease({ ref: 'refs/heads/main', sha: SHA, version: '0.4.0', now });
    expect(r).toEqual({
      commit: SHA,
      short: '01234567',
      tags: ['sha-01234567', 'main'],
      push: true,
      release: false,
      version: '0.4.0',
      ident: '0.4.0+01234567',
      built_at: '2026-12-05T12:00:00.000Z',
    });
  });

  it('a stable tag publishes vX.Y.Z and latest as a release', () => {
    const r = imageRelease({ ref: 'refs/tags/v0.4.0', sha: SHA, version: '0.4.0', now });
    expect(r.tags).toEqual(['sha-01234567', 'v0.4.0', 'latest']);
    expect(r.release).toBe(true);
    expect(r.push).toBe(true);
  });

  it('a pre-release tag never moves latest', () => {
    const r = imageRelease({ ref: 'refs/tags/v1.0.0-rc.1', sha: SHA, version: '1.0.0-rc.1', now });
    expect(r.tags).toEqual(['sha-01234567', 'v1.0.0-rc.1']);
  });

  it('refuses a tag that is not the package version', () => {
    expect(() => imageRelease({ ref: 'refs/tags/v0.5.0', sha: SHA, version: '0.4.0' })).toThrow(/expected v0.4.0/);
    expect(() => imageRelease({ ref: 'refs/tags/release-1', sha: SHA, version: '0.4.0' })).toThrow(/does not match/);
  });

  it('pull requests and other branches build without pushing', () => {
    expect(imageRelease({ ref: 'refs/pull/7/merge', sha: SHA, version: '0.4.0', event: 'pull_request' })).toMatchObject(
      { tags: ['sha-01234567'], push: false, release: false },
    );
    expect(imageRelease({ ref: 'refs/heads/feature', sha: SHA, version: '0.4.0' }).push).toBe(false);
  });

  it('a nightly (VM-1360) publishes nightly, its version and sha-<short>, stamped with its version', () => {
    const r = imageRelease({
      ref: 'refs/heads/main',
      sha: SHA,
      version: '0.5.0',
      event: 'schedule',
      nightly: '0.5.1-nightly.20261209',
      now,
    });
    expect(r).toMatchObject({
      tags: ['sha-01234567', 'nightly', '0.5.1-nightly.20261209'],
      push: true,
      release: false,
      version: '0.5.1-nightly.20261209',
      ident: '0.5.1-nightly.20261209+01234567',
    });
    expect(
      imageRelease({
        ref: 'refs/heads/x',
        sha: SHA,
        version: '0.5.0',
        event: 'workflow_dispatch',
        nightly: '0.5.1-nightly.20261209',
      }).push,
    ).toBe(true);
    expect(
      imageRelease({
        ref: 'refs/pull/1/merge',
        sha: SHA,
        version: '0.5.0',
        event: 'pull_request',
        nightly: '0.5.1-nightly.20261209',
      }).push,
    ).toBe(false);
    expect(() =>
      imageRelease({
        ref: 'refs/heads/main',
        sha: SHA,
        version: '0.5.0',
        event: 'schedule',
        nightly: 'v0.5.1-nightly',
      }),
    ).toThrow(/not X.Y.Z-nightly/);
  });

  it('refuses a short or missing sha', () => {
    expect(() => imageRelease({ ref: 'refs/heads/main', sha: 'abc', version: '0.4.0' })).toThrow(/full commit sha/);
  });

  it('writes GITHUB_OUTPUT lines and fails on a mismatched tag', () => {
    const dir = mkdtempSync(join(tmpdir(), 'image-release-'));
    try {
      const out = join(dir, 'out');
      const version = JSON.parse(readFileSync(resolve(dirname(SCRIPT), '..', 'package.json'), 'utf8')).version;
      const env = { ...process.env, GITHUB_REF: 'refs/heads/main', GITHUB_SHA: SHA, GITHUB_OUTPUT: out };
      execFileSync('node', [SCRIPT], { env, encoding: 'utf8' });
      const text = readFileSync(out, 'utf8');
      expect(text).toContain('tags=sha-01234567 main\n');
      expect(text).toContain('push=true\n');
      expect(text).toContain(`ident=${version}+01234567\n`);
      expect(() =>
        execFileSync('node', [SCRIPT], { env: { ...env, GITHUB_REF: 'refs/tags/v999.0.0' }, stdio: 'pipe' }),
      ).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
