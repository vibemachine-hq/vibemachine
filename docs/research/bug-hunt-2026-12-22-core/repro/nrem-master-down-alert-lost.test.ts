// VM-2222: the node's alarm "VibeMachine master unreachable" is tried once per outage. When the push fails at that
// moment (the internet line comes back a few minutes after the power, a DNS or ntfy hiccup, HTTP 429/503), it is never
// sent again, however long the master stays down: the owner is not told. Afterwards he gets "reachable again".
// Expected (SPEC 17.37): "the node alerts once per outage on every channel it has": one alert that arrives.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { MasterWatchdog } from '../../../../packages/node/src/watchdog.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

/** An outage of two hours; the push service cannot be reached for the first `offlineMin` minutes of it. */
async function outage(offlineMin: number) {
  const dir = await mkdtemp(join(tmpdir(), 'nrem-watchdog-'));
  dirs.push(dir);
  const start = Date.parse('2026-12-22T10:00:00.000Z');
  let now = start;
  const arrived: { title: string; minute: number }[] = [];
  const wd = new MasterWatchdog({
    dir,
    master: 'http://192.0.2.10:3100',
    nodeName: () => 'node-1',
    now: () => now,
    log: () => {},
    http: (_url, init) => {
      const minute = (now - start) / 60_000;
      if (minute < offlineMin) return Promise.reject(new Error('getaddrinfo EAI_AGAIN ntfy.example.com'));
      arrived.push({ title: (JSON.parse(init.body) as { title: string }).title, minute });
      return Promise.resolve({ status: 200, body: '' });
    },
  });
  await wd.load();
  await wd.configure({
    type: 'watchdog.config',
    enabled: true,
    after_s: 180,
    ui_url: null,
    channels: {
      ntfy: { server: 'https://ntfy.example.com', topic: 'vibem', token: null },
      telegram: null,
      webpush: null,
    },
    withheld: null,
  } as never);
  wd.onState('connected');
  wd.onState('waiting');
  for (let i = 0; i < 120; i++) {
    now += 60_000;
    wd.tick();
    await wd.idle();
  }
  const during = arrived.map((a) => a.title);
  wd.onState('connected');
  await wd.idle();
  return { during, after: arrived.slice(during.length).map((a) => a.title) };
}

it('control: with the internet up, one alert arrives during the outage', async () => {
  expect(await outage(0)).toEqual({
    during: ['VibeMachine master unreachable'],
    after: ['VibeMachine master reachable again'],
  });
});

it('with the internet back after 5 minutes, one alert arrives during the outage', async () => {
  expect(await outage(5)).toEqual({
    during: ['VibeMachine master unreachable'],
    after: ['VibeMachine master reachable again'],
  });
});
