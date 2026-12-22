// VM-2222: the check of an agent's `git push` refuses a fake secret although its line carries the marker
// `secret-scan: allow (fake)`, which the platform's own run prompt tells agents to write. The other two scans (merge
// scan and mirror scan) honour it since VM-1310; `findSecret` in packages/master/src/git/receive-pack.ts looks at the
// whole blob and never at the line. Expected: a marked line is skipped here too, an unmarked one is still refused.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { checkPush, ZERO_SHA } from '../../../../packages/master/src/git/receive-pack.js';

const tmp = mkdtempSync(join(tmpdir(), 'vibem-push-marker-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const git = (args: string[], input?: string) =>
  execFileSync('git', ['-C', tmp, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { env, input });
execFileSync('git', ['init', '-q', '-b', 'main', tmp], { env });
git(['commit', '-q', '-m', 'base', '--allow-empty']);

/** The verdict on a push of one commit with this file, and nothing before it. The token is built here: the source holds no token shape. */
const push = (line: (token: string) => string) => {
  writeFileSync(join(tmp, 'auth.test.ts'), `${line(`ghp_${'fake'.repeat(10)}`)}\n`);
  git(['add', '.']);
  git(['commit', '-q', '-m', 'test', '--allow-empty']);
  const head = git(['rev-parse', 'HEAD']).toString().trim();
  const pack = git(['pack-objects', '--stdout', '--revs'], `${head}\n^${head}~1\n`);
  const ref = 'refs/heads/vibem/run-1';
  return [
    ...checkPush(
      { commands: [{ old: ZERO_SHA, new: head, ref }], capabilities: [], pack } as never,
      { branch: 'vibem/run-1', maxBlobBytes: 1 << 20 },
    ).values(),
  ];
};

it('control: a token without the marker is refused', () => {
  expect(push((t) => `const token = '${t}';`).join()).toContain('looks like a secret (rule github-token)');
});

it('a fake token on a line with the marker is accepted, as in the merge scan and the mirror scan', () => {
  expect(push((t) => `const token = '${t}'; // secret-scan: allow (fake)`)).toEqual([]);
});
