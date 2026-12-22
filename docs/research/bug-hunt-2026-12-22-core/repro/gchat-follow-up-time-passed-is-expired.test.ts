/**
 * VM-2222: a chat follow-up for a date more than a week ahead expires one hour after its time. `checkFollowUp` applies the
 * expiry before it looks at the condition: when the master was off at that hour (a laptop at night) the follow-up does not
 * fire at the start, it ends as "expired" and its session is told that "the condition did not hold", though the time came.
 * Expected: SPEC §10 follow-ups (VM-1002), chat-requests.ts startFollowUps: "at start (events and times passed while the
 * master was down)" fire then.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChatFollowUps } from '../../../../packages/master/src/runs/chat-follow-ups.js';
import { ChatRequests } from '../../../../packages/master/src/runs/chat-requests.js';
import { world } from './gchat-world.js';

let w: ReturnType<typeof world>;
let told: string[];
beforeEach(() => {
  w = world();
  told = [];
});
afterEach(() => w.close());

const service = () =>
  new ChatRequests({
    repos: w.mdb.repos,
    followUps: new ChatFollowUps({ repos: w.mdb.repos, now: () => w.clock.now }),
    now: () => w.clock.now,
    deliver: async (run: unknown, _project: unknown, text: string) => {
      told.push(text);
      return run;
    },
  } as never);

/** The follow-up is asked for on 22 December; the master stops, is started again at `startedAt` and checks. */
async function askThenStart(fires: string, startedAt: string, readFirst = false) {
  const run = (await w.svc.controllerSend(w.shop, 'remind me', 'owner')).run!.id;
  w.ready(run);
  const req = service().create(
    run,
    { kind: 'follow_up', spec: { title: 'Renew', instruction: 'Renew the domain', when: { on: 'time', at: fires } } } as never,
    { kind: 'owner' } as never,
    'controller:shop',
  );
  w.clock.now = Date.parse(startedAt);
  const started = service();
  if (readFirst) started.list(run, { kind: 'owner' } as never);
  await started.sweepFollowUps();
  return { state: w.mdb.repos.chatRequests.get(req.id)!.state, told: told.map((t) => t.slice(0, 200)) };
}

describe('a follow-up whose time passed while the master was off', () => {
  it('control: within the week it fires at the start, however late', async () => {
    const out = await askThenStart('2026-12-24T03:00:00.000Z', '2026-12-24T07:30:00.000Z');
    expect(out.state).toBe('answered');
    expect(out.told.join()).toContain('fired');
  });

  it('control: two weeks ahead it fires when the master was off for half an hour', async () => {
    const out = await askThenStart('2027-01-05T03:00:00.000Z', '2027-01-05T03:30:00.000Z');
    expect(out.state).toBe('answered');
  });

  it('two weeks ahead it fires when the master was off for some hours', async () => {
    const out = await askThenStart('2027-01-05T03:00:00.000Z', '2027-01-05T07:30:00.000Z');
    expect(out).toMatchObject({ state: 'answered' });
    expect(out.told.join()).not.toContain('did not hold');
  });

  // A page that reads the chat's requests applies the expiry too, so a fix in the sweep alone is not enough.
  it('two weeks ahead it fires also when the open chat page reads the requests first', async () => {
    const out = await askThenStart('2027-01-05T03:00:00.000Z', '2027-01-05T07:30:00.000Z', true);
    expect(out).toMatchObject({ state: 'answered' });
  });
});
