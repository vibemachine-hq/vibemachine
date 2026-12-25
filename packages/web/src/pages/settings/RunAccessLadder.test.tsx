// Run access ladder in Settings › Safety (VM-1755): one line per step, the step read back from today's keys,
// exceptions, owner-only steps with their node setting, the details as the page's rows.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RUN_ACCESS_KEYS } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigRow, PendingEdit } from '../../ui/config.js';
import { renderBothModes } from '../../ui/renderModes.js';
import { ladderRows, nodeAllows, RunAccessLadder, turnsOwnerKeyOn } from './RunAccessLadder.js';

const editing = (pending: [string, PendingEdit][] = []): ConfigEditing => ({
  pending: new Map(pending),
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
});

const DEFAULTS: Record<string, unknown> = {
  'docker_in_run.enabled': false,
  'docker_in_run.mem_limit_mb': 2048,
  'test_machines.enabled': false,
  'runtime.dev': 'docker',
  'runtime.test': 'docker',
  'runtime.merge': 'docker',
  'run_as.dev': 'user',
  'run_as.test': 'user',
  'run_as.merge': 'user',
  host_setup: null,
  host_root_setup: null,
  full_access: false,
};
const rows = (set: Record<string, unknown> = {}): ConfigRow[] => [
  { path: 'network.dev.policy', value: 'allowlist', source: 'default', overridden: [] },
  ...Object.entries({ ...DEFAULTS, ...set }).map(([path, value]) => ({
    path,
    value,
    source: (path in set ? 'project' : 'default') as ConfigRow['source'],
    overridden: [],
  })),
];

const render = (r: ConfigRow[], e = editing(), open = false) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <StaticRouter location="/">
        <RunAccessLadder
          rows={r}
          editing={e}
          layer="project"
          open={open}
          details={(list) => (
            <ul>
              {list.map((x) => (
                <li key={x.path} data-setting={x.path} />
              ))}
            </ul>
          )}
        />
      </StaticRouter>
    </QueryClientProvider>,
  );
const checked = (html: string) => [...html.matchAll(/aria-checked="true" data-step="([a-z_]+)"/g)].map((m) => m[1]);

describe('RunAccessLadder (VM-1755)', () => {
  it('five steps with one line each; the defaults are the container step; owner-only steps name their node setting', () => {
    const html = render(rows());
    expect([...html.matchAll(/role="radio"/g)]).toHaveLength(5);
    expect(checked(html)).toEqual(['container']);
    expect(html).toContain('+ Docker in runs');
    expect(html).toContain('Needs the node setting Allow test machines');
    expect(html).toContain('Needs the node setting Allow full machine access');
    expect([...html.matchAll(/owner only/g)]).toHaveLength(2);
    expect(html).not.toContain('run-access-exceptions');
    // Details are closed until opened (or a deep link names one of their keys).
    expect(html).not.toContain('data-setting=');
  });

  it('reads the step back from the keys, staged edits included, and names exceptions', () => {
    expect(checked(render(rows({ 'docker_in_run.enabled': true })))).toEqual(['docker']);
    const host = render(rows({ 'runtime.dev': 'host', 'docker_in_run.enabled': true, 'test_machines.enabled': true }));
    expect(checked(host)).toEqual(['host']);
    expect(host).toContain('Except: test and merge runs in containers.');
    const staged = render(rows(), editing([['full_access', { kind: 'set', value: true }]]));
    expect(checked(staged)).toEqual(['full']);
    expect(staged).toContain('unsaved');
  });

  it('details are the page rows of the ladder keys only, in ladder order', () => {
    const html = render(rows(), editing(), true);
    for (const key of RUN_ACCESS_KEYS) expect(html).toContain(`data-setting="${key}"`);
    expect(html).not.toContain('data-setting="network.dev.policy"');
    expect(ladderRows(rows()).map((r) => r.path)).toEqual([...RUN_ACCESS_KEYS]);
  });

  it('asks before turning an owner-only key on; nodes allow a step by their setting', () => {
    const off = (p: string) => DEFAULTS[p];
    expect(turnsOwnerKeyOn('docker', off)).toBe(false);
    expect(turnsOwnerKeyOn('host', off)).toBe(true);
    expect(turnsOwnerKeyOn('host', (p) => (p === 'test_machines.enabled' ? true : off(p)))).toBe(false);
    expect(turnsOwnerKeyOn('full', (p) => (p === 'test_machines.enabled' ? true : off(p)))).toBe(true);
    expect(turnsOwnerKeyOn('container', off)).toBe(false);
    expect(nodeAllows({ effective_settings: {} }, 'container')).toBe(true);
    expect(nodeAllows({ effective_settings: { 'runtime.allow_test_machines': true } }, 'test_machines')).toBe(true);
    expect(nodeAllows({ effective_settings: {} }, 'full')).toBe(false);
    expect(nodeAllows({ effective_settings: { 'runtime.allowed_runtimes': ['docker'] } }, 'host')).toBe(false);
    expect(nodeAllows({ effective_settings: { 'runtime.allowed_runtimes': ['docker', 'host'] } }, 'host')).toBe(true);
  });
});

describe('RunAccessLadder in simple mode (VM-2206)', () => {
  const both = (r: ConfigRow[]) =>
    renderBothModes(
      <RunAccessLadder rows={r} editing={editing()} layer="project" details={() => <ul data-testid="details" />} />,
    );
  const outsideFold = (html: string) => html.slice(0, html.indexOf('<details'));
  const steps = (html: string) => [...html.matchAll(/data-step="([a-z_]+)"/g)].map((m) => m[1]);

  it('steps 1–2 outside a closed "More access levels"; no Details, nodes note or node prerequisites', () => {
    const { simple, expert } = both(rows());
    expect(steps(outsideFold(simple))).toEqual(['container', 'docker']);
    expect(simple).toContain('More access levels');
    expect(steps(simple.slice(simple.indexOf('<details')))).toEqual(['test_machines', 'host', 'full']);
    expect(simple).not.toContain('Details: runtime per mode');
    expect(simple).not.toContain('Nodes decide too');
    expect(simple).not.toMatch(/Needs the (node|machine) setting/);
    // Expert: as before.
    expect(steps(expert)).toEqual(['container', 'docker', 'test_machines', 'host', 'full']);
    expect(expert).not.toContain('<details');
    expect(expert).toContain('Details: runtime per mode');
    expect(expert).toContain('Nodes decide too');
    expect(expert).toContain('Needs the node setting');
  });

  it('the step in use stays visible when it is 3–5, with its node prerequisite', () => {
    const { simple } = both(rows({ 'runtime.dev': 'host', 'docker_in_run.enabled': true }));
    const top = outsideFold(simple);
    expect(steps(top)).toEqual(['container', 'docker', 'host']);
    expect(top).toMatch(/aria-checked="true" data-step="host"/);
    // In simple mode's words (VM-2975).
    expect(top).toContain('Needs the machine setting');
    expect(top).toContain('Check and Merge in runs in containers');
    expect(simple).not.toMatch(/\bnodes?\b/);
    expect(steps(simple.slice(simple.indexOf('<details')))).toEqual(['test_machines', 'full']);
  });
});
