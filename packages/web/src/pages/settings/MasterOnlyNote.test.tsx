// Whole-master settings in a project (task VM-2840): the stored ones with Remove, refused and error states, the link of
// a key the project has no row for, and the rows the project page keeps.
import { isRunAccessKey, settingScope, settingsIndex, VERIFICATION_KEYS } from '@vibem/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { buildPatch, type ConfigRow, type PendingEdit } from '../../ui/config.js';
import { masterOnlyKey, MasterOnlyNoteView, storedMasterOnly } from './MasterOnlyNote.js';
import { SettingsGroups } from './SettingsGroups.js';
import { NOT_ALLOWED } from '../../ui/notAllowed.js';

const DEFAULTS = settingsIndex().map((e): ConfigRow => ({
  path: e.path,
  value: e.default,
  source: 'default',
  overridden: [],
}));
const own = (path: string, value: unknown): ConfigRow => ({
  path,
  value,
  source: 'project',
  overridden: [{ source: 'default', value: null }],
});
const WAL = own('db_health.wal_mb', 64);

function editor(over: Partial<ConfigEditing> = {}): ConfigEditing {
  const pending = new Map<string, PendingEdit>();
  return {
    pending,
    selected: null,
    select: () => undefined,
    edit: (path, e) => void pending.set(path, e),
    undo: (path) => void pending.delete(path),
    discard: () => pending.clear(),
    submit: () => undefined,
    saving: false,
    error: null,
    invalid: false,
    fieldErrors: new Map(),
    ...over,
  };
}
const note = (rows: ConfigRow[], props: Partial<Parameters<typeof MasterOnlyNoteView>[0]> = {}) =>
  renderToString(
    <MemoryRouter>
      <MasterOnlyNoteView rows={rows} editing={editor()} {...props} />
    </MemoryRouter>,
  );
const page = (rows: ConfigRow[], url: string, props: Partial<Parameters<typeof SettingsGroups>[0]> = {}) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[url]}>
        <SettingsGroups rows={rows} editing={editor()} layer="project" {...props} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
const shown = (html: string) => new Set([...html.matchAll(/data-setting="([^"]+)"/g)].map((m) => m[1]!));

describe('MasterOnlyNote', () => {
  it('empty: nothing while the project stores no whole-master key', () => {
    expect(note([...DEFAULTS, own('context.repo_map_tokens', 4000)])).toBe('');
    expect(note([{ ...WAL, source: 'global' }])).toBe('');
  });

  it('filled: each stored key once with its value and Remove; a staged one says so with Undo', () => {
    const rows = [WAL, own('tools.policy.claude', 'auto'), own('tools.policy.codex', 'manual')];
    expect(storedMasterOnly(rows).map((s) => s.key)).toEqual(['db_health.wal_mb', 'tools.policy']);
    const html = note(rows);
    expect(html).toContain('No effect in this project.');
    expect(html).toContain('db_health.wal_mb = 64');
    expect(html).toContain('tools.policy = claude: auto, codex: manual');
    expect(html).toContain('href="/settings?setting=db_health.wal_mb"');
    expect(html.match(/>Remove</g)).toHaveLength(2);

    const pending = new Map<string, PendingEdit>([['tools.policy', { kind: 'reset' }]]);
    const staged = note(rows, { editing: editor({ pending }) });
    expect(staged).toContain('Removed when you save');
    expect(staged.match(/>Remove</g)).toHaveLength(1);
    expect(buildPatch(pending)).toEqual({ tools: { policy: null } });
  });

  it('refused: Remove is disabled and the reason is in sight', () => {
    const html = note([WAL], { refused: NOT_ALLOWED });
    expect(html).toContain(`>${NOT_ALLOWED}</p>`);
    expect(html.match(/<button[^>]*>/)![0]).toContain('disabled=""');
  });

  it('error: the answer of a failed save stands at the key', () => {
    const html = note([WAL], { editing: editor({ fieldErrors: new Map([['db_health.wal_mb', 'at least 1']]) }) });
    expect(html).toMatch(/role="alert"[^>]*>at least 1</);
  });
});

describe('project settings rows (VM-2840)', () => {
  // `?setting=` of an Advanced key opens the collapsed section, `?advanced=1` the rest.
  const ALL = '/?advanced=1&setting=context.repo_map_tokens';

  it('has a row for every key that works in a project and none for the others', () => {
    const keys = shown(page(DEFAULTS, ALL));
    // Edited in their own section of the project settings, or folded into one row per group on this page.
    const elsewhere =
      /^(mcp|skills|prompt_builder|permissions|permissions_until|integrations\.(roles|issue_intake)|gate_hooks)(\.|$)/;
    const folded = /^(modes|placement|run_as|runtime|network|inbox\.auto_resolve_minutes)\./;
    // The run access ladder edits its keys; the verification keys show under their level on demand (VM-1756).
    const grouped = (p: string) => isRunAccessKey(p) || (VERIFICATION_KEYS as readonly string[]).includes(p);
    const missing = settingsIndex()
      .map((e) => e.path)
      .filter(
        (p) => settingScope(p) === 'project' && !keys.has(p) && !elsewhere.test(p) && !folded.test(p) && !grouped(p),
      );
    expect(missing).toEqual([]);
    for (const p of [
      'context.repo_map_tokens',
      'context.code_search_tokens',
      'context.dynamic_budget_tokens',
      'preview.ports',
    ])
      expect(keys, p).toContain(p);
    expect([...keys].filter((p) => masterOnlyKey(p) !== null)).toEqual([]);
  });

  it('the whole-master rows stay on the platform page and in the internal project', () => {
    expect(shown(page(DEFAULTS, ALL, { layer: 'global' }))).toContain('db_health.wal_mb');
    expect(shown(page(DEFAULTS, ALL, { wholeMaster: true }))).toContain('db_health.wal_mb');
  });

  it('a link to a whole-master key leads to the platform settings, or to the note when it is stored', () => {
    const link = page(DEFAULTS, '/?setting=db_health.wal_mb');
    expect(link).toContain('Open it in the platform settings');
    expect(link).not.toContain('There is no setting');
    expect(link).toMatch(/aria-expanded="false"[^>]*aria-controls="settings-advanced-body"/);
    const stored = page([...DEFAULTS.filter((r) => r.path !== WAL.path), WAL], '/?setting=db_health.wal_mb');
    expect(stored).not.toContain('Open it in the platform settings');
    expect(stored).toContain('data-testid="master-only-note"');
  });
});
