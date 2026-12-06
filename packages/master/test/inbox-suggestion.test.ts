// Discuss panel (task VM-932): a controller proposes an answer (`POST /inbox/:id/suggestion`), the owner applies it
// (an ordinary answer, which clears it) or ignores it (`DELETE`); the owner's messages on a discussed item reach the
// controller, which replies in the thread.
import type { InboxItem, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { discussMessage, InboxService, sayMessage } from '../src/inbox/service.js';
import { TaskService } from '../src/tasks/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let ctl: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T = InboxItem>(method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const question = async () =>
  (
    await call('POST', '/inbox', {
      project_id: project.id,
      type: 'question',
      title: 'Which webhook signing secret should checkout use?',
      options: [
        { key: 'a', label: 'Vault secret per environment' },
        { key: 'b', label: 'One shared secret' },
      ],
      default: 'a',
    })
  ).body;

describe('suggested answers (VM-932)', () => {
  it('a controller suggests, the item carries it with a thread note; Apply = an answer that clears it', async () => {
    const item = await question();
    const res = await call(
      'POST',
      `/inbox/${item.id}/suggestion`,
      { option: 'a', text: 'Name them STRIPE_WH_<ENV>' },
      ctl,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.suggestion).toMatchObject({
      option: 'a',
      text: 'Name them STRIPE_WH_<ENV>',
      by: `controller:${project.id}`,
    });
    expect(res.body.thread.at(-1)!.text).toBe(
      'Suggested answer: Vault secret per environment: Name them STRIPE_WH_<ENV>',
    );
    // A later suggestion replaces it.
    expect((await call('POST', `/inbox/${item.id}/suggestion`, { option: 'b' }, ctl)).body.suggestion?.option).toBe(
      'b',
    );
    const answered = (await call('POST', `/inbox/${item.id}/answer`, { option: 'b' })).body;
    expect(answered.answer).toMatchObject({ option: 'b', by: 'owner' });
    expect(answered.suggestion).toBeNull();
  });

  it('Ignore clears it with a note; unknown options and closed items are refused', async () => {
    const item = await question();
    expect((await call('POST', `/inbox/${item.id}/suggestion`, { option: 'z' }, ctl)).status).toBe(400);
    expect((await call('POST', `/inbox/${item.id}/suggestion`, {}, ctl)).status).toBe(400);
    await call('POST', `/inbox/${item.id}/suggestion`, { text: 'Ask the payments team first' }, ctl);
    const ignored = (await call('DELETE', `/inbox/${item.id}/suggestion`)).body;
    expect(ignored.suggestion).toBeNull();
    expect(ignored.thread.at(-1)).toMatchObject({ by: 'owner', text: 'Suggested answer ignored.' });
    await call('POST', `/inbox/${item.id}/answer`, { option: 'a' });
    expect((await call('POST', `/inbox/${item.id}/suggestion`, { option: 'b' }, ctl)).status).toBe(409);
  });
});

describe("the owner's messages in the discuss panel (VM-932)", () => {
  const service = (sent: string[], fail = false) =>
    new InboxService({
      db: mdb,
      tasks: new TaskService({ db: mdb }),
      discussWith: async (_item, message) => {
        if (fail) throw new Error('no node can start the controller');
        sent.push(message);
        return { run_id: 'r1' };
      },
    });

  it('reach the controller once the item is discussed; before, they only go to the thread', async () => {
    const sent: string[] = [];
    const inbox = service(sent);
    const item = await question();
    await inbox.say(mdb.repos.inbox.get(item.id)!, 'Before discussing', 'owner');
    expect(sent).toEqual([]);
    await inbox.discuss(mdb.repos.inbox.get(item.id)!, 'owner');
    expect(sent[0]).toContain("reply in the item's thread with `vibem inbox say");
    expect(sent[0]).toContain(`vibem inbox suggest ${item.id} <option>`);
    const after = await inbox.say(mdb.repos.inbox.get(item.id)!, 'Why not one shared secret?', 'owner');
    expect(sent[1]).toBe(sayMessage(after, 'Why not one shared secret?'));
    expect(after.thread.at(-1)).toMatchObject({ by: 'owner', text: 'Why not one shared secret?' });
    // A controller's reply does not bounce back to itself.
    await inbox.say(mdb.repos.inbox.get(item.id)!, 'Per-env keys match deploy.yml', `controller:${project.id}`);
    expect(sent).toHaveLength(2);
    expect(discussMessage(after)).toContain('Thread so far:');
  });

  it('a message the controller cannot get is noted; the text stays', async () => {
    const sent: string[] = [];
    const item = await question();
    await service(sent).discuss(mdb.repos.inbox.get(item.id)!, 'owner');
    const out = await service([], true).say(mdb.repos.inbox.get(item.id)!, 'Still there?', 'owner');
    expect(out.thread.slice(-2).map((m) => [m.by, m.text])).toEqual([
      ['owner', 'Still there?'],
      ['system', 'Not delivered to the controller: no node can start the controller'],
    ]);
  });
});
