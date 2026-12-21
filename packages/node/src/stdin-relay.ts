/**
 * Session stdin that outlives the node agent process (task VM-1673, SPEC §6.1 step 4). A session's stdin used to be a
 * pipe of the node process (the host runtime's `systemd-run --pipe`, the Docker attach of a `StdinOnce` container):
 * when the node agent restarted, the CLI saw EOF and a re-adopted session took no more input (no steer, no chat).
 *
 * Here the session reads its stdin from a relay inside the session (container or systemd unit), {@link STDIN_RELAY}:
 * a named pipe `stdin` in an io directory the node shares with the session, copied to the command by `cat` in a loop.
 * The node writes into it ({@link FifoInput}); when the node process goes away its end closes, `cat` ends and the loop
 * opens the pipe again for the next node process. Only the node's end-of-input marker `stdin.eof`, written before it
 * closes its end on purpose, ends the loop: then the command sees EOF as before.
 */
import { constants, openSync, closeSync, writeFileSync, existsSync } from 'node:fs';
import { chmod, mkdir, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { Socket } from 'node:net';
import { join } from 'node:path';

/** The named pipe the node writes the session's stdin into (inside the io dir). */
export const STDIN_FIFO = 'stdin';
/** Written by the node before it closes its end of {@link STDIN_FIFO} on purpose: the command's stdin ends. */
export const STDIN_EOF = 'stdin.eof';

/**
 * `sh -c STDIN_RELAY vibem-stdin <io dir> <argv…>`: runs argv in the foreground (signals as for a plain command; the
 * shell notes INT/TERM/HUP and waits) with its stdin from a private pipe that a background loop fills from
 * `<io dir>/stdin` until `<io dir>/stdin.eof` exists. Exits with the command's status. When the command ended first,
 * the loop is told (`$p.done`) and a `cat` waiting for a writer is released (a writer that opens and closes at once,
 * tried for up to 2 s); a `cat` still reading from the node is left to end with the session (its unit's or
 * container's processes). The loop holds neither the session's stdout nor its stderr.
 */
export const STDIN_RELAY = [
  'io=$1; shift',
  'p=/tmp/vibem-stdin.$$',
  'rm -f "$p" "$p.done" "$p.end"',
  'mkfifo -m 600 "$p" || { echo "vibem: no stdin relay (mkfifo failed)" >&2; exit 125; }',
  `( while [ ! -e "$io/${STDIN_EOF}" ] && [ ! -e "$p.done" ]; do cat "$io/${STDIN_FIFO}" || break; done; : >"$p.end" ) >"$p" 2>/dev/null &`,
  'r=$!',
  'trap : INT TERM HUP',
  '"$@" <"$p"',
  'status=$?',
  ': >"$p.done"',
  'n=0',
  'while [ ! -e "$p.end" ] && [ "$n" -lt 20 ]; do',
  `  { exec 3<>"$io/${STDIN_FIFO}"; exec 3>&-; } 2>/dev/null`,
  '  [ -e "$p.end" ] && break',
  '  sleep 0.1 2>/dev/null || sleep 1',
  '  n=$((n + 1))',
  'done',
  'kill "$r" 2>/dev/null',
  'rm -f "$p" "$p.done" "$p.end"',
  'exit "$status"',
].join('\n');

/** Argv that runs `argv` behind the relay of `ioDir` (the io dir as the session sees it). */
export function relayArgv(ioDir: string, argv: readonly string[]): string[] {
  return ['/bin/sh', '-c', STDIN_RELAY, 'vibem-stdin', ioDir, ...argv];
}

/** Creates a named pipe (`mkfifo`; Node has no API for it). */
export function mkfifo(path: string, mode = 0o600): Promise<void> {
  return new Promise((resolve, reject) =>
    execFile('mkfifo', ['-m', mode.toString(8), path], (err, _out, stderr) =>
      err ? reject(new Error(`mkfifo ${path} failed: ${String(stderr).trim() || err.message}`)) : resolve(),
    ),
  );
}

/**
 * Prepares a session's io dir (fresh): the named pipe, readable by the session's user (`mode`, default 0666: the dir
 * is shared with that one session only), and the end marker at once when the session gets no stdin at all.
 */
export async function prepareStdinDir(
  dir: string,
  opts: { noInput?: boolean; fifoMode?: number; make?: (path: string, mode: number) => Promise<void> } = {},
): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true, mode: 0o755 });
  await chmod(dir, 0o755);
  const mode = opts.fifoMode ?? 0o666;
  const fifo = join(dir, STDIN_FIFO);
  await (opts.make ?? mkfifo)(fifo, mode);
  await chmod(fifo, mode);
  if (opts.noInput) writeFileSync(join(dir, STDIN_EOF), '');
}

export interface FifoInputOptions {
  /** Delay between attempts to open the pipe while no relay reads it yet (default 100 ms). */
  retryMs?: number;
  log?: (msg: string) => void;
}

/**
 * The node's end of a session's {@link STDIN_FIFO}: writes queue until the relay reads the pipe (it may not have started
 * yet, or be between two node processes), {@link end} delivers what is queued and then ends the command's stdin,
 * {@link detach} lets go without ending it (the node process goes, a later one takes over).
 */
export class FifoInput {
  private readonly fifo: string;
  private readonly eof: string;
  private socket: Socket | undefined;
  private queue: string[] = [];
  private ended = false;
  private detached = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    dir: string,
    private readonly opts: FifoInputOptions = {},
  ) {
    this.fifo = join(dir, STDIN_FIFO);
    this.eof = join(dir, STDIN_EOF);
    // Ended before (a re-adopting process of a session whose input was over): nothing more goes in.
    if (existsSync(this.eof)) this.ended = true;
    else this.connect();
  }

  /** Whether input is still taken. */
  get open(): boolean {
    return !this.ended && !this.detached;
  }

  write(data: string): boolean {
    if (!this.open) return false;
    if (this.socket) this.socket.write(data);
    else this.queue.push(data);
    return true;
  }

  /** Delivers what is queued, then ends the command's stdin (idempotent). */
  end(): void {
    if (!this.open) return;
    this.ended = true;
    if (this.socket) this.finish(this.socket);
    // Not connected: once the relay reads, the queue goes in and the marker ends it (also a relay waiting in `open`).
  }

  /** Lets the pipe go without ending the input (the relay waits for the next writer). */
  detach(): void {
    if (this.detached) return;
    this.detached = true;
    clearTimeout(this.timer);
    this.socket?.destroy();
    this.socket = undefined;
  }

  private finish(socket: Socket): void {
    try {
      writeFileSync(this.eof, '');
    } catch (err) {
      this.opts.log?.(`stdin relay: cannot write the end marker: ${(err as Error).message}`);
    }
    socket.end();
    this.socket = undefined;
    this.detached = true;
  }

  private connect(): void {
    if (this.detached) return;
    let fd: number;
    try {
      fd = openSync(this.fifo, constants.O_WRONLY | constants.O_NONBLOCK);
    } catch (err) {
      const code = (err as { code?: string }).code;
      // ENXIO: no reader yet. ENOENT: the session's io dir is gone (it ended): stop.
      if (code === 'ENOENT') {
        this.detached = true;
        return;
      }
      if (code !== 'ENXIO') this.opts.log?.(`stdin relay: ${(err as Error).message}`);
      this.timer = setTimeout(() => this.connect(), this.opts.retryMs ?? 100);
      this.timer.unref?.();
      return;
    }
    let socket: Socket;
    try {
      socket = new Socket({ fd, readable: false, writable: true });
    } catch (err) {
      closeSync(fd);
      this.opts.log?.(`stdin relay: ${(err as Error).message}`);
      this.detached = true;
      return;
    }
    socket.on('error', () => undefined);
    socket.on('close', () => {
      if (this.socket !== socket) return;
      // The reader went (the relay's `cat` ended): take the next one.
      this.socket = undefined;
      if (!this.detached && !this.ended) this.connect();
    });
    this.socket = socket;
    for (const d of this.queue) socket.write(d);
    this.queue = [];
    if (this.ended) this.finish(socket);
  }
}
