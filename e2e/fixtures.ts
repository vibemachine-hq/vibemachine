/**
 * The e2e `test` (task VM-530): every Playwright worker gets its own seeded throwaway master (`scripts/seed-ui.mjs`,
 * role `master`, scheduler off) on a free test port (3101–3119) and its own owner login state, so workers run in
 * parallel without seeing each other's changes. The master starts with the first test that opens a page or a request
 * context (specs with their own master, like the setup wizard, override `storageState` and never start one) and stops
 * with the worker; a worker that restarts after a failure seeds a fresh one. Specs read the worker's master from
 * `VIBEM_E2E_BASE` and its login state from `VIBEM_E2E_STATE`, both set here in the worker process.
 */
import { test as base, type APIRequestContext, type Page } from '@playwright/test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { freeTestPort } from '../packages/master/test/ports.js';

export { expect } from '@playwright/test';
export type { Locator, Page, Route, TestInfo, WebSocketRoute, WorkerInfo } from '@playwright/test';

const root = resolve(import.meta.dirname, '..');
const PASSWORD = 'e2e-owner-password';

export interface SeededMaster {
  base: string;
  port: number;
  /** Owner login state (Playwright storageState file) of this master. */
  state: string;
  stop(): Promise<void>;
}

/**
 * Whether a VibeMachine master answers the health check at `base` (VM-1378): a 200 with the master's health body
 * (`{ status: 'ok', role }`), not just any 200. Another test's server that took the port between the free-port check and
 * the master's bind (the master then dies of EADDRINUSE) answered `200 real /api/v1/health`; the seeded master counted
 * as up, and its login then hit that server: `other side closed`, then `ECONNREFUSED` once the server closed.
 */
export async function masterHealthy(base: string): Promise<boolean> {
  try {
    const res = await fetch(`${base}/api/v1/health`);
    if (!res.ok) return false;
    const body = (await res.json()) as { status?: unknown; role?: unknown } | null;
    return body?.status === 'ok' && typeof body.role === 'string';
  } catch {
    return false;
  }
}

async function waitHealthy(base: string, master: ChildProcess, stderr: () => string): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (master.exitCode !== null) throw new Error(`master exited: ${stderr()}`);
    const ok = await masterHealthy(base);
    if (ok) return;
    if (Date.now() > deadline) throw new Error(`master did not start: ${stderr()}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

/** Stops a master (SIGTERM) and waits for it to exit. */
export async function stopProcess(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  proc.kill('SIGTERM');
  await new Promise((r) => (proc.exitCode !== null || proc.signalCode !== null ? r(null) : proc.once('exit', r)));
}

/**
 * Starts the built master with `env` (data dir, role, …) on a free test port and waits for its health check. Another
 * worker may take the port between the check and the master's bind: then it tries the next free one.
 */
export async function startMaster(
  env: NodeJS.ProcessEnv,
): Promise<{ base: string; port: number; proc: ChildProcess; release(): void; stderr(): string }> {
  const main = join(root, 'packages/master/dist/main.js');
  const tried = new Set<number>();
  for (let attempt = 0; ; attempt++) {
    const { port, release } = await reservePort(tried);
    tried.add(port);
    const base = `http://127.0.0.1:${port}`;
    const proc = spawn(process.execPath, [main], {
      env: { ...env, VIBEM_HOST: '127.0.0.1', VIBEM_PORT: String(port) },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    proc.once('exit', release);
    let stderr = '';
    proc.stderr?.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
    try {
      await waitHealthy(base, proc, () => stderr);
      return { base, port, proc, release, stderr: () => stderr };
    } catch (err) {
      if (proc.exitCode === null) proc.kill('SIGKILL');
      release();
      if (!/EADDRINUSE/.test(stderr) || attempt >= 5) throw err;
    }
  }
}

const LOCKS = join(tmpdir(), 'vibem-e2e-ports');
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * A free test port no other e2e worker holds (task VM-530). A free-port check alone is not enough: two workers can
 * pick the same port, the second master fails to bind, and its health check is answered by the first one. So each
 * master's port is also claimed by a lock file (`$TMPDIR/vibem-e2e-ports/<port>`, the worker's pid) until it exits;
 * locks of dead processes are taken over.
 */
export async function reservePort(skip: Set<number> = new Set()): Promise<{ port: number; release(): void }> {
  mkdirSync(LOCKS, { recursive: true });
  const index = Number(process.env.TEST_PARALLEL_INDEX ?? 0);
  const span = 19;
  for (let i = 0; i < span; i++) {
    const port = 3101 + ((index * 6 + i) % span);
    if (skip.has(port)) continue;
    const lock = join(LOCKS, String(port));
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx' });
    } catch {
      const owner = Number(readFileSync(lock, 'utf8').trim() || 0);
      if (owner && alive(owner)) continue;
      rmSync(lock, { force: true });
      try {
        writeFileSync(lock, String(process.pid), { flag: 'wx' });
      } catch {
        continue;
      }
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      rmSync(lock, { force: true });
    };
    if (
      await freeTestPort(port, port).then(
        () => true,
        () => false,
      )
    )
      return { port, release };
    release();
  }
  throw new Error(
    'e2e: no free test port (3101–3119) for a master: all taken by other servers or e2e workers; lower VIBEM_TEST_WORKERS',
  );
}

/** How often the seeded master's login retries a connection error (VM-1378). */
export const LOGIN_ATTEMPTS = 5;

/**
 * The owner login of a freshly started master (VM-1378). Under load (8 workers) the first POST after the health check
 * now and then failed with `fetch failed` / `other side closed`: the connection closed before an answer, which
 * failed every test of that worker. A connection error is retried with a fresh connection (a closed keep-alive socket
 * leaves the pool) after a short pause, unless the master has exited. An HTTP answer is never retried. The final error
 * names the cause (socket error code) and the master's stderr.
 */
export async function loginOwner(
  base: string,
  password: string,
  master: { exited(): boolean; stderr(): string } = { exited: () => false, stderr: () => '' },
  attempts = LOGIN_ATTEMPTS,
): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(`${base}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password }),
      });
    } catch (err) {
      const cause = (err as { cause?: { code?: string; message?: string } }).cause;
      const why = `${String(err)}${cause ? ` (${cause.code ?? ''} ${cause.message ?? ''})`.replace('( ', '(') : ''}`;
      if (master.exited() || attempt >= attempts) {
        const state = master.exited() ? 'master exited' : `${attempt} attempts`;
        throw new Error(`login to ${base} failed (${state}): ${why}\nmaster stderr: ${master.stderr()}`, {
          cause: err,
        });
      }
      console.warn(`e2e: login to ${base} failed (attempt ${attempt}/${attempts}): ${why}; retrying`);
      await new Promise((r) => setTimeout(r, 200 * attempt));
    }
  }
}

/** Seeds a data dir, sets the owner password, starts the built master on a free test port and logs in once. */
export async function startSeededMaster(label: string): Promise<SeededMaster> {
  const dir = mkdtempSync(join(process.env.VIBEM_E2E_TMP ?? tmpdir(), `vibem-e2e-${label}-`));
  const state = `${dir}.state.json`;
  const cleanup = () => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(state, { force: true });
  };
  try {
    const seed = spawnSync(process.execPath, [join(root, 'scripts/seed-ui.mjs'), dir], { encoding: 'utf8' });
    if (seed.status !== 0) throw new Error(`seed failed: ${seed.stderr}`);
    const main = join(root, 'packages/master/dist/main.js');
    const env = {
      ...process.env,
      VIBEM_DATA_DIR: dir,
      VIBEM_ROLE: 'master',
      VIBEM_SCHEDULER: '0',
      VIBEM_LOG_LEVEL: 'warn',
      // The seeded node never connects: it turns unreachable after a minute (tests rely on that), and after the
      // node-lost grace (default 10 min) its live runs and controller sessions would end `lost` while the suite still
      // runs, so later tests (the phone pass) would find them gone (VM-518). A day keeps the seed as it is.
      VIBEM_NODE_LOST_AFTER_S: '86400',
      // A test-only integration adapter (provider `fake`, no network) for the Integrations page (VM-1037).
      VIBEM_TESTING: '1',
      VIBEM_TEST_FAKE_INTEGRATIONS: '1',
    };
    const reset = spawnSync(process.execPath, [main, 'reset-password'], {
      env,
      input: `${PASSWORD}\n`,
      encoding: 'utf8',
    });
    if (reset.status !== 0) throw new Error(`reset-password failed: ${reset.stderr}`);
    const { base, port, proc, stderr } = await startMaster(env);
    let login: Response;
    try {
      login = await loginOwner(base, PASSWORD, {
        exited: () => proc.exitCode !== null || proc.signalCode !== null,
        stderr,
      });
    } catch (err) {
      await stopProcess(proc);
      throw err;
    }
    const cookies = login.headers.getSetCookie().map((c) => {
      const [pair] = c.split(';');
      const i = pair!.indexOf('=');
      return {
        name: pair!.slice(0, i),
        value: pair!.slice(i + 1),
        domain: '127.0.0.1',
        path: '/',
        expires: -1,
        httpOnly: true,
        secure: false,
        sameSite: 'Lax' as const,
      };
    });
    writeFileSync(state, JSON.stringify({ cookies, origins: [] }), { mode: 0o600 });
    return {
      base,
      port,
      state,
      async stop() {
        await stopProcess(proc);
        cleanup();
      },
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/** The timeout multiplier of this run (VM-560), set by e2e/playwright.config.ts in the main process. */
export const LOAD = Math.max(1, Number(process.env.VIBEM_E2E_LOAD) || 1);

/**
 * An explicit timeout (expect, expect.poll, toPass, locator and page waits, fixtures) is a budget for a test running
 * alone: stretched by the load like the defaults (VM-1215). `{ timeout: loadMs(20_000) }`; lint refuses a bare number
 * there (eslint.config.js, e2e files).
 */
export const loadMs = (ms: number): number => Math.round(ms * LOAD);

/**
 * Page-side request tracker (VM-560): counts the page's `fetch()` calls until their response arrives and the
 * `json()`/`text()`/… reads of a response until they finish, so `quiet()` knows when the data a screen asked for has
 * landed. Streams read with `body.getReader()` (live logs) count only until their headers arrive.
 */
const TRACKER = `(() => {
  if (window.__vmNet) return;
  // pending: what is in flight and since when, named when quiet() gives up (VM-756).
  const net = { inflight: 0, calm: 0, pending: new Map(), seq: 0 };
  window.__vmNet = net;
  const track = (p, what) => {
    net.inflight++;
    const id = ++net.seq;
    net.pending.set(id, { what, at: Date.now() });
    const done = () => { net.inflight--; net.pending.delete(id); };
    p.then(done, done);
    return p;
  };
  const urlOf = (a) => {
    const r = a[0];
    const url = typeof r === 'string' ? r : r instanceof URL ? r.href : (r && r.url) || '?';
    return ((a[1] && a[1].method) || (r && r.method) || 'GET') + ' ' + url;
  };
  const f = window.fetch;
  window.fetch = function (...a) { return track(f.apply(this, a), 'fetch ' + urlOf(a)); };
  for (const m of ['json', 'text', 'arrayBuffer', 'blob', 'formData']) {
    const o = Response.prototype[m];
    if (o) Response.prototype[m] = function () { return track(o.call(this), m + '() ' + this.url); };
  }
})();`;

/**
 * Waits until the page is quiet (VM-560) instead of sleeping a fixed time: no tracked fetch in flight and no finite
 * animation (drawer, dialog, toast transitions) running, over three animation frames in a row — enough for React to
 * render what the last response brought. Pages without the tracker (own contexts) only wait for animations. Bounded by
 * the expect timeout (scaled with the load); a page that never calms down fails with what is still busy.
 */
export async function quiet(page: Page, timeout = 8_000 * LOAD): Promise<void> {
  try {
    await page.waitForFunction(
      () => {
        const w = window as unknown as { __vmNet?: { inflight: number; calm: number }; __vmCalm?: number };
        const busy =
          (w.__vmNet?.inflight ?? 0) > 0 ||
          document.getAnimations().some((a) => {
            if (a.playState !== 'running') return false;
            const end = a.effect?.getComputedTiming().endTime;
            return typeof end === 'number' && Number.isFinite(end) && end <= 5_000;
          });
        w.__vmCalm = busy ? 0 : (w.__vmCalm ?? 0) + 1;
        return w.__vmCalm >= 3;
      },
      null,
      { polling: 'raf', timeout },
    );
  } catch (err) {
    const busy = await page
      .evaluate(() => {
        type Pending = Map<number, { what: string; at: number }>;
        const net = (window as unknown as { __vmNet?: { inflight: number; pending?: Pending } }).__vmNet;
        const running = document.getAnimations().filter((a) => a.playState === 'running');
        return {
          fetches: net?.inflight ?? 0,
          // Which requests and since when (VM-756), and which animations, so a flake names its cause.
          pending: [...(net?.pending?.values() ?? [])].map((p) => `${p.what} (${Date.now() - p.at} ms)`).slice(0, 10),
          animations: running.length,
          running: running
            .map((a) => {
              const t = (a.effect as KeyframeEffect | null)?.target;
              const name = (a as CSSAnimation).animationName ?? (a as CSSTransition).transitionProperty ?? 'animation';
              return `${name} on ${t ? `${t.tagName.toLowerCase()}.${String(t.className).slice(0, 60)}` : '?'}`;
            })
            .slice(0, 10),
        };
      })
      .catch(() => null);
    throw new Error(`page never got quiet: ${JSON.stringify(busy)}`, { cause: err });
  }
}

/** How often a fetch retries a reset connection (`ECONNRESET`, the only error Playwright's `maxRetries` retries). */
export const FETCH_RETRIES = 3;

/**
 * Fetches outside the browser retry a reset connection (VM-626): under load the master closes an idle keep-alive
 * socket just as Playwright reuses it, and the call failed with `ECONNRESET` (a route handler's fetch-through left the
 * page on `Loading…`; an `api()` read failed the test). Every handler of `page.route` gets a route whose `fetch`
 * defaults to `maxRetries`, and so does every `page.request` call. Writes retry too (VM-1377: a spec's `post()` after
 * a few idle seconds of UI steps hit the same reset): Playwright retries only `ECONNRESET`, which a reused keep-alive
 * socket gets when the server closed it while idle, before it read the request, so the write never reached the
 * master (browsers retry such requests the same way). A spec's own options win. Unrouting by URL works as before (the
 * wrapper keeps the URL).
 */
export function resilientFetches(page: Page): void {
  const route = page.route.bind(page);
  page.route = ((url, handler, options) =>
    route(
      url,
      (r, request) => {
        const fetch = r.fetch.bind(r);
        r.fetch = (opts) => fetch({ maxRetries: FETCH_RETRIES, ...opts });
        return handler(r, request);
      },
      options,
    )) as Page['route'];
  const api = page.request;
  for (const method of ['get', 'head', 'post', 'put', 'patch', 'delete', 'fetch'] as const) {
    const call = api[method].bind(api) as (url: unknown, opts?: object) => ReturnType<APIRequestContext['get']>;
    api[method] = ((url: unknown, opts?: object) => call(url, { maxRetries: FETCH_RETRIES, ...opts })) as never;
  }
}

export const test = base.extend<{ loadScaledTimeouts: void }, { seededMaster: SeededMaster }>({
  // Every page of the test's context tracks its requests for quiet() (VM-560).
  context: async ({ context }, use) => {
    await context.addInitScript(TRACKER);
    await use(context);
  },
  // Route handlers of a test end with it: a handler still waiting for route.fetch() when the page closes would fail
  // outside any test ("Response has been disposed") and fail the whole run (VM-560).
  page: async ({ page }, use) => {
    resilientFetches(page);
    await use(page);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  },
  // test.setTimeout() in a spec is a budget for running alone; under load it is stretched like the default (VM-560).
  loadScaledTimeouts: [
    // eslint-disable-next-line no-empty-pattern -- Playwright reads the fixture's dependencies from this pattern
    async ({}, use, testInfo) => {
      if (LOAD > 1) {
        const set = testInfo.setTimeout.bind(testInfo);
        testInfo.setTimeout = (ms: number) => set(ms > 0 ? Math.round(ms * LOAD) : ms);
      }
      await use();
    },
    { auto: true },
  ],
  seededMaster: [
    // eslint-disable-next-line no-empty-pattern -- Playwright reads the fixture's dependencies from this pattern
    async ({}, use, workerInfo) => {
      const m = await startSeededMaster(`w${workerInfo.parallelIndex}`);
      process.env.VIBEM_E2E_BASE = m.base;
      process.env.VIBEM_E2E_STATE = m.state;
      try {
        await use(m);
      } finally {
        await m.stop();
      }
    },
    { scope: 'worker', timeout: loadMs(90_000) },
  ],
  // The worker's owner login; specs that start their own master override it with an empty state.
  storageState: async ({ seededMaster }, use) => use(seededMaster.state),
});
