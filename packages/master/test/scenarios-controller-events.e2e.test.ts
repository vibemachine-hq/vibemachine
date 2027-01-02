// Requests from runs as cards of the controller's chat (task VM-3159) on the real platform — master, in-process node,
// mock Claude CLI: ten requests handled one turn each push nothing and ask the owner nothing, a request left open goes
// to the owner and pushes, the owner writes in a card's thread and the controller answers there, a failure to diagnose
// is a card too.
import { createServer } from 'node:http';
import type { ControllerEvent, ControllerEventList, Run } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { putChannelRow } from './notify-rows.js';
import { CLAUDE, eventually, texts } from './scenarios/chat.js';
import { createWorld, type World } from './scenarios/world.js';

let world: World | undefined;
const closers: (() => void)[] = [];
afterEach(async () => {
  await world?.close();
  world = undefined;
  for (const close of closers.splice(0)) close();
});

describe('requests from runs are cards (VM-3159)', () => {
  it('handled ones stay out of the way; only the owner’s push', { timeout: 150_000 }, async () => {
    const pushes: string[] = [];
    const ntfy = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        pushes.push(body);
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => ntfy.listen(0, '127.0.0.1', resolve));
    closers.push(() => ntfy.close());
    const { port } = ntfy.address() as { port: number };

    world = await createWorld({
      providers: ['claude'],
      config: { modes: { dev: CLAUDE }, controller: { model: 'claude-haiku-5-5', effort: 'low' } },
    });
    const w = world;
    const config = (w.db.repos.config.get()?.data ?? {}) as Record<string, unknown>;
    w.db.repos.config.put({
      ...config,
      // The push this waits for is held during the default quiet hours (23:00-08:00): none, whatever the time is.
      schedule: { ...(config.schedule as object | undefined), quiet_hours: null },
      notifications: { routes: { inbox_blocking: ['ntfy'], inbox_question: ['ntfy'] } },
    } as never);
    putChannelRow(w.db.repos, 'ntfy', { server: `http://127.0.0.1:${port}`, topic: 'vibem-it' });

    let token = '';
    w.onSessionStart = (spec) => {
      if (spec.labels?.['vibem.mode'] === 'controller') token = w.runToken(spec);
    };
    w.byMode.controller = JSON.stringify({
      turns: [
        { steps: ['Hello.'] },
        ...Array.from({ length: 30 }, (_, i) => ({ steps: [{ delay: 1500 }, `Reply ${i + 1}.`] })),
      ],
    });
    const session = (await w.api<Run>('POST', '/projects/demo/controller', { text: 'Hi.' })).body.id;
    await eventually(async () => (await texts(w, session)).some((t) => t.includes('Hello.')), 30_000, 'turn 1');
    /** A dev run that files its requests with its own token, as `vibem controller request`. */
    const file = (...args: string[]) => {
      w.queue.push(JSON.stringify({ turns: [{ steps: args.map((a) => ({ vibem: `controller request ${a}` })) }] }));
      return w.runOnce();
    };

    const cards = async () =>
      (await w.api<ControllerEventList>('GET', `/runs/${session}/controller-events`)).body.items;
    /** Answers the item of each request the controller has in its turn, until `done` holds. */
    const work = async (done: (items: ControllerEvent[]) => boolean, answer: boolean, what: string) => {
      await eventually(
        async () => {
          const items = await cards();
          for (const c of items) {
            if (!answer || c.state !== 'in_work' || !c.inbox_item_id) continue;
            if (w.db.repos.inbox.get(c.inbox_item_id)?.status !== 'open') continue;
            const res = await w.api(
              'POST',
              `/inbox/${c.inbox_item_id}/answer`,
              { option: 'done', text: 'did it' },
              token,
            );
            expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
          }
          return done(items);
        },
        90_000,
        what,
      );
    };

    const ten = file(...Array.from({ length: 10 }, (_, i) => `"Request number ${i + 1}"`));
    await work(
      (items) => items.filter((c) => c.state === 'done' && c.thread.length === 1).length === 10,
      true,
      'ten handled requests',
    );
    await ten;
    let items = await cards();
    expect(items).toHaveLength(10);
    expect(new Set(items.map((c) => c.thread[0]!.text)).size).toBe(10);
    expect(items.filter((c) => c.tell_owner || c.needs_owner_at)).toEqual([]);
    expect(w.inbox().filter((i) => i.status === 'open' && !i.handled_by)).toEqual([]);
    expect(pushes).toEqual([]);

    // Left open by the controller: the owner's, with a push.
    const one = file('"Buy a domain" --urgent');
    await work((all) => all.some((c) => c.state === 'needs_you'), false, 'a request for the owner');
    await one;
    items = await cards();
    const mine = items.find((c) => c.state === 'needs_you')!;
    expect(mine).toMatchObject({ title: 'Buy a domain', urgent: true });
    expect(mine.note).toBeTruthy();
    await eventually(async () => pushes.length === 1, 20_000, 'one push');

    // The owner writes in a handled card's thread; the controller answers there and the card stays done.
    const first = items.find((c) => c.title === 'Request number 1')!;
    const said = await w.api<ControllerEvent>('POST', `/controller-events/${first.id}/messages`, {
      text: 'Which way?',
    });
    expect(said.status, JSON.stringify(said.body)).toBeLessThan(300);
    await work((all) => all.find((c) => c.id === first.id)!.thread.length === 3, false, 'the answer in the thread');
    const after = (await cards()).find((c) => c.id === first.id)!;
    expect(after.state).toBe('done');
    expect(after.thread.map((m) => m.by.split(':')[0])).toEqual(['controller', 'owner', 'controller']);
    expect(after.thread.some((m) => m.waiting)).toBe(false);

    // The owner answers the request that needs them: it goes into the thread and to the controller.
    const answered = await w.api('POST', `/inbox/${mine.inbox_item_id}/answer`, { option: 'done', text: 'Bought.' });
    expect(answered.status, JSON.stringify(answered.body)).toBeLessThan(300);
    await eventually(
      async () => (await cards()).find((c) => c.id === mine.id)!.state === 'done',
      30_000,
      'answered card',
    );

    // A failed run: its diagnosis is a card.
    w.queue.push('crash');
    await w.runOnce();
    await eventually(
      async () => (await cards()).some((c) => c.kind === 'diagnosis' && c.thread.length > 0),
      60_000,
      'a diagnosis card with a reply',
    );
    expect(pushes.length).toBeGreaterThanOrEqual(1);

    // An owner check no step of which needs a person goes to the controller, as a card.
    const task = await w.addTask('Something to check');
    w.queue.push(
      JSON.stringify({
        turns: [
          {
            steps: [
              { vibem: 'next' },
              {
                vibem: `task wait-owner ${task.key} --run-cannot "no tool" --verified-in none --reason "no tool" --run-step "Read the log" --place "docker"`,
              },
            ],
          },
        ],
      }),
    );
    await w.runOnce();
    await eventually(
      async () => (await cards()).some((c) => c.kind === 'owner_check' && c.thread.length > 0),
      60_000,
      `an owner check card: ${JSON.stringify(w.inbox().map((i) => [i.title, i.handled_by, i.thread]))}`,
    );

    await w.api('POST', `/runs/${session}/stop`, {});
    await w.waitEnded(session);
  });
});
