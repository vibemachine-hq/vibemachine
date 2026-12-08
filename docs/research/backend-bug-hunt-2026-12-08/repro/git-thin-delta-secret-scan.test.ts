/**
 * Repro (VM-1223 bug hunt, git): the push secret scan (VM-806) only scans the literal inserts of a thin delta, never
 * the file the delta produces. `git push` sends thin packs: a file the receiver already has (here a dotenv file with a
 * multi-line key template: the BEGIN/END lines) is sent as a delta that copies the unchanged lines from the base and inserts only the new ones.
 * When the secret shape needs a part that is copied (the `-----BEGIN … PRIVATE KEY-----` header), the private key the
 * run filled in passes the push checks and reaches the upstream.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { checkPush, parsePack, parseReceivePack } from '../../../../packages/master/src/git/receive-pack.js';

const tmp = mkdtempSync(join(tmpdir(), 'vibem-repro-thin-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const git = (cwd: string, args: string[], input?: string) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { env, input });
const text = (cwd: string, ...args: string[]) => git(cwd, args).toString().trim();

it('a private key filled into a key template the receiver has is refused by the push checks', () => {
  const repo = join(tmp, 'r');
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env });
  mkdirSync(join(repo, 'deploy'));
  const begin = '-----BEGIN OPENSSH PRIVATE KEY-----';
  const end = '-----END OPENSSH PRIVATE KEY-----';
  // A dotenv file on main with a multi-line key template (no secret: header and footer only) among other settings.
  const settings = Array.from({ length: 60 }, (_, i) => `SETTING_${i}=value number ${i} of the deploy configuration`);
  const file = (key: string) =>
    [...settings.slice(0, 30), `DEPLOY_KEY="${begin}`, key, `${end}"`, ...settings.slice(30)].join('\n') + '\n';
  writeFileSync(join(repo, 'deploy', '.env.deploy'), file('PASTE THE DEPLOY KEY HERE'));
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'template']);
  const base = text(repo, 'rev-parse', 'HEAD');
  // The run fills in a (fake) key body: 6 lines of 70 base64 characters.
  const body = Array.from({ length: 6 }, (_, i) => `b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW${i}`)
    .join('\n');
  writeFileSync(join(repo, 'deploy', '.env.deploy'), file(body));
  git(repo, ['commit', '-q', '-am', 'fill in the key']);
  const head = text(repo, 'rev-parse', 'HEAD');

  // The whole file has the secret shape (a non-thin pack is refused).
  const full = git(repo, ['pack-objects', '--stdout', '--revs'], `${head}\n`);
  const pkt = (s: string) => `${(s.length + 4).toString(16).padStart(4, '0')}${s}`;
  const req = (pack: Buffer, old: string) =>
    parseReceivePack(
      Buffer.concat([Buffer.from(`${pkt(`${old} ${head} refs/heads/vibem/run-1\0report-status\n`)}0000`), pack]),
    );
  const rules = { branch: 'vibem/run-1', maxBlobBytes: 1 << 20 };
  expect([...checkPush(req(full, '0'.repeat(40)), rules).values()][0]).toMatch(/private-key/);

  // What `git push` sends when the receiver has `base`: a thin pack, the key file a delta on the template.
  const thinPack = git(repo, ['pack-objects', '--stdout', '--revs', '--thin'], `${head}\n^${base}\n`);
  const parsed = parsePack(thinPack);
  expect(parsed.thin.length).toBeGreaterThan(0); // the file really travels as a thin delta
  const refused = checkPush(req(thinPack, base), rules);
  expect([...refused.values()][0] ?? 'accepted').toMatch(/looks like a secret \(rule private-key\)/);
});
