/**
 * VM-2222: what a controller's turn got is remembered in the memory of the master only (`RunService.turnInputs`). The turn
 * survives a restart of the master (the session runs on its node); when it then fails on the usage limit nothing is put
 * into the queue, so the message is lost: after the reset nobody sends it again.
 * Expected: SPEC §16 "Controllers at their usage limit" (VM-645): "a message to a project or the global controller is never
 * lost to a usage limit … when the controller's turn fails on the limit, what the turn got … go back into it"; the queue is
 * a table because "a master restart keeps it".
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Run } from '@vibem/shared';
import { RunService, type RunDispatcher } from '../../../../packages/master/src/runs/service.js';
import { settle, world } from './gchat-world.js';

let w: ReturnType<typeof world>;
let restarted: RunService | null;
beforeEach(() => {
  w = world();
  restarted = null;
});
afterEach(() => {
  restarted?.stopPendingDelivery();
  w.close();
});

/** The master starts again on the same database while the session goes on on its node. */
function restart(): RunService {
  restarted = new RunService({
    db: w.mdb,
    repos: w.mdb.repos,
    accounts: w.accounts,
    events: w.events,
    now: () => w.clock.now,
  });
  restarted.setDispatcher({
    start: async (r: Run, o?: { message?: string }) =>
      void w.sent.push({ kind: 'start', run: r.id, text: o?.message ?? '' }),
    stop: async () => true,
    input: async (r: Run, text: string) => void w.sent.push({ kind: 'input', run: r.id, text }),
    resume: async (r: Run, text: string) => void w.sent.push({ kind: 'resume', run: r.id, text }),
  } as unknown as RunDispatcher);
  return restarted;
}

/** The turn is refused on the 5-hour limit: account state first, then the run's events (as transcript ingest does). */
async function limitTurn(svc: RunService, id: string) {
  const evs = [
    { kind: 'limit', scope: 'five_hour', resetAt: '2026-12-22T17:00:00.000Z', message: "You've hit your session limit" },
    { kind: 'result', ok: false },
  ];
  w.accounts.observe(w.stored(id), evs[0] as never);
  svc.onRunEvents(id, evs as never);
  await settle();
}
const held = () => w.mdb.repos.controllerPending.list(w.shop.id).map((m) => m.text);

describe('a controller turn that fails on the usage limit', () => {
  it('control: its message is held for the reset', async () => {
    const id = (await w.svc.controllerSend(w.shop, 'plan the release', 'owner')).run!.id;
    w.ready(id);
    await w.svc.controllerSend(w.shop, 'update the master, then deploy the shop', 'owner');
    await limitTurn(w.svc, id);
    expect(held()).toEqual(['update the master, then deploy the shop']);
  });

  it('its message is held for the reset also when the master was restarted during the turn', async () => {
    const id = (await w.svc.controllerSend(w.shop, 'plan the release', 'owner')).run!.id;
    w.ready(id);
    await w.svc.controllerSend(w.shop, 'update the master, then deploy the shop', 'owner');
    await limitTurn(restart(), id);
    expect(held()).toEqual(['update the master, then deploy the shop']);
  });
});
