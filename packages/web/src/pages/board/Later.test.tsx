// New task › Later, when… and another Project (VM-2827): empty, filled, refused (no right) and error states, the bodies
// they send, and the condition in words on the board and in the drawer.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { FollowupView, InboxItem, Project, Task } from '@vibem/shared';
import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PREFERENCES_KEY } from '../../ui/pins.js';
import { PROJECTS_KEY } from '../../ui/projects.js';
import { Followups, FollowupWait, itemChoices, LaterFields, RequestFields } from './Later.js';
import { TaskCard } from './BoardPage.js';
import {
  createTask,
  EMPTY_FORM,
  followupText,
  formProblem,
  settledEvent,
  type BoardClient,
  type LaterForm,
  type TaskForm,
} from './model.js';
import { TaskFormDialog } from './TaskForm.js';

const none = () => undefined;
const shop = { id: 'P1', slug: 'shop', name: 'Shop', status: 'active' } as Project;
const music = { id: 'P2', slug: 'music', name: 'Music', status: 'active' } as Project;
const old = { id: 'P3', slug: 'old', name: 'Old shop', status: 'archived' } as Project;
const task = (n: number, over: Partial<Task> = {}) =>
  ({
    id: `T${n}`,
    key: `SH-${n}`,
    title: `Task ${n}`,
    project_id: 'P1',
    status: 'ready',
    source: 'owner',
    mode: 'any',
    type: 'feature',
    priority: 2,
    labels: [],
    depends_on: [],
    attempts: 0,
    created_at: `2026-12-0${n}T00:00:00Z`,
    ...over,
  }) as unknown as Task;
const all = [task(1, { title: 'Schema change' }), task(2, { title: 'Old column', status: 'done' })];
const items = [
  { id: 'I1', title: 'Which region?', type: 'question', status: 'answered' },
  { id: 'I2', title: 'Which currency?', type: 'question', status: 'open' },
  { id: 'I3', title: 'Which logo?', type: 'question', status: 'expired' },
  { id: 'I4', title: 'Weekly report: which tasks are stuck', type: 'update', status: 'open' },
] as InboxItem[];
const followup = (over: Partial<FollowupView> = {}) =>
  ({
    task_id: 'T5',
    kind: 'merged',
    ref_id: 'T1',
    env: null,
    pipeline_id: null,
    for: 'dev',
    status: 'waiting',
    ref: { key: 'SH-1', title: 'Schema change' },
    ...over,
  }) as FollowupView;

function render(node: ReactElement, seed: [readonly unknown[], unknown][] = []) {
  const client = new QueryClient();
  client.setQueryData(PREFERENCES_KEY, { pinned_projects: [], ui_mode: 'expert', version: 1, updated_at: null });
  client.setQueryData(PROJECTS_KEY, [shop, music, old]);
  for (const [k, v] of seed) client.setQueryData(k, v);
  return renderToString(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}
const later = (over: Partial<LaterForm> = {}): LaterForm => ({ ...EMPTY_FORM.later, ...over });
const form = (over: Partial<TaskForm> = {}): TaskForm => ({ ...EMPTY_FORM, title: 'Drop the column', ...over });
const dialog = (initial: TaskForm, seed: [readonly unknown[], unknown][] = []) =>
  render(
    <TaskFormDialog
      project={shop}
      task={null}
      all={all}
      milestones={[]}
      onClose={none}
      onSaved={none}
      openMore
      initial={initial}
    />,
    seed,
  );
const me = (scope: string): [readonly unknown[], unknown] => [['auth', 'me'], { authenticated: true, scope }];

describe('Later, when…', () => {
  const fields = (value: LaterForm, seed: [readonly unknown[], unknown][] = [], invalid = null as never) =>
    render(<LaterFields id="f" value={value} onChange={none} project={shop} all={all} invalid={invalid} />, seed);

  it('empty: the three events, a task search and who gets it; filled: the picked task, item and pipeline', () => {
    const empty = fields(later());
    for (const text of ['Task merged', 'Task deployed', 'Question answered', 'Dev run', 'Controller'])
      expect(empty).toContain(text);
    expect(empty).toContain('Task key or words of its title');
    expect(empty).not.toContain('Deployed by');
    const deployed = fields(later({ event: 'deployed', task: 'SH-1', pipeline: 'prod' }), [
      [['pipelines', 'later', 'P1'], [{ id: 'L1', name: 'prod' }]],
    ]);
    expect(deployed).toContain('Schema change');
    expect(deployed).toContain('Any deploy');
    expect(deployed).toContain('Pipeline prod');
    const answered = fields(later({ event: 'answered', item: 'I2', for: 'controller' }), [
      [['inbox', 'later', 'P1'], items],
    ]);
    expect(answered).toContain('Which currency?');
    expect(answered).toContain('The project controller gets a message to do it.');
  });

  it('lists the open items at once and finds answered ones by title, never one closed without an answer or a report', () => {
    expect(itemChoices(items, '').map((i) => i.id)).toEqual(['I2']);
    expect(itemChoices(items, 'which').map((i) => i.id)).toEqual(['I2', 'I1']);
  });

  it('error: asks for the missing task or item at its field', () => {
    expect(formProblem(form({ status: 'later' }))?.field).toBe('later_task');
    expect(formProblem(form({ status: 'later', later: later({ event: 'answered', task: 'SH-1' }) }))?.field).toBe(
      'later_item',
    );
    expect(formProblem(form({ status: 'later', later: later({ task: 'SH-1' }) }))).toBeNull();
    const html = fields(later(), [], { field: 'later_task', message: 'Pick the task to wait for.' } as never);
    expect(html).toContain('Pick the task to wait for.');
    expect(html).toContain('aria-describedby="f-later-task-err"');
  });

  it('refused: disabled with the reason for who may not change tasks', () => {
    expect(dialog(form())).not.toContain('Only the owner or the project controller may change tasks.');
    const html = dialog(form(), [me('run:R1')]);
    expect(html).toContain('Only the owner or the project controller may change tasks.');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Later, when…/);
    expect(html).toMatch(/<select[^>]*-project"[^>]*disabled=""/);
  });

  it('reads the refusal of an event that is over; other errors stay errors', () => {
    const err = (reason: string) => ({
      code: 'conflict',
      message: 'already happened: SH-2 is merged (done)',
      details: { reason },
    });
    expect(settledEvent(err('already_happened'))).toBe('Already happened: SH-2 is merged (done).');
    expect(settledEvent(err('cannot_happen'))).not.toBeNull();
    expect(settledEvent(err('other'))).toBeNull();
    expect(settledEvent(new Error('offline'))).toBeNull();
  });
});

describe('Project: a request to another one', () => {
  it('empty: this project, the active others; filled: the asking task and only the fields a request has', () => {
    const fields = (to: string, ref = '') =>
      render(
        <RequestFields
          id="f"
          form={{ to_project: to, ref_task: ref }}
          onProject={none}
          onAsking={none}
          project={shop}
          all={all}
        />,
      );
    const empty = fields('');
    expect(empty).toContain('Shop (this project)');
    expect(empty).toContain('Music');
    expect(empty).not.toContain('Old shop');
    expect(empty).not.toContain('Asking task');
    expect(fields('P2', 'SH-1')).toContain('Schema change');
    const html = dialog(form({ to_project: 'P2', status: 'later' }));
    for (const text of ['File request', 'Priority', 'Asking task']) expect(html).toContain(text);
    for (const text of ['Milestone', 'Labels', 'Start in', 'More fields', 'Event']) expect(html).not.toContain(text);
  });
});

describe('what the form sends', () => {
  const client = () => {
    const calls: [string, unknown][] = [];
    const op = (name: string, answer: unknown) => (a: unknown) => {
      calls.push([name, a]);
      return Promise.resolve(answer);
    };
    const ops = {
      createTask: op('createTask', task(9)),
      addFollowup: op('addFollowup', { followup: {}, task: task(5) }),
      createRequest: op('createRequest', { request: task(4, { project_id: 'P2' }), waiting: null }),
    };
    return { calls, client: { ops } as unknown as BoardClient };
  };

  it('a trigger per event, with the other fields of the task', async () => {
    for (const [value, when] of [
      [later({ task: 'SH-1' }), 'merged:SH-1'],
      [later({ event: 'deployed', task: 'SH-1' }), 'deployed:SH-1'],
      [later({ event: 'deployed', task: 'SH-1', pipeline: 'prod' }), 'deployed:SH-1@prod'],
      [later({ event: 'answered', task: 'SH-1', item: 'I2', for: 'controller' }), 'answered:I2'],
    ] as const) {
      const c = client();
      const t = await createTask('P1', form({ status: 'later', later: value, type: 'chore' }), c.client);
      expect(t.key).toBe('SH-5');
      expect(c.calls).toHaveLength(1);
      expect(c.calls[0]).toMatchObject([
        'addFollowup',
        {
          params: { id: 'P1' },
          body: { title: 'Drop the column', type: 'chore', when, for: value.for, refuse_held: true },
        },
      ]);
      const body = (c.calls[0]![1] as { body: object }).body;
      expect(body).not.toHaveProperty('status');
      expect(body).not.toHaveProperty('source');
    }
  });

  it('a request: only its own fields, and the asking task', async () => {
    const c = client();
    const t = await createTask(
      'P1',
      form({ to_project: 'P2', ref_task: 'SH-1', acceptance: 'It plays', labels: 'x', status: 'later' }),
      c.client,
    );
    expect(t.project_id).toBe('P2');
    expect(c.calls).toEqual([
      [
        'createRequest',
        {
          params: { id: 'P1' },
          body: {
            to_project: 'P2',
            title: 'Drop the column',
            priority: 2,
            acceptance: ['It plays'],
            ref_task: 'SH-1',
          },
        },
      ],
    ]);
  });
});

describe('the condition in words', () => {
  it('names each event', () => {
    expect(followupText(followup())).toBe('Waits until SH-1 is merged');
    expect(followupText(followup({ kind: 'deployed' }))).toBe('Waits until SH-1 is deployed');
    expect(followupText(followup({ kind: 'deployed', env: 'prod' }))).toBe('Waits until SH-1 is deployed by prod');
    expect(followupText(followup({ kind: 'answered', ref: { key: null, title: 'Which currency?' } }))).toBe(
      'Waits until “Which currency?” is answered',
    );
    expect(followupText(followup({ ref: null }))).toBe('Waits until a deleted task is merged');
  });

  it('shows on the card of a waiting follow-up, not on others; the drawer says what happens then', () => {
    const card = (n: number) =>
      render(
        <Followups.Provider value={new Map([['T5', followup()]])}>
          <TaskCard task={task(n, { status: 'backlog' })} msKey={new Map()} projectName={none} onOpen={none} />
        </Followups.Provider>,
      );
    expect(card(5)).toContain('Waits until SH-1 is merged');
    expect(card(6)).not.toContain('Waits until');
    expect(render(<FollowupWait followup={followup()} link={<i>link</i>} />)).toContain('ready for a dev run');
    const answered = followup({ kind: 'answered', ref_id: 'I2', ref: { key: null, title: 'Q' }, for: 'controller' });
    const html = render(<FollowupWait followup={answered} link={null} />);
    expect(html).toContain('/inbox?item=I2');
    expect(html).toContain('project controller is told');
  });
});
