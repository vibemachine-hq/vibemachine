/**
 * The e2e `test` (task VM-530): every Playwright worker gets its own seeded throwaway master (`scripts/seed-ui.mjs`,
 * role `master`, scheduler off) on a free test port (3101–3119) and its own owner login state, so workers run in
 * parallel without seeing each other's changes. The master starts with the first test that opens a page or a request
 * context (specs with their own master, like the setup wizard, override `storageState` and never start one) and stops
 * with the worker; a worker that restarts after a failure seeds a fresh one. Specs read the worker's master from
 * `VIBEM_E2E_BASE` and its login state from `VIBEM_E2E_STATE`, both set here in the worker process.
 */
import { test as base } from '@playwright/test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { freeTestPort } from '../packages/master/test/ports.js';

export { expect } from '@playwright/test';
export type { Page, Route, TestInfo, WebSocketRoute, WorkerInfo } from '@playwright/test';

const root = resolve(import.meta.dirname, '..');
const PASSWORD = 'e2e-owner-password';

export interface SeededMaster {
  base: string;
  port: number;
  /** Owner login state (Playwright storageState file) of this master. */
  state: string;
  stop(): Promise<void>;
}

async function waitHealthy(base: string, master: ChildProcess, stderr: () => string): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (master.exitCode !== null) throw new Error(`master exited: ${stderr()}`);
    const ok = await fetch(`${base}/api/v1/health`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) return;
    if (Date.now() > deadline) throw new Error(`master did not start: ${stderr()}`);
    await new Promise((r) => setTimeout(r, 300));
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
    };
    const reset = spawnSync(process.execPath, [main, 'reset-password'], {
      env,
      input: `${PASSWORD}\n`,
      encoding: 'utf8',
    });
    if (reset.status !== 0) throw new Error(`reset-password failed: ${reset.stderr}`);
    // Another worker (or a setup spec) may take the port between the check and the master's bind: try the next one.
    let master: ChildProcess | undefined;
    let base = '';
    let port = 0;
    for (let attempt = 0; ; attempt++) {
      port = await freeTestPort(port ? (port >= 3119 ? 3101 : port + 1) : undefined).catch((e: Error) => {
        throw new Error(
          `e2e: no free test port (3101–3119) for this worker's master (${e.message}); lower VIBEM_TEST_WORKERS`,
        );
      });
      base = `http://127.0.0.1:${port}`;
      const child = spawn(process.execPath, [main], {
        env: { ...env, VIBEM_HOST: '127.0.0.1', VIBEM_PORT: String(port) },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr?.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
      try {
        await waitHealthy(base, child, () => stderr);
        master = child;
        break;
      } catch (err) {
        if (child.exitCode === null) child.kill('SIGKILL');
        if (!/EADDRINUSE/.test(stderr) || attempt >= 5) throw err;
      }
    }
    const login = await fetch(`${base}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    if (!login.ok) throw new Error(`login failed: ${login.status} ${await login.text()}`);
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
    const proc = master;
    return {
      base,
      port,
      state,
      async stop() {
        if (proc.exitCode === null) {
          proc.kill('SIGTERM');
          await new Promise((r) => (proc.exitCode !== null ? r(null) : proc.once('exit', r)));
        }
        cleanup();
      },
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

export const test = base.extend<object, { seededMaster: SeededMaster }>({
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
    { scope: 'worker', timeout: 90_000 },
  ],
  // The worker's owner login; specs that start their own master override it with an empty state.
  storageState: async ({ seededMaster }, use) => use(seededMaster.state),
});
