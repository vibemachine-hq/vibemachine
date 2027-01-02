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

async function vibem(argv: string[], stdin?: string) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner }, ...(stdin !== undefined ? { stdin } : {}) });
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
    expect((await vibem(['secret', 'set', 'GITEA_HOME'], 'hand-made-token\n')).code).toBe(0);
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
    expect(add.out).toBe(
      'added git provider home (http://gitea.lan:3000), the default\ntoken stored in vault as GITEA_HOME',
    );

    // An explicit provider for a new project (the default Gitea is not reachable from tests).
    const p = await vibem(['project', 'new', 'Shop', '--git-provider', 'builtin']);
    expect(p.code, p.err).toBe(0);
    expect((await vibem(['project', 'show', 'shop'])).out).toMatch(/git provider:\s+builtin/);
    expect((await vibem(['git', 'provider', 'ls'])).out).toMatch(/ {2}builtin\s+builtin\s+—\s+1 project\b/);

    expect((await vibem(['git', 'provider', 'set', 'home', '--owner', 'team'])).out).toBe('home: version 2');
    expect((await vibem(['git', 'provider', 'set', 'builtin', '--owner', 'x'])).code).toBe(1); // env provider
    expect((await vibem(['git', 'provider', 'rm', 'home'])).err).toMatch(/global default \(repo_host\)/);
    expect((await vibem(['git', 'provider', 'default', 'builtin'])).out).toBe(
      'builtin is the default git provider for new projects',
    );
    expect((await vibem(['git', 'provider', 'rm', 'home'])).out).toBe('removed git provider home');
    const test = await vibem(['git', 'provider', 'test', 'builtin']);
    expect(test.out).toMatch(/^ok builtin/);
  });

  it('set --name renames: the new name is listed, the old name works with a hint (VM-46)', async () => {
    expect((await vibem(['secret', 'set', 'GITEA_R'], 'hand-made-token\n')).code).toBe(0);
    const url = ['--url', 'http://gitea-r.lan', '--token-secret', 'GITEA_R'];
    expect((await vibem(['git', 'provider', 'add', 'home-gitea', ...url])).code).toBe(0);
    expect((await vibem(['git', 'provider', 'set', 'home-gitea', '--name', 'gitea'])).err).toMatch(/reserved/);
    const r = await vibem(['git', 'provider', 'set', 'home-gitea', '--name', 'gitea-home']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/^renamed home-gitea → gitea-home: version \d+$/);
    expect((await vibem(['git', 'provider', 'ls'])).out).toMatch(/ {2}gitea-home\s+gitea\s/);
    const old = await vibem(['git', 'provider', 'set', 'home-gitea', '--owner', 'team']);
    expect(old.code, old.err).toBe(0);
    expect(old.out).toMatch(/^gitea-home: version/);
    // The deprecated command's one warning line (VM-819), then the rename note.
    expect(old.err).toMatch(
      /^warning: deprecated: vibem git provider set .*\nnote: git provider home-gitea was renamed to gitea-home/,
    );
  });

  it('--token - reads the token from stdin into an auto-created secret; set rotates it; rm --delete-secret (VM-65)', async () => {
    const token = 'pasted-token-0123456789abcdef';
    // Never the value itself on the command line.
    const literal = await vibem(['git', 'provider', 'add', 'g2', '--url', 'https://g2.lan', '--token', token]);
    expect(literal.code).toBe(2);
    expect(literal.err).toMatch(/never the value itself/);
    const both = ['--token', '-', '--token-secret', 'GITEA_HOME'];
    expect((await vibem(['git', 'provider', 'add', 'g2', '--url', 'https://g2.lan', ...both], token)).code).toBe(2);

    const add = await vibem(['git', 'provider', 'add', 'g2', '--url', 'https://g2.lan', '--token', '-'], `${token}\n`);
    expect(add.code, add.err).toBe(0);
    expect(add.out).toBe('added git provider g2 (https://g2.lan)\ntoken stored in vault as GITEA_TOKEN_G2_LAN');
    expect(add.out).not.toContain(token);
    const ls = await vibem(['secret', 'ls']);
    expect(ls.out).toMatch(/GITEA_TOKEN_G2_LAN\s+v1\s+global\s+used by integration g2\s+auto/);

    const set = await vibem(['git', 'provider', 'set', 'g2', '--token', '-'], 'rotated-token-0123456789');
    expect(set.code, set.err).toBe(0);
    expect((await vibem(['secret', 'ls'])).out).toMatch(/GITEA_TOKEN_G2_LAN\s+v2\s/);

    expect((await vibem(['secret', 'cleanup', '--dry-run'])).out).toBe('no unused auto-created secrets');
    const rm = await vibem(['git', 'provider', 'rm', 'g2', '--delete-secret']);
    expect(rm.code, rm.err).toBe(0);
    expect(rm.out).toBe('removed git provider g2\ndeleted secret GITEA_TOKEN_G2_LAN');
    expect((await vibem(['secret', 'ls'])).out).not.toContain('GITEA_TOKEN_G2_LAN');
  });

  it('add --kind github|gitlab: default URLs, auto-named token secrets, listed with their kind (VM-16)', async () => {
    const gh = await vibem(
      ['git', 'provider', 'add', 'gh', '--kind', 'github', '--token', '-'],
      'ghp_0123456789abcdef\n',
    );
    expect(gh.code, gh.err).toBe(0);
    expect(gh.out).toBe(
      'added github provider gh (https://github.com)\ntoken stored in vault as GITHUB_TOKEN_GITHUB_COM',
    );
    const gl = await vibem(
      ['git', 'provider', 'add', 'gl', '--kind', 'gitlab', '--owner', 'team/sub', '--token', '-'],
      'glpat-0123456789abcdef\n',
    );
    expect(gl.code, gl.err).toBe(0);
    expect(gl.out).toMatch(/^added gitlab provider gl \(https:\/\/gitlab\.com\)/);
    const ls = (await vibem(['git', 'provider', 'ls'])).out;
    expect(ls).toMatch(/ {2}gh\s+github\s+https:\/\/github\.com\s/);
    expect(ls).toMatch(/ {2}gl\s+gitlab\s+https:\/\/gitlab\.com\s/);
    expect((await vibem(['git', 'provider', 'add', 'bb', '--kind', 'bitbucket', '--token', '-'], 'x\n')).code).toBe(2);
    expect((await vibem(['git', 'provider', 'rm', 'gh', '--delete-secret'])).code).toBe(0);
    expect((await vibem(['git', 'provider', 'rm', 'gl', '--delete-secret'])).code).toBe(0);
  });

  it('rm --help lists --delete-secret (VM-91)', async () => {
    const help = await vibem(['git', 'provider', 'rm', '--help']);
    expect(help.code).toBe(0);
    expect(help.out).toMatch(/^ {6}--delete-secret {2,}also delete its token secret/m);
  });

  it('repo add --credential-value - stores a pasted credential as REPO_<PROJECT>_<REPO> (VM-68)', async () => {
    expect((await vibem(['project', 'new', 'Cred', '--git-provider', 'builtin'])).code).toBe(0);
    const bad = await vibem([
      'repo',
      'add',
      'lib',
      '-p',
      'cred',
      '--remote',
      'https://g.test/lib.git',
      '--credential-value',
      'u:p',
    ]);
    expect(bad.code).toBe(2);
    const add = await vibem(
      ['repo', 'add', 'lib', '-p', 'cred', '--remote', 'https://g.test/lib.git', '--credential-value', '-'],
      'bob:pasted-0123456789\n',
    );
    expect(add.code, add.err).toBe(0);
    expect(add.out).not.toContain('pasted-0123456789');
    expect((await vibem(['secret', 'ls'])).out).toMatch(/REPO_CRED_LIB\s+v1\s+global\s+used by repo cred\/lib\s+auto/);
    const set = await vibem(['repo', 'set', 'lib', '-p', 'cred', '--credential-value', '-'], 'bob:rotated-0123456789');
    expect(set.code, set.err).toBe(0);
    expect((await vibem(['secret', 'ls'])).out).toMatch(/REPO_CRED_LIB\s+v2\s/);
  });
});
