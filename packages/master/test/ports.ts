import { createServer, type Server } from 'node:net';

const FIRST = 3101;
const LAST = 3119;

/**
 * Test ports reserved for VibeMachine (CLAUDE.md rule 2): 3101–3119. Returns a free one.
 *
 * The check is racy by nature (the port is released before the caller binds it), and vitest runs up to 3 workers.
 * Without an explicit `from`, each worker starts scanning at its own offset (`VITEST_POOL_ID`) and wraps around, so
 * parallel files rarely pick the same port (gate flake: two workers both got 3101, test session 2026-11-25 (14)).
 * Playwright e2e workers (task VM-530) do the same with `TEST_PARALLEL_INDEX`.
 *
 * With `from` and no `to`, the scan starts at `from` and wraps around to 3101 too (task VM-644: `freeTestPort(3119)`
 * threw when another worker held 3119 although 3101–3118 were free); `from` past 3119 starts at 3101. An explicit `to`
 * keeps the exact range `from..to` (a check of one given port: `freeTestPort(p, p)`).
 */
export async function freeTestPort(from?: number, to?: number): Promise<number> {
  const last = to ?? LAST;
  const span = LAST - FIRST + 1;
  const pool = Number(
    process.env.VITEST_POOL_ID ??
      (process.env.TEST_PARALLEL_INDEX !== undefined ? Number(process.env.TEST_PARALLEL_INDEX) + 1 : '1'),
  );
  const start =
    from === undefined
      ? FIRST + ((((Number.isFinite(pool) ? pool : 1) - 1) * 6) % span)
      : to === undefined && (from > LAST || from < FIRST)
        ? FIRST
        : from;
  const candidates: number[] = [];
  for (let port = start; port <= last; port++) candidates.push(port);
  if (to === undefined) for (let port = FIRST; port < start; port++) candidates.push(port);
  for (const port of candidates) {
    if (await isFree(port)) return port;
  }
  throw new Error(
    to === undefined ? `no free test port in ${FIRST}..${LAST}` : `no free test port in ${start}..${last}`,
  );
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

/**
 * A plain `node:http`/`node:net` server on a free test port, retried like {@link listenOnTestPort} (task VM-713):
 * `server.listen(port, host, cb)` never calls back on EADDRINUSE (it emits `error`), so a test awaiting it hung or failed
 * when another vitest worker took the port between the check and the bind.
 */
export function listenServerOnTestPort(server: Server, host = '127.0.0.1', from?: number): Promise<number> {
  return listenOnTestPort(
    (port) =>
      new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve();
        });
      }),
    from,
  );
}

/**
 * Binds a restarted master on the port it had: another vitest worker may have taken it while the master was down, so
 * this waits up to `waitMs` for it. When the port stays taken the app is closed before the error goes on: its caller
 * never gets it, and `listen` already ran its start hooks, so its timers would outlive the test's database (VM-2982).
 */
export async function listenAgain(
  app: { listen(o: { port: number; host: string }): Promise<unknown>; close(): Promise<unknown> },
  port: number,
  waitMs = 15_000,
): Promise<void> {
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      await app.listen({ port, host: '127.0.0.1' });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || Date.now() > until) {
        await app.close();
        throw err;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

/**
 * Keeps the port of a stopped test master (VM-3095): whoever connects is cut off, as by a master that is down. A free
 * port could get another worker's master meanwhile, which answers the node and refuses its token. Waits up to `waitMs`
 * for the port; the returned function gives it back for {@link listenAgain}.
 */
export async function holdPort(port: number, waitMs = 15_000): Promise<() => Promise<void>> {
  const until = Date.now() + waitMs;
  for (;;) {
    const srv = createServer((socket) => {
      socket.on('error', () => {});
      socket.destroy();
    });
    try {
      await new Promise<void>((resolve, reject) => {
        srv.once('error', reject);
        srv.listen({ port, host: '127.0.0.1', exclusive: true }, resolve);
      });
      return () => new Promise((resolve) => srv.close(() => resolve()));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || Date.now() > until) throw err;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
