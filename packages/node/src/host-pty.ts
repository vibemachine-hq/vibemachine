/**
 * A PTY on the node host without a native module (task 482): util-linux `script` runs the shell on a fresh pseudo
 * terminal and relays it over plain pipes. Resizing sets the slave's window size with `stty -F /dev/pts/N` (the kernel
 * then signals SIGWINCH to the shell's foreground job); closing sends SIGHUP to `script`'s process group, and the
 * kernel hangs up the shell's session when the master side closes. Another user's shell (a host run's user) goes
 * through `setpriv` — which needs the node to run as root, like the host runtime itself.
 */
import { execFile, spawn } from 'node:child_process';
import { readFile, readlink } from 'node:fs/promises';
import { Duplex } from 'node:stream';

export interface HostPtySpec {
  cols: number;
  rows: number;
  cwd: string;
  env: Record<string, string>;
  /** `uid:gid` to run the shell as (default: the node's own user). */
  user?: string;
}

/** The shell side of a terminal, Docker exec or host PTY alike. */
export interface Pty {
  /** Raw input in, raw terminal output out; ends when the shell exits. */
  socket: Duplex;
  resize(cols: number, rows: number): Promise<void>;
  /** Ends the shell (SIGHUP to its session). */
  hangUp(): Promise<void>;
}

const SHELL = 'command -v bash >/dev/null 2>&1 && exec bash -l; exec sh -l';

/** Whether this host can give terminals: `script` and `stty` exist. */
export async function hostPtyAvailable(): Promise<boolean> {
  const has = (bin: string) =>
    new Promise<boolean>((resolve) => execFile('sh', ['-c', `command -v ${bin}`], (err) => resolve(!err)));
  return (await has('script')) && (await has('stty'));
}

export async function startHostPty(spec: HostPtySpec): Promise<Pty> {
  const m = spec.user ? /^(\d+):(\d+)$/.exec(spec.user) : null;
  if (spec.user && !m) throw new Error(`invalid user ${spec.user} (uid:gid)`);
  // Another user only through setpriv (root); the node's own user needs no switch.
  const self = m && Number(m[1]) === process.getuid?.() && Number(m[2]) === process.getgid?.();
  const as = m && !self ? `setpriv --reuid=${m[1]} --regid=${m[2]} --clear-groups ` : '';
  // The initial size is set inside the PTY before the shell starts.
  const cmd = `stty rows ${spec.rows} cols ${spec.cols}; exec ${as}sh -c '${SHELL}'`;
  const child = spawn('script', ['-qfec', cmd, '/dev/null'], {
    cwd: spec.cwd,
    env: spec.env,
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.once('error', reject);
  });
  const socket = Duplex.from({ readable: child.stdout!, writable: child.stdin! } as unknown as Duplex);
  const pid = child.pid!;
  return {
    socket,
    resize: async (cols, rows) => {
      const tty = await slaveTty(pid);
      if (!tty) return;
      await new Promise<void>((resolve) =>
        execFile('stty', ['-F', tty, 'rows', String(rows), 'cols', String(cols)], () => resolve()),
      );
    },
    hangUp: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      // Killing `script` closes its pipes early: an expected "premature close", not a terminal error.
      socket.on('error', () => undefined);
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      // The shell leads its own session (script's child): hang that group up first, else `script` waits for it.
      for (const kid of await children(pid)) {
        try {
          process.kill(-kid, 'SIGHUP');
        } catch {
          // gone or not a group leader
        }
      }
      try {
        process.kill(-pid, 'SIGHUP');
      } catch {
        return;
      }
      // `script` itself lingers ~2 s after a hang-up; the shell already got its SIGHUP, so it goes after a short grace.
      const timer = setTimeout(() => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // gone
        }
      }, 300);
      await exited;
      clearTimeout(timer);
    },
  };
}

async function children(pid: number): Promise<number[]> {
  const text = await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8').catch(() => '');
  return text
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(Number);
}

/** The pseudo terminal `script` gave its child: the child's stdin. */
async function slaveTty(scriptPid: number): Promise<string | null> {
  for (const kid of await children(scriptPid)) {
    const tty = await readlink(`/proc/${kid}/fd/0`).catch(() => '');
    if (tty.startsWith('/dev/pts/')) return tty;
  }
  return null;
}
