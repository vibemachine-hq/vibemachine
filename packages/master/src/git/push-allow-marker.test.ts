// The push check honours the inline allow marker (task VM-2316), as the merge and mirror scans do since VM-1310: a fake
// secret on a line with `secret-scan: allow` or `gitleaks:allow` passes, any other is still refused.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { checkPush, SECRET_RULES, ZERO_SHA } from './receive-pack.js';

const tmp = mkdtempSync(join(tmpdir(), 'vibem-push-marker-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const git = (args: string[], input?: string) =>
  execFileSync('git', ['-C', tmp, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { env, input });
execFileSync('git', ['init', '-q', '-b', 'main', tmp], { env });
git(['commit', '-q', '-m', 'base', '--allow-empty']);

const TOKEN = `ghp_${'fake'.repeat(10)}`; // built here: the source holds no token shape
const MARK = 'secret-scan: allow (fake)';

/** The refusals of a push of one commit with this file. */
const push = async (content: string) => {
  writeFileSync(join(tmp, 'auth.test.ts'), content);
  git(['add', '.']);
  git(['commit', '-q', '-m', 'test', '--allow-empty']);
  const head = git(['rev-parse', 'HEAD']).toString().trim();
  const pack = git(['pack-objects', '--stdout', '--revs'], `${head}\n^${head}~1\n`);
  const commands = [{ old: ZERO_SHA, new: head, ref: 'refs/heads/vibem/run-1' }];
  const rules = { branch: 'vibem/run-1', maxBlobBytes: 1 << 20 };
  return [...(await checkPush({ commands, capabilities: [], pack }, rules)).values()];
};

it('a token without the marker is refused, and the refusal names the marker', async () => {
  const [reason] = await push(`const token = '${TOKEN}';\n`);
  expect(reason).toContain('auth.test.ts: looks like a secret (rule github-token)');
  expect(reason).toContain(MARK);
});

it('a fake token on a line with either marker is accepted', async () => {
  expect(await push(`const token = '${TOKEN}'; // ${MARK}\n`)).toEqual([]);
  expect(await push(`const token = '${TOKEN}'; // gitleaks:allow`)).toEqual([]);
});

it('a marked fake hides no other secret: on the next line, above it, or of another kind', async () => {
  const marked = `const fake = '${TOKEN}'; // ${MARK}\n`;
  const plain = `const real = '${TOKEN}';\n`;
  const aws = `const id = 'AKIA${'A1'.repeat(8)}';\n`;
  expect((await push(marked + plain)).join()).toContain('rule github-token');
  expect((await push(plain + marked)).join()).toContain('rule github-token');
  expect((await push(marked + aws)).join()).toContain('rule aws-access-key');
});

it('a private key is judged by its BEGIN line', async () => {
  const key = (before: string, body = '') =>
    `${before}\`-----BEGIN ${'PRIVATE'} KEY-----\n${'QUJD'.repeat(20)}${body}\n-----END ${'PRIVATE'} KEY-----\`;\n`;
  expect(await push(key(`/* ${MARK} */ const pem = `))).toEqual([]);
  expect((await push(`// ${MARK}\n${key('const pem = ')}`)).join()).toContain('rule private-key');
});

it('many matches on one long marked line are read once', async () => {
  const line = `${`'${TOKEN}',`.repeat(15_000)} // ${MARK}\n`;
  expect(await push(line)).toEqual([]);
  expect(SECRET_RULES.every((r) => !r.pattern.global)).toBe(true); // shared patterns keep no position
});
