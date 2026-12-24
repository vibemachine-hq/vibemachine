// VM-2400 (found by bug hunt VM-2222): git credentials with a backslash (a domain login `CORP\alice`, a generated
// password) reached the remote changed: the credential helpers printed them with `echo`, which dash (/bin/sh in our
// images) interprets. They must arrive as stored (SPEC §17.33).
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { credentialArgs } from './mirrors.js';
import { gitLsRemote } from './poll.js';
import { parseCredential } from './remote-creds.js';
import { listenOnTestPort } from '../../test/ports.js';
import { credentialHelperScript, nodeCredentials } from '../../../node/src/workspace.js';

const CASES = {
  'control: no backslash': parseCredential('alice:fake-pass-not-real'), // secret-scan: allow (fake)
  'a domain user': parseCredential('CORP\\alice:fake-pass-not-real'), // secret-scan: allow (fake)
  'a password with \\\\n and \\\\c': parseCredential('alice:fake\\not\\copied'), // secret-scan: allow (fake)
};

let server: Server | undefined;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

/** What a git server is sent as Basic login by the poller's (and the access test's) `git ls-remote`. */
async function sentByLsRemote(c: { username: string; password: string }): Promise<string> {
  let sent = '';
  const port = await listenOnTestPort((p) => {
    server = createServer((req, res) => {
      const auth = req.headers.authorization;
      if (auth) sent = Buffer.from(auth.replace(/^Basic /, ''), 'base64').toString();
      res.writeHead(401, { 'www-authenticate': 'Basic realm="git"', connection: 'close' }).end();
    });
    return new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(p, '127.0.0.1', resolve);
    });
  });
  await gitLsRemote(`http://127.0.0.1:${port}/r.git`, c).catch(() => undefined);
  return sent;
}

/** What git gets from an inline helper (`git credential fill`). */
function filled(args: string[], env: Record<string, string>): string {
  const out = execFileSync('git', [...args, 'credential', 'fill'], {
    input: 'protocol=https\nhost=git.example.com\n\n',
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      ...env,
    },
  });
  const field = (k: string) => new RegExp(`^${k}=(.*)$`, 'm').exec(out)?.[1] ?? '';
  return `${field('username')}:${field('password')}`;
}

describe('git credentials reach the remote as they are stored', () => {
  for (const [name, c] of Object.entries(CASES)) {
    const want = `${c.username}:${c.password}`;
    it(`master, ls-remote (access test, poller, branch list): ${name}`, async () => {
      expect(await sentByLsRemote(c)).toBe(want);
    });
    it(`master, mirror push: ${name}`, () => {
      const { args, env } = credentialArgs(c);
      expect(filled(args, env)).toBe(want);
    });
    it(`node, clone and push: ${name}`, () => {
      const { args, env } = nodeCredentials({
        username: c.username,
        token: c.password,
        origin: 'https://git.example.com',
      } as never);
      expect(filled(args, env)).toBe(want);
    });
    it(`the session's helper script: ${name}`, () => {
      const script = credentialHelperScript(['https://git.example.com/a/b.git'], 'https://git.example.com');
      const out = execFileSync('sh', ['-c', script, 'git-credential-vibem', 'get'], {
        input: 'protocol=https\nhost=git.example.com\npath=a/b.git\n\n',
        encoding: 'utf8',
        env: { PATH: process.env.PATH, VIBEM_GIT_USER: c.username, VIBEM_GIT_TOKEN: c.password },
      });
      expect(out).toBe(`username=${c.username}\npassword=${c.password}\n`);
    });
  }
});
