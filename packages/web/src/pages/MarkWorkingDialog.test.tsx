// Accounts › Mark as working again (VM-2820): what is set back, the choice, the warning and who may not do it.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Account } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../auth/AuthGate.js';
import { markBodies, markedInvalid, MarkWorkingDialog } from './MarkWorkingDialog.js';

const login = (state: 'ok' | 'invalid') => ({ state, reason: null, invalid_at: null, last_ok_at: null });
const account = (over: Partial<Account>) =>
  ({ id: 'A1', name: 'codex-pi', state: 'ok', version: 3, secret: null, node_states: {}, ...over }) as Account;

const render = (a: Account, scope = 'owner', node?: string) => {
  const c = new QueryClient();
  c.setQueryData(ME_KEY, { authenticated: true, scope });
  return renderToString(
    <QueryClientProvider client={c}>
      <MarkWorkingDialog
        account={a}
        nodeNames={
          new Map([
            ['N1', 'pi5'],
            ['N2', 'mini'],
          ])
        }
        {...(node ? { node } : {})}
        onClose={() => {}}
      />
    </QueryClientProvider>,
  );
};

describe('Mark as working again', () => {
  const two = account({ node_states: { N1: login('invalid'), N2: login('invalid'), N3: login('ok') } });

  it('is offered for an invalid account or node login only', () => {
    expect(markedInvalid(account({}))).toBe(false);
    expect(markedInvalid(account({ state: 'limited', node_states: { N3: login('ok') } }))).toBe(false);
    expect(markedInvalid(account({ state: 'invalid' }))).toBe(true);
    expect(markedInvalid(two)).toBe(true);
  });

  it('one node, every node one by one (a limit stays), or the account itself', () => {
    expect(markBodies(two, 'N2')).toEqual([{ state: 'ok', node: 'N2' }]);
    expect(markBodies({ ...two, state: 'limited' }, null)).toEqual([
      { state: 'ok', node: 'N1' },
      { state: 'ok', node: 'N2' },
    ]);
    expect(markBodies({ ...two, state: 'invalid' }, null)).toEqual([{ state: 'ok' }]);
  });

  it('offers everywhere or each node and warns that a broken login fails again', () => {
    const html = render(two);
    expect(html).toContain('Everywhere');
    expect(html).toContain('Only on pi5');
    expect(html).toContain('Only on mini');
    expect(html).toContain('marks it invalid again');
    expect(render(account({ node_states: { N1: login('invalid') } }))).not.toContain('type="radio"');
  });

  it('starts with the node it was opened for', () => {
    const checked = render(two, 'owner', 'N2').match(/<input[^>]*checked[^>]*>\s*<span[^>]*>([^<]*)/);
    expect(checked?.[1]).toBe('Only on mini');
  });

  it('who may not change accounts reads why', () => {
    const html = render(two, 'controller:P1');
    expect(html).toContain('Only the owner can change an account.');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Mark as working</);
  });
});
