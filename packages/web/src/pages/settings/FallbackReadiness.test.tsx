// Fallback readiness (VM-1655): a fallback provider that can run on fewer than half of the nodes is a warning. The
// provider follows the account (VM-1906): every provider with serviceable accounts may fall back to the other.
import { describe, expect, it } from 'vitest';
import { fallbackActive, fallbackGaps, gapText } from './FallbackReadiness.js';

const nodes = [{ id: 'n1' }, { id: 'n2' }, { id: 'n3' }, { id: 'n4' }];
const login = (provider: string, on: string[], extra: object = {}) => ({
  provider: provider as 'codex',
  state: 'ok' as const,
  secret: null,
  nodes: on,
  ...extra,
});
/** A claude account that runs everywhere: its runs may fall back to codex. */
const claude = login('claude', [], { secret: 'CLAUDE_TOKEN' });

describe('fallbackGaps (VM-1655)', () => {
  it('warns when the fallback account is logged in on fewer than half of the nodes', () => {
    const gaps = fallbackGaps(true, [claude, login('codex', ['n1'])], nodes);
    expect(gaps).toEqual([{ provider: 'codex', from: 'claude', ready: 1, nodes: 4 }]);
    expect(gapText(gaps[0]!)).toBe(
      'The fallback provider codex (for claude runs at their limit) can run on 1 of 4 nodes only: log a codex ' +
        "account in on more nodes or add one to the vault, or runs wait for the limit's reset instead.",
    );
  });

  it('both ways: each provider with accounts falls back to the other', () => {
    const gaps = fallbackGaps(true, [login('claude', ['n1']), login('codex', ['n2'])], nodes);
    expect(gaps.map((g) => [g.from, g.provider])).toEqual([
      ['claude', 'codex'],
      ['codex', 'claude'],
    ]);
  });

  it('half of the nodes, a vault account, no runs to fall back or no fallback is fine', () => {
    expect(fallbackGaps(true, [claude, login('codex', ['n1', 'n2'])], nodes)).toEqual([]);
    expect(fallbackGaps(true, [claude, login('codex', [], { secret: 'CODEX_KEY' })], nodes)).toEqual([]);
    expect(fallbackGaps(false, [claude], nodes)).toEqual([]);
    expect(fallbackGaps(true, [], nodes)).toEqual([]);
    expect(fallbackGaps(true, [claude], [])).toEqual([]);
  });

  it('disabled, invalid and missing-secret accounts do not count', () => {
    const gaps = fallbackGaps(
      true,
      [
        login('codex', ['n1', 'n2', 'n3'], { enabled: false }),
        login('codex', ['n1', 'n2', 'n3'], { state: 'invalid' }),
        login('codex', [], { secret: 'GONE', secret_missing: true }),
        login('claude', ['n1', 'n2', 'n3', 'n4']),
      ],
      nodes,
    );
    expect(gaps).toEqual([{ provider: 'codex', from: 'claude', ready: 0, nodes: 4 }]);
    expect(gapText(gaps[0]!)).toContain('can run on no node:');
  });

  it('the fallback is on with limits.on_limit fallback or wait then fallback', () => {
    expect(fallbackActive('fallback', 'ask')).toBe(true);
    expect(fallbackActive('wait', 'fallback')).toBe(true);
    expect(fallbackActive('wait', 'ask')).toBe(false);
    expect(fallbackActive('ask', 'fallback')).toBe(false);
  });
});
