// The questions of a task's actions (VM-2826): empty, filled, refused (no right) and error states of each.
import { boardData, boardKey } from './boardData.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Task } from '@vibem/shared';
import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../lib/api.js';
import {
  CancelTaskDialog,
  changeLines,
  duplicateChoices,
  undoRefusal,
  UndoPreview,
  VerifyTaskDialog,
} from './TaskDialogs.js';

const none = () => undefined;
const task = (n: number, over: Partial<Task> = {}) =>
  ({
    id: `T${n}`,
    key: `SH-${n}`,
    title: `Task ${n}`,
    project_id: 'P1',
    status: 'ready',
    version: 1,
    created_at: `2026-12-0${n}T00:00:00Z`,
    ...over,
  }) as Task;
const board = [
  task(1, { title: 'VAT export' }),
  task(2, { title: 'Export VAT rows', status: 'done' }),
  task(3, { title: 'VAT export old', status: 'cancelled' }),
  task(4, { title: 'VAT export again' }),
];
const html = (node: ReactElement, tasks: Task[] | null = board) => {
  const client = new QueryClient();
  if (tasks) client.setQueryData(boardKey('P1'), boardData(tasks));
  return renderToString(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
};
const refused = 'This needs the right tasks.cancel';
const apiError = (status: number, code: string, details: unknown) =>
  Object.assign(Object.create(ApiError.prototype) as ApiError, {
    status,
    code,
    details,
    message: 'the master said no',
  });

describe('Cancel: Duplicate of', () => {
  it('finds tasks by key or title, never itself or a cancelled one, open ones first', () => {
    expect(duplicateChoices(board, board[3]!, 'vat export').map((t) => t.key)).toEqual(['SH-1', 'SH-2']);
    expect(duplicateChoices(board, board[0]!, 'sh-2').map((t) => t.key)).toEqual(['SH-2']);
    expect(duplicateChoices(board, board[0]!, '  ')).toEqual([]);
  });

  it('empty: a plain cancel; a search lists matches or says there are none; a pick names the task', () => {
    const empty = html(<CancelTaskDialog task={board[3]!} onClose={none} onConfirm={none} />);
    expect(empty).toContain('Cancel SH-4?');
    expect(empty).toContain('>Cancel task<');
    expect(empty).not.toContain('Matching tasks');
    const found = html(<CancelTaskDialog task={board[3]!} initialQuery="export" onClose={none} onConfirm={none} />);
    expect(found).toContain('Matching tasks');
    expect(found).toContain('VAT export');
    const nothing = html(<CancelTaskDialog task={board[3]!} initialQuery="zzz" onClose={none} onConfirm={none} />);
    expect(nothing).toContain('No open or done task matches.');
    const picked = html(<CancelTaskDialog task={board[3]!} initialPick={board[0]!} onClose={none} onConfirm={none} />);
    expect(picked).toContain('Cancel as duplicate');
    expect(picked).toContain('SH-1');
  });

  it('loading and refused', () => {
    const q = <CancelTaskDialog task={board[3]!} initialQuery="x" error={refused} onClose={none} onConfirm={none} />;
    const out = html(q, null);
    expect(out).toContain('Loading the tasks…');
    expect(out).toContain(refused);
  });
});

describe('Verify: No browser check needed', () => {
  it('needs a reason once ticked; shows why the master refused', () => {
    const plain = html(<VerifyTaskDialog task={board[0]!} onClose={none} onConfirm={none} />);
    expect(plain).toContain('Note (optional)');
    expect(plain).not.toContain('disabled=""');
    const ticked = html(
      <VerifyTaskDialog task={board[0]!} initialNoBrowser error={refused} onClose={none} onConfirm={none} />,
    );
    expect(ticked).toContain('>Reason<');
    expect(ticked).toContain('disabled=""');
    expect(ticked).toContain(refused);
  });
});

describe('Undo my last change', () => {
  const at = new Date().toISOString();
  const show = (over: Partial<Parameters<typeof UndoPreview>[0]>) =>
    html(
      <UndoPreview task={board[0]!} preview={undefined} error={null} historyHref="/activity/history?id=T1" {...over} />,
    );

  it('says what it changes before it does, with keys for ids, and what stays', () => {
    const out = show({
      preview: {
        version: 5,
        restores: 4,
        at,
        changes: [
          { field: 'status', from: 'cancelled', to: 'ready' },
          { field: 'duplicate_of', from: 'T2', to: null },
        ],
        kept: ['source'],
      },
      keyOf: (id) => (id === 'T2' ? 'SH-2' : id),
    });
    for (const s of ['− Cancelled', '+ Ready', 'Duplicate of', '− SH-2', '+ none', 'Stays as it is: source.'])
      expect(out).toContain(s);
    expect(show({ preview: { version: 5, restores: 4, at, changes: [], kept: ['status'] } })).toContain(
      'Nothing of your',
    );
    expect(show({})).toContain('Reading your last change…');
  });

  it('long texts show only the lines that differ', () => {
    const c = { field: 'description', from: 'same\nnew line', to: 'same\nold line' };
    expect(changeLines(c, (id) => id)).toEqual({ out: ['new line'], back: ['old line'] });
  });

  it('names who wrote since and links the history; other refusals and errors in words', () => {
    const since = show({ error: apiError(409, 'conflict', { reason: 'changed_since', actor: 'run:R1' }) });
    expect(since).toContain('run:R1 changed SH-1 after your last change');
    expect(since).toContain('Open the task history');
    expect(undoRefusal(apiError(409, 'conflict', { reason: 'created' }), 'SH-1')?.text).toContain('created SH-1');
    expect(undoRefusal(apiError(409, 'conflict', { reason: 'none' }), 'SH-1')?.text).toContain('not changed SH-1');
    expect(undoRefusal(apiError(409, 'version_conflict', {}), 'SH-1')?.text).toContain('Nothing was undone');
    const denied = show({ error: apiError(403, 'permission_denied', {}) });
    expect(denied).toContain('The master said no.');
    expect(denied).not.toContain('Open the task history');
  });
});
