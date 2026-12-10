import type { FetchLike } from '@vibem/shared/light';
import { nodeFetch, pinnedFetch, pinnedRawFetch, readPinnedCa } from './http.js';

/** Everything the CLI touches outside itself, injectable for tests (SPEC: external dependencies behind interfaces). */
export interface CliIO {
  out(line: string): void;
  err(line: string): void;
  env: Readonly<Record<string, string | undefined>>;
  /** Reads all of stdin (secrets, bodies from `-`). */
  readStdin(): Promise<string>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string, mode?: number): Promise<void>;
  fetch?: FetchLike;
  /** Binary files (artifacts, task 155). */
  readBytes?(path: string): Promise<Uint8Array>;
  writeBytes?(path: string, data: Uint8Array, opts?: { overwrite?: boolean }): Promise<void>;
  /**
   * Streams a body into a file without holding it in memory (`vibem backup download`, VM-1530); returns the bytes
   * written. A failed or cut-off stream removes the file.
   */
  writeStream?(
    path: string,
    body: ReadableStream<Uint8Array>,
    opts?: { overwrite?: boolean; mode?: number },
  ): Promise<number>;
  /** Writes raw bytes to stdout (`vibem artifact get <id> -o -`). */
  writeStdout?(data: Uint8Array): Promise<void>;
  /** WHATWG fetch for binary bodies (default: the global fetch). */
  rawFetch?: typeof fetch;
  /** Host name for token names (`vibem login`). */
  hostname(): string;
  /** Waits `ms` (polling loops such as `vibem gc --wait`); default a real timer. */
  sleep?(ms: number): Promise<void>;
  /** Clock in ms for deadlines; default `Date.now`. */
  now?(): number;
}

/** The real process IO. */
export async function processIO(): Promise<CliIO> {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  for (const stream of [process.stdout, process.stderr]) quietOnEpipe(stream, (code) => process.exit(code));
  // Run sessions get the master's internal CA (task VM-34): requests to an https master trust it, pinned.
  const ca = await readPinnedCa(process.env);
  return {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    env: process.env,
    readStdin: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString('utf8');
    },
    readFile: (p) => fs.readFile(p, 'utf8'),
    writeFile: async (p, content, mode) => {
      await fs.mkdir(path.dirname(p), { recursive: true, mode: 0o700 });
      await fs.writeFile(p, content, { mode: mode ?? 0o644 });
      if (mode !== undefined) await fs.chmod(p, mode);
    },
    fetch: ca ? pinnedFetch(ca) : nodeFetch,
    ...(ca ? { rawFetch: pinnedRawFetch(ca) } : {}),
    readBytes: (p) => fs.readFile(p),
    writeBytes: async (p, data, opts) => {
      await fs.mkdir(path.dirname(p), { recursive: true });
      await fs.writeFile(p, data, { mode: 0o644, flag: opts?.overwrite ? 'w' : 'wx' });
    },
    writeStream: async (p, body, opts) => {
      await fs.mkdir(path.dirname(p), { recursive: true });
      const file = await fs.open(p, opts?.overwrite ? 'w' : 'wx', opts?.mode ?? 0o644);
      let written = 0;
      try {
        const reader = body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await file.write(value);
          written += value.byteLength;
        }
        await file.close();
        return written;
      } catch (err) {
        await file.close().catch(() => undefined);
        await fs.rm(p, { force: true });
        throw err;
      }
    },
    writeStdout: (data) =>
      new Promise<void>((resolve, reject) => process.stdout.write(data, (err) => (err ? reject(err) : resolve()))),
    hostname: () => os.hostname(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  };
}

/**
 * A reader that closes early (`vibem project ls | head -3`) is not an error: exit quietly (code 0) like other Unix
 * tools instead of an unhandled `write EPIPE` stack trace. Other stream errors still surface.
 */
export function quietOnEpipe(
  stream: { on(event: 'error', listener: (err: NodeJS.ErrnoException) => void): unknown },
  exit: (code: number) => void,
): void {
  stream.on('error', (err) => {
    if (err.code === 'EPIPE') exit(0);
    else throw err;
  });
}
