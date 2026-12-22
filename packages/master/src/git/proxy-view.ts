/**
 * The proxy's own view of a pack transfer that went wrong (task VM-1716): "44 MiB down" in the trace did not tell
 * whether the bytes were read from the upstream or written to the client, so a stalled clone could not be put on the
 * upstream, the proxy or the network. A {@link TransferView} counts both sides and their last activity; on a stall, a
 * cut or a client that gave up, {@link TransferView.describe} gives one line with them, the proxy's own write buffer,
 * the kernel's send/receive queues of both sockets (what `ss` shows) and a verdict.
 */
import { readFileSync } from 'node:fs';
import type { Socket } from 'node:net';

/** A socket's row in `/proc/net/tcp[6]`: its TCP state and kernel queues (the `ss` Send-Q / Recv-Q). */
export interface SocketQueues {
  state: string;
  sendQ: number;
  recvQ: number;
}

const TCP_STATES: Record<string, string> = {
  '01': 'ESTABLISHED',
  '02': 'SYN-SENT',
  '03': 'SYN-RECV',
  '04': 'FIN-WAIT-1',
  '05': 'FIN-WAIT-2',
  '06': 'TIME-WAIT',
  '07': 'CLOSE',
  '08': 'CLOSE-WAIT',
  '09': 'LAST-ACK',
  '0A': 'LISTEN',
  '0B': 'CLOSING',
};

/** Finds the row of the connection `localPort` → `remotePort` in the text of `/proc/net/tcp` or `tcp6`. */
export function parseProcTcp(text: string, localPort: number, remotePort: number): SocketQueues | undefined {
  for (const line of text.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 5) continue;
    const lp = parseInt(f[1]!.split(':').pop()!, 16);
    const rp = parseInt(f[2]!.split(':').pop()!, 16);
    if (lp !== localPort || rp !== remotePort) continue;
    const [tx, rx] = f[4]!.split(':');
    return {
      state: TCP_STATES[f[3]!.toUpperCase()] ?? f[3]!,
      sendQ: parseInt(tx ?? '0', 16),
      recvQ: parseInt(rx ?? '0', 16),
    };
  }
  return undefined;
}

/** A connection's ports, taken while its socket is open (a destroyed socket no longer knows them). */
export interface Ports {
  localPort?: number;
  remotePort?: number;
}

export function portsOf(socket: Socket | null | undefined): Ports | undefined {
  return socket ? { localPort: socket.localPort, remotePort: socket.remotePort } : undefined;
}

/** Reads `/proc/net/tcp[6]` of the master's own network namespace (Linux; undefined elsewhere or when not found). */
export function socketQueues(ports: Ports | undefined): SocketQueues | undefined {
  if (ports?.localPort === undefined || ports.remotePort === undefined) return undefined;
  for (const file of ['/proc/self/net/tcp', '/proc/self/net/tcp6']) {
    try {
      const found = parseProcTcp(readFileSync(file, 'utf8'), ports.localPort, ports.remotePort);
      if (found) return found;
    } catch {
      // Not Linux, or no procfs: the line goes without kernel queues.
    }
  }
  return undefined;
}

/** A byte count for the trace: `512 B`, `1.0 KiB`, `44.0 MiB`. */
export function size(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1048576).toFixed(1)} MiB`;
}

const ago = (now: number, at: number | undefined) =>
  at === undefined ? 'never' : `${((now - at) / 1000).toFixed(1)} s ago`;

/** What the client side looks like when the view is taken. */
export interface ClientSide {
  ports?: Ports;
  /** Bytes the proxy holds for the client that are not yet in the kernel (`writableLength` of the answer). */
  buffered: number;
  /** The answer waits for a `drain`: the client (or the path to it) takes bytes slower than they come. */
  needDrain: boolean;
}

/** The upstream side: its socket and whether its answer ended, was cut or is still open. */
export interface UpstreamSide {
  ports?: Ports;
  state: string;
  /** The upstream's answer arrived in full (VM-2181: then a quiet upstream is not a stall). */
  complete?: boolean;
}

export class TransferView {
  private readBytes = 0;
  private writtenBytes = 0;
  private lastRead: number | undefined;
  private lastWrite: number | undefined;
  private described = false;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly queues: (ports: Ports | undefined) => SocketQueues | undefined = socketQueues,
  ) {}

  /** `n` bytes read from the upstream. */
  read(n: number): void {
    this.readBytes += n;
    this.lastRead = this.now();
  }

  /** A new upstream try: what an earlier one read was dropped (nothing of it went to the client). */
  restartUpstream(): void {
    this.readBytes = 0;
    this.lastRead = undefined;
  }

  /** `n` bytes handed to the client's answer (they may still sit in the proxy's buffer or the kernel's send queue). */
  wrote(n: number): void {
    this.writtenBytes += n;
    this.lastWrite = this.now();
  }

  get bytesRead(): number {
    return this.readBytes;
  }

  /** When the upstream was last read from (undefined: never). */
  get lastReadAt(): number | undefined {
    return this.lastRead;
  }

  /** One line for the run's trace, once per transfer (later calls return undefined). */
  describe(why: string, client: ClientSide, upstream: UpstreamSide): string | undefined {
    if (this.described) return undefined;
    this.described = true;
    const at = this.now();
    const cq = this.queues(client.ports);
    const uq = upstream.ports ? this.queues(upstream.ports) : undefined;
    const kernel = (q: SocketQueues | undefined, which: 'send' | 'recv') =>
      q ? `${which}-q ${size(which === 'send' ? q.sendQ : q.recvQ)} (${q.state})` : `${which}-q unknown`;
    // Bytes the client has not taken yet: queued in the proxy or in the kernel towards it.
    const pending = client.buffered + (cq?.sendQ ?? 0);
    const verdict =
      pending > 0 || client.needDrain
        ? 'the client side is not taking bytes (client or network)'
        : this.readBytes > this.writtenBytes
          ? 'the proxy holds bytes it has not written'
          : upstream.complete
            ? 'every byte of the complete answer was handed on: the client closed before the end of the response'
            : 'nothing is queued towards the client: the upstream stopped sending';
    return (
      `proxy view (${why}): upstream ${size(this.readBytes)} read, last read ${ago(at, this.lastRead)}, ` +
      `${upstream.state}, ${kernel(uq, 'recv')}; client ${size(this.writtenBytes)} written, last write ` +
      `${ago(at, this.lastWrite)}, ${size(client.buffered)} in the proxy's buffer, ${kernel(cq, 'send')} — ${verdict}`
    );
  }
}
