// Global Settings cosmetics (task VM-732): the small pure helpers behind them.
import { describe, expect, it } from 'vitest';
import { overrideCount } from '../../ui/ConfigEditor.js';
import { sessionOrder } from './SecuritySettings.js';
import { byCategory } from '../tools/model.js';

describe('settings cosmetics (VM-732)', () => {
  it('sessions: this device first, then the most recently active', () => {
    const s = (id: string, last_seen_at: string, current = false) => ({ id, last_seen_at, current });
    const list = [s('a', '2026-12-04T10:00:00Z'), s('b', '2026-12-04T09:00:00Z', true), s('c', '2026-12-04T11:00:00Z')];
    expect(sessionOrder(list).map((x) => x.id)).toEqual(['b', 'c', 'a']);
  });

  it('tools: grouped by category in the wizard order, unknown categories last and capitalised', () => {
    const t = (name: string, category: string) => ({ name, category });
    const groups = byCategory([t('go', 'toolchain'), t('claude', 'agent'), t('x', 'zeta'), t('rg', 'search')]);
    expect(groups.map(([label, items]) => [label, items.map((i) => i.name)])).toEqual([
      ['Coding agents', ['claude']],
      ['Search', ['rg']],
      ['Language toolchains', ['go']],
      ['Zeta', ['x']],
    ]);
  });

  it('the General count is labelled', () => {
    expect(overrideCount(1)).toBe('1 override');
    expect(overrideCount(3)).toBe('3 overrides');
  });
});
