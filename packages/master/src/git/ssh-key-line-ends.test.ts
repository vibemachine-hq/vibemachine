// VM-2500 (found by bug hunt VM-2222): an OpenSSH private key with Windows line ends passed the key check (git/ssh.ts
// sshPrivateKeyProblem ignores white space) but was written as it is, and ssh cannot load such a file ("error in
// libcrypto"). Expected (SPEC "SSH remotes", VM-833): a key the check accepts works.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { sshPrivateKeyProblem } from './ssh.js';
import { withSshGit } from './ssh-git.js';

const dir = mkdtempSync(join(tmpdir(), 'vibem-crlf-key-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', join(dir, 'k')]);
const lf = readFileSync(join(dir, 'k'), 'utf8');
const pub = readFileSync(join(dir, 'k.pub'), 'utf8').trim();

/** The public key OpenSSH reads from the key file the master gives to ssh. */
const load = (key: string) =>
  withSshGit(
    { dir: join(dir, 'work') } as never,
    { remote: 'git@git.example.com:shop/app.git', key, knownHosts: '' } as never,
    ({ work }) => {
      try {
        return Promise.resolve(
          execFileSync('ssh-keygen', ['-y', '-f', join(work, 'id_deploy')], { encoding: 'utf8', stdio: 'pipe' }).trim(),
        );
      } catch (err) {
        return Promise.resolve(
          String((err as { stderr: string }).stderr)
            .replace(/"[^"]*"/, '<file>')
            .trim(),
        );
      }
    },
  );

describe('an SSH key file as an editor saved it (VM-2500)', () => {
  it('control: the key with \\n is accepted and loads', async () => {
    expect(sshPrivateKeyProblem(lf)).toBeUndefined();
    expect(await load(lf)).toBe(pub);
  });
  it.each([
    ['\\r\\n', lf.replace(/\n/g, '\r\n')],
    ['a lone \\r', lf.replace(/\n/g, '\r')],
    ['a byte order mark', `\uFEFF${lf}`],
    ['indented lines', lf.replace(/^/gm, '  ')],
    ['trailing spaces', lf.replace(/\n/g, ' \n')],
    ['no last line end', lf.trim()],
  ])('the same key with %s is accepted, so it loads too', async (_what, key) => {
    expect(sshPrivateKeyProblem(key)).toBeUndefined();
    expect(await load(key)).toBe(pub);
  });
});
