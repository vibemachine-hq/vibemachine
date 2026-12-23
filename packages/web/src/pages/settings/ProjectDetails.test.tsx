// Project settings: description, priority and definition of done; Mark as done and Reopen (VM-2819).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../lib/api.js';
import { renderBothModes } from '../../ui/renderModes.js';
import { FinishDialog, FinishProjectCard } from './FinishProject.js';
import {
  conflictProject,
  detailsPatch,
  draftProblem,
  editDraft,
  newerValues,
  ProjectDetailsForm,
  ProjectDetailsView,
} from './ProjectDetails.js';

const project = (over: Partial<Project> = {}): Project =>
  ({
    id: 'P1',
    version: 3,
    slug: 'shop',
    name: 'Shop',
    kind: 'product',
    status: 'active',
    description: '',
    definition_of_done: '',
    priority: 0,
    ...over,
  }) as Project;
const noop = () => undefined;
const view = (over: Partial<Parameters<typeof ProjectDetailsView>[0]> = {}) =>
  renderToString(
    <ProjectDetailsView
      base={project()}
      draft={{}}
      newer={null}
      workshop={false}
      saving={false}
      error={null}
      onEdit={noop}
      onTakeNewer={noop}
      onSave={noop}
      onDiscard={noop}
      {...over}
    />,
  );
const inClient = (node: React.ReactNode) =>
  renderToString(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);

describe('project details form', () => {
  it('empty: every field with its hint, nothing to save', () => {
    const { simple, expert } = renderBothModes(<ProjectDetailsForm project={project()} />);
    for (const html of [simple, expert]) {
      expect(html).toContain('Description</label>');
      expect(html).toContain('Definition of done</label>');
      expect(html).not.toContain('Save details');
    }
    expect(expert).toContain('type="number"');
    expect(simple).not.toContain('Priority');
    expect(inClient(<ProjectDetailsForm project={project({ kind: 'workshop' })} />)).not.toContain('Priority');
  });

  it('filled: line breaks and non-Latin text as typed', () => {
    const text = 'Синхронизация\n\n  • 同期 every night\nمرحبا';
    const html = view({ base: project({ description: text, definition_of_done: 'one\ntwo', priority: -2 }) });
    expect(html).toContain(text);
    expect(html).toContain('one\ntwo');
    expect(html).toContain('value="-2"');
  });

  it('only edited fields are drafted and sent, together; typing a value back is no edit', () => {
    const p = project({ description: 'a', priority: 1 });
    let d = editDraft({}, p, 'description', 'b\nc');
    d = editDraft(d, p, 'priority', ' 4 ');
    expect(detailsPatch(d)).toEqual({ description: 'b\nc', priority: 4 });
    expect(editDraft(d, p, 'description', 'a')).toEqual({ priority: ' 4 ' });
    expect(view({ base: p, draft: d })).toContain('Save details');
  });

  it('a priority that is no whole number is refused at the field', () => {
    for (const bad of ['', '1.5', 'x', '1e3', '99999999999999999999'])
      expect(draftProblem({ priority: bad })).not.toBeNull();
    expect(draftProblem({ priority: '-3' })).toBeNull();
    const html = view({ draft: { priority: '1.5' } });
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('Priority is a whole number.');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Save details/);
  });

  it('a version conflict: the newer values are shown, the draft stays', () => {
    const before = project({ description: 'old', definition_of_done: 'old' });
    const now = project({ version: 4, description: 'theirs', definition_of_done: 'old', priority: 7 });
    expect(conflictProject(new ApiError(409, 'version_conflict', 'stale', { current: now }))).toEqual(now);
    expect(conflictProject(new ApiError(409, 'conflict', 'other', { current: now }))).toBeNull();
    const draft = { description: 'mine', definition_of_done: 'my done' };
    const newer = newerValues(draft, before, now);
    expect(newer).toEqual({ description: 'theirs' });
    const html = view({ base: now, draft, newer });
    expect(html).toContain('>mine</textarea>');
    expect(html).toContain('>my done</textarea>');
    expect(html).toContain('theirs');
    expect(html).toContain('value="7"');
    expect(html).toContain('The project changed while you were editing.');
    expect(html).toContain('Save again');
  });

  it('refused (no right): the reason, with the typed text still there', () => {
    const html = view({ draft: { description: 'mine' }, error: 'Permission denied.' });
    expect(html).toContain('Permission denied.');
    expect(html).toContain('>mine</textarea>');
  });
});

describe('Mark as done (Danger zone)', () => {
  it('active and paused: the button; done: Reopen; archived: nothing', () => {
    for (const status of ['active', 'paused'] as const) {
      expect(inClient(<FinishProjectCard project={project({ status })} />)).toContain('Mark as done…</button>');
    }
    const done = inClient(<FinishProjectCard project={project({ status: 'done' })} />);
    expect(done).toContain('Reopen</button>');
    expect(done).not.toContain('Mark as done');
    expect(inClient(<FinishProjectCard project={project({ status: 'archived' })} />)).toBe('');
  });

  it('the confirmation says what stops and quotes the definition of done; a refusal shows in it', () => {
    const dialog = (dod: string, error: string | null) =>
      renderToString(
        <FinishDialog
          project={{ name: 'Shop', definition_of_done: dod }}
          pending={false}
          error={error}
          onClose={noop}
          onConfirm={noop}
        />,
      );
    const html = dialog('first\nsecond', 'Permission denied.');
    expect(html).toContain('No new runs or chats start');
    expect(html).toContain('Its schedules are skipped.');
    expect(html).toContain('first\nsecond');
    expect(html).toContain('Permission denied.');
    expect(dialog(' ', null)).not.toContain('Its definition of done');
  });
});
