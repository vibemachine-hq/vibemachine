// Live answers (task VM-141): the owner's answer steers running work runs on the item's tasks (and test runs whose
// review queue holds one) and reaches the open session of the controller that asked; nothing else moves.
import type { InboxItem, Run, RunMode, RunStatus } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { answerMessage, LiveAnswers } from './live-answers.js';

let db: MasterDatabase;
let projectId: string;
let steered: [string, string][];
let told: [string, string][];

beforeEach(() => {
  db = memoryDb();
  projectId = db.repos.projects.create({ slug: 'p', name: 'P' }).id;
  steered = [];
  told = [];
});
afterEach(() => db.close());

const live = (opts: { failSteer?: boolean; global?: string } = {}) =>
  new LiveAnswers({
    repos: db.repos,
    steer: async (run, text) => {
      if (opts.failSteer) throw new Error('node gone');
      steered.push([run.id, text]);
    },
    input: async (run, text) => void told.push([run.id, text]),
    ...(opts.global ? { globalProject: () => ({ id: opts.global! }) } : {}),
  });

function run(mode: RunMode, status: RunStatus, taskIds: string[] = [], project = projectId): Run {
  const r = db.repos.runs.create({ project_id: project, mode, provider: 'claude', model: 'm', effort: 'low' });
  return db.repos.runs.update(r.id, { status, task_ids: taskIds }) as Run;
}

function answered(over: Partial<InboxItem> = {}, by = 'owner'): InboxItem {
  const item = db.repos.inbox.create({
    project_id: over.project_id === undefined ? projectId : over.project_id,
    type: 'question',
    title: 'Which port?',
    options: [
      { key: 'a', label: 'Port 3118' },
      { key: 'b', label: 'Port 3117' },
    ],
    task_ids: over.task_ids ?? [],
    run_id: over.run_id ?? null,
    created_by: over.created_by ?? 'run:x',
    ...(over.gate ? { gate: over.gate, type: 'approval' as const } : {}),
  });
  return db.repos.inbox.update(item.id, {
    status: over.status ?? 'answered',
    answer: { option: 'a', text: 'it is free', by, at: '2026-11-30T09:00:00.000Z' },
  })!;
}

describe('LiveAnswers (task VM-141)', () => {
  it('steers running work runs that hold the task or asked; idle, ended, chat and other runs stay alone', async () => {
    const t = db.repos.tasks.create({ project_id: projectId, title: 'gitea' } as never);
    const holder = run('dev', 'running', [t.id]);
    const asker = run('merge', 'running');
    run('dev', 'succeeded', [t.id]);
    run('dev', 'running', ['other']);
    run('chat', 'running', [t.id]);
    const item = answered({ task_ids: [t.id], run_id: asker.id });
    const out = await live().onAnswered(item);
    expect(out.steered.sort()).toEqual([holder.id, asker.id].sort());
    expect(steered[0]![1]).toBe(
      `The owner answered inbox item ${item.id} "Which port?" (task ${t.key}):\nPort 3118: it is free\nTake it into account now; no need to ask again.`,
    );
  });

  it("a negative answer's reason reaches the run that asked (VM-931)", async () => {
    const asker = run('dev', 'running');
    const item = db.repos.inbox.create({
      project_id: projectId,
      type: 'question',
      title: 'Cancel SH-180?',
      options: [
        { key: 'done', label: 'Done' },
        { key: 'declined', label: 'Declined' },
      ],
      run_id: asker.id,
      created_by: `run:${asker.id}`,
    });
    const why = 'Not a duplicate: SH-180 covers refunds';
    const answeredItem = db.repos.inbox.update(item.id, {
      status: 'answered',
      answer: { option: 'declined', text: why, by: 'owner', at: '2026-12-06T09:00:00.000Z' },
    })!;
    expect((await live().onAnswered(answeredItem)).steered).toEqual([asker.id]);
    expect(steered[0]![1]).toContain(`Declined: ${why}`);
  });

  it('a running test run is steered when a linked task waits in its review queue', async () => {
    const t = db.repos.tasks.create({ project_id: projectId, title: 'gitea' } as never);
    const tester = run('test', 'running');
    expect(live().targets(answered({ task_ids: [t.id] })).steer).toEqual([]);
    db.repos.tasks.update(t.id, { status: 'review' });
    expect(
      live()
        .targets(answered({ task_ids: [t.id] }))
        .steer.map((r) => r.id),
    ).toEqual([tester.id]);
  });

  it("posts the answer into the asking controller's open session (project or global); none open: nothing starts", async () => {
    const ctl = run('controller', 'idle');
    run('controller', 'stopped');
    const out = await live().onAnswered(answered({ created_by: `controller:${projectId}` }));
    expect(out.told).toBe(ctl.id);
    expect(told[0]![1]).toMatch(/^The owner answered inbox item .* "Which port\?":\nPort 3118: it is free/);

    const internal = db.repos.projects.create({ slug: 'global-controller', name: 'G' }).id;
    expect((await live({ global: internal }).onAnswered(answered({ created_by: 'controller:global' }))).told).toBe(
      null,
    );
    const g = run('controller', 'running', [], internal);
    expect((await live({ global: internal }).onAnswered(answered({ created_by: 'controller:global' }))).told).toBe(
      g.id,
    );
  });

  it('a global item (vibem propose --global) reaches the global controller too (VM-2353)', async () => {
    const internal = db.repos.projects.create({ slug: 'global-controller', name: 'G' }).id;
    const g = run('controller', 'idle', [], internal);
    const work = run('dev', 'running');
    const item = answered({ created_by: 'controller:global', project_id: null, run_id: work.id });
    expect(item.project_id).toBeNull();
    expect(await live({ global: internal }).onAnswered(item)).toEqual({ steered: [], told: g.id });
    expect(told[0]![1]).toContain('Port 3118');
  });

  it("goes to the global controller's main chat, not to a side chat with a newer session (VM-2353)", async () => {
    const internal = db.repos.projects.create({ slug: 'global-controller', name: 'G' }).id;
    const chat = db.repos.controllerChats.create({ project_id: internal, title: 'pi is slow', created_by: 'owner' });
    const side = db.repos.runs.create({
      project_id: internal,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      chat_id: chat.id,
    });
    db.repos.runs.update(side.id, { status: 'running', created_at: '2099-01-01T00:00:00.000Z' } as never);
    const item = answered({ created_by: 'controller:global' });
    // Only the side chat is open: nobody is told, nothing starts.
    expect((await live({ global: internal }).onAnswered(item)).told).toBeNull();
    const main = run('controller', 'idle', [], internal);
    expect((await live({ global: internal }).onAnswered(item)).told).toBe(main.id);
    expect(told.map(([id]) => id)).toEqual([main.id]);
  });

  it.each(['queued', 'starting'] as const)('a %s controller session counts as open (VM-2353)', (status) => {
    const ctl = run('controller', status);
    expect(live().targets(answered({ created_by: `controller:${projectId}` })).controller?.id).toBe(ctl.id);
  });

  it('only the owner: auto-resolved defaults, controller answers and gated approvals do not travel', async () => {
    const t = db.repos.tasks.create({ project_id: projectId, title: 'x' } as never);
    run('dev', 'running', [t.id]);
    run('controller', 'running');
    const l = live();
    await l.onAnswered(
      answered({ task_ids: [t.id], created_by: `controller:${projectId}` }, `controller:${projectId}`),
    );
    await l.onAnswered(answered({ task_ids: [t.id], status: 'expired' }));
    await l.onAnswered(answered({ task_ids: [t.id], gate: 'publish' }));
    expect(steered).toEqual([]);
    expect(told).toEqual([]);
  });

  it('a failed steer is reported and does not stop the others', async () => {
    const t = db.repos.tasks.create({ project_id: projectId, title: 'x' } as never);
    run('dev', 'running', [t.id]);
    const errors: unknown[] = [];
    const l = new LiveAnswers({
      repos: db.repos,
      steer: async () => {
        throw new Error('node gone');
      },
      input: async () => undefined,
      onError: (err) => errors.push(err),
    });
    expect((await l.onAnswered(answered({ task_ids: [t.id] }))).steered).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  it('message without tasks or answer text', () => {
    const item = { id: 'I1', title: 'T', options: [], answer: { option: null, text: null } } as unknown as InboxItem;
    expect(answerMessage(item, [])).toBe(
      'The owner answered inbox item I1 "T":\n(no text)\nTake it into account now; no need to ask again.',
    );
  });

  it('names the progress of a question group (VM-927)', async () => {
    const r = run('dev', 'running');
    const mk = (title: string) =>
      db.repos.inbox.create({
        project_id: projectId,
        type: 'question',
        title,
        options: [{ key: 'a', label: 'A' }],
        run_id: r.id,
        group_key: 'VM-1-setup',
        created_by: `run:${r.id}`,
      });
    const one = mk('First?');
    const two = mk('Second?');
    const answer = (id: string) =>
      db.repos.inbox.update(id, {
        status: 'answered',
        answer: { option: 'a', text: null, by: 'owner', at: '2026-11-30T09:00:00.000Z' },
      })!;
    await live().onAnswered(answer(one.id));
    expect(steered[0]?.[1]).toContain(`Group VM-1-setup: 1 of 2 answered; still open: ${two.id} "Second?"`);
    expect(steered[0]?.[1]).toContain('vibem inbox wait --group VM-1-setup');
    await live().onAnswered(answer(two.id));
    expect(steered[1]?.[1]).toContain('the last open question of group VM-1-setup: all 2 are answered, continue');
  });
});
