// VM-2404: the activity feed and the events WebSocket follow the caller's read permissions like the direct reads and
// the search do (SPEC §12.1): inbox entries by `inbox.read_project`, messages into sessions by `runs.read`, the stream
// itself by `activity.read`.
import { pino } from 'pino';
import { WebSocket } from 'ws';
import type { ActivityEvent, Project } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { listenOnTestPort } from '../../test/ports.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { EventBus } from './bus.js';

let mdb: MasterDatabase;
let app: Awaited<ReturnType<typeof buildApp>>;
let tokens: TokenService;
let bus: EventBus;
let shop: Project;
let owner: string;
let ctl: string;
let dev: { id: string; secret: string };

const session = (mode: string) => {
  const run = mdb.repos.runs.create({
    project_id: shop.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never);
  return { id: run.id, secret: tokens.create({ scope: `run:${run.id}` }).secret };
};

beforeEach(async () => {
  mdb = memoryDb(Date.now());
  tokens = new TokenService({ repos: mdb.repos });
  bus = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }) as Project;
  owner = tokens.create({ scope: 'owner' }).secret;
  ctl = tokens.create({ scope: `controller:${shop.id}` }).secret;
  dev = session('dev');
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    events: bus,
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call(method: string, url: string, bearer: string, payload?: object) {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, text: res.body, body: res.json<{ id: string; items: ActivityEvent[] }>() };
}
const options = [
  { key: 'a', label: 'North' },
  { key: 'b', label: 'South' },
];
/** The controller asks, the owner answers with a note. */
async function askAndAnswer(more: object = {}): Promise<string> {
  const item = await call('POST', '/inbox', ctl, {
    type: 'question',
    title: 'Which customer goes first?',
    context: 'CONTEXT-OF-THE-ITEM',
    options,
    ...more,
  });
  expect(item.status, item.text).toBe(201);
  const answered = await call('POST', `/inbox/${item.body.id}/answer`, owner, {
    option: 'a',
    text: 'NOTE-OF-THE-OWNER',
  });
  expect(answered.status, answered.text).toBe(200);
  return item.body.id;
}
const feed = async (bearer: string, query = 'type=inbox&limit=50') =>
  (await call('GET', `/activity?${query}`, bearer)).text;
async function deny(role: string, group: string, right: string) {
  const res = await call('PATCH', '/config?confirm_danger=1', owner, {
    permissions: { [role]: { [group]: { [right]: 'deny' } } },
  });
  expect(res.status, res.text).toBe(200);
}

let port = 0;
const listen = async () => {
  port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
};
const open = (bearer: string, query = 'since_seq=0') =>
  new WebSocket(`ws://127.0.0.1:${port}/api/v1/events?${query}`, { headers: { authorization: `Bearer ${bearer}` } });
/** Everything the stream sends up to the first message holding `last`. */
function streamed(bearer: string, last: string): Promise<string> {
  const got: string[] = [];
  const ws = open(bearer);
  return new Promise<string>((resolve, reject) => {
    ws.on('message', (m) => {
      got.push(String(m));
      if (!String(m).includes(last)) return;
      resolve(got.join('\n'));
      ws.terminate();
    });
    ws.on('error', reject);
    ws.on('close', (code) => reject(new Error(`closed ${code}`)));
  });
}
/** The HTTP status that refuses the stream, or its first event. */
function connect(bearer: string): Promise<string> {
  const ws = open(bearer);
  return new Promise((resolve, reject) => {
    ws.on('unexpected-response', (_q, res) => {
      resolve(`refused ${res.statusCode}`);
      ws.terminate();
    });
    ws.on('message', (m) => {
      resolve(String(m));
      ws.terminate();
    });
    ws.on('error', reject);
  });
}

describe('inbox entries', () => {
  it('a dev run reads those of items the inbox lists for it: its own and task-linked ones', async () => {
    const other = await askAndAnswer();
    expect((await call('GET', `/inbox/${other}`, dev.secret)).status).toBe(404);
    const task = mdb.repos.tasks.create({ project_id: shop.id, title: 'ship', created_by: 'owner' } as never);
    await askAndAnswer({ title: 'About the task', context: 'LINKED', task_ids: [task.id] });
    await call('POST', '/inbox', dev.secret, { type: 'question', title: 'Mine', options });

    const activity = await feed(dev.secret);
    expect(activity).not.toContain('CONTEXT-OF-THE-ITEM');
    expect(activity).not.toContain(other);
    expect(activity).toContain('LINKED');
    expect(activity).toContain('Mine');

    await listen();
    // Its own item comes last: once it is here, everything before it was sent.
    const events = await streamed(dev.secret, '"Mine"');
    expect(events).not.toContain('CONTEXT-OF-THE-ITEM');
    expect(events).not.toContain(other);
    expect(events).toContain('LINKED');
  });

  it('controllers and chats read all; a chat denied inbox.read_project only its own', async () => {
    await askAndAnswer();
    expect(await feed(ctl)).toContain('NOTE-OF-THE-OWNER');
    expect(await feed(session('chat').secret)).toContain('NOTE-OF-THE-OWNER');
    await deny('chat', 'inbox', 'read_project');
    expect(await feed(session('chat').secret)).not.toContain('NOTE-OF-THE-OWNER');
  });

  it('a page is filled past the entries left out, and the cursor goes on', async () => {
    const add = (summary: string, type = 'project.updated', data = {}) =>
      mdb.repos.events.append({ type, actor: 'owner', project_id: shop.id, summary, data } as never);
    add('OLD-1');
    add('OLD-2');
    add('OLD-3');
    for (let i = 0; i < 600; i++) add('HIDDEN', 'inbox.created', { id: 'gone' });
    add('NEW');
    const seen: string[] = [];
    let cursor = '';
    do {
      const res = await app.inject({
        url: `/api/v1/activity?limit=2&type=project.updated,inbox${cursor && `&cursor=${encodeURIComponent(cursor)}`}`,
        headers: { authorization: `Bearer ${dev.secret}` },
      });
      const page = res.json<{ items: ActivityEvent[]; next_cursor: string | null }>();
      seen.push(...page.items.map((e) => e.summary));
      cursor = page.next_cursor ?? '';
    } while (cursor);
    expect(seen).toEqual(['NEW', 'OLD-3', 'OLD-2', 'OLD-1']);
  });
});

it('messages into other sessions follow runs.read', async () => {
  const other = session('dev');
  const say = (run: string, text: string) =>
    mdb.repos.events.append({
      type: 'run.input',
      actor: 'owner',
      project_id: shop.id,
      run_id: run,
      summary: text,
      data: { text },
    } as never);
  say(other.id, 'TO-THE-OTHER');
  say(dev.id, 'TO-ME');
  expect(await feed(dev.secret, 'type=run.input')).toContain('TO-THE-OTHER');
  await deny('dev', 'runs', 'read');
  const text = await feed(dev.secret, 'type=run.input');
  expect(text).toContain('TO-ME');
  expect(text).not.toContain('TO-THE-OTHER');
  await listen();
  expect(await streamed(dev.secret, 'TO-ME')).not.toContain('TO-THE-OTHER');
});

describe('activity.read denied', () => {
  it.each(['project_controller', 'dev'])('refuses the stream like the feed: %s', async (role) => {
    await deny(role, 'activity', 'read');
    const bearer = role === 'dev' ? dev.secret : ctl;
    expect((await call('GET', '/activity', bearer)).status).toBe(403);
    await listen();
    expect(await connect(bearer)).toBe('refused 403');
  });

  it('closes a stream that is open', async () => {
    await listen();
    const got: string[] = [];
    const ws = open(ctl, 'topics=activity');
    const closed = new Promise<number>((resolve) => ws.on('close', resolve));
    ws.on('message', (m) => got.push(String(m)));
    await new Promise<void>((resolve, reject) => {
      ws.on('open', resolve);
      ws.on('error', reject);
    });
    await deny('project_controller', 'activity', 'read');
    // The next entry of its project ends the stream instead of being sent.
    bus.publish({ type: 'project.updated', project_id: shop.id, actor: 'owner', summary: 'LATER' });
    expect(await closed).toBe(4403);
    expect(got.join('\n')).not.toContain('LATER');
  });
});
