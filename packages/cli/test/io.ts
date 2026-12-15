import type { FetchLike } from '@vibem/shared';
import type { CliIO } from '../src/io.js';

export interface FakeIO extends CliIO {
  stdout: string[];
  stderr: string[];
  files: Map<string, { content: string; mode: number | undefined }>;
  /** Binary files (readBytes/writeBytes) and raw stdout bytes. */
  bytes: Map<string, Uint8Array>;
  /** Local directories `pathKind` reports (the working directory `.` always exists). */
  dirs: Set<string>;
  stdoutBytes: Uint8Array[];
  /** The fake clock (ms); `sleep` advances it instead of waiting. */
  clock: { now: number; slept: number[] };
}

/** In-memory IO for CLI tests: captured output, a fake file system, fixed stdin. */
export function fakeIO(opts: { env?: Record<string, string>; stdin?: string; fetch?: FetchLike } = {}): FakeIO {
  const files = new Map<string, { content: string; mode: number | undefined }>();
  const bytes = new Map<string, Uint8Array>();
  const dirs = new Set<string>(['.', '/']);
  const io: FakeIO = {
    dirs,
    pathKind: (path) => Promise.resolve(dirs.has(path) ? 'directory' : bytes.has(path) ? 'file' : null),
    stdout: [],
    stderr: [],
    files,
    bytes,
    stdoutBytes: [],
    readBytes: (path) => {
      const b = bytes.get(path);
      return b ? Promise.resolve(b) : Promise.reject(new Error(`ENOENT: ${path}`));
    },
    writeBytes: (path, data, o) => {
      if (bytes.has(path) && !o?.overwrite) return Promise.reject(new Error(`EEXIST: ${path}`));
      bytes.set(path, data);
      return Promise.resolve();
    },
    openRead: async (path) => {
      const data = bytes.get(path);
      if (!data) throw new Error(`ENOENT: ${path}`);
      return (async function* () {
        for (let at = 0; at < data.length; at += 64 * 1024) yield data.subarray(at, at + 64 * 1024);
      })();
    },
    writeStream: async (path, body, o) => {
      if (bytes.has(path) && !o?.overwrite) throw new Error(`EEXIST: ${path}`);
      let data: Buffer;
      if (body instanceof ReadableStream) data = Buffer.from(await new Response(body).arrayBuffer());
      else {
        const parts: Uint8Array[] = [];
        for await (const part of body) parts.push(part);
        data = Buffer.concat(parts);
      }
      bytes.set(path, data);
      return data.byteLength;
    },
    fileSize: async (path) => {
      const data = bytes.get(path);
      if (!data) throw new Error(`ENOENT: ${path}`);
      return data.byteLength;
    },
    writeStdout: (data) => {
      io.stdoutBytes.push(data);
      return Promise.resolve();
    },
    clock: { now: 0, slept: [] },
    out: (line) => io.stdout.push(line),
    err: (line) => io.stderr.push(line),
    env: { HOME: '/home/test', ...opts.env },
    readStdin: () => Promise.resolve(opts.stdin ?? ''),
    readFile: (path) => {
      const f = files.get(path);
      return f ? Promise.resolve(f.content) : Promise.reject(new Error(`ENOENT: ${path}`));
    },
    writeFile: (path, content, mode) => {
      files.set(path, { content, mode });
      return Promise.resolve();
    },
    hostname: () => 'testhost',
    // Yields to the event loop (the in-process master keeps working) but does not wait.
    sleep: (ms) => {
      io.clock.now += ms;
      io.clock.slept.push(ms);
      return new Promise((resolve) => setImmediate(resolve));
    },
    now: () => io.clock.now,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  };
  return io;
}
