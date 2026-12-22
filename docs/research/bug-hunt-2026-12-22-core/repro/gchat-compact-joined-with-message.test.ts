/**
 * VM-2222: Compact pressed (or `vibem controller compact`) while the controller works is queued like a message, and at
 * the end of the turn everything queued goes in as ONE text. `/compact` + the owner's next message becomes
 * "/compact\n\n---\n\n<message>": Claude Code takes the whole rest as instructions for the summary, so the message is never
 * answered. The other way round ("<message>\n\n---\n\n/compact") nothing is compacted.
 * Expected: API.md POST /runs/:id/compact: "a running session runs it after the current turn"; the queued messages are
 * the owner's messages and each must reach the session as a message.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { settle, world } from './gchat-world.js';

let w: ReturnType<typeof world>;
let session: string;
beforeEach(async () => {
  w = world();
  session = (await w.svc.controllerSend(w.shop, 'plan the release', 'owner')).run!.id;
  w.ready(session);
  await w.svc.controllerSend(w.shop, 'write the plan down', 'owner'); // a turn runs now
  w.sent.length = 0;
});
afterEach(() => w.close());

const isCompact = (t: string) => t.startsWith('/compact');

describe('compacting a controller session that is in a turn', () => {
  it('control: alone it goes in after the turn, as the slash command', async () => {
    await w.svc.controllerCompact(w.shop, 'owner');
    expect(w.sent).toEqual([]);
    w.turnEnds(session);
    await settle();
    expect(w.sent.map((s) => s.text)).toEqual(['/compact']);
  });

  it('with a message sent after it: the message is not part of the slash command', async () => {
    await w.svc.controllerCompact(w.shop, 'owner');
    await w.svc.controllerSend(w.shop, 'then deploy it to staging', 'owner');
    for (let i = 0; i < 3; i++) {
      w.turnEnds(session);
      await settle();
    }
    const texts = w.sent.map((s) => s.text);
    expect(texts.filter((t) => isCompact(t) && t.includes('deploy it to staging'))).toEqual([]);
    expect(texts).toEqual(['/compact', 'then deploy it to staging']);
  });

  it('with a message sent before it: the session is still compacted', async () => {
    await w.svc.controllerSend(w.shop, 'then deploy it to staging', 'owner');
    await w.svc.controllerCompact(w.shop, 'owner');
    for (let i = 0; i < 3; i++) {
      w.turnEnds(session);
      await settle();
    }
    expect(w.sent.map((s) => s.text)).toEqual(['then deploy it to staging', '/compact']);
  });
});
