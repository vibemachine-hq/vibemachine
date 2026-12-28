// The runaway limits per kind of session (task VM-2824): defaults by guard level, exceptions, refused and error states.
import { settingsIndex } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { buildPatch, type ConfigRow, type PendingEdit } from '../../ui/config.js';
import { GuardLimitsView } from './GuardLimits.js';
import { guardLimitRows, isGuardLimitKey, removeException, undoException } from './guardLimitsModel.js';
import { NOT_ALLOWED } from '../../ui/notAllowed.js';

const DEFAULTS = settingsIndex()
  .filter((e) => isGuardLimitKey(e.path))
  .map((e): ConfigRow => ({ path: e.path, value: e.default, source: 'default', overridden: [] }));
/** The defaults with some numbers set by a layer. */
const withSet = (set: Record<string, [value: number, source: ConfigRow['source']]>) =>
  DEFAULTS.map((r): ConfigRow => {
    const own = set[r.path];
    return own ? { ...r, value: own[0], source: own[1], overridden: [{ source: 'default', value: r.value }] } : r;
  });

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
const view = (props: Partial<Parameters<typeof GuardLimitsView>[0]> = {}) =>
  renderToString(
    <MemoryRouter>
      <GuardLimitsView rows={DEFAULTS} editing={editor()} layer="global" {...props} />
    </MemoryRouter>,
  );
const limit = (rows: ConfigRow[], e: ConfigEditing, key: string, layer: 'global' | 'project' = 'global') =>
  guardLimitRows(rows, e, layer, 'normal').find((l) => l.key === key)!;
const RESEARCH = 'task_types.research.guards.tasks_created';
const MERGE = 'guards.run.merge.api_calls';

describe('GuardLimitsView', () => {
  it('empty: every limit with its defaults and "+ exception", no exception', () => {
    const html = view();
    expect(html.split('data-limit=')).toHaveLength(7);
    expect(html).not.toContain('data-exception=');
    expect(html).toContain('aria-label="Add an exception: Tasks created"');
    expect(html).toContain(`data-setting="${RESEARCH}"`);
  });

  it('filled: the exception with its number, Remove and the default it replaces', () => {
    const html = view({ rows: withSet({ [MERGE]: [900, 'global'] }) });
    expect(html).toContain('value="900"');
    expect(html).toContain('instead of 1,000');
    expect(html).toContain('aria-label="Remove the exception: API calls, Merge runs"');
    const project = view({ rows: withSet({ [MERGE]: [900, 'global'] }), layer: 'project' });
    expect(project).toContain('from the platform');
    expect(project).not.toContain('Remove the exception');
  });

  it('refused: nothing can be changed and the reason is shown', () => {
    const html = view({ rows: withSet({ [MERGE]: [900, 'global'] }), refused: NOT_ALLOWED });
    expect(html).toContain(NOT_ALLOWED);
    for (const tag of html.match(/<(select|input|button)[^>]*>/g)!) expect(tag).toContain('disabled=""');
  });

  it('error: the refused number says why', () => {
    const editing = editor({ fieldErrors: new Map([[MERGE, 'at least 1']]) });
    expect(view({ rows: withSet({ [MERGE]: [900, 'global'] }), editing })).toContain('at least 1');
  });
});

describe('guard limit exceptions', () => {
  it('the defaults follow the guard level, controllers excepted; a platform number is a project’s default', () => {
    const at = (level: string, id: string) =>
      guardLimitRows(DEFAULTS, editor(), 'global', level)[0]!.cells.find((c) => c.id === id)!.fallback;
    expect(['normal', 'strict', 'loose'].map((l) => at(l, 'merge'))).toEqual([1000, 500, 2000]);
    expect(at('strict', 'controller')).toBe(at('normal', 'controller'));
    expect(at('strict', 'research')).toBe(Math.floor(at('normal', 'research')! / 2));
    const cells = limit(withSet({ [MERGE]: [900, 'global'] }), editor(), 'api_calls', 'project').cells;
    expect(cells.find((c) => c.path === MERGE)).toMatchObject({ fallback: 900, exception: 'below' });
  });

  it('an own raise that is off starts with the task limit of its kind', () => {
    const cells = limit(DEFAULTS, editor(), 'self_raise_max').cells;
    expect(cells.find((c) => c.id === 'dev')).toMatchObject({ fallback: null, start: 50 });
    expect(cells.some((c) => c.id === 'controller')).toBe(false);
  });

  it('sets one and removes it again', () => {
    const e = editor();
    e.edit(RESEARCH, { kind: 'set', value: 80 });
    expect(buildPatch(e.pending)).toEqual({ task_types: { research: { guards: { tasks_created: 80 } } } });
    const rows = withSet({ [RESEARCH]: [80, 'global'] });
    const saved = editor();
    const l = limit(rows, saved, 'tasks_created');
    removeException(
      saved,
      l,
      l.cells.find((c) => c.path === RESEARCH)!,
      'global',
    );
    expect(buildPatch(saved.pending)).toEqual({ task_types: { research: { guards: { tasks_created: null } } } });
    const after = limit(rows, saved, 'tasks_created');
    const cell = after.cells.find((c) => c.path === RESEARCH)!;
    expect(cell).toMatchObject({ staged: 'removed', value: cell.fallback });
    undoException(saved, after, cell);
    expect(saved.pending.size).toBe(0);
  });

  it('removing one of a limit set for all modes drops the shared default and keeps the other modes', () => {
    const rows = withSet({
      'guards.run.dev.api_calls': [700, 'global'],
      'guards.run.test.api_calls': [700, 'global'],
      [MERGE]: [700, 'global'],
    });
    const e = editor();
    const l = limit(rows, e, 'api_calls');
    removeException(
      e,
      l,
      l.cells.find((c) => c.path === MERGE)!,
      'global',
    );
    expect(buildPatch(e.pending)).toEqual({
      guards: {
        run: {
          default: { api_calls: null },
          dev: { api_calls: 700 },
          test: { api_calls: 700 },
          merge: { api_calls: null },
        },
      },
    });
    const after = limit(rows, e, 'api_calls');
    undoException(
      e,
      after,
      after.cells.find((c) => c.path === MERGE)!,
    );
    expect(e.pending.size).toBe(0);
  });
});
