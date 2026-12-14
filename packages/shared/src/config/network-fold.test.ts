// One network policy and one allow list (VM-1738): the startup sweep folds a layer's per-mode network copies into
// `network.default` + exceptions; lists that decide a run's egress are never merged.
import { describe, expect, it } from 'vitest';
import { resolveConfig } from './merge.js';
import { allowListActive, runNetworkPolicy } from './network.js';
import { foldNetworkLayer } from './network-fold.js';
import { DEFAULT_EGRESS_ALLOW } from './schema.js';

const all = () => true;
const only =
  (...modes: string[]) =>
  (m: string) =>
    modes.includes(m);

describe('foldNetworkLayer (VM-1738)', () => {
  it('policy full everywhere with differing dev/test lists: one policy and one list, with notes', () => {
    const doc = {
      network: {
        dev: { policy: 'full', allow: ['a.example.com', 'b.example.com'] },
        test: { policy: 'full', allow: ['b.example.com', 'c.example.com'] },
        merge: { policy: 'full' },
      },
      run_as: { dev: 'root' },
    };
    const { doc: out, changes } = foldNetworkLayer(doc, { inactive: all });
    expect(out).toEqual({
      network: { default: { policy: 'full', allow: ['a.example.com', 'b.example.com', 'c.example.com'] } },
      run_as: { dev: 'root' },
    });
    expect(changes.map((c) => [c.key, c.use])).toEqual([
      ['network.allow', 'network.default.allow'],
      ['network.policy', 'network.default.policy'],
    ]);
    expect(changes[0]!.note).toBe(
      '`network.dev.allow`, `network.test.allow` did nothing (policy full or none) → one list ' +
        '`network.default.allow` (3 hosts); it takes effect for the modes whose policy becomes allowlist (VM-1738)',
    );
    expect(changes[1]!.note).toBe(
      '`network.<mode>.policy` → `network.default.policy` full for every mode (one value; only modes that differ ' +
        'are listed, VM-1738)',
    );
    // Idempotent; the input is not modified.
    expect(foldNetworkLayer(out, { inactive: all }).changes).toEqual([]);
    expect(doc.network.merge).toEqual({ policy: 'full' });
  });

  it('a list that decides a run (allowlist) stays its mode’s exception; the idle lists still become one', () => {
    const doc = {
      network: {
        dev: { policy: 'full', allow: ['a.example.com'] },
        test: { policy: 'allowlist', allow: ['t.example.com'] },
        merge: { policy: 'full', allow: ['m.example.com'] },
      },
    };
    const { doc: out } = foldNetworkLayer(doc, { inactive: only('dev', 'merge') });
    expect(out).toEqual({
      network: {
        default: { policy: 'full', allow: ['a.example.com', 'm.example.com'] },
        test: { policy: 'allowlist', allow: ['t.example.com'] },
      },
    });
  });

  it('never gives a working list to a mode that names none (it would replace the list it inherits)', () => {
    const doc = { network: { dev: { policy: 'full', allow: ['a.example.com'] } } };
    // merge is active (e.g. a project sets allowlist for it) and inherits its list from a lower layer.
    expect(foldNetworkLayer(doc, { inactive: only('dev', 'test') })).toEqual({ doc, changes: [] });
    // Every mode idle: the one list is the default.
    expect(foldNetworkLayer(doc, { inactive: all }).doc).toEqual({
      network: { default: { allow: ['a.example.com'] }, dev: { policy: 'full' } },
    });
  });

  it('active lists keep their values: the one most modes have is the default, the others exceptions', () => {
    const doc = {
      network: {
        dev: { policy: 'allowlist', allow: ['a.example.com'] },
        test: { policy: 'allowlist', allow: ['b.example.com'] },
        merge: { policy: 'allowlist', allow: ['a.example.com'] },
      },
    };
    const { doc: out, changes } = foldNetworkLayer(doc, { inactive: () => false });
    expect(out).toEqual({
      network: {
        default: { policy: 'allowlist', allow: ['a.example.com'] },
        test: { allow: ['b.example.com'] },
      },
    });
    expect(changes.map((c) => c.key)).toEqual(['network.policy', 'network.allow']);
    expect(changes[1]!.note).toContain('with `network.test.allow` as exception');
  });

  it('a layer already in the folded form, partial groups, no group or an unusable one: unchanged', () => {
    for (const doc of [
      { network: { default: { policy: 'full', allow: ['x.example.com'] }, test: { policy: 'none' } } },
      { network: { dev: { policy: 'none' } } },
      { run_as: { dev: 'root' } },
      { network: { dev: null } },
      { network: { research: { policy: 'full' } } },
      null,
    ]) {
      expect(foldNetworkLayer(doc, { inactive: all })).toEqual({ doc, changes: [] });
    }
  });

  it('a mode repeating the default is dropped with a note', () => {
    const doc = { network: { default: { policy: 'full' }, dev: { policy: 'full' } } };
    const { doc: out, changes } = foldNetworkLayer(doc, { inactive: () => false });
    expect(out).toEqual({ network: { default: { policy: 'full' } } });
    expect(changes).toHaveLength(1);
  });

  it('the effective network of every mode is the same before and after (policy, and the list where it decides)', () => {
    const net = (global: unknown) => {
      const c = resolveConfig({ global: global as never }).config;
      return (['dev', 'test', 'merge'] as const).map((m) => {
        const policy = runNetworkPolicy(c.network[m].policy, c.prompt_builder[m].forbid);
        return { policy, allow: policy === 'allowlist' ? c.network[m].allow : null };
      });
    };
    const global = {
      network: {
        dev: { policy: 'full', allow: ['a.example.com'] },
        test: { policy: 'full', allow: ['b.example.com'] },
        merge: { policy: 'full', allow: [...DEFAULT_EGRESS_ALLOW] },
      },
      prompt_builder: { merge: { forbid: ['network'] } },
    };
    const eff = resolveConfig({ global: global as never }).config;
    const inactive = (m: string) => {
      const mode = m as 'dev' | 'test' | 'merge';
      return !allowListActive(eff.network[mode].policy, eff.prompt_builder[mode].forbid);
    };
    const { doc } = foldNetworkLayer(global, { inactive });
    // merge's list decides (full narrowed by "no network"), so it stays its own.
    expect((doc as { network: unknown }).network).toEqual({
      default: { policy: 'full', allow: ['a.example.com', 'b.example.com'] },
      merge: { allow: [...DEFAULT_EGRESS_ALLOW] },
    });
    expect(net(doc)).toEqual(net(global));
  });
});

describe('allowListActive (VM-1738)', () => {
  it('only when runs get allowlist: allowlist, or full narrowed by the prompt builder’s "no network"', () => {
    expect(allowListActive('allowlist', [])).toBe(true);
    expect(allowListActive('full', ['network'])).toBe(true);
    expect(allowListActive('full', [])).toBe(false);
    expect(allowListActive('none', ['network'])).toBe(false);
  });
});
