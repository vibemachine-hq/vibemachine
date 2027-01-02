// The task form says which run mode takes the chosen type (VM-1618, of VM-1596).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Node, Project, Task } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PREFERENCES_KEY } from '../../ui/pins.js';
import {
  createBody,
  EMPTY_FORM,
  EMPTY_REQUIREMENTS,
  formOf,
  formProblem,
  moreFieldsSet,
  patchBody,
  requirementsBody,
  routeSentence,
  taskKey,
  withTaskKeys,
  type FormField,
  type RequirementsForm,
} from './model.js';
import { askingChoices } from './Later.js';
import { RequirementsFields, TaskFormDialog, TaskRouteNote } from './TaskForm.js';

const modes = {
  research: { enabled: true, task_types: ['research'], write_paths: ['docs/proposals/**', 'docs/research/**'] },
  design: { enabled: true, task_types: ['design'], write_paths: ['docs/design/**'] },
};

describe('TaskRouteNote (VM-1618)', () => {
  it('names the mode for the type; a research task asking for code gets the hint, a dev task never', () => {
    const research = renderToString(<TaskRouteNote type="research" text="Audit and remove leftovers" modes={modes} />);
    expect(research).toContain('Research is done by a dev run that writes only docs/proposals/**, docs/research/**.');
    expect(research).toContain('research work only files them as dev tasks');
    const question = renderToString(<TaskRouteNote type="research" text="Compare two caches" modes={modes} />);
    expect(question).not.toContain('role="note"');
    const chore = renderToString(<TaskRouteNote type="chore" text="remove the old flow" modes={modes} />);
    expect(chore).toContain('A chore is done by a dev run.');
    expect(chore).not.toContain('role="note"');
    // Until the config is known: nothing.
    expect(renderToString(<TaskRouteNote type="research" text="x" modes={undefined} />)).toBe('');
  });
});

describe('new task paths placeholder (VM-1860)', () => {
  it('uses repository-neutral examples', () => {
    const client = new QueryClient();
    const html = renderToString(
      <QueryClientProvider client={client}>
        <TaskFormDialog
          project={{ id: 'P1', slug: 'shop' } as Project}
          task={null}
          all={[]}
          milestones={[]}
          onClose={() => undefined}
          onSaved={() => undefined}
          openMore
        />
      </QueryClientProvider>,
    );
    expect(html).toContain('placeholder="src/**\ndocs/*.md"');
    expect(html).not.toContain('packages/web/src/pages/**');
  });
});

describe('new task in simple mode (VM-1779)', () => {
  const html = (ui_mode: 'simple' | 'expert') => {
    const client = new QueryClient();
    client.setQueryData(PREFERENCES_KEY, { pinned_projects: [], ui_mode, version: 1, updated_at: null });
    return renderToString(
      <QueryClientProvider client={client}>
        <TaskFormDialog
          project={{ id: 'P1', slug: 'shop' } as Project}
          task={null}
          all={[]}
          milestones={[]}
          onClose={() => undefined}
          onSaved={() => undefined}
        />
      </QueryClientProvider>,
    );
  };

  it('asks for title, description, acceptance and priority; More fields opens the rest', () => {
    const simple = html('simple');
    for (const label of ['Title', 'Description', 'Done when', 'Priority', 'More fields'])
      expect(simple).toContain(label);
    for (const label of ['Paths', 'Depends on', 'Parent', 'Owner review before done', 'Run profile', 'Max attempts']) {
      expect(simple).not.toContain(label);
    }
    // Expert mode keeps the row Type, Priority, Size, Milestone open and folds the rest too (VM-2745).
    const expert = html('expert');
    for (const label of ['Type', 'Priority', 'Size', 'Milestone', 'More fields']) expect(expert).toContain(label);
    for (const label of ['Labels', 'Paths', 'Depends on', 'Run profile', 'Start in'])
      expect(expert, label).not.toContain(label);
  });
});

describe('New task › More fields in both modes (VM-2199)', () => {
  const form = (ui_mode: 'simple' | 'expert') => {
    const client = new QueryClient();
    client.setQueryData(PREFERENCES_KEY, { pinned_projects: [], ui_mode, version: 1, updated_at: null });
    return renderToString(
      <QueryClientProvider client={client}>
        <TaskFormDialog
          project={{ id: 'P1', slug: 'shop' } as Project}
          task={null}
          all={[]}
          milestones={[]}
          onClose={() => undefined}
          onSaved={() => undefined}
          openMore
        />
      </QueryClientProvider>,
    );
  };

  it('simple: Type, Size, Milestone, Labels, Depends on, Parent, Start in, Check before done; no run tuning', () => {
    const simple = form('simple');
    for (const label of [
      'Type',
      'Size',
      'Milestone',
      'Labels',
      'Depends on',
      'Parent',
      'Start in',
      'Check before done',
    ])
      expect(simple, label).toContain(label);
    for (const label of ['>Mode<', 'Verification', 'Paths', 'Max attempts', 'Run profile', 'Owner review before done'])
      expect(simple, label).not.toContain(label);
    for (const word of ['>Urgent<', '>High<', '>Normal<', '>Low<']) expect(simple, word).toContain(word);
    expect(simple).not.toContain('P0 urgent');
    expect(simple).toContain('Ready to start');
    expect(simple).toContain('Not ready yet');
    expect(simple).toContain('aria-expanded="true"');
  });

  it('expert: the run tuning too', () => {
    const expert = form('expert');
    for (const label of ['>Mode<', 'Verification', 'Paths', 'Max attempts', 'Run profile', 'Owner review before done'])
      expect(expert, label).toContain(label);
    for (const opt of ['P0 urgent', '>P1<', '>P2<', '>P3<']) expect(expert, opt).toContain(opt);
    expect(expert).not.toContain('Check before done');
    expect(expert).not.toContain('Ready to start');
  });
});

describe('dependencies in another project (VM-2533)', () => {
  const FAR = '01MAFF1VT28YSYYE5A0HJ8ACS5';
  const NEAR = '01MAFF1VT28YSYYE5A0HJ8ACS6';
  const near = { id: NEAR, key: 'BUL-3' } as Task;
  const task = {
    id: 'T',
    key: 'BUL-9',
    project_id: 'P1',
    title: 'x',
    description: '',
    acceptance: [],
    labels: [],
    depends_on: [FAR, NEAR],
    parent_id: null,
    requirements: {},
  } as unknown as Task;
  const html = (known: boolean) => {
    const client = new QueryClient();
    if (known) client.setQueryData(taskKey(FAR), { id: FAR, key: 'SHO-1' } as Task);
    return renderToString(
      <QueryClientProvider client={client}>
        <TaskFormDialog
          project={{ id: 'P1', slug: 'bulk' } as Project}
          task={task}
          all={[task, near]}
          milestones={[]}
          onClose={() => undefined}
          onSaved={() => undefined}
          openMore
        />
      </QueryClientProvider>,
    );
  };

  it('Edit task shows the key of a task that is not on this board; the id only until it is known', () => {
    expect(html(true)).toContain('value="SHO-1, BUL-3"');
    expect(html(true)).not.toContain(FAR);
    expect(html(false)).toContain(`value="${FAR}, BUL-3"`);
  });

  it('a key that arrives late is no edit, also beside text typed meanwhile', () => {
    const keyOf = (id: string) => (id === FAR ? 'SHO-1' : undefined);
    const opened = { ...EMPTY_FORM, depends_on: `${FAR}, BUL-3`, parent: FAR };
    const before = withTaskKeys(opened, keyOf);
    expect(before).toMatchObject({ depends_on: 'SHO-1, BUL-3', parent: 'SHO-1' });
    expect(patchBody(before, withTaskKeys({ ...opened, title: 'New' }, keyOf))).toEqual({ title: 'New' });
    const typed = withTaskKeys({ ...opened, depends_on: `${FAR}, BUL-3, BUL-4` }, keyOf);
    expect(patchBody(before, typed)).toEqual({ depends_on: ['SHO-1', 'BUL-3', 'BUL-4'] });
  });
});

describe('More fields count and the line under Type (VM-2745)', () => {
  it('counts what differs from an empty new task among the fields of the fold', () => {
    expect(moreFieldsSet(EMPTY_FORM, 'expert', true)).toBe(0);
    const form = {
      ...EMPTY_FORM,
      type: 'bug' as const,
      milestone_id: 'M',
      labels: 'ui',
      paths: 'src/**',
      depends_on: ' ',
    };
    expect(moreFieldsSet(form, 'expert', true)).toBe(2);
    // Simple mode folds type, size and milestone too, and does not show paths.
    expect(moreFieldsSet(form, 'simple', true)).toBe(3);
    // Start in belongs to new tasks only.
    const backlog = { ...EMPTY_FORM, status: 'backlog' as const };
    expect([moreFieldsSet(backlog, 'expert', true), moreFieldsSet(backlog, 'expert', false)]).toEqual([1, 0]);
    const profile = { ...EMPTY_FORM, run_profile: { ...EMPTY_FORM.run_profile, effort: 'high' as const } };
    expect(moreFieldsSet(profile, 'expert', false)).toBe(1);
  });

  it('says who builds a feature as a sentence', () => {
    expect(routeSentence('feature', { mode: 'dev', kind: null, write_paths: null })).toBe(
      'A feature is built by a dev run.',
    );
  });
});

describe('requirements and May file ready tasks (VM-2826)', () => {
  const req = (over: Partial<RequirementsForm>) => ({ ...EMPTY_REQUIREMENTS, ...over });
  const node = {
    name: 'deck',
    arch: 'amd64',
    labels: {},
    taints: [],
    devices: [],
    last_heartbeat: null,
  } as unknown as Node;
  const fields = (value: RequirementsForm, invalid: { field: FormField; message: string } | null = null) => {
    const client = new QueryClient();
    client.setQueryData(['nodes', 'list'], [node]);
    return renderToString(
      <QueryClientProvider client={client}>
        <RequirementsFields id="x" value={value} onChange={() => undefined} projectId="P1" invalid={invalid} />
      </QueryClientProvider>,
    );
  };
  const dialog = (ui_mode: 'simple' | 'expert', task: Task | null) => {
    const client = new QueryClient();
    client.setQueryData(PREFERENCES_KEY, { pinned_projects: [], ui_mode, version: 1, updated_at: null });
    return renderToString(
      <QueryClientProvider client={client}>
        <TaskFormDialog
          project={{ id: 'P1', slug: 'shop' } as Project}
          task={task}
          all={[]}
          milestones={[]}
          onClose={() => undefined}
          onSaved={() => undefined}
          openMore
        />
      </QueryClientProvider>,
    );
  };
  const stored = (over: Partial<Task>) =>
    ({
      id: 'T1',
      key: 'SH-1',
      version: 1,
      title: 'x',
      description: '',
      acceptance: [],
      labels: [],
      depends_on: [],
      ...over,
    }) as Task;

  it('warns only when no node can meet them', () => {
    expect(fields(EMPTY_REQUIREMENTS)).not.toContain('requirements-unmet');
    expect(fields(req({ labels: 'arch=amd64' }))).not.toContain('requirements-unmet');
    const unmet = fields(req({ labels: 'arch=arm64' }));
    expect(unmet).toContain('No node can run this task now');
    expect(unmet).toContain('deck: no label arch=arm64');
  });

  it('refuses what is no requirement, at its field', () => {
    const problem = (r: RequirementsForm) => formProblem({ ...EMPTY_FORM, title: 'x', requirements: r })?.field;
    expect(problem(req({ labels: 'arm64' }))).toBe('req_labels');
    // Half typed: no label yet, so nothing to warn about.
    expect(requirementsBody(req({ labels: 'riscv' }))).toEqual({});
    expect(problem(req({ test_devices: 'os=android, api=30' }))).toBe('req_test_devices');
    expect(requirementsBody(req({ test_devices: 'os=' }))).toEqual({});
    expect(problem(req({ test_devices: 'os=android, api>=30; label=tv' }))).toBeUndefined();
    expect(problem(req({ gpus: '0' }))).toBe('req_gpus');
    expect(problem(req({ gpus: '1', gpu_vram: 'much' }))).toBe('req_vram');
    expect(problem(req({ labels: 'arch=arm64, os=linux', gpus: '2' }))).toBeUndefined();
    expect(fields(req({ labels: 'arm64' }), { field: 'req_labels', message: 'wrong' })).toContain(
      'aria-invalid="true"',
    );
  });

  it('sends them, and an edit keeps what the form does not show', () => {
    const test_devices = [{ os: 'android', min_api_level: 30 }, { labels: ['tv'] }];
    const requirements = {
      labels: { arch: 'arm64' },
      devices: ['usb'],
      test_devices,
      gpu: { count: 1, vram_mb: 4096 },
    };
    const before = formOf(stored({ requirements }));
    expect(requirementsBody(before.requirements)).toEqual(requirements);
    expect(patchBody(before, before)).toEqual({});
    const after = { ...before, requirements: { ...before.requirements, labels: '' } };
    expect(patchBody(before, after)).toEqual({
      requirements: { devices: ['usb'], test_devices, gpu: { count: 1, vram_mb: 4096 } },
    });
    const create = { ...EMPTY_FORM, title: 'x', requirements: req({ devices: 'usb' }), allow_tasks: true };
    expect(createBody(create)).toMatchObject({ requirements: { devices: ['usb'] } });
    expect(createBody(create)).not.toHaveProperty('allow_tasks');
    expect(createBody({ ...create, type: 'research' })).toMatchObject({ allow_tasks: true });
    expect(moreFieldsSet(create, 'expert', true)).toBe(2);
    expect(moreFieldsSet(create, 'simple', true)).toBe(0);
  });

  it('expert only; the box shows for research and design, and where a task has it already', () => {
    expect(dialog('simple', null)).not.toContain('Requirements');
    expect(dialog('expert', null)).toContain('Requirements');
    expect(dialog('expert', null)).not.toContain('May file ready tasks');
    expect(dialog('expert', stored({ type: 'research' }))).toContain('May file ready tasks');
    expect(dialog('expert', stored({ type: 'bug', allow_tasks: true }))).toContain('May file ready tasks');
  });
});

describe('Findings go to (VM-2849)', () => {
  const task = (over: Partial<Task>) =>
    ({
      id: 'T1',
      key: 'SH-1',
      version: 1,
      title: 'x',
      description: '',
      acceptance: [],
      labels: [],
      depends_on: [],
      ...over,
    }) as Task;
  const asking = task({ id: 'T2', key: 'SH-2', title: 'Pick a cache', status: 'ready' });
  const dialog = (ui_mode: 'simple' | 'expert', edited: Task | null, all: Task[] = [asking]) => {
    const client = new QueryClient();
    client.setQueryData(PREFERENCES_KEY, { pinned_projects: [], ui_mode, version: 1, updated_at: null });
    return renderToString(
      <QueryClientProvider client={client}>
        <TaskFormDialog
          project={{ id: 'P1', slug: 'shop' } as Project}
          task={edited}
          all={all}
          milestones={[]}
          onClose={() => undefined}
          onSaved={() => undefined}
          openMore
        />
      </QueryClientProvider>,
    );
  };

  it('is there for research and design in expert mode, and where another type has it', () => {
    const label = 'Findings go to (optional)';
    expect(dialog('expert', null)).not.toContain(label);
    expect(dialog('expert', task({ type: 'research' }))).toContain('it does not wait');
    expect(dialog('expert', task({ type: 'design' }))).toContain('It waits for this design');
    expect(dialog('expert', task({ type: 'bug', for_task_id: 'T2' }))).toContain(label);
    expect(dialog('simple', task({ type: 'research' }))).not.toContain(label);
  });

  it('shows the asking task, also one the board does not have', () => {
    const research = task({ type: 'research', for_task_id: 'T2' });
    expect(dialog('expert', research)).toContain('Pick a cache');
    expect(dialog('expert', research, [])).toContain('Change the task the findings go to');
  });

  it('offers open tasks, never itself', () => {
    const all = [
      asking,
      task({ title: 'cache audit', status: 'ready' }),
      task({ id: 'T3', title: 'cache', status: 'done' }),
    ];
    expect(askingChoices(all, { id: 'T1' }, 'cache').map((t) => t.id)).toEqual(['T2']);
  });

  it('sends the asking task, only changes of it, and null to take it back', () => {
    const create = { ...EMPTY_FORM, title: 'x', for_task: 'SH-2' };
    expect(createBody({ ...create, type: 'research' })).toMatchObject({ for_task_id: 'SH-2' });
    expect(createBody({ ...create, type: 'bug' })).not.toHaveProperty('for_task_id');
    const before = formOf(task({ type: 'research', for_task_id: 'T2' }), () => 'SH-2');
    expect(patchBody(before, before)).toEqual({});
    expect(patchBody(before, { ...before, for_task: '' })).toEqual({ for_task_id: null });
    expect(patchBody(before, { ...before, for_task: 'SH-9' })).toEqual({ for_task_id: 'SH-9' });
  });
});
