// The global controller's chats in the CLI (VM-2117): `vibem controller chat ls|new|rename|main|close`, `--chat` on the
// controller commands, and `vibem run ls --mode controller` naming each session's chat.
import type { Project, Run } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
let internal: Project;
/** What the fake node dispatcher received: [run id, text]. */
const sent: [string, string][] = [];

beforeAll(async () => {
  m = await startTestMaster();
  m.app.runs!.setDispatcher({
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(true),
    input: (run, text) => {
      sent.push([run.id, text]);
      return Promise.resolve();
    },
    resume: (run, text) => {
      sent.push([run.id, text]);
      return Promise.resolve();
    },
  });
  internal = m.db.repos.projects.create({
    slug: 'global-controller',
    name: 'Global controller',
    internal: true,
  } as never) as Project;
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

/** A running session of one of the global controller's chats (null = the main chat). */
function session(chat: string | null): Run {
  const node = m.db.repos.nodes.create({ name: `n-${chat ?? 'main'}`.toLowerCase(), arch: 'arm64' } as never);
  const run = m.db.repos.runs.create({
    project_id: internal.id,
    mode: 'controller',
    node_id: node.id,
    provider: 'claude',
    model: 'claude-haiku-5-5',
    effort: 'low',
    chat_id: chat,
  });
  return m.db.repos.runs.update(run.id, { status: 'running', session_ref: 'S' } as never) as Run;
}

describe('vibem controller chat (VM-2117)', () => {
  it('lists, opens, targets, renames, makes main and closes chats; run ls names each session’s chat', async () => {
    const mainRun = session(null);
    const opened = await vibem(['controller', 'chat', 'new', '--title', 'Node pi']);
    expect(opened.code, opened.err.join('\n')).toBe(0);
    const id = /^(\S+) chat "Node pi" open/.exec(opened.out[0]!)![1]!;
    const sideRun = session(id);

    const ls = await vibem(['controller', 'chat', 'ls']);
    expect(ls.code, ls.err.join('\n')).toBe(0);
    expect(ls.out[0]).toMatch(/^main\s+main\s+active\s+\S+\s+Main chat$/);
    expect(ls.out[1]).toMatch(new RegExp(`^${id}\\s+-\\s+active\\s+\\S+\\s+Node pi$`));
    expect(ls.out.at(-1)).toBe('2 of 10 chats open — vibem controller say --chat <id> "…"');

    // --chat by title (any case) or id; without it the main chat.
    expect((await vibem(['controller', 'say', '--chat', 'node PI', 'why slow?'])).code).toBe(0);
    expect((await vibem(['controller', 'say', '--global', 'inbox?'])).code).toBe(0);
    expect(sent.slice(-2)).toEqual([
      [sideRun.id, 'why slow?'],
      [mainRun.id, 'inbox?'],
    ]);
    const show = await vibem(['controller', 'show', '--chat', id]);
    expect(show.out[0]).toMatch(new RegExp(`^${sideRun.id} running`));
    const unknown = await vibem(['controller', 'say', '--chat', 'nope', 'hi']);
    expect(unknown.code).toBe(2);
    expect(unknown.err.join('\n')).toMatch(/no open chat nope/);

    // run ls names the chat of each controller session.
    const runs = await vibem(['run', 'ls', '--mode', 'controller']);
    expect(runs.code, runs.err.join('\n')).toBe(0);
    expect(runs.out.find((l) => l.startsWith(sideRun.id))).toMatch(/controller · Node pi/);
    expect(runs.out.find((l) => l.startsWith(mainRun.id))).toMatch(/controller · main: Main chat/);

    expect((await vibem(['controller', 'chat', 'rename', 'main', 'Inbox'])).out).toEqual(['main renamed to "Inbox"']);
    // The main chat cannot be closed; once another chat is main, the former main chat can.
    const refused = await vibem(['controller', 'chat', 'close', 'main']);
    expect(refused.code).not.toBe(0);
    expect(refused.err.join('\n')).toMatch(/main chat cannot be closed/);
    expect((await vibem(['controller', 'chat', 'main', 'Node pi'])).out).toEqual([
      '"Node pi" is the main chat now (id main)',
    ]);
    // Both sessions are in a turn since their messages: working.
    const after = await vibem(['controller', 'chat', 'ls']);
    expect(after.out[0]).toMatch(/^main\s+main\s+working\s+\S+\s+Node pi$/);
    expect(after.out[1]).toMatch(new RegExp(`^${id}\\s+-\\s+working\\s+\\S+\\s+Inbox$`));
    const closed = await vibem(['controller', 'chat', 'close', 'Inbox']);
    expect(closed.code, closed.err.join('\n')).toBe(0);
    expect(closed.out).toEqual([`${id} chat "Inbox" closed`]);
    expect((await vibem(['controller', 'chat', 'ls'])).out.at(-1)).toMatch(/^1 of 10 chats open/);
  });

  it('the limit is a setting of 1-30 that applies at once; at it `chat new` says how many are open (VM-3181)', async () => {
    const set = (v: string) => vibem(['config', 'set', 'sessions.global_controller_chats', v, '--global']);
    for (const bad of ['0', '31', '2.5']) {
      const r = await set(bad);
      expect(r.code, bad).not.toBe(0);
      expect(r.err.join('\n'), bad).toMatch(/from 1 to 30/);
    }
    expect((await set('1')).code).toBe(0);
    const get = await vibem(['config', 'get', 'sessions.global_controller_chats', '--global']);
    expect(get.out.join('\n')).toMatch(/\b1\b/);
    const refused = await vibem(['controller', 'chat', 'new', '--title', 'more']);
    expect(refused.code).not.toBe(0);
    expect(refused.err.join('\n')).toMatch(/has 1 open chat .*limit is 1\..*sessions\.global_controller_chats/);
    expect((await set('30')).code).toBe(0);
    expect((await vibem(['controller', 'chat', 'new', '--title', 'more'])).code).toBe(0);
    expect((await vibem(['controller', 'chat', 'ls'])).out.at(-1)).toMatch(/^2 of 30 chats open/);
  });

  it('say to a sleeping chat without room on its node says that the message waits and why (VM-3181)', async () => {
    const main = m.db.repos.runs.list({ project_id: internal.id, mode: 'controller' }).find((r) => !r.chat_id)!;
    const chat = await vibem(['controller', 'chat', 'new', '--title', 'Full node']);
    const id = chat.out[0]!.split(' ')[0]!;
    const side = session(id);
    const resources = { limits: {}, requests: { cpus: 0, memory_mb: 2048, pids: 0, disk_gb: 0 } };
    m.db.repos.runs.update(side.id, { status: 'idle', node_id: main.node_id, resources } as never);
    m.db.repos.runs.update(main.id, { status: 'running' } as never);
    m.db.repos.nodes.recordHeartbeat(main.node_id!, {
      at: new Date().toISOString(),
      ram: { total_mb: 8000, free_mb: 1100 },
    } as never);
    // The stand-in node holds no channel: only its room counts here.
    vi.spyOn(m.app.runs!, 'wakeBlocker').mockReturnValue(null);
    const before = sent.length;
    const said = await vibem(['controller', 'say', '--chat', id, 'hello?']);
    expect(said.code, said.err.join('\n')).toBe(0);
    expect(said.out[0]).toMatch(
      /^the message waits and goes in by itself: node \S+ has no room for another chat session/,
    );
    expect(sent).toHaveLength(before);
    const ls = (await vibem(['controller', 'chat', 'ls'])).out;
    expect(ls.find((l) => l.startsWith(id))).toMatch(/\swaiting\s/);
    expect(ls.find((l) => l.startsWith(`${id} waits: `))).toMatch(/has no room/);
  });
});
