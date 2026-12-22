/**
 * VM-2222: with several chats of the global controller open (VM-2120), the owner's answer to an inbox card of the
 * controller goes into the chat whose session was started last, not into the main chat: `LiveAnswers.targets` takes the
 * newest open controller session of the internal project and ignores `chat_id`.
 * Expected: SPEC §10 "Chats": "Events nobody addressed (inbox cards, health items, notices, Telegram) go to the main
 * chat"; the global harness says the same ("New inbox cards … arrive in the main chat only").
 */
import type { InboxItem, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { LiveAnswers } from '../../../../packages/master/src/inbox/live-answers.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let internal: string;
let told: string[];
beforeEach(() => {
  db = memoryDb();
  internal = db.repos.projects.create({ slug: 'global-controller', name: 'Global controller', internal: true } as never).id;
  told = [];
});
afterEach(() => db.close());

let clock = 0;
function session(chat: string | null, status: 'running' | 'idle'): Run {
  const r = db.repos.runs.create({
    project_id: internal,
    mode: 'controller',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    chat_id: chat,
  } as never);
  const at = new Date(Date.parse('2026-12-22T09:00:00.000Z') + clock++ * 60_000).toISOString();
  return db.repos.runs.update(r.id, { status, session_ref: `S${clock}`, created_at: at } as never) as Run;
}

/** A card the main chat's session filed on a project (`vibem ask -p shop …`), answered by the owner. */
function answered(): InboxItem {
  const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  const item = db.repos.inbox.create({
    project_id: shop,
    type: 'question',
    title: 'Release today?',
    options: [{ key: 'yes', label: 'Yes' }],
    task_ids: [],
    created_by: 'controller:global',
  });
  return db.repos.inbox.update(item.id, {
    status: 'answered',
    answer: { option: 'yes', text: null, by: 'owner', at: '2026-12-22T10:00:00.000Z' },
  })!;
}

const live = () =>
  new LiveAnswers({
    repos: db.repos,
    steer: async () => undefined,
    input: async (run) => void told.push(run.id),
    globalProject: () => ({ id: internal }),
  });

describe('answers to inbox cards of the global controller with several chats', () => {
  it('control: only the main chat is open', async () => {
    const main = session(null, 'idle');
    await live().onAnswered(answered());
    expect(told).toEqual([main.id]);
  });

  it('go to the main chat although a side chat was started later', async () => {
    const main = session(null, 'idle');
    const chat = db.repos.controllerChats.create({ project_id: internal, title: 'node pi is slow', created_by: 'owner' });
    const side = session(chat.id, 'running');
    await live().onAnswered(answered());
    expect({ main: told.includes(main.id), side: told.includes(side.id) }).toEqual({ main: true, side: false });
  });
});
