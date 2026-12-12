// Fallback readiness (VM-1655): a fallback provider that can run on fewer than half of the nodes is a warning.
import { describe, expect, it } from 'vitest';
import { fallbackGaps, gapText } from './FallbackReadiness.js';

const nodes = [{ id: 'n1' }, { id: 'n2' }, { id: 'n3' }, { id: 'n4' }];
const login = (provider: string, on: string[], extra: object = {}) => ({
  provider: provider as 'codex',
  state: 'ok' as const,
  secret: null,
  nodes: on,
  ...extra,
});

describe('fallbackGaps (VM-1655)', () => {
  it('warns when the fallback account is logged in on fewer than half of the nodes', () => {
    const gaps = fallbackGaps({ dev: 'codex', test: 'codex', merge: 'none' }, [login('codex', ['n1'])], nodes);
    expect(gaps).toEqual([{ provider: 'codex', modes: ['dev', 'test'], ready: 1, nodes: 4 }]);
    expect(gapText(gaps[0]!)).toBe(
      'The fallback provider codex (dev, test) can run on 1 of 4 nodes only: log a codex account in on more nodes or ' +
        "add one to the vault, or runs wait for the limit's reset instead.",
    );
  });

  it('half of the nodes, a vault account or no fallback is fine', () => {
    expect(fallbackGaps({ dev: 'codex' }, [login('codex', ['n1', 'n2'])], nodes)).toEqual([]);
    expect(fallbackGaps({ dev: 'codex' }, [login('codex', [], { secret: 'CODEX_KEY' })], nodes)).toEqual([]);
    expect(fallbackGaps({ dev: 'none' }, [], nodes)).toEqual([]);
    expect(fallbackGaps(undefined, [], nodes)).toEqual([]);
    expect(fallbackGaps({ dev: 'codex' }, [], [])).toEqual([]);
  });

  it('disabled, invalid and missing-secret accounts do not count', () => {
    const gaps = fallbackGaps(
      { dev: 'codex' },
      [
        login('codex', ['n1', 'n2', 'n3'], { enabled: false }),
        login('codex', ['n1', 'n2', 'n3'], { state: 'invalid' }),
        login('codex', [], { secret: 'GONE', secret_missing: true }),
        login('claude', ['n1', 'n2', 'n3', 'n4']),
      ],
      nodes,
    );
    expect(gaps).toEqual([{ provider: 'codex', modes: ['dev'], ready: 0, nodes: 4 }]);
    expect(gapText(gaps[0]!)).toContain('can run on no node:');
  });
});
