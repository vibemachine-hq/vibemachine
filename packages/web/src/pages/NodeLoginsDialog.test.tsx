// Delete account logins on a machine (task VM-2830): loading, empty, the list, refused, failed and done.
import type { Account } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api.js';
import { deleteLoginsBlocked, DeleteLoginsView, loginsOn, type DeleteLoginsViewProps } from './NodeLoginsDialog.js';

const noop = () => undefined;
const account = (id: string, over: Partial<Account> = {}) =>
  ({
    id,
    name: `name-${id}`,
    color: 0,
    provider: 'codex',
    secret: null,
    nodes: ['N1'],
    node_states: {},
    ...over,
  }) as Account;
const view = (over: Partial<DeleteLoginsViewProps> = {}) =>
  renderToString(
    <DeleteLoginsView
      node={{ name: 'deck' }}
      logins={[account('A'), account('B')]}
      blocked={null}
      typed=""
      onTyped={noop}
      pending={false}
      nameOf={(id) => `name-${id}`}
      onDelete={noop}
      onClose={noop}
      {...over}
    />,
  ).replaceAll('<!-- -->', '');
const button = (html: string) => /<button[^>]*>Delete logins<\/button>/.exec(html)?.[0];

describe('Delete account logins (VM-2830)', () => {
  it('counts the logins stored on the node, not vault keys or other nodes', () => {
    const all = [
      account('A'),
      account('B', { nodes: ['N2'] }),
      account('C', { secret: 'KEY' }),
      account('D', { nodes: [], node_states: { N1: { state: 'invalid' } } as never }),
    ];
    expect(loginsOn(all, 'N1').map((a) => a.id)).toEqual(['A', 'D']);
  });

  it('lists the accounts and deletes only after the typed name', () => {
    expect(view()).toContain('name-A');
    expect(button(view())).toContain('disabled=""');
    expect(button(view({ typed: 'dec' }))).toContain('disabled=""');
    expect(button(view({ typed: 'deck' }))).not.toContain('disabled=""');
    expect(view({ typed: 'deck', pending: true })).toContain('Deleting…');
  });

  it('loading and empty: nothing to delete', () => {
    expect(view({ logins: undefined })).toContain('Loading…');
    const empty = view({ logins: [] });
    expect(empty).toContain('No account is logged in on this machine.');
    expect(button(empty)).toBeUndefined();
  });

  it('refused: the reason instead of the confirmation', () => {
    expect(deleteLoginsBlocked({ name: 'deck', connected: true }, 'owner')).toBeNull();
    expect(deleteLoginsBlocked({ name: 'deck', connected: false }, 'owner')).toContain('deck is not connected');
    const blocked = deleteLoginsBlocked({ name: 'deck', connected: true }, 'controller:global');
    const html = view({ blocked, typed: 'deck' });
    expect(html).toContain('Only the owner can delete account logins.');
    expect(button(html)).toContain('disabled=""');
    expect(html).not.toContain('to confirm');
  });

  it('a failed deletion and a list that did not load say why', () => {
    const error = new ApiError(502, 'unavailable', 'the node could not wipe its accounts');
    expect(view({ error, typed: 'deck' })).toContain('he node could not wipe its accounts');
    expect(view({ logins: undefined, loadError: error })).toContain('he node could not wipe its accounts');
  });

  it('done: what was deleted and what a session still uses', () => {
    const html = view({ result: { removed: ['A'], busy: ['B'] } });
    expect(html).toContain('Deleted 1 login: name-A.');
    expect(html).toContain('because a session uses it: name-B.');
    expect(button(html)).toBeUndefined();
  });
});
