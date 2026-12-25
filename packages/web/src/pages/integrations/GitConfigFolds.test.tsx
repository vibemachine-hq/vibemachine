import { describe, expect, it } from 'vitest';
import { renderBothModes } from '../../ui/renderModes.js';
import { GitConfigFolds } from './GitConfigFolds.js';

const row = (path: string, value: unknown, source = 'default') => ({ path, value, source, overridden: [] }) as never;
const rows = [
  row('git.identity.name', 'Agent'),
  row('git.identity.email', 'agent@example.com', 'global'),
  row('git.poll_minutes', 5),
  row('git.push_max_mb', 200),
  row('git.proxy_max_active', 4),
];
const editing = {
  pending: new Map(),
  selected: null,
  select: () => undefined,
  edit: () => undefined,
  undo: () => undefined,
  fieldErrors: new Map(),
  saving: false,
} as never;

describe('the folded git settings (VM-2789)', () => {
  const page = (location: string) => renderBothModes(<GitConfigFolds rows={rows} editing={editing} />, { location });
  const fold = (html: string, title: string) => html.match(new RegExp(`<details[^>]*data-fold="${title}"`))?.[0];

  it('two closed folds; simple mode leaves the limits out', () => {
    const { simple, expert } = page('/integrations/git');
    expect(fold(expert, 'Commit author and polling')).not.toContain('open=');
    expect(fold(expert, 'Limits')).not.toContain('open=');
    expect(expert).toContain('1 changed');
    expect(fold(simple, 'Commit author and polling')).toBeDefined();
    expect(fold(simple, 'Limits')).toBeUndefined();
  });

  it('a link to a key opens its fold, in simple mode too', () => {
    const { simple, expert } = page('/integrations/git?setting=git.push_max_mb');
    expect(fold(simple, 'Limits')).toContain('open=');
    expect(fold(expert, 'Commit author and polling')).not.toContain('open=');
  });
});
