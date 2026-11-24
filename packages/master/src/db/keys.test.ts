import { describe, expect, it } from 'vitest';
import { createIdGenerator } from './ids.js';
import { deriveKeyPrefix, KEY_PREFIX_PATTERN, uniqueKeyPrefix } from './keys.js';

describe('deriveKeyPrefix', () => {
  it.each([
    ['sync-music', undefined, 'SM'],
    ['syncmusic', 'SyncMusic', 'SM'],
    ['vibemachine', 'VibeMachine', 'VM'],
    ['vibemachine', undefined, 'VIB'],
    ['legacyagent', 'legacyagent', 'AUT'],
    ['my-big-new-shiny-app', undefined, 'MBNS'],
    ['ab', undefined, 'AB'],
    ['3d-print', undefined, 'P3P'],
    ['x', 'X', 'X'],
  ])('%s (%s) → %s', (slug, name, expected) => {
    const prefix = deriveKeyPrefix(slug, name);
    expect(prefix).toBe(expected);
    expect(prefix).toMatch(KEY_PREFIX_PATTERN);
  });
});

describe('uniqueKeyPrefix', () => {
  it('appends a number on collision', () => {
    expect(uniqueKeyPrefix('SM', new Set())).toBe('SM');
    expect(uniqueKeyPrefix('SM', new Set(['SM']))).toBe('SM2');
    expect(uniqueKeyPrefix('SM', new Set(['SM', 'SM2']))).toBe('SM3');
  });
});

describe('createIdGenerator', () => {
  it('generates sortable, monotonic ULIDs within one millisecond', () => {
    const next = createIdGenerator(() => 1_700_000_000_000);
    const ids = Array.from({ length: 50 }, () => next());
    expect(new Set(ids).size).toBe(50);
    expect([...ids].sort()).toEqual(ids);
    for (const id of ids) expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });
});
