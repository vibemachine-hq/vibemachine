// The real `vibem-node run` process (built bin) must keep retrying while the master is unreachable — at startup and
// after a master restart (task 30 acceptance, SPEC §3.3 reconnect with backoff). Found by testing session 2026-11-25
// (11): the daemon exited with code 13 ("unsettled top-level await") on the first failed connect, because nothing
// kept the event loop alive while the WebSocket handshake failed. The in-process e2e tests don't see it (vitest keeps
// the loop alive), hence this test of the built bin.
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
  (existsSync(bin) ? it : it.skip)(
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
        // Wait for the retry itself (connect → waiting → connecting again, ~1 s backoff), not a fixed window: on a
        // loaded node the bin may need seconds to start (VM-2164). The ceiling only bounds a daemon that never retries.
        const connects = () => output.match(/state connecting/g)?.length ?? 0;
        let retried: () => void = () => undefined;
        const twice = new Promise<'retried'>((resolve) => (retried = () => resolve('retried')));
        const collect = (d: Buffer) => {
          output += d.toString();
          if (connects() >= 2) retried();
        };
        child.stdout.on('data', collect);
        child.stderr.on('data', collect);
        const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
        let ceiling: NodeJS.Timeout | undefined;
        const result = await Promise.race([
          exited,
          twice,
          new Promise<'no retry'>((r) => (ceiling = setTimeout(() => r('no retry'), 25_000))),
        ]);
        clearTimeout(ceiling);
        child.kill('SIGTERM');
        const code = await exited;
        // It retried while alive (an exit first resolves with the exit code) and stops cleanly on SIGTERM.
        expect(result, output).toBe('retried');
        expect(connects(), output).toBeGreaterThanOrEqual(2);
        expect(code, output).toBe(0);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    40_000,
  );
});
