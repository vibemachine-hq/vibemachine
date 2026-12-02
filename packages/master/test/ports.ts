import { createServer } from 'node:net';

const FIRST = 3101;
const LAST = 3119;

/**
 * Test ports reserved for VibeMachine (CLAUDE.md rule 2): 3101–3119. Returns a free one.
 *
 * The check is racy by nature (the port is released before the caller binds it), and vitest runs up to 3 workers.
 * Without an explicit `from`, each worker starts scanning at its own offset (`VITEST_POOL_ID`) and wraps around, so
 * parallel files rarely pick the same port (gate flake: two workers both got 3101, test session 2026-11-25 (14)).
 * Playwright e2e workers (task VM-530) do the same with `TEST_PARALLEL_INDEX`.
 */
export async function freeTestPort(from?: number, to = LAST): Promise<number> {
  const span = to - FIRST + 1;
  const pool = Number(
    process.env.VITEST_POOL_ID ??
      (process.env.TEST_PARALLEL_INDEX !== undefined ? Number(process.env.TEST_PARALLEL_INDEX) + 1 : '1'),
  );
  const start = from ?? FIRST + ((((Number.isFinite(pool) ? pool : 1) - 1) * 6) % span);
  const candidates: number[] = [];
  for (let port = start; port <= to; port++) candidates.push(port);
  if (from === undefined) for (let port = FIRST; port < start; port++) candidates.push(port);
  for (const port of candidates) {
    if (await isFree(port)) return port;
  }
  throw new Error(`no free test port in ${start}..${to}`);
}

function isFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.listen({ port, host: '127.0.0.1', exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

/**
 * Binds a server on a free test port, retrying with the next free one when another worker (or another agent on the
 * shared host) grabbed the port between the check and the bind (gate flake EADDRINUSE 3101, test session 20).
 */
export async function listenOnTestPort(listen: (port: number) => Promise<unknown>, from?: number): Promise<number> {
  let port = await freeTestPort(from);
  for (let attempt = 0; ; attempt++) {
    try {
      await listen(port);
      return port;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || attempt >= 10) throw err;
      port = await freeTestPort(port >= LAST ? FIRST : port + 1);
    }
  }
}
