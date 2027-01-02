import { createECDH, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NodeWatchdogConfigMessage } from '@vibem/shared';
import { generateVapidKeys, type PushTransport } from '@vibem/shared/webpush';
import { afterEach, describe, expect, it } from 'vitest';
import { listenOnTestPort } from '../../master/test/ports.js';
import { fetchHttp, MasterWatchdog, type WatchdogHttp } from './watchdog.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const T0 = Date.parse('2026-11-30T10:00:00.000Z');

function config(over: Partial<NodeWatchdogConfigMessage> = {}): NodeWatchdogConfigMessage {
  return {
    type: 'watchdog.config',
    enabled: true,
    after_s: 180,
    ui_url: 'http://10.0.1.5:3100',
    channels: {
      ntfy: { server: 'https://ntfy.example.com/', topic: 'vibem', token: 'tk_ntfy' },
      telegram: { token: '123:abc', chat_id: '42' },
      webpush: null,
    },
    withheld: null,
    ...over,
  };
}

async function setup(
  opts: { http?: WatchdogHttp; pushTransport?: PushTransport; refused?: () => Promise<boolean> } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'vibem-watchdog-'));
  dirs.push(dir);
  let now = T0;
  const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const http: WatchdogHttp =
    opts.http ??
    (async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> });
      return { status: 200, body: '' };
    });
  const logs: string[] = [];
  const make = () =>
    new MasterWatchdog({
      dir: join(dir, 'watchdog'),
      master: 'http://10.0.1.2:3100',
      nodeName: () => 'pi-1',
      http,
      ...(opts.pushTransport ? { pushTransport: opts.pushTransport } : {}),
      ...(opts.refused ? { refused: opts.refused } : {}),
      now: () => now,
      log: (m) => logs.push(m),
    });
  const wd = make();
  await wd.load();
  return {
    dir: join(dir, 'watchdog'),
    wd,
    make,
    calls,
    logs,
    advance: (ms: number) => (now += ms),
  };
}

describe('master-down watchdog (task VM-144)', () => {
  it('alerts once after the channel stayed down for after_s, then reports the outage when the master is back', async () => {
    const t = await setup();
    await t.wd.configure(config());
    t.wd.onState('connected');
    t.wd.onState('waiting');
    t.wd.noteReason('disconnected (1006 connect failed)');
    t.advance(179_000);
    t.wd.tick();
    await t.wd.idle();
    expect(t.calls).toHaveLength(0);

    t.advance(1000);
    t.wd.tick();
    t.wd.onState('connecting'); // reconnect attempts do not restart the outage
    t.wd.tick();
    await t.wd.idle();
    expect(t.calls.map((c) => c.url).sort()).toEqual([
      'https://api.telegram.org/bot123:abc/sendMessage',
      'https://ntfy.example.com',
    ]);
    const ntfy = t.calls.find((c) => c.url.includes('ntfy'))!;
    expect(ntfy.headers.authorization).toBe('Bearer tk_ntfy');
    expect(ntfy.body).toMatchObject({
      topic: 'vibem',
      title: 'VibeMachine master unreachable',
      priority: 5,
      click: 'http://10.0.1.5:3100',
    });
    expect(String(ntfy.body.message)).toContain('Node pi-1 cannot reach the master (http://10.0.1.2:3100)');
    expect(String(ntfy.body.message)).toContain('disconnected (1006 connect failed)');
    const tg = t.calls.find((c) => c.url.includes('telegram'))!;
    expect(tg.body).toMatchObject({ chat_id: '42' });
    expect(String(tg.body.text)).toMatch(/^VibeMachine master unreachable\n\n/);
    // Still the same outage: no second alert.
    t.advance(600_000);
    t.wd.tick();
    await t.wd.idle();
    expect(t.calls).toHaveLength(2);
    expect(await t.wd.pending()).toEqual([]); // not over yet

    // Local fallback is always written; the queue is on disk, private.
    expect(await readFile(join(t.dir, 'alerts.log'), 'utf8')).toContain('VibeMachine master unreachable');
    expect((await stat(t.dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(t.dir, 'queue.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(t.dir, 'config.json'))).mode & 0o777).toBe(0o600);

    t.wd.onState('connected');
    const events = await t.wd.pending();
    expect(events).toEqual([
      expect.objectContaining({
        kind: 'master_unreachable',
        started_at: new Date(T0).toISOString(),
        detected_at: new Date(T0 + 180_000).toISOString(),
        ended_at: new Date(T0 + 780_000).toISOString(),
        reason: 'disconnected (1006 connect failed)',
        pushed: ['ntfy', 'telegram'],
        errors: [],
      }),
    ]);
    // "Reachable again" goes out on the same channels.
    expect(t.calls.slice(2).map((c) => c.body.title ?? String(c.body.text).split('\n')[0])).toEqual([
      'VibeMachine master reachable again',
      'VibeMachine master reachable again',
    ]);
    await t.wd.ack([events[0]!.id]);
    expect(await t.wd.pending()).toEqual([]);
    expect(JSON.parse(await readFile(join(t.dir, 'queue.json'), 'utf8'))).toEqual([]);
  });

  it('a short drop is no outage; stopping or a protocol refusal ends the count', async () => {
    const t = await setup();
    await t.wd.configure(config({ after_s: 60 }));
    t.wd.onState('waiting');
    t.advance(59_000);
    t.wd.onState('connected');
    t.advance(10_000);
    t.wd.tick();
    t.wd.onState('waiting');
    t.advance(30_000);
    t.wd.onState('incompatible');
    t.advance(60_000);
    t.wd.tick();
    t.wd.onState('stopped');
    t.wd.tick();
    await t.wd.idle();
    expect(t.calls).toHaveLength(0);
    expect(await t.wd.pending()).toEqual([]);
  });

  it('a master that refuses the token is not down: asked once, no alert, settings deleted; let in again it alerts (VM-2457)', async () => {
    let refuses = true;
    let asked = 0;
    const t = await setup({ refused: () => (asked++, Promise.resolve(refuses)) });
    await t.wd.configure(config());
    t.wd.onState('waiting');
    t.advance(180_000);
    for (let i = 0; i < 3; i++) {
      t.wd.tick();
      await t.wd.idle();
    }
    expect(asked).toBe(1);
    expect(t.calls).toEqual([]);
    expect(t.logs.join()).toContain("refuses this node's token");
    await expect(stat(join(t.dir, 'config.json'))).rejects.toThrow('ENOENT');

    // Joined again: the master sends the settings, and a real outage alerts.
    refuses = false;
    t.wd.onState('connected');
    expect(await t.wd.pending()).toEqual([]);
    await t.wd.configure(config());
    t.wd.onState('waiting');
    t.advance(180_000);
    t.wd.tick();
    await t.wd.idle();
    expect(asked).toBe(2);
    expect(t.calls).toHaveLength(2);
  });

  it('a channel that comes back while the master is asked is no outage', async () => {
    let answer!: (refused: boolean) => void;
    const t = await setup({ refused: () => new Promise((resolve) => (answer = resolve)) });
    await t.wd.configure(config());
    t.wd.onState('waiting');
    t.advance(180_000);
    t.wd.tick();
    await Promise.resolve();
    t.wd.onState('connected');
    answer(false);
    await t.wd.idle();
    expect(t.calls).toEqual([]);
    expect(await t.wd.pending()).toEqual([]);
  });

  it('without settings from the master (never connected) it alerts after 3 min in the local log only', async () => {
    const t = await setup();
    t.wd.onState('connecting'); // node start, master down
    t.advance(180_000);
    t.wd.tick();
    await t.wd.idle();
    expect(t.calls).toHaveLength(0);
    expect(await readFile(join(t.dir, 'alerts.log'), 'utf8')).toContain('cannot reach the master');
    expect(t.logs.some((l) => l.includes('sent: local log only'))).toBe(true);
    t.wd.onState('connected');
    expect((await t.wd.pending())[0]).toMatchObject({ pushed: ['local'], reason: 'no connection yet' });
  });

  it('pushes to the ntfy / Telegram targets by name when the master hands them (VM-1354)', async () => {
    const t = await setup();
    await t.wd.configure(
      config({
        integrations: [
          {
            name: 'ntfy-phone',
            provider: 'ntfy',
            server: 'https://phone.example.com/',
            topic: 'alerts',
            authorization: 'Basic dTpw',
          },
          { name: 'tg-ops', provider: 'telegram', token: '9:zz', chat_id: '-100' },
        ],
      }),
    );
    t.wd.onState('waiting');
    t.advance(180_000);
    t.wd.tick();
    await t.wd.idle();
    // Exactly the named targets: the per-channel slots (kept for older nodes) are not used as well.
    expect(t.calls.map((c) => c.url).sort()).toEqual([
      'https://api.telegram.org/bot9:zz/sendMessage',
      'https://phone.example.com',
    ]);
    const phone = t.calls.find((c) => c.url.includes('phone'))!;
    expect(phone.headers.authorization).toBe('Basic dTpw');
    expect(phone.body).toMatchObject({ topic: 'alerts', title: 'VibeMachine master unreachable' });
    expect(t.calls.find((c) => c.url.includes('telegram'))!.body).toMatchObject({ chat_id: '-100' });
    t.wd.onState('connected');
    const [event] = await t.wd.pending();
    expect(event!.pushed.sort()).toEqual(['ntfy-phone', 'tg-ops']);
  });

  it('reports long names and many channels so that a master before VM-2956 takes them too', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `${i}-`.padEnd(64, 'x'));
    const target = { provider: 'ntfy' as const, server: 'https://n.example.com', topic: 'a', authorization: null };
    const t = await setup();
    await t.wd.configure(config({ integrations: names.map((name) => ({ ...target, name })) }));
    t.wd.onState('waiting');
    t.advance(180_000);
    t.wd.tick();
    await t.wd.idle();
    t.wd.onState('connected');
    const [event] = await t.wd.pending();
    // The limits of that master's schema.
    expect(event!.pushed).toHaveLength(10);
    expect(Math.max(...event!.pushed.map((n) => n.length))).toBe(20);
    expect([...event!.channels!].sort()).toEqual([...names].sort());
  });

  /** Down for `minutes`, one check a minute; the HTTP answer of each channel comes from `answer(minute, channel)`. */
  async function outage(
    minutes: number,
    answer: (minute: number, channel: 'ntfy' | 'telegram') => number | Error,
    refused?: (minute: number) => boolean,
  ) {
    let minute = 0;
    const tries = { ntfy: [] as number[], telegram: [] as number[] };
    const titles: string[] = [];
    const t = await setup({
      http: async (url, init) => {
        const channel = url.includes('telegram') ? 'telegram' : 'ntfy';
        tries[channel].push(minute);
        const status = answer(minute, channel);
        if (status instanceof Error) throw status;
        if (channel === 'ntfy' && status === 200) titles.push((JSON.parse(init.body) as { title: string }).title);
        return { status, body: '' };
      },
      ...(refused ? { refused: () => Promise.resolve(refused(minute)) } : {}),
    });
    await t.wd.configure(config());
    t.wd.onState('connected');
    t.wd.onState('waiting');
    while (minute < minutes) {
      minute++;
      t.advance(60_000);
      t.wd.tick();
      await t.wd.idle();
    }
    return { ...t, tries, titles };
  }

  it('a push that fails is tried again until it arrives once (VM-2472)', async () => {
    const t = await outage(120, (minute) => (minute < 5 ? new Error('getaddrinfo EAI_AGAIN ntfy.example.com') : 200));
    expect(t.titles).toEqual(['VibeMachine master unreachable']);
    expect(t.tries).toEqual({ ntfy: [3, 4, 9], telegram: [3, 4, 9] });
    expect((await readFile(join(t.dir, 'alerts.log'), 'utf8')).trim().split('\n')).toHaveLength(1);
    t.wd.onState('connected');
    expect((await t.wd.pending())[0]).toMatchObject({ pushed: ['ntfy', 'telegram'], errors: [] });
    expect(t.titles).toEqual(['VibeMachine master unreachable', 'VibeMachine master reachable again']);
  });

  it('only the channel without the alert is tried again, hourly in the end, and not after the outage (VM-2472)', async () => {
    const t = await outage(150, (_minute, channel) => (channel === 'ntfy' ? 200 : 503));
    expect(t.tries).toEqual({ ntfy: [3], telegram: [3, 4, 9, 24, 84, 144] });
    t.wd.onState('connected');
    expect((await t.wd.pending())[0]).toMatchObject({
      pushed: ['ntfy'],
      errors: ['telegram: Telegram answered 503'],
    });
    t.advance(3 * 3_600_000);
    t.wd.tick();
    await t.wd.idle();
    expect(t.tries.telegram).toHaveLength(7); // the seventh is "reachable again"
  });

  it('a node removed before the next try sends no late alert (VM-2472)', async () => {
    const t = await outage(
      120,
      (minute) => (minute < 4 ? 503 : 200),
      (minute) => minute >= 4,
    );
    expect(t.tries).toEqual({ ntfy: [3], telegram: [3] });
    expect(t.titles).toEqual([]);
  });

  it('records failing channels and is off when disabled', async () => {
    const t = await setup({
      http: async (url) =>
        url.includes('ntfy') ? { status: 403, body: 'forbidden' } : Promise.reject(new Error('ECONNREFUSED')),
    });
    await t.wd.configure(config({ enabled: false }));
    t.wd.onState('waiting');
    t.advance(3_600_000);
    t.wd.tick();
    await t.wd.idle();
    expect(await readFile(join(t.dir, 'alerts.log'), 'utf8').catch(() => '')).toBe('');

    await t.wd.configure(config());
    t.wd.tick();
    t.wd.onState('connected');
    const [e] = await t.wd.pending();
    expect(e!.pushed).toEqual(['local']);
    expect(e!.errors).toEqual(['ntfy: ntfy answered 403 forbidden', 'telegram: ECONNREFUSED']);
  });

  it('keeps settings and queue across node restarts (an outage cut by the restart counts as reported)', async () => {
    const t = await setup();
    await t.wd.configure(config({ withheld: null, after_s: 30 }));
    t.wd.onState('waiting');
    t.advance(30_000);
    t.wd.tick();
    await t.wd.idle();
    // The node restarts during the outage.
    const again = t.make();
    await again.load();
    const [e] = await again.pending();
    expect(e).toMatchObject({ ended_at: new Date(T0 + 30_000).toISOString(), pushed: ['ntfy', 'telegram'] });
    // Its settings came back from disk: a new outage alerts after 30 s with the same channels.
    again.onState('connecting');
    t.advance(30_000);
    again.tick();
    await again.idle();
    expect(t.calls).toHaveLength(4);
  });

  it('sends web push to the owner devices with the VAPID keys it was given', async () => {
    const posts: { url: string; headers: Record<string, string> }[] = [];
    const transport: PushTransport = {
      post: async (url, headers) => {
        posts.push({ url, headers });
        return { status: 201 };
      },
    };
    const t = await setup({ pushTransport: transport });
    const device = createECDH('prime256v1');
    device.generateKeys();
    await t.wd.configure(
      config({
        channels: {
          ntfy: null,
          telegram: null,
          webpush: {
            vapid: generateVapidKeys(),
            subject: 'mailto:owner@vibemachine.invalid',
            subscriptions: [
              {
                endpoint: 'https://push.example.com/sub/1',
                p256dh: device.getPublicKey().toString('base64url'),
                auth: randomBytes(16).toString('base64url'),
              },
            ],
          },
        },
      }),
    );
    t.wd.onState('waiting');
    t.advance(180_000);
    t.wd.tick();
    await t.wd.idle();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toBe('https://push.example.com/sub/1');
    expect(posts[0]!.headers.urgency).toBe('high');
    expect(posts[0]!.headers.authorization).toMatch(/^vapid t=/);
    t.wd.onState('connected');
    expect((await t.wd.pending())[0]!.pushed).toEqual(['webpush']);
  });
});

it('a redirect is a failed send: it is not followed as a GET without the message (VM-2399)', async () => {
  const seen: string[] = [];
  let server!: Server;
  const port = await listenOnTestPort((p) => {
    server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.setHeader('connection', 'close');
      res.writeHead(req.url === '/' ? 301 : 200, { location: '/web' }).end();
    });
    return new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(p, '127.0.0.1', resolve);
    });
  });
  try {
    expect(await fetchHttp(`http://127.0.0.1:${port}`, { headers: {}, body: '{}' })).toMatchObject({ status: 301 });
    expect(seen).toEqual(['POST /']);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
