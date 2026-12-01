import { describe, expect, it } from 'vitest';
import { SETTINGS_META } from './meta.js';
import { CONFIG_REFS, ENTITY_CONTROL_KINDS, refNamesAt, refPathMatches, refPathsIn } from './refs.js';
import { DEFAULT_CONFIG } from './schema.js';

describe('config reference registry (VM-124)', () => {
  it('lists every setting whose control names an entity', () => {
    const missing = Object.entries(SETTINGS_META)
      .filter(([, m]) => ENTITY_CONTROL_KINDS.includes(m.control.kind))
      .map(([path]) => path)
      .filter((path) => !CONFIG_REFS.some((r) => refPathMatches(r.path, path.replace(/\{\d+\}/g, '*'))));
    // A new account/secret/node/project control needs a CONFIG_REFS entry (and a `known` source in the master).
    expect(missing).toEqual([]);
  });

  it('built-in defaults name no account or secret (they may not exist on a fresh install)', () => {
    for (const ref of CONFIG_REFS.filter((r) => r.kind === 'account' || r.kind === 'secret')) {
      for (const path of refPathsIn(DEFAULT_CONFIG, ref.path))
        expect(refNamesAt(DEFAULT_CONFIG, path), path).toEqual([]);
    }
  });

  it('matches and expands wildcard paths', () => {
    expect(refPathMatches('mcp.*', 'mcp.dev')).toBe(true);
    expect(refPathMatches('mcp.*', 'mcp')).toBe(false);
    expect(refPathMatches('gate_hooks.*.secret', 'gate_hooks.deploy.secret')).toBe(true);
    expect(refPathMatches('gate_hooks.*.secret', 'gate_hooks.deploy.url')).toBe(false);
    const doc = { mcp: { dev: ['a'], test: [], merge: null }, gate_hooks: { deploy: { secret: 'S' }, push: {} } };
    expect(refPathsIn(doc, 'mcp.*')).toEqual(['mcp.dev', 'mcp.test']);
    expect(refPathsIn(doc, 'gate_hooks.*.secret')).toEqual(['gate_hooks.deploy.secret']);
    expect(refNamesAt(doc, 'gate_hooks.deploy.secret')).toEqual(['S']);
    expect(refNamesAt(doc, 'mcp.dev')).toEqual(['a']);
    expect(refNamesAt(doc, 'mcp.nope')).toEqual([]);
  });
});
