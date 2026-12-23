/**
 * VM-2222: the owner's answer to a GLOBAL inbox item of the global controller (`vibem propose --global`, the documented
 * way to propose a new project; `vibem ask --global`) never reaches its session: `LiveAnswers.targets` returns nobody
 * for an item without a project. The controller waits for an OK that was given.
 * Expected: SPEC "Live answers" (VM-141): "an item a controller created posts the answer into that controller's open
 * session"; the global harness: "Wait until the owner agrees — in this chat, or by answering a proposal you filed with
 * `vibem propose --global`".
 */
import type { InboxItem, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { InboxService } from '../../../../packages/master/src/inbox/index.js';
import { LiveAnswers } from '../../../../packages/master/src/inbox/live-answers.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { TaskService } from '../../../../packages/master/src/tasks/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let inbox: InboxService;
let session: Run;
let told: string[];
let pending: Promise<unknown>[];

beforeEach(() => {
  db = memoryDb();
  told = [];
  pending = [];
  const internal = db.repos.projects.create({
    slug: 'global-controller',
    name: 'Global controller',
    internal: true,
  } as never).id;
  const events = new EventBus({ repos: db.repos, transaction: db.transaction });
  inbox = new InboxService({ db, tasks: new TaskService({ db, events } as never), events });
  const r = db.repos.runs.create({
    project_id: internal,
    mode: 'controller',
    provider: 'claude',
    model: 'm',
    effort: 'low',
  });
  session = db.repos.runs.update(r.id, { status: 'idle', session_ref: 'S1' } as never) as Run;
  // As app.ts wires it: every `inbox.answered` event goes to LiveAnswers.
  const live = new LiveAnswers({
    repos: db.repos,
    steer: async () => undefined,
    input: async (run, text) => void told.push(`${run.id}: ${text.split('\n')[1]}`),
    globalProject: () => ({ id: internal }),
  });
  events.subscribe((e) => {
    if (e.type === 'inbox.answered') pending.push(live.onAnswered(e.data as unknown as InboxItem));
  });
});
afterEach(() => db.close());

const controller = { kind: 'controller', actor: 'controller:global' } as const;
const owner = { kind: 'owner', actor: 'owner' } as const;

async function answerOf(projectId: string | null): Promise<string[]> {
  const item = inbox.create(
    {
      type: 'proposal',
      title: 'New project: photo sorter',
      options: [{ key: 'ok', label: 'Go ahead' }],
      ...(projectId ? { project_id: projectId } : {}),
    } as never,
    null,
    controller,
  );
  expect(item).toMatchObject({ project_id: projectId, created_by: 'controller:global' });
  inbox.answer(item, { option: 'ok' }, owner);
  await Promise.all(pending);
  return told;
}

describe("the owner's answer to an item of the global controller", () => {
  it('control: an item on a project reaches its session', async () => {
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
    expect(await answerOf(shop)).toEqual([`${session.id}: Go ahead`]);
  });

  it('a global item (vibem propose --global) reaches its session too', async () => {
    expect(await answerOf(null)).toEqual([`${session.id}: Go ahead`]);
  });
});
