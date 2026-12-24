// Gate webhooks in Settings › Safety (task VM-2824): the row's states and what a form or a removal saves per layer.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { buildPatch, type ConfigRow, type PendingEdit } from '../../ui/config.js';
import { NOT_ALLOWED } from './CheckAction.js';
import { GateHooksView } from './GateHooks.js';
import {
  freeGates,
  gateHookEntries,
  hookErrors,
  parseTimeout,
  removeHook,
  stageHook,
  webhookProblem,
} from './gateHooksModel.js';
import { sourcesOf } from './ProjectSettings.js';

const URL_A = 'https://ci.example.com/a';
const URL_B = 'https://ci.example.com/b';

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
const row = (path: string, value: unknown, source: ConfigRow['source'] = 'global'): ConfigRow => ({
  path,
  value,
  source,
  overridden: [],
});
const GATES = row('gates', ['publish', 'delete_data'], 'default');
const EMPTY = [GATES, row('gate_hooks', {}, 'default')];
const FILLED = [
  GATES,
  row('gate_hooks.publish.webhook', URL_A),
  row('gate_hooks.publish.secret', 'PUBLISH_KEY'),
  row('gate_hooks.publish.timeout_seconds', 60),
];

const view = (props: Partial<Parameters<typeof GateHooksView>[0]> = {}) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <GateHooksView rows={EMPTY} editing={editor()} layer="global" {...props} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
const button = (html: string, name: string) => html.split('<button').find((b) => b.includes(name)) ?? '';

describe('GateHooksView', () => {
  it('empty: the row is there with its default and Add webhook; the form has gate, URL, signature and time limit', () => {
    const html = view();
    expect(html).toContain('data-setting="gate_hooks"');
    expect(html).toContain('No webhooks (the default)');
    expect(button(html, 'Add webhook')).not.toContain('disabled=""');
    const form = view({ initialOpen: '' });
    expect(form).toContain('aria-label="Add a gate webhook"');
    for (const text of ['Publish', 'type="url"', 'aria-label="Sign the call"', 'Time limit in seconds']) {
      expect(form).toContain(text);
    }
  });

  it('filled: address, vault secret and time limit with Edit and Remove; an unlisted gate is named', () => {
    const html = view({ rows: FILLED });
    for (const text of [URL_A, 'PUBLISH_KEY', 'Time limit 60 s']) expect(html).toContain(text);
    expect(button(html, 'Edit the Publish webhook')).not.toBe('');
    expect(button(html, 'Remove the Publish webhook')).not.toBe('');
    expect(html).not.toContain('never called');
    expect(view({ rows: [row('gates', []), ...FILLED.slice(1)] })).toContain('never called');
  });

  it('a project shows the platform’s webhook as inherited, without Remove', () => {
    const html = view({ rows: FILLED, layer: 'project', inheritHref: () => '/settings' });
    expect(html).toContain('inherited from platform');
    expect(button(html, 'Remove the Publish webhook')).toBe('');
    expect(button(html, 'Edit the Publish webhook')).not.toBe('');
  });

  it('refused: every button is off and the reason is shown', () => {
    const html = view({ rows: FILLED, refused: NOT_ALLOWED });
    expect(html).toContain(NOT_ALLOWED);
    for (const name of ['Add webhook', 'Edit the Publish webhook', 'Remove the Publish webhook']) {
      expect(button(html, name), name).toContain('disabled=""');
    }
  });

  it('error: what the master refused shows at its webhook', () => {
    const fieldErrors = new Map([
      ['gate_hooks.publish.secret', 'no such secret'],
      ['gate_hooks.publish_all.webhook', 'other'],
    ]);
    expect(view({ rows: FILLED, editing: editor({ fieldErrors }) })).toContain('no such secret');
    expect(hookErrors(fieldErrors, 'publish')).toEqual(['no such secret']);
  });
});

describe('gate webhook edits', () => {
  const entry = (rows: ConfigRow[], e: ConfigEditing, layer: 'global' | 'project') =>
    gateHookEntries(rows, e.pending, layer)[0]!;

  it('adds, changes, undoes and removes on the platform', () => {
    const e = editor();
    stageHook(e, 'publish', { webhook: URL_A, secret: { value: 'x' }, timeout: null }, undefined);
    expect(buildPatch(e.pending)).toEqual({
      gate_hooks: { publish: { webhook: URL_A, secret: { value: 'x' }, timeout_seconds: null } },
    });
    expect(entry(EMPTY, e, 'global')).toMatchObject({ staged: 'set', own: false, saved: null });
    // One only staged goes at once.
    removeHook(e, entry(EMPTY, e, 'global'));
    expect(e.pending.size).toBe(0);

    const saved = entry(FILLED, e, 'global');
    stageHook(e, 'publish', { ...saved.hook, webhook: URL_B }, saved);
    expect(entry(FILLED, e, 'global').hook).toEqual({ webhook: URL_B, secret: 'PUBLISH_KEY', timeout: 60 });
    stageHook(e, 'publish', saved.hook, saved);
    expect(e.pending.size).toBe(0);
    removeHook(e, saved);
    expect(buildPatch(e.pending)).toEqual({ gate_hooks: { publish: null } });
    expect(entry(FILLED, e, 'global').staged).toBe('removed');
  });

  it('a project stores the address and only what differs; no signature and no limit over inherited ones are named', () => {
    const e = editor();
    const inherited = entry(FILLED, e, 'project');
    expect(inherited).toMatchObject({ own: false, lower: inherited.hook });
    stageHook(e, 'publish', { ...inherited.hook, timeout: 10 }, inherited);
    expect(buildPatch(e.pending)).toEqual({
      gate_hooks: { publish: { webhook: URL_A, secret: null, timeout_seconds: 10 } },
    });
    expect(entry(FILLED, e, 'project').hook).toEqual({ webhook: URL_A, secret: 'PUBLISH_KEY', timeout: 10 });
    stageHook(e, 'publish', { webhook: URL_A, secret: null, timeout: null }, inherited);
    expect(buildPatch(e.pending)).toEqual({
      gate_hooks: { publish: { webhook: URL_A, secret: { $null: true }, timeout_seconds: 30 } },
    });
    expect(entry(FILLED, e, 'project').hook).toEqual({ webhook: URL_A, secret: null, timeout: 30 });
  });

  it('checks the address and the time limit; offers only gates without a webhook', () => {
    expect(webhookProblem(' ')).not.toBeNull();
    expect(webhookProblem('ftp://ci.example.com')).not.toBeNull();
    expect(webhookProblem(URL_A)).toBeNull();
    expect(['', '30', '0', '601', '1.5', 'x'].map(parseTimeout)).toEqual([
      null,
      30,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    const free = freeGates(['publish', 'deploy'], gateHookEntries(FILLED, new Map(), 'global'));
    expect(free[0]).toBe('deploy');
    expect(free).not.toContain('publish');
  });

  it('a project’s search finds the row empty and filled', () => {
    expect(sourcesOf(EMPTY)('gate_hooks')).toBe('default');
    expect(sourcesOf(FILLED)('gate_hooks')).toBe('global');
    expect(sourcesOf([GATES])('gate_hooks')).toBeUndefined();
  });
});
