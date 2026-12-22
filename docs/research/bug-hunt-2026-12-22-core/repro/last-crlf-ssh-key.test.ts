// VM-2222: an OpenSSH private key with Windows line ends (CRLF) passes the key check (git/ssh.ts sshPrivateKeyProblem
// ignores white space), but openSshPrivateKey() (node ssh-key.ts) hands it on as it is, and ssh cannot load such a file
// ("error in libcrypto"). Expected: a key the check accepts works. SPEC "SSH remotes" / VM-833: the check names why a
// secret cannot be the remote's key; ssh-key.ts: the key is written so that every OpenSSH reads it.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { sshPrivateKeyProblem } from '../../../../packages/master/src/git/ssh.js';
import { withSshGit } from '../../../../packages/master/src/git/ssh-git.js';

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
        return Promise.resolve(String((err as { stderr: string }).stderr).replace(/"[^"]*"/, '<file>').trim());
      }
    },
  );

describe('VM-2222 an SSH key with Windows line ends', () => {
  it('control: the key with \\n is accepted and loads', async () => {
    expect(sshPrivateKeyProblem(lf)).toBeUndefined();
    expect(await load(lf)).toBe(pub);
  });
  it('the same key with \\r\\n is accepted, so it loads too', async () => {
    const crlf = lf.replace(/\n/g, '\r\n');
    expect(sshPrivateKeyProblem(crlf)).toBeUndefined();
    expect(await load(crlf)).toBe(pub);
  });
});
