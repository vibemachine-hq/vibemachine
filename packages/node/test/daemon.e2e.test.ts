// The real `vibem-node run` process (built bin) must keep retrying while the master is unreachable — at startup and
// after a master restart (task 30 acceptance, SPEC §3.3 reconnect with backoff). Found by testing session 2026-11-25
// (11): the daemon exits with code 13 ("unsettled top-level await") on the first failed connect, because nothing
// keeps the event loop alive while the WebSocket handshake fails. The in-process e2e tests don't see it (vitest keeps
// the loop alive).
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { freeTestPort } from '../../master/test/ports.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));

describe('vibem-node run daemon (task 30)', () => {
  // Expected to fail until the reconnect loop keeps the process alive (task 30 reopened).
  (existsSync(bin) ? it.fails : it.skip)(
    'keeps retrying while the master is down instead of exiting',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'vibem-node-daemon-'));
      try {
        // A port in the test range with nothing listening on it: every connect fails.
        const port = await freeTestPort(3117);
        const config = join(dir, 'node.json');
        await writeFile(
          config,
          JSON.stringify({ master: `http://127.0.0.1:${port}`, name: 'n', node_id: 'x', token: 'vbm_test' }),
          { mode: 0o600 },
        );
        const child = spawn(process.execPath, [bin, 'run'], {
          env: { ...process.env, VIBEM_NODE_CONFIG: config },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let output = '';
        child.stdout.on('data', (d: Buffer) => (output += d.toString()));
        child.stderr.on('data', (d: Buffer) => (output += d.toString()));
        const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
        const result = await Promise.race([exited, new Promise<'alive'>((r) => setTimeout(() => r('alive'), 4000))]);
        child.kill('SIGTERM');
        await exited;
        expect(result, output).toBe('alive');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    15_000,
  );
});
