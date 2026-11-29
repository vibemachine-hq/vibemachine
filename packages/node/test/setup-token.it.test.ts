// Claude "Log in here" in real Docker with the mock claude (task 545):
//   VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/setup-token.it.test.ts
// The mock `claude setup-token` (tool version `mock` in the node data dir) draws the recorded pty screen inside
// util-linux `script` in a vibemachine-run:dev container, reads the code typed through the container's stdin and the
// pty (raw mode), and prints the token.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { NodeDataDir } from '../src/data-dir.js';
import { DockerRuntime } from '../src/docker/runtime.js';
import { SetupTokenLogins } from '../src/setup-token.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
let tmp: string | undefined;
afterAll(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

describe.skipIf(!enabled)('claude setup-token relay against Docker with the mock claude (task 545)', () => {
  it(
    'relays the URL, types the code through the pty, returns the token; a bad code ends the login',
    {
      timeout: 120_000,
    },
    async () => {
      tmp = await mkdtemp(join(tmpdir(), 'vibem-setup-token-it-'));
      const data = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
      await data.init();
      const kit = join(import.meta.dirname, '..', '..', 'agent-adapters', 'testkit', 'install.mjs');
      const toolDir = join(data.path('tools'), 'claude', 'mock');
      await mkdir(toolDir, { recursive: true });
      execFileSync('node', [kit, toolDir, 'claude']);
      await symlink('mock', join(data.path('tools'), 'claude', 'current'));
      const logins = new SetupTokenLogins({
        runtime: new DockerRuntime(),
        dataDir: data,
        image: 'vibemachine-run:dev',
        user: `${process.getuid!()}:${process.getgid!()}`,
        codeTimeoutMs: 20_000,
      });
      const id = '01M8A0000000000000000000ST';
      const prompt = await logins.start(id);
      expect(prompt.url).toMatch(/^https:\/\/claude\.com\/cai\/oauth\/authorize\?code=true&client_id=mock/);
      // The mock's token (`MOCK_SETUP_TOKEN` in testkit/claude.mjs).
      await expect(logins.code(id, 'mockcode#mockstate')).resolves.toEqual({
        token: `sk-ant-oat01-MOCK${'x'.repeat(60)}-mockAA`,
      });

      const bad = '01M8A0000000000000000000SB';
      await logins.start(bad);
      await expect(logins.code(bad, 'no-hash')).rejects.toMatchObject({
        code: 'bad_code',
        message: expect.stringContaining('Invalid code'),
      });
      expect(logins.pending).toBe(0);
    },
  );
});
