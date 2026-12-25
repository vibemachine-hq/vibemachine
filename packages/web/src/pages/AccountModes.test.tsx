// Which kinds of runs an account takes (VM-2845): no limit, limited, nobody left for a kind, refused, not read.
import { SESSION_MODES, type Account, type Integration } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../auth/AuthGate.js';
import { renderBothModes } from '../ui/renderModes.js';
import { AccountLimit, choiceWarning, limitOf, storedModes, unservedModes, unservedText } from './AccountModes.js';
import { EditAccountDialog } from './AccountsPage.js';
import { INTEGRATIONS_KEY } from './integrations/query.js';
import { NOT_ALLOWED } from './settings/CheckAction.js';

const account = (id: string, enabled = true) =>
  ({ id, version: 1, provider: 'claude', name: id, kind: 'api_key', priority: 0, color: 1, enabled }) as Account;
const row = (id: string, run_modes: Integration['run_modes']) => ({ id, version: 1, run_modes }) as Integration;
const dialog = (rows: Integration[] | null, scope = 'owner') =>
  renderBothModes(<EditAccountDialog account={account('a')} others={[account('b')]} onClose={() => undefined} />, {
    seed: (c) => {
      c.setQueryData(ME_KEY, { authenticated: true, scope });
      if (rows) c.setQueryData(INTEGRATIONS_KEY, rows);
    },
  });

describe('kinds of runs of an account', () => {
  it('none or all chosen is no limit; a choice keeps the order of the modes', () => {
    expect(storedModes([])).toBeNull();
    expect(storedModes([...SESSION_MODES])).toBeNull();
    expect(storedModes(['test', 'dev'])).toEqual(['dev', 'test']);
    expect(limitOf('x', [row('a', ['dev'])])).toBeNull();
    expect(limitOf('a', [row('a', ['dev'])])).toEqual(['dev']);
  });

  it('names the kinds no enabled account takes', () => {
    const rows = [row('a', ['dev']), row('b', ['test', 'merge', 'chat'])];
    expect(unservedModes([account('a'), account('b')], rows)).toEqual(['controller']);
    expect(unservedModes([account('a'), account('b', false)], rows)).toEqual(['test', 'merge', 'controller', 'chat']);
    expect(unservedModes([account('a'), account('c')], rows)).toEqual([]);
    expect(unservedModes([account('a', false)], rows)).toEqual([]);
    expect(unservedText([])).toBeNull();
    expect(unservedText(['test', 'merge'])).toContain('may take test and merge runs');
  });

  it('in the dialog also the kinds left without an account of this provider', () => {
    const codex = { ...account('c'), provider: 'codex' } as Account;
    const rows = [row('a', ['dev', 'chat']), row('c', null)];
    expect(choiceWarning(account('a'), [codex], rows)).toContain(
      'No claude account is left for: test, merge, controller.',
    );
    expect(choiceWarning(account('a'), [account('b'), codex], rows)).toBeNull();
    expect(choiceWarning(account('a'), [], rows)).toContain('No enabled account');
  });

  it('the pool shows the limit, and nothing for an account without one', () => {
    expect(renderToString(<AccountLimit limit={['dev', 'test']} />)).toContain('only dev, test');
    expect(renderToString(<AccountLimit limit={null} />)).toBe('');
  });
});

describe('Edit account: Use for', () => {
  it('empty: every kind; expert mode only', () => {
    const { simple, expert } = dialog([row('a', null), row('b', null)]);
    expect(expert).toContain('None chosen: every kind of run');
    expect(expert).not.toContain('checked=""');
    expect(simple).not.toContain('Use for');
  });

  it('filled: the chosen kinds are ticked, a kind nobody takes is a warning', () => {
    const { expert } = dialog([row('a', ['dev']), row('b', ['test', 'merge', 'chat'])]);
    expect(expert.match(/checked=""/g)).toHaveLength(1);
    expect(expert).toContain('No enabled account may take controller runs');
    expect(dialog([row('a', ['dev']), row('b', null)]).expert).not.toContain('No enabled account');
  });

  it('refused: disabled with the reason; absent while the integrations are not read', () => {
    const { expert } = dialog([row('a', null)], 'project');
    expect(expert).toContain(NOT_ALLOWED);
    expect(expert).toMatch(/<fieldset[^>]*disabled=""/);
    expect(dialog(null).expert).not.toContain('Use for');
  });
});
