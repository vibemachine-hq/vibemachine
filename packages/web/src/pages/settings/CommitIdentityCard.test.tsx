// Project › Settings › Git (task VM-1337): the commit identity rows with their source.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { ConfigRow } from '../../ui/config.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { CommitIdentityCard, identityRows } from './CommitIdentityCard.js';

const row = (path: string, value: unknown, source = 'default', overridden: ConfigRow['overridden'] = []): ConfigRow =>
  ({ path, value, source, overridden }) as ConfigRow;

const editing: ConfigEditing = {
  pending: new Map(),
  selected: null,
  select: () => undefined,
  edit: () => undefined,
  undo: () => undefined,
  discard: () => undefined,
  submit: () => undefined,
  saving: false,
  error: null,
  invalid: false,
  fieldErrors: new Map(),
};

const rows = [
  row('git.poll_minutes', 5),
  row('git.identity.email', 'bot@shop.example', 'project', [{ source: 'default', value: 'agent@vibemachine.invalid' }]),
  row('git.identity.name', 'VibeMachine agent'),
];

describe('commit identity card (VM-1337)', () => {
  it('lists name then e-mail and nothing else', () => {
    expect(identityRows(rows).map((r) => r.path)).toEqual(['git.identity.name', 'git.identity.email']);
  });

  it('shows the effective values with their source', () => {
    const html = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <CommitIdentityCard rows={rows} editing={editing} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('Commit identity');
    expect(html).toContain('Commit author name');
    expect(html).toContain('VibeMachine agent');
    expect(html).toContain('bot@shop.example');
    expect(html).not.toContain('git.poll_minutes');
    // The e-mail is this project's own value; the name is built-in and has no badge (VM-2882).
    expect(html.match(/data-provenance="\w+"/g)).toEqual(['data-provenance="project"']);
  });
});
