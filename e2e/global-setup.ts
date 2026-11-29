/**
 * Seeds a throwaway data dir, sets the owner password, starts the built master (role `master`, scheduler off) on a
 * free test port (3101–3119), logs in once and stores the session for the specs. Returns the teardown (stop the
 * master, remove the data dir).
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { freeTestPort } from '../packages/master/test/ports.js';

const root = resolve(import.meta.dirname, '..');
const PASSWORD = 'e2e-owner-password';

export default async function globalSetup(): Promise<() => Promise<void>> {
  const dir = mkdtempSync(join(process.env.VIBEM_E2E_TMP ?? tmpdir(), 'vibem-e2e-'));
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
  const port = await freeTestPort();
  const base = `http://127.0.0.1:${port}`;
  const master = spawn(process.execPath, [main], {
    env: { ...env, VIBEM_HOST: '127.0.0.1', VIBEM_PORT: String(port) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  master.stderr?.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (master.exitCode !== null) throw new Error(`master exited: ${stderr}`);
    const ok = await fetch(`${base}/api/v1/health`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) break;
    if (Date.now() > deadline) throw new Error(`master did not start: ${stderr}`);
    await new Promise((r) => setTimeout(r, 300));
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
  // Per-run path from playwright.config.ts (task 554).
  const state = process.env.VIBEM_E2E_STATE!;
  writeFileSync(state, JSON.stringify({ cookies, origins: [] }), { mode: 0o600 });
  process.env.VIBEM_E2E_BASE = base;
  return async () => {
    master.kill('SIGTERM');
    await new Promise((r) => (master.exitCode !== null ? r(null) : master.once('exit', r)));
    rmSync(dir, { recursive: true, force: true });
    rmSync(state, { force: true });
  };
}
