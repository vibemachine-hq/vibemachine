import type { FetchLike } from '@vibem/shared';
import type { CliIO } from '../src/io.js';

export interface FakeIO extends CliIO {
  stdout: string[];
  stderr: string[];
  files: Map<string, { content: string; mode: number | undefined }>;
}

/** In-memory IO for CLI tests: captured output, a fake file system, fixed stdin. */
export function fakeIO(opts: { env?: Record<string, string>; stdin?: string; fetch?: FetchLike } = {}): FakeIO {
  const files = new Map<string, { content: string; mode: number | undefined }>();
  const io: FakeIO = {
    stdout: [],
    stderr: [],
    files,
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
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  };
  return io;
}
