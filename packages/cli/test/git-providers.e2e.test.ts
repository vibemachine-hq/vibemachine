// CLI git providers (task 412, decision 59): vibem git provider ls|add|set|test|default|rm, vibem project new
// --git-provider, against a test master with a provider registry.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster({ providers: true });
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
}

describe('vibem git provider', () => {
  it('ls, add --default, project new on the default and with --git-provider, set, default, rm', async () => {
    const ls = await vibem(['git', 'provider', 'ls']);
    expect(ls.code, ls.err).toBe(0);
    expect(ls.out).toMatch(/\* builtin\s+builtin\s+—\s+0 projects\s+\S+\s+env/);
    expect(ls.out).toMatch(/ {2}none\s+none\s+—\s+0 projects\s+remotes only\s+env/);

    expect((await vibem(['git', 'provider', 'add', 'home', '--url', 'http://gitea.lan:3000'])).code).toBe(2);
    const add = await vibem([
      'git',
      'provider',
      'add',
      'home',
      '--url',
      'http://gitea.lan:3000',
      '--token-secret',
      'GITEA_HOME',
      '--default',
    ]);
    expect(add.code, add.err).toBe(0);
    expect(add.out).toBe('added git provider home (http://gitea.lan:3000), the default');

    // An explicit provider for a new project (the default Gitea is not reachable from tests).
    const p = await vibem(['project', 'new', 'Shop', '--git-provider', 'builtin']);
    expect(p.code, p.err).toBe(0);
    expect((await vibem(['project', 'show', 'shop'])).out).toMatch(/git provider:\s+builtin/);
    expect((await vibem(['git', 'provider', 'ls'])).out).toMatch(/ {2}builtin\s+builtin\s+—\s+1 project\b/);

    expect((await vibem(['git', 'provider', 'set', 'home', '--owner', 'team'])).out).toBe('home: version 3');
    expect((await vibem(['git', 'provider', 'set', 'builtin', '--owner', 'x'])).code).toBe(1); // env provider
    expect((await vibem(['git', 'provider', 'rm', 'home'])).err).toMatch(/default provider/);
    expect((await vibem(['git', 'provider', 'default', 'builtin'])).out).toBe(
      'builtin is the default git provider for new projects',
    );
    expect((await vibem(['git', 'provider', 'rm', 'home'])).out).toBe('removed git provider home');
    const test = await vibem(['git', 'provider', 'test', 'builtin']);
    expect(test.out).toMatch(/^ok builtin/);
  });
});
