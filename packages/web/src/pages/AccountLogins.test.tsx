// Accounts › Logins per node (task 380): cell states, auth labels, countdown and the matrix markup.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Account, Node } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { authLabel, countdown, loginCell, LoginsMatrix } from './AccountLogins.js';

const N1 = '01JNODE0000000000000000001';
const N2 = '01JNODE0000000000000000002';
const now = Date.parse('2026-11-27T10:00:00.000Z');
const acc = (over: Partial<Account>) =>
  ({
    id: '01JACC00000000000000000001',
    provider: 'codex',
    name: 'codex-main',
    kind: 'subscription',
    nodes: [],
    state: 'ok',
    state_reason: null,
    secret: null,
    node_states: {},
    ...over,
  }) as unknown as Account;
const vault = acc({
  id: '01JACC00000000000000000002',
  provider: 'claude',
  name: 'claude-main',
  secret: 'CLAUDE_SETUP_TOKEN',
});
const codex = acc({
  nodes: [N1],
  node_states: {
    [N1]: { state: 'ok', reason: null, invalid_at: null, last_ok_at: '2026-11-27T08:00:00.000Z', last_login_at: null },
    [N2]: { state: 'invalid', reason: 'refresh token reused', invalid_at: null, last_ok_at: null, last_login_at: null },
  },
});
const fresh = acc({ id: '01JACC00000000000000000003', name: 'codex-alt' });

describe('logins per node (task 380)', () => {
  it('cells: vault, ok with last ok, invalid with reason, not logged in', () => {
    expect(loginCell(vault, N1, now)).toMatchObject({ kind: 'vault', label: 'ok' });
    expect(loginCell({ ...vault, state: 'invalid', state_reason: 'expired' }, N1, now)).toMatchObject({
      kind: 'vault',
      label: 'invalid',
      meta: 'expired',
    });
    expect(loginCell(codex, N1, now)).toMatchObject({ kind: 'ok', meta: 'last ok 2 h ago' });
    expect(loginCell(codex, N2, now)).toMatchObject({ kind: 'invalid', meta: 'refresh token reused' });
    expect(loginCell(fresh, N1, now)).toMatchObject({ kind: 'none', label: 'not logged in' });
    expect(authLabel(vault)).toBe('setup-token · vault CLAUDE_SETUP_TOKEN');
    expect(authLabel(codex)).toBe('device login per node');
    expect(countdown('2026-11-27T10:14:12.000Z', now)).toBe('14:12');
    expect(countdown('2026-11-27T09:00:00.000Z', now)).toBe('0:00');
  });

  it('matrix: node columns, actions only where a login is missing or refused', () => {
    const nodes = [
      { id: N1, name: 'pi5-master', status: 'ready' },
      { id: N2, name: 'x86-box', status: 'ready' },
    ] as unknown as Node[];
    const html = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <LoginsMatrix accounts={[vault, codex, fresh]} nodes={nodes} />
      </QueryClientProvider>,
    );
    expect(html).toContain('pi5-master');
    expect(html).toContain('x86-box');
    expect(html).toContain('one credential, valid on every node');
    expect(html).toContain('aria-label="Re-login codex-main on x86-box"');
    expect(html).toContain('aria-label="Log in codex-alt on pi5-master"');
    expect(html).not.toContain('aria-label="Log in codex-main on pi5-master"');
    expect(html).not.toContain('Log in claude-main');
  });
});
