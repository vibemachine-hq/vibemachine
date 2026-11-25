import type { FetchLike } from '@vibem/shared';
import type { CliIO } from '../src/io.js';

export interface FakeIO extends CliIO {
  stdout: string[];
  stderr: string[];
  files: Map<string, { content: string; mode: number | undefined }>;
  /** The fake clock (ms); `sleep` advances it instead of waiting. */
  clock: { now: number; slept: number[] };
}

/** In-memory IO for CLI tests: captured output, a fake file system, fixed stdin. */
export function fakeIO(opts: { env?: Record<string, string>; stdin?: string; fetch?: FetchLike } = {}): FakeIO {
  const files = new Map<string, { content: string; mode: number | undefined }>();
  const io: FakeIO = {
    stdout: [],
    stderr: [],
    files,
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
