// VM-2222: the node's own push after a run is refused for a marked fake token too, not only the agent's. For projects on a
// GitHub App and for SSH remotes the node pushes through the master's git proxy with its node token (VM-963, VM-1355),
// where the same check runs (`checkPush` in packages/master/src/git/receive-pack.ts), so the run's branch never reaches
// the git server. Same cause as git-push-check-ignores-marker.test.ts; here a real `git push` against the real proxy.
// Expected (VM-1310, "Wanted"): "The merge scan (and the push check, if it scans too) treats a line containing
// `secret-scan: allow` or `gitleaks:allow` as allowed".
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { startReadProxyStand, type ReadProxyStand } from '../../../../packages/master/test/read-proxy-stand.js';

const exec = promisify(execFile);
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
const git = async (cwd: string, ...args: string[]) => {
  try {
    await exec('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { env });
    return { code: 0, err: '' };
  } catch (e) {
    return { code: (e as { code?: number }).code ?? 1, err: (e as { stderr?: string }).stderr ?? '' };
  }
};
const RUN = '01RUN0000000000000000000001';
const BRANCH = `vibem/run-${RUN}`;
/** Built here, so this file holds no token shape. */
const TOKEN = `ghp_${'fake'.repeat(10)}`;
let tmp: string;
let stand: ReadProxyStand;

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-hunt-node-push-'));
  stand = await startReadProxyStand(join(tmp, 'git'), { shop: { workspace: 'shop-code' } }, { [RUN]: 'shop' });
});
afterEach(async () => {
  await stand.close();
  await rm(tmp, { recursive: true, force: true });
});

/** The push of one commit with this line, with the session's node token (as after a run). */
async function nodePush(line: string) {
  const t = stand.proxy.issueNode(RUN, 'p-shop', { branch: BRANCH });
  const url = stand.proxyUrl.replace('http://', `http://${t.username}:${t.token}@`);
  const dir = join(tmp, 'session');
  expect((await git(tmp, 'clone', '-q', `${url}/workspace.git`, dir)).err).toBe('');
  await git(dir, 'checkout', '-q', '-b', BRANCH);
  await writeFile(join(dir, 'auth.test.ts'), `${line}\n`);
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-q', '-m', 'test');
  const push = await git(dir, 'push', 'origin', 'HEAD');
  await rm(dir, { recursive: true, force: true });
  return { pushed: push.code === 0, err: push.err, audit: stand.pushes.at(-1) };
}

it("the node's push of a fake token on a marked line is accepted", async () => {
  const r = await nodePush(`const token = '${TOKEN}'; // secret-scan: allow (fake)`);
  expect(r.audit?.node).toBe(true);
  expect({ pushed: r.pushed, reason: r.audit?.reason }).toEqual({ pushed: true, reason: undefined });
});

it("control: the node's push of an unmarked token is refused, of an ordinary line accepted", async () => {
  expect((await nodePush(`const token = '${TOKEN}';`)).err).toContain('looks like a secret (rule github-token)');
  expect((await nodePush("const token = 'fake';")).pushed).toBe(true);
});
