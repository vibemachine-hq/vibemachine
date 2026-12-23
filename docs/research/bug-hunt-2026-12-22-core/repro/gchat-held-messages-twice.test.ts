/**
 * VM-2222: messages held for a controller (usage limit, no node) go in twice when two deliveries overlap: `controllerSend`
 * reads the held list, waits for the node and only then deletes it.
 * Expected: SPEC §16 "Controllers at their usage limit": held messages "go in first, together with this one, oldest first",
 * once.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { settle, world } from './gchat-world.js';

let w: ReturnType<typeof world>;
beforeEach(() => {
  w = world();
});
afterEach(() => w.close());

const held = (text: string) =>
  w.mdb.repos.controllerPending.create({
    project_id: w.shop.id,
    text,
    actor: 'system',
    reason: 'claude-a limited until 10:00 Z',
    limited_until: '2026-12-22T09:59:00.000Z',
    created_at: '2026-12-22T09:00:00.000Z',
  });

describe('held messages of a controller whose session runs again', () => {
  it('control: the delivery timer alone, then a message of the owner: the held message goes in once', async () => {
    const id = (await w.svc.controllerSend(w.shop, 'plan the release', 'owner')).run!.id;
    w.ready(id);
    held('use port 3118');
    w.sent.length = 0;
    await w.svc.deliverPending();
    await w.svc.controllerSend(w.shop, 'are you there?', 'owner');
    w.turnEnds(id);
    await settle();
    expect(w.sent.filter((s) => s.text.includes('use port 3118'))).toHaveLength(1);
  });

  it('the delivery timer and a message of the owner at the same moment: the held message goes in once', async () => {
    const id = (await w.svc.controllerSend(w.shop, 'plan the release', 'owner')).run!.id;
    w.ready(id);
    held('use port 3118');
    w.sent.length = 0;
    let open!: () => void;
    w.gate.wait = new Promise((r) => (open = r));
    const both = [w.svc.deliverPending(), w.svc.controllerSend(w.shop, 'are you there?', 'owner')];
    await settle();
    open();
    await Promise.all(both);
    w.turnEnds(id);
    await settle();
    expect(w.sent.filter((s) => s.text.includes('use port 3118'))).toHaveLength(1);
  });
});
