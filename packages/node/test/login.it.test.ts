// Device login in real Docker with the mock codex (task 281):
//   VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/login.it.test.ts
// The mock `codex login --device-auth` (tool version `mock` in the node data dir) prints URL + code, then writes
// auth.json into CODEX_HOME — the account directory mounted read-write into a vibemachine-run:dev container.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AccountLocks, NodeDataDir } from '../src/data-dir.js';
import { DockerRuntime } from '../src/docker/runtime.js';
import { AccountLogin, type LoginOutcome } from '../src/login.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
let tmp: string | undefined;
afterAll(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

describe.skipIf(!enabled)('AccountLogin against Docker with the mock codex (task 281)', () => {
  it('relays URL + code and the login writes auth.json into the account directory', { timeout: 120_000 }, async () => {
    tmp = await mkdtemp(join(tmpdir(), 'vibem-login-it-'));
    const data = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
    await data.init();
    const kit = join(import.meta.dirname, '..', '..', 'agent-adapters', 'testkit', 'install.mjs');
    const toolDir = join(data.path('tools'), 'codex', 'mock');
    await mkdir(toolDir, { recursive: true });
    execFileSync('node', [kit, toolDir, 'codex']);
    await symlink('mock', join(data.path('tools'), 'codex', 'current'));
    const login = new AccountLogin({
      runtime: new DockerRuntime(),
      dataDir: data,
      locks: new AccountLocks(data.path('locks')),
      image: 'vibemachine-run:dev',
      user: `${process.getuid!()}:${process.getgid!()}`,
    });
    const outcomes: LoginOutcome[] = [];
    const prompt = await login.start('01M8A0000000000000000000LG', 'codex', (o) => outcomes.push(o));
    expect(prompt).toMatchObject({ url: 'https://auth.openai.com/codex/device', code: 'MOCK-4F2K9' });
    const end = Date.now() + 60_000;
    while (outcomes.length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
    expect(outcomes).toEqual([{ ok: true }]);
    const auth = JSON.parse(
      await readFile(join(data.accountDir('01M8A0000000000000000000LG'), 'codex', 'auth.json'), 'utf8'),
    ) as { tokens: object };
    expect(auth.tokens).toBeTruthy();
  });
});
