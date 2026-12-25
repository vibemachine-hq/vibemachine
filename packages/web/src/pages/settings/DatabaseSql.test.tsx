// Settings › Diagnostics › Database › SQL… (task VM-2842): empty, rows, dry run, written, error, phone, no copies.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { DbSqlResult } from '@vibem/shared';
import type { ComponentProps } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../lib/api.js';
import * as media from '../../ui/media.js';
import { UiModeProvider } from '../../ui/simple.js';
import { SqlConfirm, SqlDialog } from './DatabaseSql.js';

const READ: DbSqlResult = {
  read_only: true,
  dry_run: false,
  columns: ['name', 'hash', 'note'],
  rows: [['Квартира', '[hidden]', null]],
  truncated: false,
  hidden: ['hash'],
  changes: 0,
  backup: null,
};
const DRY: DbSqlResult = {
  ...READ,
  read_only: false,
  dry_run: true,
  columns: [],
  rows: [],
  hidden: [],
  changes: 6,
  removed: [
    { table: 'tasks', rows: 5 },
    { table: 'projects', rows: 1 },
  ],
  cleared: ['events'],
};
const backup = { name: 'v.db.bak-1', path: '/data/backups/v.db.bak-1', bytes: 5 << 20, created_at: '2026-12-25' };
const sql = 'DELETE FROM projects';

const html = (el: React.ReactElement) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <UiModeProvider mode="expert">{el}</UiModeProvider>
    </QueryClientProvider>,
  ).replaceAll('<!-- -->', '');
const dialog = (initial?: ComponentProps<typeof SqlDialog>['initial'], copyDir: string | null = '/data/backups') =>
  html(<SqlDialog copyDir={copyDir} onClose={() => {}} {...(initial ? { initial } : {})} />);
const button = (h: string, text: string) =>
  [...h.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].find((m) => m[2] === text)?.[1];

describe('SqlDialog', () => {
  it('opens read-only and empty', () => {
    const h = dialog();
    expect(h).toMatch(/role="switch" aria-checked="false" aria-label="Allow changes"/);
    expect(h).toContain('Off: the statement can only read.');
    expect(button(h, 'Run')).toContain('disabled');
    expect(button(h, 'Dry run')).toBeUndefined();
  });

  it('rows as a table with NULL, hidden columns named and a CSV download', () => {
    const h = dialog({ statement: 'SELECT 1', ran: { statement: 'SELECT 1', step: 'read', result: READ } });
    expect(h).toContain('<table');
    expect(h).toContain('Квартира');
    expect(h).toContain('NULL');
    expect(h).toContain('may hold secrets: hash');
    expect(h).toContain('Download the result as CSV');
  });

  it('no rows, and more rows than shown', () => {
    const ran = (r: Partial<DbSqlResult>) =>
      dialog({ statement: 'x', ran: { statement: 'x', step: 'read', result: { ...READ, ...r } } });
    expect(ran({ rows: [] })).toContain('No rows.');
    expect(ran({ rows: [] })).not.toContain('as CSV');
    expect(button(ran({ truncated: true }), 'Show up to 1,000')).toBeDefined();
  });

  it('a dry run says how many rows change and offers the change only for that statement', () => {
    const ran = { statement: sql, step: 'dry-run' as const, result: DRY };
    const h = dialog({ statement: sql, writing: true, ran });
    expect(h).toContain('Dry run: 6 rows would change. Nothing is changed yet.');
    expect(h).toContain('Would be deleted: tasks 5, projects 1');
    expect(h).toContain('References that would be cleared in: events');
    expect(button(h, 'Change 6 rows…')).toBeDefined();
    for (const other of [
      { statement: `${sql} WHERE 1`, writing: true, ran },
      { statement: sql, writing: false, ran },
    ]) {
      expect(button(dialog(other), 'Change 6 rows…')).toBeUndefined();
      expect(dialog(other)).toContain('changed since the dry run');
    }
  });

  it('the question shows the statement, the count and the copy; the result names the copy', () => {
    const q = html(
      <SqlConfirm
        ran={{ statement: sql, result: DRY }}
        copyDir="/data/backups"
        pending={false}
        error={null}
        onConfirm={() => {}}
        onClose={() => {}}
      />,
    );
    expect(q).toContain('Change 6 rows?');
    expect(q).toContain(sql);
    expect(q).toContain('into /data/backups');
    const done = { statement: sql, step: 'write' as const, result: { ...DRY, dry_run: false, backup } };
    const h = dialog({ statement: sql, writing: true, ran: done });
    expect(h).toContain('6 rows changed.');
    expect(h).toContain('>Deleted: tasks 5, projects 1');
    expect(h).toContain(backup.path);
    expect(button(h, 'Change 6 rows…')).toBeUndefined();
  });

  it('an error and a refusal say why', () => {
    expect(dialog({ error: new ApiError(400, 'validation_failed', 'SQL: no such table: x') })).toContain(
      'no such table: x',
    );
    expect(dialog({ error: new ApiError(403, 'forbidden', 'owner only') })).toContain('Owner only');
  });

  it('without copies nothing can be changed', () => {
    const h = dialog({ writing: true }, null);
    expect(h).toContain('cannot take a copy');
    expect(h).toMatch(/aria-checked="false" aria-label="Allow changes" disabled/);
    expect(button(h, 'Run')).toBeDefined();
  });

  it('a phone shows cards and offers no writing', () => {
    const spy = vi.spyOn(media, 'useMediaQuery').mockReturnValue(true);
    try {
      const h = dialog({ writing: true, statement: 'x', ran: { statement: 'x', step: 'read', result: READ } });
      expect(h).not.toContain('role="switch"');
      expect(h).toContain('Changing data needs a wider screen');
      expect(h).not.toContain('<table');
      expect(h).toContain('<dt');
      expect(button(h, 'Run')).toBeDefined();
    } finally {
      spy.mockRestore();
    }
  });
});
