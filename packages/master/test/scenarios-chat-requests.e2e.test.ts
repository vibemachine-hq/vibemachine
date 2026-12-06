// Chat requests (task VM-994) on the real platform — master, in-process node, mock Claude CLI as local processes: a
// controller session sends a request into its chat with its own token, the owner answers, and the session gets the
// structured answer as its next message; answered while the session sleeps, the answer wakes it.
import type { ChatRequest, Run } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, until, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

const CLAUDE = { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low', max_run_minutes: 2 };

async function status(w: World, id: string, wanted: string[]): Promise<Run> {
  return until(
    () => {
      const r = w.db.repos.runs.get(id) as Run | undefined;
      return r && wanted.includes(r.status) ? r : null;
    },
    30_000,
    `run ${id} to be ${wanted.join('|')}`,
  );
}

async function eventually(probe: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!(await probe())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function texts(w: World, id: string): Promise<string[]> {
  const t = await w.api<{ items: { events?: { kind: string; text?: string }[] }[] }>('GET', `/runs/${id}/transcript`);
  return t.body.items.flatMap((i) => i.events ?? []).flatMap((e) => (e.text ? [`${e.kind}: ${e.text}`] : []));
}

describe('chat requests reach the session (VM-994)', () => {
  it(
    "a controller's request is answered by the owner; the answer arrives as a message, also waking a sleeping session",
    { timeout: 120_000 },
    async () => {
      world = await createWorld({
        providers: ['claude'],
        config: {
          modes: { dev: CLAUDE },
          controller: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' },
        },
      });
      const w = world;
      let token = '';
      w.onSessionStart = (spec) => {
        if (spec.labels?.['vibem.mode'] === 'controller') token = w.runToken(spec);
      };
      w.byMode.controller = JSON.stringify({
        turns: [{ steps: ['Hello.'] }, { steps: ['Got: {{prompt}}'] }, { steps: ['Again: {{prompt}}'] }],
      });
      const id = (await w.api<Run>('POST', '/projects/demo/controller', { text: 'Hi.' })).body.id;
      await eventually(async () => (await texts(w, id)).some((t) => t.includes('Hello.')), 30_000, 'turn 1');
      expect(token).not.toBe('');

      // The session asks with its own (controller) token.
      const ask = { kind: 'text', spec: { title: 'Which region?', options: ['eu-west', 'us-east'] } };
      const made = await w.api<ChatRequest>('POST', `/runs/${id}/chat-requests`, ask, token);
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const listed = await w.api<{ items: ChatRequest[] }>('GET', `/runs/${id}/chat-requests?state=pending`);
      expect(listed.body.items.map((r) => r.id)).toEqual([made.body.id]);
      const answered = await w.api<ChatRequest>('POST', `/chat-requests/${made.body.id}/answer`, {
        answer: { text: 'eu-west' },
      });
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      expect(answered.body).toMatchObject({ state: 'answered', delivered_to: id, summary: 'eu-west' });
      await eventually(
        async () =>
          (await texts(w, id)).some((t) => t.includes(`Got: [chat request ${made.body.id} answered] Which region?`)),
        30_000,
        'the answer as the next turn',
      );
      // The session reads the state with its token (what `vibem chat request --wait` polls).
      const seen = await w.api<ChatRequest>('GET', `/chat-requests/${made.body.id}`, undefined, token);
      expect(seen.body.answer).toEqual({ text: 'eu-west' });

      // Asleep: the answer wakes it on its node.
      const second = await w.api<ChatRequest>('POST', `/runs/${id}/chat-requests`, ask, token);
      expect(second.status).toBe(201);
      expect((await w.api<Run>('POST', `/runs/${id}/control`, { action: 'sleep' })).status).toBe(200);
      await status(w, id, ['idle']);
      const late = await w.api<ChatRequest>('POST', `/chat-requests/${second.body.id}/answer`, {
        answer: { text: 'us-east' },
      });
      expect(late.status, JSON.stringify(late.body)).toBe(200);
      await eventually(
        async () => (await texts(w, id)).some((t) => t.includes(`Again: [chat request ${second.body.id} answered]`)),
        30_000,
        'the resumed turn with the answer',
      );
      await w.api<Run>('POST', `/runs/${id}/stop`, {});
      await w.waitEnded(id);
    },
  );
});
