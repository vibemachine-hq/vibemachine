// Host terminals (task 482) with the real util-linux `script` (skipped where it is missing): the node shell through
// the TerminalManager — input, resize, scrollback, hang-up — and the node-shell switch.
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { hostPtyAvailable, startHostPty } from './host-pty.js';
import { TerminalManager, type TerminalSpec } from './terminals.js';

const has = (() => {
  try {
    execFileSync('sh', ['-c', 'command -v script && command -v stty'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const ID = '01HXXXXXXXXXXXXXXXXXXXXXXX';
const spec = (over: Partial<TerminalSpec> = {}): TerminalSpec => ({
  id: ID,
  kind: 'node',
  run_id: null,
  container: null,
  user: null,
  cols: 80,
  rows: 24,
  idle_minutes: 5,
  ...over,
});

function manager(enabled = true, runs: Record<string, { user: string; cwd: string }> = {}) {
  return new TerminalManager({
    engine: {} as never,
    reapEveryMs: 0,
    host: {
      start: startHostPty,
      nodeShell: { enabled, cwd: tmpdir(), root: false },
      run: (id) => runs[id] ?? null,
    },
  });
}

describe.skipIf(!has)('host terminals (task 482)', () => {
  it('a node shell: input, stty size + resize, scrollback after re-attach, close hangs it up', async () => {
    expect(await hostPtyAvailable()).toBe(true);
    const tm = manager();
    const t = await tm.open(spec());
    expect(t).toMatchObject({ kind: 'node', container: 'host', run_id: null, root: false });
    let out = '';
    let ended = false;
    const a = tm.attach(ID, { data: (c) => (out += c.toString()), end: () => (ended = true) });
    a.input(Buffer.from('echo hi-$((40+2)); stty size\r'));
    await until(() => out.includes('hi-42') && out.includes('24 80'));
    a.resize(132, 40);
    await new Promise((r) => setTimeout(r, 150));
    a.input(Buffer.from('stty size; pwd\r'));
    await until(() => out.includes('40 132'));
    expect(out).toContain(tmpdir());
    a.detach();
    let again = '';
    tm.attach(ID, { data: (c) => (again += c.toString()), end: () => (ended = true) });
    expect(again).toContain('hi-42');
    expect(await tm.close(ID)).toEqual({ closed: true });
    expect(ended).toBe(true);
    expect(tm.list()).toEqual([]);
  });

  it(
    'exit ends the terminal; a disabled node shell is refused; a host run terminal starts in its workspace',
    { timeout: 20_000 },
    async () => {
      const tm = manager(true, {
        '01HZZZZZZZZZZZZZZZZZZZZZZZ': { user: `${process.getuid!()}:${process.getgid!()}`, cwd: '/' },
      });
      await tm.open(spec());
      let ended = false;
      tm.attach(ID, { data: () => undefined, end: () => (ended = true) }).input(Buffer.from('exit\r'));
      await until(() => ended);
      expect(tm.list()).toEqual([]);
      await expect(manager(false).open(spec())).rejects.toMatchObject({ code: 'forbidden' });
      // Without a host PTY at all: unsupported.
      const plain = new TerminalManager({ engine: {} as never, reapEveryMs: 0 });
      await expect(plain.open(spec())).rejects.toMatchObject({ code: 'unsupported' });
      // A host run's terminal: as the run's user (setpriv needs root for another uid; here it is our own) in its dir.
      if (process.getuid!() === 0) return;
      const run = await tm.open(
        spec({ id: '01HWWWWWWWWWWWWWWWWWWWWWWW', kind: 'run', run_id: '01HZZZZZZZZZZZZZZZZZZZZZZZ' }),
      );
      expect(run).toMatchObject({ kind: 'run', run_id: '01HZZZZZZZZZZZZZZZZZZZZZZZ', container: 'host run zzzzzz' });
      let out = '';
      tm.attach(run.id, { data: (c) => (out += c.toString()), end: () => undefined }).input(
        Buffer.from('pwd; id -u\r'),
      );
      // The run's workspace (`/`) and its uid, each on its own line (a line may start after a bare CR).
      await until(() => new RegExp(`[\\r\\n]/\\r?\\n${process.getuid!()}\\r?\\n`).test(out));
      await tm.closeAll();
    },
  );
});
