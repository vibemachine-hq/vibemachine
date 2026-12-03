// Build identity and image tags (task VM-533).
import { describe, expect, it } from 'vitest';
import { buildIdent, buildTag, nodeImageTags, parseBuildTag, sameCommit, shortCommit } from './build-ident.js';

const sha = '3ecb144f0123456789abcdef0123456789abcdef';

describe('build identity (VM-533)', () => {
  it('names a build by version and short commit', () => {
    expect(shortCommit(sha)).toBe('3ecb144f');
    expect(shortCommit('not-a-sha')).toBeNull();
    expect(shortCommit(null)).toBeNull();
    expect(buildIdent({ version: '0.4.0', commit: sha })).toBe('0.4.0+3ecb144f');
    expect(buildIdent({ version: '0.4.0', commit: sha, dirty: true })).toBe('0.4.0+3ecb144f-dirty');
    expect(buildIdent({ version: '0.4.0', commit: null })).toBe('0.4.0+unknown');
    expect(buildIdent({ version: '0.4.0', commit: null, dirty: true })).toBe('0.4.0+unknown');
  });

  it('tags images by commit, with moving aliases per architecture', () => {
    expect(buildTag({ version: '0.4.0', commit: sha })).toBe('0.4.0-3ecb144f');
    expect(buildTag({ version: '0.4.0', commit: sha, dirty: true })).toBe('0.4.0-3ecb144f-dirty');
    expect(buildTag({ version: '0.4.0', commit: null })).toBeNull();
    expect(nodeImageTags({ version: '0.4.0', commit: sha }, 'arm64')).toEqual({
      build: '0.4.0-3ecb144f-arm64',
      aliases: ['0.4.0-arm64', 'latest-arm64'],
    });
    expect(nodeImageTags({ version: '0.4.0' }, 'amd64')).toEqual({
      build: null,
      aliases: ['0.4.0-amd64', 'latest-amd64'],
    });
  });

  it('reads the commit back from a build tag, never from an alias', () => {
    expect(parseBuildTag('0.4.0-3ecb144f-amd64', '0.4.0')).toEqual({ commit: '3ecb144f', dirty: false });
    expect(parseBuildTag('0.4.0-3ecb144f', '0.4.0')).toEqual({ commit: '3ecb144f', dirty: false });
    expect(parseBuildTag('0.4.0-3ecb144f-dirty-arm64', '0.4.0')).toEqual({ commit: '3ecb144f', dirty: true });
    expect(parseBuildTag('0.4.0-3ecb144f-dirty', '0.4.0')).toEqual({ commit: '3ecb144f', dirty: true });
    expect(parseBuildTag('0.4.0-amd64', '0.4.0')).toBeNull();
    expect(parseBuildTag('latest-amd64', '0.4.0')).toBeNull();
    expect(parseBuildTag('0.3.9-3ecb144f-amd64', '0.4.0')).toBeNull();
  });

  it('matches short and full commits', () => {
    expect(sameCommit('3ecb144f', sha)).toBe(true);
    expect(sameCommit(sha, '3ecb144f')).toBe(true);
    expect(sameCommit('b21eccb8', sha)).toBe(false);
    expect(sameCommit(null, sha)).toBe(false);
  });
});
