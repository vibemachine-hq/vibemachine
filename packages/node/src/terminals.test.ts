// Terminal manager (task 480) against a fake Docker engine: the exec socket is one end of a duplex pair.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import { VIBEM_LABELS } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { DockerApiError } from './docker/engine.js';
import { closeTerminals, TerminalManager, type TerminalSpec } from './terminals.js';
import { TunnelHandler } from './tunnel.js';

const RUN = '01HZZZZZZZZZZZZZZZZZZZZZZZ';
const PROJECT = '01HYYYYYYYYYYYYYYYYYYYYYYY';
const TERM = '01HXXXXXXXXXXXXXXXXXXXXXXX';

/** The shell's side of an exec: `typed` collects input, `print` writes output, `exit` ends it. */
function fakeExec() {
  const toShell = new PassThrough();
  const fromShell = new PassThrough();
  const socket = Duplex.from({ readable: fromShell, writable: toShell } as unknown as Duplex);
  const typed: string[] = [];
  toShell.on('data', (c: Buffer) => typed.push(c.toString()));
  return { socket, typed, print: (s: string) => fromShell.write(s), exit: () => fromShell.end() };
}

function fakeEngine(containers: Record<string, { labels: Record<string, string>; running?: boolean }>) {
  const execs: ReturnType<typeof fakeExec>[] = [];
  const calls: { op: string; args: unknown[] }[] = [];
  const engine = {
    json: async (_m: string, path: string) => {
      const name = decodeURIComponent(/\/containers\/([^/]+)\/json/.exec(path)![1]!);
      const c = containers[name];
      if (!c) throw new DockerApiError(404, 'no such container');
      return {
        Id: `id-${name}`,
        Name: `/${name}`,
        State: { Running: c.running ?? true },
        Config: { Labels: c.labels },
      };
    },
    execTty: async (id: string, cmd: readonly string[], opts: object) => {
      calls.push({ op: 'execTty', args: [id, cmd, opts] });
      const e = fakeExec();
      execs.push(e);
      return { execId: `exec-${execs.length}`, socket: e.socket };
    },
    resizeExec: async (...args: unknown[]) => void calls.push({ op: 'resize', args }),
    exec: async (...args: unknown[]) => {
      calls.push({ op: 'exec', args });
      return '';
    },
  };
  return { engine: engine as never, execs, calls };
}

const spec = (over: Partial<TerminalSpec> = {}): TerminalSpec => ({
  id: TERM,
  kind: 'run',
  run_id: RUN,
  container: null,
  user: null,
  cols: 80,
  rows: 24,
  idle_minutes: 60,
  ...over,
});

const managed = {
  [VIBEM_LABELS.managed]: 'true',
  [VIBEM_LABELS.kind]: 'run',
  [VIBEM_LABELS.run]: RUN.toLowerCase(),
  [VIBEM_LABELS.project]: PROJECT,
};
const tick = () => new Promise((r) => setImmediate(r));

describe('TerminalManager (task 480)', () => {
  it("opens a TTY shell in the run's container; clients get scrollback then live output; input and resize go through", async () => {
    const { engine, execs, calls } = fakeEngine({ [`vibem-run-${RUN.toLowerCase()}`]: { labels: managed } });
    const tm = new TerminalManager({ engine, reapEveryMs: 0 });
    const t = await tm.open(spec());
    expect(t).toMatchObject({
      id: TERM,
      kind: 'run',
      run_id: RUN,
      project_id: PROJECT,
      container: `vibem-run-${RUN.toLowerCase()}`,
      clients: 0,
    });
    const [, cmd, opts] = calls[0]!.args as [string, string[], { env: string[]; cols: number; rows: number }];
    expect(cmd.join(' ')).toContain('exec $e bash -i');
    expect(opts).toMatchObject({ cols: 80, rows: 24 });
    expect(opts.env).toContain('TERM=xterm-256color');
    // Re-opening the same id returns the running terminal.
    expect((await tm.open(spec())).started_at).toBe(t.started_at);

    execs[0]!.print('$ ');
    await tick();
    const got: string[] = [];
    let ended = 0;
    const a = tm.attach(TERM, { data: (c) => got.push(c.toString()), end: () => ended++ });
    expect(got).toEqual(['$ ']);
    expect(tm.list()[0]!.clients).toBe(1);
    a.input(Buffer.from('ls\r'));
    await tick();
    expect(execs[0]!.typed).toEqual(['ls\r']);
    execs[0]!.print('file.txt\r\n$ ');
    await tick();
    expect(got.join('')).toBe('$ file.txt\r\n$ ');
    a.resize(120, 40);
    expect(calls.find((c) => c.op === 'resize')!.args).toEqual(['exec-1', 120, 40]);
    expect(tm.list()[0]).toMatchObject({ cols: 120, rows: 40 });

    // Detach (page reload) and re-attach: the screen comes back from the scrollback.
    a.detach();
    a.input(Buffer.from('ignored'));
    const again: string[] = [];
    tm.attach(TERM, { data: (c) => again.push(c.toString()), end: () => ended++ });
    expect(again.join('')).toBe('$ file.txt\r\n$ ');
    // The shell exits: clients are told, the terminal is gone.
    execs[0]!.exit();
    await tick();
    expect(ended).toBe(1);
    expect(tm.list()).toEqual([]);
    expect(() => tm.attach(TERM, { data: () => undefined, end: () => undefined })).toThrow(/not found/);
  });

  it('refuses missing, stopped and unmanaged containers; container terminals report the run they belong to', async () => {
    const { engine } = fakeEngine({
      stopped: { labels: managed, running: false },
      foreign: { labels: {} },
      runbox: { labels: managed },
    });
    const tm = new TerminalManager({ engine, reapEveryMs: 0 });
    await expect(tm.open(spec())).rejects.toMatchObject({ code: 'not_found' });
    await expect(tm.open(spec({ kind: 'container', run_id: null, container: 'stopped' }))).rejects.toMatchObject({
      code: 'conflict',
    });
    await expect(tm.open(spec({ kind: 'container', run_id: null, container: 'foreign' }))).rejects.toMatchObject({
      code: 'forbidden',
    });
    // The master may allow unmanaged containers (containers.allow_unmanaged).
    const foreign = await tm.open(
      spec({
        id: '01HWWWWWWWWWWWWWWWWWWWWWWW',
        kind: 'container',
        run_id: null,
        container: 'foreign',
        allow_unmanaged: true,
      }),
    );
    expect(foreign).toMatchObject({ run_id: null, project_id: null, container: 'foreign' });
    const box = await tm.open(spec({ kind: 'container', run_id: null, container: 'runbox', user: 'agent' }));
    expect(box).toMatchObject({ kind: 'container', run_id: RUN, project_id: PROJECT });
  });

  it('keeps only the last scrollback bytes; pauses the shell while a client is behind; close hangs up', async () => {
    const { engine, execs, calls } = fakeEngine({ box: { labels: managed } });
    const tm = new TerminalManager({ engine, reapEveryMs: 0, scrollbackBytes: 10, window: 8 });
    await tm.open(spec({ kind: 'container', run_id: null, container: 'box', user: 'agent' }));
    execs[0]!.print('0123456789');
    await tick();
    execs[0]!.print('abcdef');
    await tick();
    const got: Buffer[] = [];
    const a = tm.attach(TERM, { data: (c) => got.push(c), end: () => undefined });
    expect(Buffer.concat(got).toString()).toBe('6789abcdef');
    // 10 bytes unacknowledged ≥ window 8: the exec stream is paused until the client acknowledges.
    expect(execs[0]!.socket.isPaused()).toBe(true);
    a.ack(10);
    expect(execs[0]!.socket.isPaused()).toBe(false);
    expect(await tm.close(TERM)).toEqual({ closed: true });
    const hup = calls.find((c) => c.op === 'exec')!.args as [string, string[], { user?: string }];
    expect(hup[0]).toBe('id-box');
    expect(hup[1].join(' ')).toContain('kill -HUP');
    expect(hup[2]).toEqual({ user: 'agent' });
    expect(tm.list()).toEqual([]);
    expect(await tm.close(TERM)).toEqual({ closed: false });
  });

  it('a close or a shell exit logs nothing; a broken connection is logged (VM-2257)', async () => {
    const { engine, execs } = fakeEngine({ [`vibem-run-${RUN.toLowerCase()}`]: { labels: managed } });
    const logs: string[] = [];
    const tm = new TerminalManager({ engine, reapEveryMs: 0, log: (m) => logs.push(m) });
    const errors: string[] = [];
    const open = async () => {
      await tm.open(spec());
      const { socket } = execs.at(-1)!;
      socket.on('error', (err: Error) => errors.push(err.name));
      return { socket, closed: new Promise<void>((r) => socket.once('close', () => r())) };
    };

    const byUser = await open();
    await tm.close(TERM);
    await byUser.closed;
    // The socket does report its own teardown as an error; it must not reach the log.
    expect(errors).toContain('AbortError');

    const byShell = await open();
    execs.at(-1)!.exit();
    await byShell.closed;
    expect(logs).toEqual([]);

    const broken = await open();
    broken.socket.destroy(new Error('read ECONNRESET'));
    await broken.closed;
    expect(logs).toEqual([`terminal ${TERM}: read ECONNRESET`]);
    expect(tm.list()).toEqual([]);
  });

  it('reaps terminals nobody attached to for their idle minutes', async () => {
    let now = Date.parse('2026-11-28T10:00:00Z');
    const { engine } = fakeEngine({ box: { labels: managed } });
    const tm = new TerminalManager({ engine, reapEveryMs: 0, now: () => now });
    await tm.open(spec({ kind: 'container', run_id: null, container: 'box', idle_minutes: 5 }));
    const a = tm.attach(TERM, { data: () => undefined, end: () => undefined });
    now += 10 * 60_000;
    expect(await tm.reap()).toEqual([]); // attached: never idle
    a.detach();
    now += 4 * 60_000;
    expect(await tm.reap()).toEqual([]);
    now += 60_000;
    expect(await tm.reap()).toEqual([TERM]);
    expect(tm.list()).toEqual([]);
  });

  it('terminal.attach over the tunnel: response, scrollback and output as binary data, input/resize back, detach on end', async () => {
    const { engine, execs, calls } = fakeEngine({ box: { labels: managed } });
    const tm = new TerminalManager({ engine, reapEveryMs: 0 });
    await tm.open(spec({ kind: 'container', run_id: null, container: 'box' }));
    execs[0]!.print('hello ');
    await tick();
    const sent: { type: string; [k: string]: unknown }[] = [];
    const tunnel = new TunnelHandler({
      resolve: () => Promise.reject(new Error('none')),
      send: (m) => sent.push(m as never),
      terminal: (id, sink) => tm.attach(id, sink),
    });
    tunnel.handle({ type: 'terminal.attach', stream_id: 's1', id: TERM });
    expect(sent.map((m) => m.type)).toEqual(['tunnel.response', 'tunnel.data']);
    expect(sent[1]).toMatchObject({ binary: true, data: Buffer.from('hello ').toString('base64') });
    tunnel.handle({ type: 'tunnel.data', stream_id: 's1', data: Buffer.from('id\r').toString('base64'), binary: true });
    const ctl = Buffer.from(JSON.stringify({ cols: 100, rows: 30 })).toString('base64');
    tunnel.handle({ type: 'tunnel.data', stream_id: 's1', data: ctl, binary: false });
    // Out-of-range sizes are ignored.
    const bad = Buffer.from(JSON.stringify({ cols: 100000, rows: 30 })).toString('base64');
    tunnel.handle({ type: 'tunnel.data', stream_id: 's1', data: bad, binary: false });
    await tick();
    expect(execs[0]!.typed).toEqual(['id\r']);
    expect(calls.filter((c) => c.op === 'resize').map((c) => c.args)).toEqual([['exec-1', 100, 30]]);
    expect(tm.list()[0]!.clients).toBe(1);
    // The master detaches (browser tab closed): the terminal lives on.
    tunnel.handle({ type: 'tunnel.end', stream_id: 's1' });
    expect(tm.list()[0]!.clients).toBe(0);
    // A second attach, then the shell exits: the stream ends.
    tunnel.handle({ type: 'terminal.attach', stream_id: 's2', id: TERM });
    execs[0]!.exit();
    await tick();
    expect(sent.at(-1)).toEqual({ type: 'tunnel.end', stream_id: 's2' });
    expect(tunnel.size).toBe(0);
    // Unknown terminal: an error, no response head.
    tunnel.handle({ type: 'terminal.attach', stream_id: 's3', id: TERM });
    expect(sent.at(-1)).toMatchObject({ type: 'tunnel.error', stream_id: 's3', code: 'not_found' });
    // A node without terminals refuses the stream.
    const plain = new TunnelHandler({
      resolve: () => Promise.reject(new Error('none')),
      send: (m) => sent.push(m as never),
    });
    plain.handle({ type: 'terminal.attach', stream_id: 's4', id: TERM });
    expect(sent.at(-1)).toMatchObject({ type: 'tunnel.error', stream_id: 's4', code: 'unsupported' });
  });
});

describe('workspace terminals (task 481)', () => {
  const ws = {
    project_id: PROJECT,
    project_slug: 'shop',
    branch: `vibem/term-${TERM.toLowerCase()}`,
    repos: [],
    memory_mb: 512,
  };
  const wsLabels = {
    [VIBEM_LABELS.managed]: 'true',
    [VIBEM_LABELS.kind]: 'terminal',
    [VIBEM_LABELS.run]: TERM.toLowerCase(),
    [VIBEM_LABELS.project]: PROJECT,
  };

  function shells(over: { fail?: boolean } = {}) {
    const started: unknown[] = [];
    let closes = 0;
    return {
      started,
      get closes() {
        return closes;
      },
      start: async (spec: unknown) => {
        started.push(spec);
        if (over.fail) throw new Error('clone failed');
        // Like RunExecutor.workspaceShell: `close` does its work once and returns the same result after.
        let done: Promise<{ pushed: { repo: string; branch: string; commits: number }[]; errors: string[] }> | null =
          null;
        return {
          container: 'cid-term',
          user: '1000:1000',
          dir: '/w',
          env: { API_KEY: 'project-secret' },
          close: () =>
            (done ??= (async () => {
              closes++;
              return { pushed: [{ repo: 'workspace', branch: ws.branch, commits: 2 }], errors: [] };
            })()),
        };
      },
    };
  }

  it('prepares the checkout + container, runs the shell as the session user, pushes on close', async () => {
    const { engine, calls } = fakeEngine({ 'cid-term': { labels: wsLabels } });
    const sh = shells();
    const tm = new TerminalManager({ engine, reapEveryMs: 0, shells: sh.start });
    const t = await tm.open(spec({ kind: 'workspace', run_id: null, workspace: ws }));
    expect(sh.started).toEqual([{ id: TERM, ...ws }]);
    // The container's run label is the terminal id: the terminal belongs to no run (writable, not a run's terminal).
    expect(t).toMatchObject({ kind: 'workspace', run_id: null, project_id: PROJECT, branch: ws.branch });
    expect((calls[0]!.args[2] as { user?: string }).user).toBe('1000:1000');
    // Project secrets reach the shell through its exec env only (task 494).
    expect((calls[0]!.args[2] as { env: string[] }).env).toEqual(
      expect.arrayContaining(['API_KEY=project-secret', 'TERM=xterm-256color']),
    );
    const end = { pushed: [{ repo: 'workspace', branch: ws.branch, commits: 2 }], errors: [] };
    const closed = await tm.close(TERM);
    expect(closed).toEqual({ closed: true, ...end, report: expect.any(String) });
    expect(sh.closes).toBe(1);
    // Also a report, until the master confirms it: it may not have heard the answer (VM-2479).
    const report = { id: TERM, project_id: PROJECT, ...end, report: closed.report };
    expect(tm.takeReports([])).toEqual({ ended: [report], kept: [] });
    expect(tm.takeReports(['another'])).toEqual({ ended: [report], kept: [] });
    expect(tm.takeReports([closed.report!])).toEqual({ ended: [], kept: [] });
  });

  it('a workspace whose clean-up failed is not reported as ended: the next node process salvages it', async () => {
    const { engine } = fakeEngine({ 'cid-term': { labels: wsLabels } });
    const logs: string[] = [];
    const tm = new TerminalManager({
      engine,
      reapEveryMs: 0,
      log: (m) => logs.push(m),
      shells: async () => ({ container: 'cid-term', close: () => Promise.reject(new Error('disk full')) }) as never,
    });
    await tm.open(spec({ kind: 'workspace', run_id: null, workspace: ws }));
    await expect(tm.close(TERM)).rejects.toThrow('disk full');
    await tm.open(spec({ kind: 'workspace', run_id: null, workspace: ws }));
    await tm.closeAll();
    expect(tm.takeReports([])).toEqual({ ended: [], kept: [] });
    expect(logs).toContain(`terminal ${TERM}: closing the workspace failed: disk full`);
  });

  it('a root workspace terminal asks for a root-shell container (task 533)', async () => {
    const { engine, calls } = fakeEngine({ 'cid-term': { labels: wsLabels } });
    const sh = shells();
    const tm = new TerminalManager({ engine, reapEveryMs: 0, shells: sh.start });
    const t = await tm.open(spec({ kind: 'workspace', run_id: null, workspace: ws, user: '0' }));
    expect(sh.started).toEqual([{ id: TERM, ...ws, root: true }]);
    expect((calls[0]!.args[2] as { user?: string }).user).toBe('0');
    expect(t).toMatchObject({ root: true });
  });

  it('a node stop closes workspace terminals (commit + push) and keeps their end on disk until reported (task 498)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vibem-term-ended-'));
    try {
      const endedFile = join(dir, 'ended.json');
      const { engine } = fakeEngine({ 'cid-term': { labels: wsLabels } });
      const sh = shells();
      const tm = new TerminalManager({ engine, reapEveryMs: 0, shells: sh.start, endedFile });
      await tm.open(spec({ kind: 'workspace', run_id: null, workspace: ws }));
      await closeTerminals(tm, () => undefined);
      expect(sh.closes).toBe(1);
      expect(tm.list()).toEqual([]);
      // The next node process reports it with its first list, once.
      const next = new TerminalManager({ engine, reapEveryMs: 0, endedFile });
      const end = {
        id: TERM,
        project_id: PROJECT,
        pushed: [{ repo: 'workspace', branch: ws.branch, commits: 2 }],
        errors: [],
      };
      const [reported] = next.takeReports([]).ended;
      expect(reported).toEqual({ ...end, report: expect.any(String) });
      // Not confirmed yet: the process after it reports the same.
      const third = new TerminalManager({ engine, reapEveryMs: 0, endedFile });
      expect(third.takeReports([]).ended).toEqual([reported]);
      expect(next.takeReports([reported!.report!]).ended).toEqual([]);
      expect(existsSync(endedFile)).toBe(false);
      expect(new TerminalManager({ engine, reapEveryMs: 0, endedFile }).takeReports([]).ended).toEqual([]);
      // Saved by a node from before the report ids: it gets one.
      writeFileSync(endedFile, JSON.stringify([end]));
      expect(new TerminalManager({ engine, reapEveryMs: 0, endedFile }).takeReports([]).ended).toEqual([
        { ...end, report: expect.any(String) },
      ]);
      // A salvaged one (RunExecutor after a restart) is reported the same way.
      next.reportEnded({ ...end, pushed: [] });
      expect(next.takeReports()).toEqual({ ended: [{ ...end, pushed: [], report: expect.any(String) }], kept: [] });
      // One whose salvage failed is not ended (VM-2274): a list of its own.
      next.reportEnded({ ...end, kept: true });
      expect(next.takeReports([])).toEqual({ ended: [], kept: [{ ...end, kept: true, report: expect.any(String) }] });
      // Saved by a later try: only that counts.
      next.reportEnded(end);
      expect(next.takeReports([])).toEqual({ ended: [{ ...end, report: expect.any(String) }], kept: [] });
      // A stop that hangs gives up after its time budget.
      const hanging = { closeAll: () => new Promise<void>(() => undefined) };
      const logs: string[] = [];
      await closeTerminals(hanging, (m) => logs.push(m), 20);
      expect(logs).toEqual([expect.stringContaining('salvaged on the next start')]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a shell that exits on its own still pushes and cleans up; a failed checkout is an error; no shells = unsupported', async () => {
    const { engine, execs } = fakeEngine({ 'cid-term': { labels: wsLabels } });
    const sh = shells();
    const tm = new TerminalManager({ engine, reapEveryMs: 0, shells: sh.start });
    await tm.open(spec({ kind: 'workspace', run_id: null, workspace: ws }));
    execs[0]!.exit();
    await tick();
    await tick();
    expect(sh.closes).toBe(1);
    expect(tm.list()).toEqual([]);
    // Ended on its own: the master learns what it pushed with the next list, once (task 495).
    expect(tm.takeReports().ended).toEqual([
      {
        report: expect.any(String),
        id: TERM,
        project_id: '01HYYYYYYYYYYYYYYYYYYYYYYY',
        pushed: [{ repo: 'workspace', branch: ws.branch, commits: 2 }],
        errors: [],
      },
    ]);
    expect(tm.takeReports().ended).toEqual([]);
    const failing = new TerminalManager({ engine, reapEveryMs: 0, shells: shells({ fail: true }).start });
    await expect(failing.open(spec({ kind: 'workspace', run_id: null, workspace: ws }))).rejects.toMatchObject({
      code: 'failed',
      message: expect.stringContaining('clone failed'),
    });
    const none = new TerminalManager({ engine, reapEveryMs: 0 });
    await expect(none.open(spec({ kind: 'workspace', run_id: null, workspace: ws }))).rejects.toMatchObject({
      code: 'unsupported',
    });
    // The exec failing after the checkout closes the checkout again.
    const broken = fakeEngine({});
    const sh2 = shells();
    const tm2 = new TerminalManager({ engine: broken.engine, reapEveryMs: 0, shells: sh2.start });
    await expect(tm2.open(spec({ kind: 'workspace', run_id: null, workspace: ws }))).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(sh2.closes).toBe(1);
  });

  describe('session shells of taken-over runs (task 490)', () => {
    function sessions(kept: boolean) {
      const started: [string, string][] = [];
      let closes = 0;
      return {
        started,
        get closes() {
          return closes;
        },
        api: {
          has: (runId: string) => kept && runId === RUN,
          shell: async (runId: string, id: string) => {
            started.push([runId, id]);
            let done: Promise<{ pushed: never[]; errors: never[] }> | null = null;
            return {
              container: 'cid-session',
              user: '1000:1000',
              dir: '/s/ws',
              // Idempotent like RunExecutor.sessionShell.
              close: () =>
                (done ??= (async () => {
                  closes++;
                  return { pushed: [], errors: [] };
                })()),
            };
          },
        },
      };
    }
    const sessionLabels = { ...wsLabels };

    it("the agent's container is gone: the run terminal opens in a session shell on the kept worktree", async () => {
      const { engine, calls } = fakeEngine({ 'cid-session': { labels: sessionLabels } });
      const rs = sessions(true);
      const tm = new TerminalManager({ engine, reapEveryMs: 0, runSessions: rs.api });
      const t = await tm.open(spec());
      expect(rs.started).toEqual([[RUN, TERM]]);
      // Still the run's terminal (the master gates input on the takeover), not a workspace terminal.
      expect(t).toMatchObject({ kind: 'run', run_id: RUN, container: 'cid-session' });
      expect((calls[0]!.args[2] as { user?: string }).user).toBe('1000:1000');
      await tm.close(TERM);
      expect(rs.closes).toBe(1);
    });

    it('session=true prefers the session shell over a live agent container; without a kept session the container is used', async () => {
      const containers = {
        'cid-session': { labels: sessionLabels },
        [`vibem-run-${RUN.toLowerCase()}`]: { labels: managed },
      };
      const a = fakeEngine(containers);
      const rs = sessions(true);
      const tm = new TerminalManager({ engine: a.engine, reapEveryMs: 0, runSessions: rs.api });
      expect(await tm.open(spec({ session: true }))).toMatchObject({ container: 'cid-session', run_id: RUN });
      // Without the flag the live agent container is used.
      expect(await tm.open(spec({ id: '01HWWWWWWWWWWWWWWWWWWWWWWW' }))).toMatchObject({
        container: `vibem-run-${RUN.toLowerCase()}`,
      });
      const b = fakeEngine(containers);
      const none = sessions(false);
      const tm2 = new TerminalManager({ engine: b.engine, reapEveryMs: 0, runSessions: none.api });
      expect(await tm2.open(spec({ session: true }))).toMatchObject({ container: `vibem-run-${RUN.toLowerCase()}` });
      expect(none.started).toEqual([]);
      // No kept session and no container: not found as before.
      const c = fakeEngine({});
      const tm3 = new TerminalManager({ engine: c.engine, reapEveryMs: 0, runSessions: none.api });
      await expect(tm3.open(spec())).rejects.toMatchObject({ code: 'not_found' });
    });

    it('a workspace terminal passes the project network policy to its container (task 491)', async () => {
      const { engine } = fakeEngine({ 'cid-term': { labels: wsLabels } });
      const sh = shells();
      const tm = new TerminalManager({ engine, reapEveryMs: 0, shells: sh.start });
      const network = { policy: 'none' as const, allow: [], provider: 'codex' as const };
      await tm.open(spec({ kind: 'workspace', run_id: null, workspace: ws, network }));
      expect(sh.started).toEqual([{ id: TERM, ...ws, network }]);
    });
  });

  describe('terminal history (task 497)', () => {
    it("bash appends every command to the terminal's history file; history() reads it from the shell's container", async () => {
      const { engine, calls } = fakeEngine({ [`vibem-run-${RUN.toLowerCase()}`]: { labels: managed } });
      (engine as unknown as { exec: (...a: unknown[]) => Promise<string> }).exec = async (...args: unknown[]) => {
        calls.push({ op: 'exec', args });
        return 'ls -la\n#1764300000\napt-get install -y jq\n\n';
      };
      const tm = new TerminalManager({ engine, reapEveryMs: 0 });
      await tm.open(spec({ user: '1000:1000' }));
      const env = (calls[0]!.args[2] as { env: string[] }).env;
      expect(env).toEqual(
        expect.arrayContaining([
          `HISTFILE=/tmp/.vibem-term-${TERM.toLowerCase()}.history`,
          'PROMPT_COMMAND=history -a',
        ]),
      );
      expect(await tm.history(TERM)).toEqual({ lines: ['ls -la', 'apt-get install -y jq'] });
      const read = calls.find((c) => c.op === 'exec')!.args;
      expect(read[0]).toBe(`id-vibem-run-${RUN.toLowerCase()}`);
      expect((read[1] as string[]).at(-1)).toBe(`/tmp/.vibem-term-${TERM.toLowerCase()}.history`);
      expect(read[2]).toEqual({ user: '1000:1000' });
      await expect(tm.history('01HWWWWWWWWWWWWWWWWWWWWWWW')).rejects.toMatchObject({ code: 'not_found' });
    });
  });
});
