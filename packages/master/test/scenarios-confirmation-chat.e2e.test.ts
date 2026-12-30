// A controller session's call that needs the owner's confirmation (task VM-3111) on the real platform — master,
// in-process node, mock Claude CLI as local processes: the call is a card in the session's chat at once, the owner
// answers the inbox item, and the outcome wakes the sleeping session without a message of the owner.
import { CALL_CONTEXT_HEADER, encodeCallContext, type ConfirmationCard, type Run } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { CLAUDE, eventually, status, texts } from './scenarios/chat.js';
import { createWorld, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

describe('a confirmation in the chat of the session that asked (VM-3111)', () => {
  it('the outcome wakes the sleeping session, approved and rejected', { timeout: 120_000 }, async () => {
    world = await createWorld({
      providers: ['claude'],
      config: { modes: { dev: CLAUDE }, controller: { model: 'claude-haiku-5-5', effort: 'low' } },
    });
    const w = world;
    let token = '';
    w.onSessionStart = (spec) => {
      if (spec.labels?.['vibem.mode'] === 'controller') token = w.runToken(spec);
    };
    w.byMode.controller = JSON.stringify({
      turns: [{ steps: ['Hello.'] }, { steps: ['Got: {{prompt}}'] }, { steps: ['Again: {{prompt}}'] }],
    });
    const id = (await w.api<Run>('POST', '/projects/demo/controller', { text: 'Clean up.' })).body.id;
    await eventually(async () => (await texts(w, id)).some((t) => t.includes('Hello.')), 30_000, 'turn 1');

    /** The session's destructive call, with its own token: a card in its chat. */
    const ask = async (kind: string) => {
      const res = await fetch(`${w.url}/api/v1/projects/demo/memory/prune`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          [CALL_CONTEXT_HEADER]: encodeCallContext({ why: `old ${kind} entries` })!,
        },
        body: JSON.stringify({ kind, dry_run: false }),
      });
      expect(res.status).toBe(409);
      const cards = await w.api<{ items: ConfirmationCard[] }>('GET', `/runs/${id}/confirmations`);
      const card = cards.body.items.at(-1)!;
      expect(card).toMatchObject({ state: 'pending', run_id: id, why: `old ${kind} entries`, exec: null });
      return card.id;
    };
    const asleep = async () => {
      expect((await w.api<Run>('POST', `/runs/${id}/control`, { action: 'sleep' })).status).toBe(200);
      await status(w, id, ['idle']);
    };

    const first = await ask('note');
    await asleep();
    expect((await w.api('POST', `/inbox/${first}/answer`, { option: 'approve' })).status).toBe(200);
    await eventually(
      async () =>
        (await texts(w, id)).some(
          (t) => t.includes('Got:') && t.includes(first) && t.includes('approved and executed'),
        ),
      30_000,
      'the woken session with the result',
    );

    const second = await ask('fact');
    await asleep();
    await w.api('POST', `/inbox/${second}/answer`, { option: 'reject', text: 'keep them' });
    await eventually(
      async () => (await texts(w, id)).some((t) => t.includes('Again:') && t.includes('keep them')),
      30_000,
      'the woken session with the rejection',
    );
    const cards = await w.api<{ items: ConfirmationCard[] }>('GET', `/runs/${id}/confirmations`);
    expect(cards.body.items.map((c) => c.state)).toEqual(['done', 'rejected']);
    await w.api<Run>('POST', `/runs/${id}/stop`, {});
    await w.waitEnded(id);
  });
});
