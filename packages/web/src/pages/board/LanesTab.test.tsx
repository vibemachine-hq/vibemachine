// The project's Lanes tab (task VM-1014): every lane setting in one place; the Board's lane counter links to it.
import { boardData, boardKey } from './boardData.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { LaneView, Project, Task } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { lanesKey } from './Lanes.js';
import { ClosedLanes, LaneDrawer, laneForm, LanesTab, nodeProblem, rebaseForm, settingsPatch } from './LanesTab.js';
import { milestonesKey } from '../milestones/milestonesQuery.js';

const P = '01JPROJ0000000000000000001';
const now = new Date().toISOString();
const project = {
  id: P,
  slug: 'shop',
  name: 'Shop',
  key_prefix: 'SH',
  status: 'active',
  version: 1,
} as unknown as Project;
const task = (n: number, over: Partial<Task> = {}) =>
  ({
    id: `01JTASK${String(n).padStart(19, '0')}`,
    key: `SH-${n}`,
    project_id: P,
    title: `Task ${n}`,
    status: 'ready',
    priority: 2,
    source: 'owner',
    mode: 'any',
    labels: [],
    depends_on: [],
    type: 'feature',
    updated_at: now,
    created_at: now,
    ...over,
  }) as unknown as Task;
const tasks = [task(1), task(2), task(3)];
const lane = (key: string, name: string, over: Partial<LaneView> = {}) =>
  ({
    id: `01JLANE${key.padStart(19, '0')}`,
    version: 3,
    key,
    name,
    status: 'open',
    task_ids: [tasks[0]!.id],
    ordered: true,
    order_policy: 'skip',
    wait_for_merge: true,
    owned_paths: ['packages/web/**', 'docs/DESIGN.md'],
    model: 'opus',
    node: 'pi',
    justification: 'Web touches only its own package',
    paused: null,
    tasks: [{ id: tasks[0]!.id, key: 'SH-1', title: 'Task 1', status: 'ready', priority: 2 }],
    progress: { total: 1, done: 0, open: 1 },
    ...over,
  }) as unknown as LaneView;

function client(lanes: LaneView[], max: number) {
  const c = new QueryClient();
  c.setQueryData(boardKey(P), boardData(tasks));
  c.setQueryData(milestonesKey(P), []);
  c.setQueryData(lanesKey(P), lanes);
  c.setQueryData(['config', 'project', P, 'effective'], { workflow: { max_dev_runs: max } });
  c.setQueryData(['runs', 'project', P, 'lanes'], []);
  c.setQueryData(['nodes', 'names'], [{ id: 'n1', name: 'pi' }]);
  return c;
}
const render = (el: React.ReactElement, lanes: LaneView[], max = 3, path = '/projects/shop/lanes') =>
  renderToString(
    <QueryClientProvider client={client(lanes, max)}>
      <StaticRouter location={path}>{el}</StaticRouter>
    </QueryClientProvider>,
  );

describe('Lanes tab (VM-1014)', () => {
  it('the lane controls: one row with the lanes in use, Change limit and + Lane (VM-2750); the settings live in the drawer (VM-1442)', () => {
    const both = [lane('A', 'Web'), lane('B', 'Node', { ordered: false })];
    const bar = render(<LanesTab project={project} />, both);
    expect(bar).toContain('2 of 3');
    expect(bar).toContain('lanes in use');
    expect(bar).toMatch(/href="\/projects\/shop\/settings\?setting=workflow\.max_dev_runs"[^>]*>Change limit<\/a>/);
    // No raw setting name in the text.
    expect(bar.replace(/<[^>]+>/g, '')).not.toContain('max_dev_runs');
    expect(bar).toContain('+ Lane</button>');
    // At the limit + Lane is off and its tooltip says why (VM-2750).
    expect(render(<LanesTab project={project} />, both, 2)).toMatch(
      /<button[^>]*disabled=""[^>]*title="All 2 lanes are in use[^"]*"[^>]*>\+ Lane</,
    );
    expect(bar).not.toContain('aria-label="Lane A settings"');
    const html = render(<LaneDrawer project={project} laneKey="A" onClose={() => {}} />, both);
    expect(html).toMatch(/role="dialog" aria-label="Lane A"/);
    expect(html).toContain('aria-label="Lane A settings"');
    expect(html).not.toContain('aria-label="Lane B settings"');
    expect(html).toContain('aria-label="Close the lane settings"');
    // Name, paths, model, node as inputs with the lane's values.
    expect(html).toMatch(/aria-label="Lane A name"[^>]*value="Web"|value="Web"[^>]*aria-label="Lane A name"/);
    expect(html).toContain('packages/web/**\ndocs/DESIGN.md');
    expect(html).toMatch(/value="opus"/);
    expect(html).toMatch(/value="pi"/);
    // Order, policy, wait-for-merge, add and remove: the lane order editor; Close lane; the justification.
    expect(html).toContain('aria-label="Lane A task order"');
    expect(html).toContain('Runs take the first unfinished task of the list.');
    // The lane's name is the title; closing it is the last thing of the drawer (VM-2752).
    expect(html).toMatch(/<h2[^>]*>Lane A · Web<\/h2>/);
    expect(html).toContain('0/1 done');
    expect(html.indexOf('Close lane…')).toBeGreaterThan(html.indexOf('Why it is independent'));
    expect(html).toContain('Web touches only its own package');
    // Save stays off until something changed.
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Save<\/button>/);
  });

  it('without lanes: a hint, and how to allow them when the limit is 1', () => {
    expect(render(<LanesTab project={project} />, [], 1)).toContain('Allow more than one dev run at a time');
    expect(render(<LanesTab project={project} />, [], 2)).toMatch(/may open up to.*2 lanes/);
  });

  it('a stuck lane: the paused line links the merge task and says stuck in red, as the Board does (VM-1260)', () => {
    const html = render(
      <LaneDrawer project={project} laneKey="B" onClose={() => {}} />,
      [
        lane('B', 'Node', {
          paused: { reason: 'merge conflict: SH-3', task_id: tasks[2]!.id, at: now },
          stuck: 'its run was lost (SH-3 in review)',
        } as Partial<LaneView>),
      ],
      3,
    );
    expect(html).toContain('data-testid="lane-paused"');
    expect(html).toMatch(/<a[^>]*href="\/projects\/shop\/board\?task=SH-3"[^>]*>SH-3<\/a>/);
    expect(html).toMatch(/data-testid="lane-stuck"[^>]*class="text-red"|class="text-red"[^>]*data-testid="lane-stuck"/);
  });

  it('the drawer of a lane that is no longer open says so (VM-1442)', () => {
    expect(render(<LaneDrawer project={project} laneKey="Z" onClose={() => {}} />, [lane('A', 'Web')])).toContain(
      'Lane Z is not open any more.',
    );
  });

  it('lanes off (dev_runs 1, VM-1259): no + Lane the master would refuse, a link to the setting, no "0 of 1"', () => {
    const off = render(<LanesTab project={project} />, [], 1);
    expect(off).not.toContain('+ Lane');
    expect(off).not.toContain('0 of 1');
    expect(off).toContain('Lanes off');
    expect(off).toMatch(
      /<a[^>]*href="\/projects\/shop\/settings\?setting=workflow\.max_dev_runs"[^>]*>Allow lanes…<\/a>/,
    );
    const on = render(<LanesTab project={project} />, [], 2);
    // No lane yet (VM-2742): no counter, the message has the button.
    expect(on).toContain('No lanes open');
    expect(on).not.toContain('0 of 2');
    expect(on).toMatch(/<button[^>]*>\+ Lane<\/button>/);
    expect(on).not.toContain('Allow lanes…');
  });
});

describe('closed lanes (VM-1458)', () => {
  it('folded into one line: count and keys newest first; nothing without closed lanes', () => {
    const closed = (key: string, at: string) =>
      lane(key, `Lane ${key}`, { status: 'closed', closed_at: at } as Partial<LaneView>);
    const html = (items: LaneView[]) => {
      const c = client([], 3);
      c.setQueryData([...lanesKey(P), 'closed'], items);
      return renderToString(
        <QueryClientProvider client={c}>
          <StaticRouter location="/projects/shop/board?view=lanes">
            <ClosedLanes project={project} />
          </StaticRouter>
        </QueryClientProvider>,
      );
    };
    const line = html([
      closed('W', '2026-12-01T00:00:00Z'),
      closed('Y', '2026-12-03T00:00:00Z'),
      closed('X', '2026-12-02T00:00:00Z'),
    ]);
    expect(line).toContain('Closed lanes · 3');
    expect(line).toContain('Y, X, W newest first');
    expect(line).toContain('aria-expanded="false"');
    expect(html([])).toBe('');
  });
});

describe('rebaseForm: the lane changed elsewhere (VM-2614)', () => {
  const before = { name: 'Web', owned_paths: ['a/**'], model: 'opus', node: null };
  const now = { name: 'Web UI', owned_paths: ['a/**', 'b/**'], model: 'opus', node: 'pi' };
  it('an untouched form takes the new values and has nothing to save', () => {
    const r = rebaseForm(laneForm(before), before, now);
    expect(r).toEqual({ form: laneForm(now), newer: {} });
    expect(settingsPatch(now, r.form)).toBeNull();
  });
  it('one edited field is all that is sent', () => {
    const r = rebaseForm({ ...laneForm(before), model: 'haiku' }, before, now);
    expect(r.newer).toEqual({});
    expect(settingsPatch(now, r.form)).toEqual({ model: 'haiku' });
  });
  it('a field changed on both sides keeps the edit and names the new value', () => {
    const r = rebaseForm({ ...laneForm(before), name: 'Front' }, before, now);
    expect(r.newer).toEqual({ name: 'Web UI' });
    expect(settingsPatch(now, r.form)).toEqual({ name: 'Front' });
    // The same edit on both sides is no difference.
    expect(rebaseForm({ ...laneForm(before), name: 'Web UI' }, before, now).newer).toEqual({});
  });
});

describe('the preferred node of a lane (VM-2539)', () => {
  it('a saved node that is gone says so under the field; an existing one and an empty field say nothing', () => {
    const drawer = (node: string | null) =>
      render(<LaneDrawer project={project} laneKey="A" onClose={() => {}} />, [lane('A', 'Web', { node })]);
    expect(drawer('pi5-mastr')).toContain('No node is named pi5-mastr: runs of this lane start on any node.');
    expect(drawer('pi')).not.toContain('No node is named');
    expect(drawer(null)).not.toContain('No node is named');
  });

  it('a refused name is an error until it is changed; typing and an unknown node list say nothing', () => {
    const nodes = [{ name: 'pi' }];
    const refused = { node: 'pj', message: 'no node named pj' };
    expect(nodeProblem(' pj ', { node: 'pi' }, nodes, refused)).toEqual({ text: 'no node named pj', error: true });
    expect(nodeProblem('p', { node: 'pi' }, nodes, refused)).toBeNull();
    expect(nodeProblem('gone', { node: 'gone' }, [])).toBeNull();
  });
});

describe('settingsPatch (VM-1014)', () => {
  const l = { name: 'Web', owned_paths: ['a/**', 'b/**'], model: 'opus', node: null };
  const form = { name: 'Web', paths: 'a/**\nb/**', model: 'opus', node: '' };
  it('nothing changed → null; blank lines and spaces do not count', () => {
    expect(settingsPatch(l, form)).toBeNull();
    expect(settingsPatch(l, { ...form, paths: ' a/**\n\nb/** \n', name: ' Web ' })).toBeNull();
  });
  it('only what changed; blank model/node clear the preference; empty name or paths are not sent', () => {
    expect(settingsPatch(l, { ...form, name: 'Web UI', model: '', node: 'pi' })).toEqual({
      name: 'Web UI',
      model: null,
      node: 'pi',
    });
    expect(settingsPatch(l, { ...form, paths: 'b/**\na/**' })).toEqual({ owned_paths: ['b/**', 'a/**'] });
    expect(settingsPatch(l, { ...form, name: '', paths: '' })).toBeNull();
  });
});
