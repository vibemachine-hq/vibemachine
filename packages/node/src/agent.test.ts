import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeAgent, SESSION_PUBLIC_ENV, type WebSocketLike } from './agent.js';

/** A socket that never opens; the test drives its events. */
class FakeSocket implements WebSocketLike {
  readyState = 0;
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onclose: WebSocketLike['onclose'] = null;
  onerror: WebSocketLike['onerror'] = null;
  closed = 0;
  send(): void {}
  close(): void {
    this.closed++;
    this.readyState = 3;
  }
}

function agentWith(sockets: FakeSocket[], connectTimeoutMs = 10_000) {
  const states: string[] = [];
  const agent = new NodeAgent({
    master: 'http://127.0.0.1:3117',
    token: 'vbm_x',
    hello: () => ({}) as never,
    heartbeat: () => ({}) as never,
    connect: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    initialBackoffMs: 100,
    random: () => 0.5,
    connectTimeoutMs,
    onState: (s) => states.push(s),
  });
  return { agent, states };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('NodeAgent connect failures (task 30)', () => {
  it('an error before open (no close event, as in Node 22) schedules a reconnect', () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    const { agent, states } = agentWith(sockets);
    agent.start();
    sockets[0]!.onerror?.({});
    expect(agent.state).toBe('waiting');
    expect(sockets[0]!.closed).toBe(1);
    // A late close of the abandoned socket changes nothing.
    sockets[0]!.onclose?.({ code: 1006, reason: '' });
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
    sockets[1]!.onerror?.({});
    vi.advanceTimersByTime(199);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1); // backoff doubled
    expect(sockets).toHaveLength(3);
    expect(states).toEqual(['connecting', 'waiting', 'connecting', 'waiting', 'connecting']);
    agent.stop();
  });

  it('a handshake that never opens times out and retries', () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    const { agent } = agentWith(sockets, 1000);
    agent.start();
    vi.advanceTimersByTime(999);
    expect(agent.state).toBe('connecting');
    vi.advanceTimersByTime(1);
    expect(agent.state).toBe('waiting');
    expect(sockets[0]!.closed).toBe(1);
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
    agent.stop();
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(2);
    expect(agent.state).toBe('stopped');
  });

  it('an error after open waits for close', () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    const { agent } = agentWith(sockets);
    agent.start();
    sockets[0]!.readyState = 1;
    sockets[0]!.onopen?.({});
    sockets[0]!.onerror?.({});
    expect(agent.state).toBe('connecting');
    expect(sockets[0]!.closed).toBe(0);
    vi.advanceTimersByTime(20_000); // no connect timeout for an opened socket
    expect(sockets).toHaveLength(1);
    sockets[0]!.onclose?.({ code: 1006, reason: '' });
    expect(agent.state).toBe('waiting');
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
    agent.stop();
  });
});

describe('SESSION_PUBLIC_ENV (tasks 273, 314)', () => {
  it('keeps identities and git provider addresses readable, never credentials', () => {
    for (const k of ['VIBEM_RUN_ID', 'VIBEM_PROJECT', 'VIBEM_GIT_ORIGIN', 'VIBEM_GITEA_URL', 'GITEA_HOST']) {
      expect(SESSION_PUBLIC_ENV.has(k)).toBe(true);
    }
    for (const k of ['VIBEM_TOKEN', 'VIBEM_GIT_TOKEN', 'GITEA_ACCESS_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) {
      expect(SESSION_PUBLIC_ENV.has(k)).toBe(false);
    }
  });
});

describe('mount sources in the heartbeat (task VM-226)', () => {
  it('after mounts.watch every heartbeat reports each source present or missing with the reason', async () => {
    vi.useFakeTimers();
    const sent: { type: string; heartbeat?: { mount_sources?: unknown } }[] = [];
    const socket = new FakeSocket();
    socket.send = ((data: string) => void sent.push(JSON.parse(data))) as unknown as FakeSocket['send'];
    const agent = new NodeAgent({
      master: 'http://127.0.0.1:3117',
      token: 'vbm_x',
      hello: () => ({}) as never,
      heartbeat: () => ({ cpus: 4 }),
      mountCheck: (source) =>
        Promise.resolve(
          source === '/srv/datasets'
            ? null
            : source === '/srv/unknown'
              ? undefined
              : `source ${source} is missing on this node`,
        ),
      connect: () => socket,
    });
    agent.start();
    socket.readyState = 1;
    socket.onopen?.({});
    const deliver = (msg: object) => socket.onmessage?.({ data: JSON.stringify(msg) });
    deliver({
      type: 'welcome',
      node_id: '01JQ0000000000000000000001',
      name: 'pi',
      proto: 32,
      heartbeat_interval_ms: 1000,
      at: new Date().toISOString(),
    });
    await vi.advanceTimersByTimeAsync(0);
    const beats = () => sent.filter((m) => m.type === 'heartbeat');
    // Nothing watched yet: no mount_sources at all.
    expect(beats().at(-1)?.heartbeat).not.toHaveProperty('mount_sources');
    deliver({ type: 'mounts.watch', sources: ['/srv/datasets', '/mnt/usb', '/srv/unknown', '/srv/datasets'] });
    await vi.advanceTimersByTimeAsync(1000);
    expect(beats().at(-1)?.heartbeat?.mount_sources).toEqual([
      { source: '/srv/datasets', present: true, problem: null },
      { source: '/mnt/usb', present: false, problem: 'source /mnt/usb is missing on this node' },
    ]);
    // An empty list stops the reports.
    deliver({ type: 'mounts.watch', sources: [] });
    await vi.advanceTimersByTimeAsync(1000);
    expect(beats().at(-1)?.heartbeat).not.toHaveProperty('mount_sources');
    agent.stop();
  });
});

describe('heartbeats on an overloaded host (VM-1043)', () => {
  it('a stalled collection still sends a heartbeat with fresh load/RAM; only one collection runs at a time', async () => {
    vi.useFakeTimers();
    const sent: { type: string; heartbeat?: Record<string, unknown> }[] = [];
    const socket = new FakeSocket();
    socket.send = ((data: string) => void sent.push(JSON.parse(data))) as unknown as FakeSocket['send'];
    let calls = 0;
    let release: ((hb: never) => void) | undefined;
    let load = 1;
    const agent = new NodeAgent({
      master: 'http://127.0.0.1:3117',
      token: 'vbm_x',
      hello: () => ({}) as never,
      // The first collection answers; the second stalls (Docker and CLI probes on a host at load 98).
      heartbeat: () => {
        calls++;
        if (calls === 1) return { cpus: 8, load: [1, 1, 1], accounts: [{ id: 'a1' }] } as never;
        return new Promise<never>((resolve) => (release = resolve));
      },
      quickHeartbeat: () => ({ load: [load, load, load], ram: { total_mb: 14834, free_mb: 550 } }),
      heartbeatDeadlineMs: 2000,
      connect: () => socket,
    });
    agent.start();
    socket.readyState = 1;
    socket.onopen?.({});
    socket.onmessage?.({
      data: JSON.stringify({
        type: 'welcome',
        node_id: '01JQ0000000000000000000001',
        name: 'steamdeck',
        proto: 32,
        heartbeat_interval_ms: 10_000,
        at: new Date().toISOString(),
      }),
    });
    const beats = () => sent.filter((m) => m.type === 'heartbeat').map((m) => m.heartbeat!);
    await vi.advanceTimersByTimeAsync(0);
    expect(beats()).toHaveLength(1);
    expect(beats()[0]).not.toHaveProperty('slow_collect_s');
    load = 70;
    await vi.advanceTimersByTimeAsync(10_000);
    // Not yet: the collection has its deadline.
    expect(beats()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(beats()).toHaveLength(2);
    expect(beats()[1]).toMatchObject({
      cpus: 8,
      accounts: [{ id: 'a1' }],
      load: [70, 70, 70],
      ram: { total_mb: 14834, free_mb: 550 },
      slow_collect_s: 2,
    });
    // The next beats reuse the stalled collection (no pile-up) and go out at once with its age.
    load = 90;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(2);
    expect(beats()).toHaveLength(3);
    expect(beats()[2]).toMatchObject({ load: [90, 90, 90], slow_collect_s: 10 });
    // It finishes: the next beat collects again in full.
    release!({ cpus: 8, load: [5, 5, 5] } as never);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(3);
    agent.stop();
    vi.useRealTimers();
  });
});

describe('NodeAgent update offer (task VM-448)', () => {
  it('acts on the update offer of a protocol_mismatch error, read from the raw message, then stops on 4426', () => {
    const sockets: FakeSocket[] = [];
    const offers: unknown[] = [];
    const states: string[] = [];
    const agent = new NodeAgent({
      master: 'http://127.0.0.1:3117',
      token: 'vbm_x',
      hello: () => ({}) as never,
      heartbeat: () => ({}) as never,
      connect: () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
      },
      onState: (s) => states.push(s),
      onUpdateOffer: (o) => offers.push(o),
    });
    agent.start();
    const ws = sockets[0]!;
    ws.readyState = 1;
    ws.onopen?.({});
    const offer = {
      v: 2,
      image: 'reg.example/ns/vibemachine:0.5.0-amd64',
      registry: 'reg.example',
      username: 'u',
      password: 'p',
      future: true,
    };
    // A later master may add fields to the offer and to the error: the node still acts on what it knows.
    ws.onmessage?.({
      data: JSON.stringify({ type: 'error', code: 'protocol_mismatch', message: 'm', extra: 1, update: offer }),
    });
    ws.onmessage?.({ data: JSON.stringify({ type: 'error', code: 'other', message: 'm', update: offer }) });
    ws.onmessage?.({
      data: JSON.stringify({ type: 'error', code: 'protocol_mismatch', message: 'm', update: { v: 1 } }),
    });
    expect(offers).toEqual([offer]);
    ws.onclose?.({ code: 4426, reason: 'protocol mismatch' });
    expect(agent.state).toBe('incompatible');
    agent.stop();
  });
});

describe('transcript send window (task VM-592)', () => {
  it('a master that does not acknowledge gets at most the window; spool memory stays bounded; acks send the rest', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { TranscriptSpool } = await import('./spool.js');
    const { RUN_EVENT_WINDOW_BYTES } = await import('./agent.js');
    const dir = await mkdtemp(join(tmpdir(), 'vibem-window-'));
    try {
      const spool = new TranscriptSpool(dir, undefined, { memoryBytes: 2 * 1024 * 1024 });
      const sent: { type: string; run_id?: string; entries?: { seq: number }[] }[] = [];
      let bytes = 0;
      const socket = new FakeSocket();
      socket.send = ((data: string) => {
        bytes += data.length;
        sent.push(JSON.parse(data));
      }) as unknown as FakeSocket['send'];
      const agent = new NodeAgent({
        master: 'http://127.0.0.1:3117',
        token: 'vbm_x',
        hello: () => ({}) as never,
        heartbeat: () => ({}) as never,
        connect: () => socket,
        spool,
      });
      agent.start();
      socket.readyState = 1;
      socket.onopen?.({});
      const deliver = (msg: object) => socket.onmessage?.({ data: JSON.stringify(msg) });
      deliver({
        type: 'welcome',
        node_id: '01JQ0000000000000000000001',
        name: 'pi',
        proto: 40,
        heartbeat_interval_ms: 60_000,
        at: new Date().toISOString(),
      });
      const RUN = '01JQ0000000000000000000R01';
      // 20 MB of output (200 lines of 100 KB), never acknowledged.
      for (let i = 1; i <= 200; i++) await agent.runEvent(RUN, `{"n":${i},"out":"${'o'.repeat(100_000)}"}`, []);
      await new Promise((r) => setTimeout(r, 50));
      const events = () => sent.filter((m) => m.type === 'run.event');
      const seqs = () => events().flatMap((m) => m.entries!.map((e) => e.seq));
      expect(bytes).toBeLessThanOrEqual(RUN_EVENT_WINDOW_BYTES + 1024 * 1024);
      expect(seqs().at(-1)).toBeLessThan(60);
      expect(spool.memoryBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
      // Each ack sends the next part, in order, until everything went out.
      for (let i = 0; i < 100 && seqs().at(-1) !== 200; i++) {
        deliver({ type: 'run.ack', run_id: RUN, seq: seqs().at(-1) });
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(seqs()).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
      agent.stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('NodeAgent liveness (task VM-601)', () => {
  function connected(opts: { livenessTimeoutMs?: number } = {}) {
    const sockets: FakeSocket[] = [];
    const logs: string[] = [];
    const agent = new NodeAgent({
      master: 'http://127.0.0.1:3117',
      token: 'vbm_x',
      hello: () => ({}) as never,
      heartbeat: () => ({}) as never,
      connect: () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
      },
      initialBackoffMs: 100,
      random: () => 0.5,
      log: (m) => logs.push(m),
      ...opts,
    });
    agent.start();
    const open = (s: FakeSocket) => {
      s.readyState = 1;
      s.onopen?.({});
      s.onmessage?.({
        data: JSON.stringify({
          type: 'welcome',
          node_id: '01JQ0000000000000000000001',
          name: 'pi',
          proto: 37,
          heartbeat_interval_ms: 10_000,
          at: new Date().toISOString(),
        }),
      });
    };
    open(sockets[0]!);
    const deliver = (msg: object, s = sockets.at(-1)!) => s.onmessage?.({ data: JSON.stringify(msg) });
    const ack = () => deliver({ type: 'heartbeat.ack', at: new Date().toISOString() });
    return { agent, sockets, logs, open, deliver, ack };
  }

  it('a master that acknowledged heartbeats and then goes silent: the socket is dropped and the agent reconnects', async () => {
    vi.useFakeTimers();
    const { agent, sockets, logs, open, ack } = connected();
    ack();
    // Acks keep coming: nothing happens however long it runs.
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      ack();
    }
    expect(agent.state).toBe('connected');
    expect(sockets).toHaveLength(1);
    // Half-open: the socket stays OPEN, nothing arrives; 3 intervals (30 s) are allowed, the next check ends it.
    Object.assign(sockets[0]!, { bufferedAmount: 3 * 1024 * 1024 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(agent.state).toBe('connected');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(agent.state).toBe('waiting');
    expect(sockets[0]!.closed).toBe(1);
    expect(logs).toContain('master silent for 40 s (3072 KiB unsent): the connection is dead, reconnecting');
    // A late close of the dead socket changes nothing; the reconnect comes after the backoff.
    sockets[0]!.onclose?.({ code: 1006, reason: '' });
    await vi.advanceTimersByTimeAsync(100);
    expect(sockets).toHaveLength(2);
    open(sockets[1]!);
    expect(agent.state).toBe('connected');
    agent.stop();
  });

  it('any message from the master counts as alive; without heartbeat.ack (an older master) there is no timeout', async () => {
    vi.useFakeTimers();
    const live = connected({ livenessTimeoutMs: 15_000 });
    live.ack();
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      live.deliver({ type: 'mounts.watch', sources: [] });
    }
    expect(live.agent.state).toBe('connected');
    live.agent.stop();

    const old = connected();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(old.agent.state).toBe('connected');
    expect(old.sockets).toHaveLength(1);
    old.agent.stop();
  });
});

describe('a master that drops the channel right after the welcome (VM-630)', () => {
  const welcome = (s: FakeSocket) =>
    s.onmessage?.({
      data: JSON.stringify({
        type: 'welcome',
        node_id: '01JQ0000000000000000000001',
        name: 'deck',
        proto: 32,
        heartbeat_interval_ms: 0,
        at: new Date().toISOString(),
      }),
    });

  function flappy(sent: { type: string; active_runs?: string[] }[], logs: string[]) {
    const sockets: FakeSocket[] = [];
    const agent = new NodeAgent({
      master: 'http://127.0.0.1:3117',
      token: 'vbm_x',
      hello: () => ({ active_runs: ['01JQ00000000000000000000A1'] }) as never,
      heartbeat: () => ({}) as never,
      connect: () => {
        const s = new FakeSocket();
        s.send = ((data: string) => void sent.push(JSON.parse(data))) as unknown as FakeSocket['send'];
        sockets.push(s);
        return s;
      },
      initialBackoffMs: 100,
      maxBackoffMs: 1600,
      random: () => 0.5,
      log: (m) => logs.push(m),
      now: () => Date.now(),
    });
    const open = (i: number) => {
      sockets[i]!.readyState = 1;
      sockets[i]!.onopen?.({});
      welcome(sockets[i]!);
    };
    return { agent, sockets, open };
  }

  it('keeps backing off while connections die before they are stable; a stable one resets it', () => {
    vi.useFakeTimers();
    const sent: { type: string }[] = [];
    const logs: string[] = [];
    const { agent, sockets, open } = flappy(sent, logs);
    agent.start();
    const delays: number[] = [];
    for (let i = 0; i < 5; i++) {
      open(i);
      vi.advanceTimersByTime(100); // the master closes ~0.1 s after the replay
      sockets[i]!.onclose?.({ code: 4400, reason: 'internal error' });
      let waited = 0;
      while (sockets.length === i + 1) {
        vi.advanceTimersByTime(50);
        waited += 50;
      }
      delays.push(waited);
    }
    expect(delays).toEqual([100, 200, 400, 800, 1600]);
    expect(logs.filter((l) => l.includes('times in a row right after connecting'))).toHaveLength(1);
    // A connection that stays up past the stable time resets the backoff.
    open(5);
    vi.advanceTimersByTime(30_000);
    sockets[5]!.onclose?.({ code: 1006, reason: '' });
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(7);
    agent.stop();
  });

  it('a run whose exit is still queued counts as active in the next hello', () => {
    vi.useFakeTimers();
    const sent: { type: string; active_runs?: string[] }[] = [];
    const { agent, sockets, open } = flappy(sent, []);
    agent.start();
    open(0);
    sockets[0]!.onclose?.({ code: 4400, reason: 'internal error' });
    // The run finishes while the channel is down: its exit waits for the next welcome.
    agent.reportRun({
      type: 'run.exit',
      run_id: '01JQ00000000000000000000B2',
      at: new Date().toISOString(),
      outcome: 'success',
    } as never);
    vi.advanceTimersByTime(100);
    sockets[1]!.readyState = 1;
    sockets[1]!.onopen?.({});
    const hellos = sent.filter((m) => m.type === 'hello');
    expect(hellos.at(-1)!.active_runs).toEqual(['01JQ00000000000000000000A1', '01JQ00000000000000000000B2']);
    welcome(sockets[1]!);
    expect(sent.at(-1)).toMatchObject({ type: 'run.exit', run_id: '01JQ00000000000000000000B2' });
    agent.stop();
  });

  it('answers a stop sent after the welcome only after the queued exits (VM-2288: the master relies on it)', async () => {
    vi.useFakeTimers();
    const sent: { type: string; request_id?: string }[] = [];
    const { agent, sockets } = flappy(sent, []);
    const run_id = '01JQ00000000000000000000B2';
    agent.reportRun({ type: 'run.exit', run_id, at: new Date().toISOString(), outcome: 'success' } as never);
    agent.start();
    const socket = sockets[0]!;
    socket.readyState = 1;
    socket.onopen?.({});
    const stop = (request_id: string) =>
      socket.onmessage?.({
        data: JSON.stringify({ type: 'run.stop', request_id, run_id, reason: 'stopped by owner' }),
      });
    stop('at-hello');
    await vi.advanceTimersByTimeAsync(0);
    welcome(socket);
    stop('later');
    await vi.advanceTimersByTimeAsync(0);
    const order = sent.flatMap((m) =>
      m.type === 'command.result' ? [m.request_id] : m.type === 'run.exit' ? ['exit'] : [],
    );
    expect(order).toEqual(['at-hello', 'exit', 'later']);
    agent.stop();
  });
});
