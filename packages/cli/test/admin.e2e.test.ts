// CLI e2e (task 194): project, repo, config, token and secret commands against a real test master.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { argon2idHasher } from '../../master/src/auth/index.js';
import { main } from '../src/index.js';
import { parseDuration } from '../src/commands/admin.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
});
afterAll(async () => {
  await m.close();
});

async function vibem(
  argv: string[],
  opts: { stdin?: string; env?: Record<string, string>; answers?: string[]; files?: Record<string, string> } = {},
) {
  const io = fakeIO({
    env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, ...opts.env },
    ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
  });
  for (const [path, content] of Object.entries(opts.files ?? {})) io.files.set(path, { content, mode: undefined });
  // A terminal (VM-2176): each question takes the next answer.
  const answers = opts.answers;
  const asked: string[] = [];
  if (answers) {
    io.prompt = (q: string) => {
      asked.push(q);
      return Promise.resolve(answers.shift() ?? '');
    };
  }
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr, io, asked };
}

describe('vibem project', () => {
  it('new, ls, show, set, pause/resume with compact lines and --json', async () => {
    const created = await vibem(['project', 'new', 'Sync Music', '-d', 'Music sync app']);
    expect(created.code).toBe(0);
    expect(created.out[0]).toMatch(/^created sync-music {2}SM {2}active {2}P\d {2}Sync Music$/);
    await vibem(['project', 'new', 'Other App']);
    const ls = await vibem(['project', 'ls']);
    // Other tests of this file add projects too (one master per file).
    expect(ls.out.map((l) => l.split('  ')[0])).toEqual(expect.arrayContaining(['other-app', 'sync-music']));
    const filtered = await vibem(['project', 'ls', '--filter', 'slug=other-app', '--json']);
    expect((JSON.parse(filtered.out.join('\n')) as { items: { slug: string }[] }).items.map((p) => p.slug)).toEqual([
      'other-app',
    ]);
    const show = await vibem(['project', 'show', 'sync-music']);
    expect(show.out).toContain('description: Music sync app');
    // --project default from the environment (as inside a run).
    const env = await vibem(['project', 'show'], { env: { VIBEM_PROJECT: 'other-app' } });
    expect(env.out[0]).toBe('project: Other App (other-app)');
    const set = await vibem(['project', 'set', 'sync-music', '--priority', '2', '--dod', '-'], {
      stdin: 'All green.\n',
    });
    expect(set.code).toBe(0);
    expect((await vibem(['project', 'show', 'sync-music'])).out).toContain('definition of done: All green.');
    expect((await vibem(['project', 'pause', 'sync-music'])).out[0]).toMatch(/paused/);
    expect((await vibem(['project', 'resume', '-p', 'sync-music'])).out[0]).toMatch(/active/);
    const stale = await vibem(['project', 'set', 'sync-music', '--name', 'X', '--if-version', '1']);
    expect(stale.code).toBe(1);
    expect(stale.err.join('\n')).toMatch(/version_conflict[\s\S]*current version: \d+/);
    expect((await vibem(['project', 'set', 'sync-music'])).code).toBe(2);
    expect((await vibem(['project', 'show'])).code).toBe(2);
  });

  it('workshops (task 328): new --workshop [--chat], kind in ls/show, promote once', async () => {
    const created = await vibem(['project', 'new', 'TCL TV', '--workshop']);
    expect(created.code).toBe(0);
    expect(created.out[0]).toMatch(/^created tcl-tv {2}\S+ {2}active {2}P\d {2}workshop {2}TCL TV$/);
    expect((await vibem(['project', 'show', 'tcl-tv'])).out).toContain('kind: workshop');
    expect((await vibem(['project', 'new', 'Empty', '--workshop', '--chat', ' '])).code).toBe(2);
    // Quick create: the project exists even when its first chat cannot start (no node in this test master).
    const quick = await vibem(['project', 'new', 'Tablet', '--workshop', '--chat', 'debloat it']);
    expect(quick.code, quick.err.join('\n')).toBe(1);
    expect((await vibem(['project', 'show', 'tablet'])).out).toContain('kind: workshop');
    // Task 444: the failure names the created slug and the retry; running it again does not create `tablet-2`.
    expect(quick.err[0]).toMatch(/^created tablet {2}/);
    expect(quick.err[1]).toBe('vibem: its first chat did not start — retry: vibem chat new -p tablet "<text>"');
    const retry = await vibem(['project', 'new', 'tablet', '--workshop', '--chat', 'debloat it']);
    expect(retry.code).toBe(1);
    expect(retry.err[0]).toMatch(/already exists \(tablet\) — open a chat in it: vibem chat new -p tablet/);
    const slugs = (await vibem(['project', 'ls'])).out.map((l) => l.split('  ')[0] ?? '');
    expect(slugs.filter((s) => s.startsWith('tablet'))).toEqual(['tablet']);
    const promoted = await vibem(['project', 'promote', 'tcl-tv']);
    expect(promoted.out[0]).toMatch(/^promoted tcl-tv {2}\S+ {2}active {2}P\d {2}TCL TV$/);
    expect((await vibem(['project', 'show', 'tcl-tv'])).out).toContain('kind: product');
    const again = await vibem(['project', 'promote', 'tcl-tv']);
    expect(again.code).toBe(1);
    expect(again.err.join('\n')).toMatch(/invalid_transition/);
  });
});

describe('vibem repo', () => {
  it('add, ls, show, set, rm', async () => {
    await vibem(['project', 'new', 'Repo Proj']);
    const add = await vibem(['repo', 'add', 'lib', '-p', 'repo-proj', '--push-allow', 'gitea', '--readonly']);
    expect(add.code).toBe(0);
    expect(add.out[0]).toMatch(/^added lib {2}code {2}lib {2}main {2}readonly {2}http:\/\/git\.fake\//);
    const ls = await vibem(['repo', 'ls', '-p', 'repo-proj']);
    expect(ls.out.map((l) => l.split('  ')[0])).toEqual(['workspace', 'lib']);
    expect((await vibem(['repo', 'set', 'lib', '-p', 'repo-proj', '--no-readonly', '--merge-to', 'dev'])).code).toBe(0);
    const show = await vibem(['repo', 'show', 'lib', '-p', 'repo-proj']);
    expect(show.out).toContain('merge to: dev');
    expect(show.out.some((l) => l.startsWith('readonly'))).toBe(false);
    expect(show.out).toContain('push allow: gitea');
    const bad = await vibem(['repo', 'add', 'x.git', '-p', 'repo-proj']);
    expect(bad.code).toBe(1);
    expect(bad.err[0]).toMatch(/validation_failed/);
    expect((await vibem(['repo', 'rm', 'lib', '-p', 'repo-proj'])).out).toEqual(['removed lib']);
  });

  it('add --remote-name --visibility names the repo at the host; a taken name and an unknown host change nothing (VM-3117)', async () => {
    await vibem(['project', 'new', 'Host Proj']);
    const p = ['-p', 'host-proj'];
    const add = await vibem(['repo', 'add', 'port', ...p, '--remote-name', 'my-port', '--visibility', 'private']);
    expect(add.code, add.err.join('\n')).toBe(0);
    expect(add.out[0]).toContain('/my-port.git');
    const taken = await vibem(['repo', 'add', 'port2', ...p, '--remote-name', 'my-port']);
    expect(taken.code).toBe(1);
    expect(taken.err[0]).toContain('already exists');
    const nowhere = await vibem(['repo', 'add', 'port3', ...p, '--host', 'nowhere']);
    expect(nowhere.code).toBe(1);
    const ls = await vibem(['repo', 'ls', ...p]);
    expect(ls.out.map((l) => l.split('  ')[0])).toEqual(['workspace', 'port']);
  });

  it('settings: CI permissions, variables, secrets and a ruleset from JSON (VM-3189)', async () => {
    await vibem(['project', 'new', 'Host Set']);
    const p = ['-p', 'host-set'];
    expect((await vibem(['repo', 'add', 'app', ...p, '--remote-name', 'my-set'])).code).toBe(0);
    const main = { name: 'main', target: 'branch' as const, enforcement: 'disabled' as const, rules: [] };
    m.git.settings.set('my-set', { ci_enabled: true, variables: { A: '1' }, secrets: ['OLD'], rulesets: [main] });
    const shown = (await vibem(['repo', 'settings', 'show', 'app', ...p])).out.join('\n');
    expect(shown).toContain('A=1');
    expect(shown).toContain('main (branch, disabled, 0 rules)');
    const set = ['repo', 'settings', 'set', 'app', ...p, '--ci-enabled', 'off', '--variable', 'B=x=y'];
    const r = await vibem([...set, '--rm-variable', 'A', '--rm-secret', 'OLD', '--ruleset', '-', '--dry-run'], {
      stdin: JSON.stringify({ id: 9, ...main, enforcement: 'active', rules: [{ type: 'deletion' }] }),
    });
    expect(r.code, r.err.join('\n')).toBe(0);
    const out = r.out.join('\n');
    expect(out).toMatch(/would change +ci_enabled +on → off/);
    expect(out).toMatch(/would change +variables B +\(none\) → x=y/);
    expect(out).toMatch(/would change +secrets OLD +set → not set/);
    expect(out).toContain('  enforcement: disabled → active');
    expect(out).toContain('  rule deletion: (none) → on');
    expect((await vibem([...set, '--variable', 'B=2'])).err.join()).toContain('twice');
    expect((await vibem([...set, '--ruleset', '-'], { stdin: '{' })).err.join()).toContain('not JSON');
    expect((await vibem([...set, '--secret', 'TOKEN=NOWHERE'])).err.join()).toContain('CI secret TOKEN');
    expect(m.git.settings.get('my-set')!.variables).toEqual({ A: '1' });
  });

  it('ssh remotes ask for a key on a terminal; --generate-key prints the public key (VM-2176)', async () => {
    await vibem(['project', 'new', 'Ssh Keys']);
    const p = ['-p', 'ssh-keys'];
    // --generate-key: the key pair is generated and bound, the public key printed with the deploy-key page.
    const gen = await vibem(['repo', 'add', 'app', ...p, '--remote', 'git@github.com:acme/app.git', '--generate-key']);
    expect(gen.code, gen.err.join('\n')).toBe(0);
    expect(gen.out[1]).toMatch(
      /^SSH key SSH_KEYS_APP_SSH generated \(SHA256:\S+\)\. Add this public key .*https:\/\/github\.com\/acme\/app\/settings\/keys$/,
    );
    expect(gen.out[2]).toMatch(/^ssh-ed25519 \S+ vibemachine-ssh_keys_app_ssh$/);
    expect(gen.err).toEqual([]);
    expect((await vibem(['repo', 'show', 'app', ...p])).out.join('\n')).toContain('SSH_KEYS_APP_SSH');
    const json = await vibem([
      'repo',
      'add',
      'app2',
      ...p,
      '--remote',
      'git@github.com:acme/app2.git',
      '--generate-key',
      '--json',
    ]);
    expect(JSON.parse(json.out.join('\n'))).toMatchObject({
      credential: 'SSH_KEYS_APP2_SSH',
      ssh_key: { name: 'SSH_KEYS_APP2_SSH', public_key: expect.stringMatching(/^ssh-ed25519 /) },
    });
    expect(
      (await vibem(['repo', 'add', 'web', ...p, '--remote', 'https://x.invalid/a.git', '--generate-key'])).code,
    ).toBe(2);

    // No key, no terminal: added, with the master's warning on stderr.
    const plain = await vibem(['repo', 'add', 'lib', ...p, '--remote', 'git@git.example.com:acme/lib.git']);
    expect(plain.code).toBe(0);
    expect(plain.err.join('\n')).toMatch(/^warning: no SSH key set: runs and merges use the project deploy key/m);

    // On a terminal: asked; "g" generates, "e" takes a vault secret, "n" keeps the deploy key.
    const asked = await vibem(['repo', 'add', 'tool', ...p, '--remote', 'git@git.example.com:acme/tool.git'], {
      answers: [''],
    });
    expect(asked.code, asked.err.join('\n')).toBe(0);
    expect(asked.asked[0]).toMatch(/^SSH key: \[g\]enerate/);
    expect(asked.out[1]).toMatch(/^SSH key SSH_KEYS_TOOL_SSH generated/);
    const existing = await vibem(['repo', 'add', 'docs', ...p, '--remote', 'git@git.example.com:acme/docs.git'], {
      answers: ['e', 'SSH_KEYS_APP_SSH'],
    });
    expect(existing.code, existing.err.join('\n')).toBe(0);
    expect((await vibem(['repo', 'show', 'docs', ...p])).out.join('\n')).toContain('SSH_KEYS_APP_SSH');
    const none = await vibem(['repo', 'add', 'misc', ...p, '--remote', 'git@git.example.com:acme/misc.git'], {
      answers: ['n'],
    });
    expect(none.code).toBe(0);
    expect(none.err.join('\n')).toMatch(/warning: no SSH key set/);
    // https → ssh: asked again; a file with a private key is pasted into the vault.
    await vibem(['repo', 'add', 'site', ...p, '--remote', 'https://git.example.com/acme/site.git']);
    const { generateDeployKey } = await import('../../master/src/git/ssh.js');
    const moved = await vibem(['repo', 'set', 'site', ...p, '--remote', 'git@git.example.com:acme/site.git'], {
      answers: ['f', '/keys/id_site'],
      files: { '/keys/id_site': generateDeployKey() },
    });
    expect(moved.code, moved.err.join('\n')).toBe(0);
    expect((await vibem(['repo', 'show', 'site', ...p])).out.join('\n')).toContain(
      'credential: vault REPO_SSH_KEYS_SITE',
    );
    // A wrong answer is a usage error; nothing asked with --credential.
    expect(
      (await vibem(['repo', 'add', 'bad', ...p, '--remote', 'git@git.example.com:acme/bad.git'], { answers: ['x'] }))
        .code,
    ).toBe(2);
    const given = await vibem(
      [
        'repo',
        'add',
        'given',
        ...p,
        '--remote',
        'git@git.example.com:acme/given.git',
        '--credential',
        'SSH_KEYS_APP_SSH',
      ],
      { answers: [] },
    );
    expect(given.asked).toEqual([]);
  });

  it("set --remote to another host warns that the old host's credential was dropped (VM-1380)", async () => {
    await vibem(['project', 'new', 'Cred Move']);
    const p = ['-p', 'cred-move'];
    expect((await vibem(['secret', 'set', 'OLD_HOST_TOKEN'], { stdin: 'bot:tok\n' })).code).toBe(0); // secret-scan: allow (fake)
    const add = await vibem(['repo', 'add', 'lib', ...p, '--remote', 'https://old.invalid/o/lib.git']);
    expect(add.code, add.err.join('\n')).toBe(0);
    expect((await vibem(['repo', 'set', 'lib', ...p, '--credential', 'OLD_HOST_TOKEN'])).code).toBe(0);
    // Same host: kept, no warning.
    const same = await vibem(['repo', 'set', 'lib', ...p, '--remote', 'https://old.invalid/o/lib2.git']);
    expect(same.code).toBe(0);
    expect(same.err.filter((l) => l.includes('credential'))).toEqual([]);
    expect((await vibem(['repo', 'show', 'lib', ...p])).out.join('\n')).toContain('OLD_HOST_TOKEN');
    // Another host: dropped, and the CLI says so on stderr.
    const moved = await vibem(['repo', 'set', 'lib', ...p, '--remote', 'https://new.invalid/o/lib.git']);
    expect(moved.code).toBe(0);
    expect(moved.err.join('\n')).toMatch(/^warning: the credential OLD_HOST_TOKEN belonged to https:\/\/old\.invalid/m);
    expect((await vibem(['repo', 'show', 'lib', ...p])).out.join('\n')).not.toContain('OLD_HOST_TOKEN');
  });

  it('settings show/set: the difference, each outcome, exit 1 when one is refused (VM-3188)', async () => {
    await vibem(['project', 'new', 'Host Set']);
    const p = ['-p', 'host-set'];
    const [remote] = [...m.git.repos.keys()].filter((n) => n.startsWith('host-set'));
    m.git.settings.set(remote!, { description: 'old', issues: true, topics: [] });
    const repo = remote!.replace('host-set-', '');
    const show = await vibem(['repo', 'settings', 'show', repo, ...p]);
    expect(show.code, show.err.join('\n')).toBe(0);
    expect(show.out.join('\n')).toMatch(/description +old[\s\S]*wiki +unsupported: /);
    const set = ['repo', 'settings', 'set', repo, ...p];
    const dry = await vibem([...set, '--description', 'new', '--topic', 'b,a', '--wiki', 'on', '--dry-run']);
    expect(dry.code).toBe(0);
    expect(dry.out.join('\n')).toMatch(/dry run[\s\S]*would change +description +old → new[\s\S]*\(none\) → a, b/);
    expect(m.git.settings.get(remote!)).toMatchObject({ description: 'old' });
    m.git.refuse.set('issues', 'not on this plan');
    const real = await vibem([...set, '--description', '', '--issues', 'off']);
    m.git.refuse.clear();
    expect(real.code).toBe(1);
    expect(real.out.join('\n')).toMatch(/applied +description[\s\S]*refused +issues +on → off +not on this plan/);
    expect(m.git.settings.get(remote!)).toMatchObject({ description: '', issues: true });
    expect((await vibem(set)).code).toBe(2);
    expect((await vibem([...set, '--wiki', 'yes'])).code).toBe(2);
  });

  it('mirror ls/add/set/rm edit one mirror and keep the others (VM-870)', async () => {
    await vibem(['project', 'new', 'Mirror Proj']);
    const p = ['-p', 'mirror-proj'];
    expect((await vibem(['secret', 'set', 'VBT_TOKEN', ...p], { stdin: 'tok\n' })).code).toBe(0);
    expect((await vibem(['repo', 'mirror', 'ls', 'workspace', ...p])).out).toEqual(['workspace has no mirrors']);
    const added = await vibem([
      'repo',
      'mirror',
      'add',
      'workspace',
      'vbt',
      ...p,
      '--url',
      'https://github.example.com/acme/vbt.git',
      '--credential',
      'VBT_TOKEN',
      '--auto',
    ]);
    expect(added.code).toBe(0);
    expect(added.out[0]).toBe('added mirror vbt to workspace');
    // A pasted credential is stored in the vault for the mirror (VM-68).
    const second = await vibem(
      [
        'repo',
        'mirror',
        'add',
        'workspace',
        'backup',
        ...p,
        '--url',
        'https://git.example.com/b.git',
        '--credential-value',
        '-',
      ],
      { stdin: 'user:pw\n' },
    );
    expect(second.code).toBe(0);
    const dup = await vibem([
      'repo',
      'mirror',
      'add',
      'workspace',
      'VBT',
      ...p,
      '--url',
      'https://x.example.com/y.git',
    ]);
    expect(dup.code).toBe(2);
    expect(dup.err.join('\n')).toMatch(/mirror VBT exists/);
    // --no-auto changes only vbt's flag: its URL and credential and the other mirror stay.
    const off = await vibem(['repo', 'mirror', 'set', 'workspace', 'vbt', ...p, '--no-auto']);
    expect(off.code).toBe(0);
    const ls = await vibem(['repo', 'mirror', 'ls', 'workspace', ...p, '--json']);
    const mirrors = JSON.parse(ls.out.join('\n')) as {
      name: string;
      url: string;
      credential: string | null;
      auto: boolean;
    }[];
    expect(mirrors).toEqual([
      { name: 'vbt', url: 'https://github.example.com/acme/vbt.git', credential: 'VBT_TOKEN', auto: false },
      {
        name: 'backup',
        url: 'https://git.example.com/b.git',
        credential: expect.stringMatching(/^MIRROR_/),
        auto: false,
      },
    ]);
    expect((await vibem(['repo', 'mirror', 'ls', 'workspace', ...p])).out[0]).toBe(
      'vbt  https://github.example.com/acme/vbt.git  vault VBT_TOKEN  manual',
    );
    const renamed = await vibem([
      'repo',
      'mirror',
      'set',
      'workspace',
      'backup',
      ...p,
      '--name',
      'bk',
      '--no-credential',
      '--auto',
    ]);
    expect(renamed.code).toBe(0);
    expect(renamed.out).toContain('bk  https://git.example.com/b.git  anonymous  auto');
    // A private backup mirror skips the push_public gate (VM-1365); --public makes it public again.
    const priv = await vibem(['repo', 'mirror', 'set', 'workspace', 'bk', ...p, '--private']);
    expect(priv.out).toContain('bk  https://git.example.com/b.git  anonymous  auto  private');
    expect(priv.out).toContain('vbt  https://github.example.com/acme/vbt.git  vault VBT_TOKEN  manual');
    expect((await vibem(['repo', 'mirror', 'set', 'workspace', 'vbt', ...p, '--auto'])).out).toContain(
      'bk  https://git.example.com/b.git  anonymous  auto  private',
    );
    await vibem(['repo', 'mirror', 'set', 'workspace', 'vbt', ...p, '--no-auto']);
    expect((await vibem(['repo', 'mirror', 'set', 'workspace', 'bk', ...p, '--public'])).out).toContain(
      'bk  https://git.example.com/b.git  anonymous  auto',
    );
    expect((await vibem(['repo', 'mirror', 'set', 'workspace', 'bk', ...p, '--private', '--public'])).code).toBe(2);
    // A one-way mirror (VM-1561) overwrites a diverged branch; --no-force asks again.
    expect((await vibem(['repo', 'mirror', 'set', 'workspace', 'bk', ...p, '--force'])).out).toContain(
      'bk  https://git.example.com/b.git  anonymous  auto  one-way (force)',
    );
    expect((await vibem(['repo', 'mirror', 'set', 'workspace', 'bk', ...p, '--no-force'])).out).toContain(
      'bk  https://git.example.com/b.git  anonymous  auto',
    );
    expect((await vibem(['repo', 'mirror', 'set', 'workspace', 'bk', ...p, '--force', '--no-force'])).code).toBe(2);
    const sha = 'c'.repeat(40);
    const reset = await vibem(['repo', 'push-mirror', 'workspace', 'bk', ...p, '--reset', sha, '--json']);
    expect(reset.code).toBe(0);
    expect(JSON.parse(reset.out.join('\n'))).toMatchObject({ job: { params: { mirror: 'bk', reset_from: sha } } });
    expect((await vibem(['repo', 'push-mirror', 'workspace', 'bk', ...p, '--reset', 'abc'])).code).toBe(2);
    expect((await vibem(['repo', 'mirror', 'set', 'workspace', 'vbt', ...p])).code).toBe(2);
    const missing = await vibem(['repo', 'mirror', 'set', 'workspace', 'nope', ...p, '--auto']);
    expect(missing.code).toBe(2);
    expect(missing.err.join('\n')).toMatch(/no mirror nope \(mirrors: vbt, bk\)/);
    const rm = await vibem(['repo', 'mirror', 'rm', 'workspace', 'bk', ...p]);
    expect(rm.out).toEqual([
      'removed mirror bk from workspace',
      'vbt  https://github.example.com/acme/vbt.git  vault VBT_TOKEN  manual',
    ]);
    // A controller token gets the master's owner-only refusal.
    const ctl = (await vibem(['token', 'new', 'controller:global', '--name', 'mirror-ctl'])).out[1]!;
    const refused = await vibem(['repo', 'mirror', 'set', 'workspace', 'vbt', ...p, '--auto'], {
      env: { VIBEM_TOKEN: ctl },
    });
    expect(refused.code).toBe(1);
    expect(refused.err.join('\n')).toMatch(/only the owner changes mirror remotes/);
  });
});

describe('vibem config', () => {
  it('set / get / --effective / --explain / unset on project and global layers', async () => {
    await vibem(['project', 'new', 'Conf Proj']);
    expect((await vibem(['config', 'set', 'models.dev.claude.effort', 'high', '-p', 'conf-proj'])).code).toBe(0);
    expect((await vibem(['config', 'set', 'budget.daily_usd', '5', '--global'])).code).toBe(0);
    expect((await vibem(['config', 'set', 'schedule.work_windows', '["09:00-18:00"]', '-p', 'conf-proj'])).code).toBe(
      0,
    );
    const get = await vibem(['config', 'get', '-p', 'conf-proj']);
    expect(get.out).toEqual(['models.dev.claude.effort = "high"', 'schedule.work_windows = ["09:00-18:00"]']);
    const eff = await vibem(['config', 'get', 'budget', '-p', 'conf-proj', '--effective']);
    expect(eff.out).toEqual(['budget.daily_usd = 5', 'budget.per_run_usd = null', 'budget.task_cost_outlier = 3']);
    const explain = await vibem(['config', 'get', 'models.dev.claude.effort', '-p', 'conf-proj', '--explain']);
    expect(explain.out).toEqual(['models.dev.claude.effort  "high"  project  (overrides default="medium")']);
    const bad = await vibem(['config', 'set', 'models.dev.claude.effort', 'loud', '-p', 'conf-proj']);
    expect(bad.code).toBe(1);
    expect(bad.err.join('\n')).toMatch(/models\.dev\.claude\.effort/);
    expect((await vibem(['config', 'unset', 'models.dev.claude.effort', '-p', 'conf-proj'])).code).toBe(0);
    expect((await vibem(['config', 'get', '-p', 'conf-proj'])).out).toEqual([
      'schedule.work_windows = ["09:00-18:00"]',
    ]);
    expect((await vibem(['config', 'get', '--global'])).out).toEqual(['budget.daily_usd = 5']);
    await vibem(['config', 'unset', 'budget', '--global']);
    expect((await vibem(['config', 'get', '--global'])).out).toEqual(['(no global overrides)']);
    expect((await vibem(['config', 'set', 'notifications.digest', '08:30', '--string', '--global'])).code).toBe(0);
  });

  it('set null turns a key with a non-null default off; unset brings the default back (task 463)', async () => {
    expect((await vibem(['config', 'set', 'schedule.quiet_hours', 'null', '--global'])).code).toBe(0);
    expect((await vibem(['config', 'get', '--global'])).out).toContain('schedule.quiet_hours = null');
    await vibem(['project', 'new', 'Quiet Proj']);
    const eff = await vibem(['config', 'get', 'schedule.quiet_hours', '-p', 'quiet-proj', '--explain']);
    expect(eff.out).toEqual(['schedule.quiet_hours  null  global  (overrides default="23:00-08:00")']);
    expect((await vibem(['config', 'unset', 'schedule.quiet_hours', '--global'])).code).toBe(0);
    const back = await vibem(['config', 'get', 'schedule.quiet_hours', '-p', 'quiet-proj', '--effective']);
    expect(back.out).toEqual(['schedule.quiet_hours = "23:00-08:00"']);
  });

  it('get <path> of an unset key says so with its default; an unknown key fails with a did-you-mean (VM-1422)', async () => {
    await vibem(['project', 'new', 'Unset Proj']);
    const unset = await vibem(['config', 'get', 'schedule.quiet_hours', '-p', 'unset-proj']);
    expect(unset.code).toBe(0);
    expect(unset.out).toEqual(['schedule.quiet_hours: not set (project)', '  default: "23:00-08:00"']);
    // A key without a default: only the note.
    const none = await vibem(['config', 'get', 'budget.per_run_usd', '--global']);
    expect(none.out[0]).toBe('budget.per_run_usd: not set (global)');
    // A set key prints as before.
    await vibem(['config', 'set', 'models.dev.claude.effort', 'high', '-p', 'unset-proj']);
    expect((await vibem(['config', 'get', 'models.dev.claude.effort', '-p', 'unset-proj'])).out).toEqual([
      'models.dev.claude.effort = "high"',
    ]);
    const typo = await vibem(['config', 'get', 'schedule.quiet_hour', '-p', 'unset-proj']);
    expect(typo.code).not.toBe(0);
    expect(typo.err.join('\n')).toContain(
      'unknown config key schedule.quiet_hour — did you mean schedule.quiet_hours?',
    );
    const top = await vibem(['config', 'get', 'budgett', '--global']);
    expect(top.code).not.toBe(0);
    expect(top.err.join('\n')).toContain('did you mean budget?');
  });

  it('check lists settings naming missing entities; unknown MCP servers are refused (task VM-124)', async () => {
    expect((await vibem(['config', 'check'])).out).toEqual([
      'no setting names a missing account, secret, MCP server or skill',
    ]);
    const refused = await vibem(['config', 'set', 'mcp.dev', '["context7","no-such-mcp"]', '--global']);
    expect(refused.code).not.toBe(0);
    expect(refused.err.join('\n')).toContain('mcp.dev: unknown mcp no-such-mcp');
    expect(
      (await vibem(['config', 'set', 'controllers.danger_companion_credential', 'COMPANION_LATER', '--global'])).code,
    ).toBe(0);
    expect((await vibem(['config', 'check'])).out).toEqual([
      'global  controllers.danger_companion_credential  missing secret: COMPANION_LATER',
    ]);
    const json = await vibem(['config', 'check', '--json']);
    expect(JSON.parse(json.out.join('\n'))).toMatchObject({
      dangling: [
        {
          layer: 'global',
          path: 'controllers.danger_companion_credential',
          kind: 'secret',
          names: ['COMPANION_LATER'],
        },
      ],
    });
    expect((await vibem(['config', 'unset', 'controllers.danger_companion_credential', '--global'])).code).toBe(0);
  });
});

describe('vibem config danger (task 319)', () => {
  it('on needs the password on stdin; lists the active switch; off; usage errors', async () => {
    m.db.repos.owner.initialize(await argon2idHasher.hash('cli-owner-pw'));
    expect((await vibem(['config', 'danger'])).out).toEqual(['no danger switch is on']);
    expect((await vibem(['config', 'danger', 'on', 'allow_root', '--global'], { stdin: 'x\n' })).code).toBe(2);
    expect((await vibem(['config', 'danger', 'on', 'allow_approvals', '--global'], { stdin: '' })).code).toBe(2);
    const wrong = await vibem(['config', 'danger', 'on', 'allow_approvals', '--global'], { stdin: 'nope\n' });
    expect(wrong.code).toBe(1);
    const on = await vibem(['config', 'danger', 'on', 'allow_approvals', '--global', '--until-off'], {
      stdin: 'cli-owner-pw\n',
    });
    expect(on.code).toBe(0);
    // A preset is always time-boxed (VM-1928): --until-off is its longest window, 7 days.
    expect(on.out[0]).toMatch(/^DANGER\s+allow_approvals\s+global\s+until \S+/);
    expect(on.out.at(-1)).toMatch(/^Dangerous: /);
    expect((await vibem(['config', 'danger'])).out).toHaveLength(1);
    // VM-1929: stored as the preset's marker, its expiry, no longer as controllers.allow_approvals.
    const data = m.db.repos.config.get()!.data as { controllers?: object; permissions_presets?: object };
    expect(data.permissions_presets).toEqual({ allow_approvals: expect.any(String) });
    expect(data.controllers).toBeUndefined();
    expect((await vibem(['config', 'danger', 'off', 'allow_approvals', '--global'])).out).toEqual([
      'no danger switch is on',
    ]);
    expect((m.db.repos.config.get()!.data as { permissions_presets?: object }).permissions_presets).toBeUndefined();
  });
});

describe('vibem danger (task VM-471)', () => {
  it('on for a duration on a node, status, off; usage errors', async () => {
    m.db.repos.owner.initialize(await argon2idHasher.hash('cli-owner-pw'));
    m.db.repos.nodes.create({ name: 'deck', arch: 'amd64' });
    expect((await vibem(['danger', 'on', '--for', '25h'], { stdin: 'cli-owner-pw\n' })).code).toBe(2);
    expect((await vibem(['danger', 'on', '--for', 'soon'], { stdin: 'cli-owner-pw\n' })).code).toBe(2);
    expect((await vibem(['danger', 'on'], { stdin: '' })).code).toBe(2);
    const on = await vibem(['danger', 'on', '--for', '1h30m', '--node', 'deck'], { stdin: 'cli-owner-pw\n' });
    expect(on.code, on.err.join('\n')).toBe(0);
    expect(on.out[0]).toMatch(/^DANGER\s+danger_mode\s+global\s+until \S+\s+node deck$/);
    expect((await vibem(['danger'])).out).toHaveLength(1);
    expect((await vibem(['danger', 'off'])).out).toEqual(['no danger switch is on']);
  });

  it('parses durations', () => {
    expect(parseDuration('2h')).toBe(120);
    expect(parseDuration('90m')).toBe(90);
    expect(parseDuration('1h30m')).toBe(90);
    expect(parseDuration('45')).toBe(45);
    expect(parseDuration('soon')).toBeNull();
  });
});

describe('vibem token / secret', () => {
  it('creates and revokes tokens; secrets come from stdin and are never printed', async () => {
    const created = await vibem(['token', 'new', 'controller:global', '--name', 'ci']);
    expect(created.code).toBe(0);
    const [meta, secret] = created.out;
    expect(secret).toMatch(/^vbm_/);
    const id = meta!.split('  ')[0]!;
    const ls = await vibem(['token', 'ls']);
    expect(ls.out.some((l) => l.startsWith(`${id}  controller:global  ci`))).toBe(true);
    expect(ls.out.join('\n')).not.toContain(secret);
    // Renaming changes the display name only (task VM-105).
    expect((await vibem(['token', 'rename', id, 'ci runner'])).out[0]).toMatch(
      new RegExp(`^${id}: renamed to "ci runner"`),
    );
    expect((await vibem(['token', 'ls'])).out.some((l) => l.startsWith(`${id}  controller:global  ci runner`))).toBe(
      true,
    );
    expect((await vibem(['token', 'rm', id])).out).toEqual([`revoked ${id}`]);

    await vibem(['project', 'new', 'Secret Proj']);
    const set = await vibem(['secret', 'set', 'API_KEY', '--projects', 'secret-proj'], { stdin: 's3cr3t-value\n' });
    expect(set.out).toEqual(['stored API_KEY v1']);
    const sls = await vibem(['secret', 'ls']);
    expect(sls.out[0]).toMatch(/^API_KEY {2}v1 {2}projects secret-proj {2}/);
    expect(sls.out.join('\n')).not.toContain('s3cr3t-value');
    // `-p` scopes like --projects (task 500: it used to be ignored and stored a global secret).
    expect((await vibem(['secret', 'set', 'SHORT', '-p', 'secret-proj'], { stdin: 'v\n' })).code).toBe(0);
    expect((await vibem(['secret', 'ls'])).out.find((l) => l.startsWith('SHORT'))).toMatch(/projects secret-proj/);
    // Without --projects a new value keeps them; an empty list takes the secret away from all (VM-2464).
    expect((await vibem(['secret', 'set', 'SCOPED', '-p', 'secret-proj'], { stdin: 'v\n' })).code).toBe(0);
    const scoped = async () => (await vibem(['secret', 'ls'])).out.find((l) => l.startsWith('SCOPED'));
    expect((await vibem(['secret', 'set', 'SCOPED'], { stdin: 'v\n' })).code).toBe(0);
    expect(await scoped()).toMatch(/projects secret-proj/);
    expect((await vibem(['secret', 'set', 'SCOPED', '--projects', ''], { stdin: 'v\n' })).code).toBe(0);
    expect(await scoped()).toMatch(/ global /);
    expect((await vibem(['secret', 'rm', 'SCOPED'])).code).toBe(0);
    expect((await vibem(['secret', 'set', 'SHORT', '-p', 'nope'], { stdin: 'v\n' })).code).not.toBe(0);
    expect((await vibem(['secret', 'set', 'EMPTY'], { stdin: '' })).code).toBe(2);
    // Renaming moves the secret; the old name is gone, and `rm` by it says where it went (task VM-105).
    const renamed = await vibem(['secret', 'rename', 'SHORT', 'SHORTER']);
    expect(renamed.out).toEqual([
      'renamed SHORT → SHORTER v2',
      'runs of its projects now get $SHORTER instead of $SHORT',
    ]);
    expect((await vibem(['secret', 'ls'])).out.some((l) => l.startsWith('SHORTER  v2'))).toBe(true);
    const gone = await vibem(['secret', 'rm', 'SHORT']);
    expect(gone.code).not.toBe(0);
    expect(gone.err.join('\n')).toContain('renamed to SHORTER');
    expect((await vibem(['secret', 'rename', 'SHORTER', 'API_KEY'])).err.join('\n')).toContain('already exists');
    expect((await vibem(['secret', 'rm', 'API_KEY'])).out).toEqual(['deleted API_KEY']);
  });

  it('exports the vault into a passphrase-encrypted file and imports it (VM-1481)', async () => {
    await vibem(['project', 'new', 'Moving Proj']);
    expect(
      (await vibem(['secret', 'set', 'MOVE_ME', '-p', 'moving-proj'], { stdin: 'move-value-123456\n' })).code,
    ).toBe(0);
    const pass = 'correct horse battery staple\n';
    const exp = await vibem(['secret', 'export', '-o', 'out.vibem-secrets'], { stdin: pass });
    expect(exp.code, exp.err.join('\n')).toBe(0);
    expect(exp.out[0]).toMatch(/^exported \d+ secrets? to out\.vibem-secrets \(encrypted/);
    const file = exp.io.files.get('out.vibem-secrets')!;
    expect(file.mode).toBe(0o600);
    expect(file.content).not.toContain('move-value');
    expect(file.content).not.toContain('MOVE_ME');
    // Refuses to overwrite, and a short passphrase.
    const again = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner }, stdin: pass });
    again.files.set('out.vibem-secrets', file);
    expect(await main(['secret', 'export', '-o', 'out.vibem-secrets'], again)).toBe(2);
    expect((await vibem(['secret', 'export', '-o', 'x.vibem-secrets'], { stdin: 'short\n' })).code).toBe(1);

    const importWith = async (args: string[], stdin = pass) => {
      const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner }, stdin });
      io.files.set('in.vibem-secrets', file);
      const code = await main(['secret', 'import', 'in.vibem-secrets', ...args], io);
      return { code, out: io.stdout, err: io.stderr };
    };
    const dry = await importWith(['--dry-run', '--replace']);
    expect(dry.code, dry.err.join('\n')).toBe(0);
    expect(dry.out).toContain('would replace  MOVE_ME  projects moving-proj');
    expect(dry.out.at(-1)).toMatch(/^plan: 0 created, \d+ replaced, 0 skipped$/);
    const skip = await importWith([]);
    expect(skip.out).toContain('skipped  MOVE_ME  (exists here; --replace overwrites it)  projects moving-proj');
    const wrong = await importWith([], 'wrong passphrase here\n');
    expect(wrong.code).toBe(1);
    expect(wrong.err.join('\n')).toContain('wrong passphrase or damaged secrets file');
    expect((await vibem(['secret', 'rm', 'MOVE_ME'])).code).toBe(0);
    const created = await importWith([]);
    expect(created.out).toContain('created  MOVE_ME  projects moving-proj');
  });

  it('project-scoped controller tokens show the project slug, --json keeps the id (task 251)', async () => {
    await vibem(['project', 'new', 'Shop Front']);
    const created = await vibem(['token', 'new', 'controller:shop-front', '--name', 'shop']);
    expect(created.code).toBe(0);
    const [meta] = created.out;
    expect(meta).toMatch(/^\S+ {2}controller:shop-front {2}shop$/);
    const id = meta!.split('  ')[0]!;
    const ls = await vibem(['token', 'ls']);
    expect(ls.out.some((l) => l.startsWith(`${id}  controller:shop-front  shop`))).toBe(true);
    const js = JSON.parse((await vibem(['token', 'ls', '--json'])).out.join('\n')) as {
      items: { id: string; scope: string }[];
    };
    expect(js.items.find((t) => t.id === id)?.scope).toMatch(/^controller:[0-9A-HJKMNP-TV-Z]{26}$/);
    await vibem(['token', 'rm', id]);
  });

  it('a run token cannot manage tokens (403 is reported, exit 1)', async () => {
    const res = await vibem(['token', 'ls'], {
      env: { VIBEM_TOKEN: m.tokens.create({ scope: 'controller:global' }).secret },
    });
    expect(res.code).toBe(1);
    expect(res.err[0]).toMatch(/forbidden/);
  });
});

// Bugs found by testing session 2026-11-25 #10.
describe('list --fields and --help (tasks 200, 202)', () => {
  it('--fields prints only the chosen fields, without "undefined" (task 200)', async () => {
    await vibem(['project', 'new', 'Fields Proj']);
    const ls = await vibem(['project', 'ls', '--fields', 'slug,status']);
    expect(ls.code).toBe(0);
    expect(ls.out.join('\n')).not.toMatch(/undefined/);
    expect(ls.out).toContain('fields-proj  active');
    const one = await vibem(['project', 'ls', '--all', '--fields', 'slug']);
    expect(one.out).toContain('fields-proj');
    const repos = await vibem(['repo', 'ls', '-p', 'fields-proj', '--fields', 'name,path']);
    expect(repos.out).toEqual(['workspace  .']);
  });
  it('--help shows the usage even when a required argument is missing (task 202)', async () => {
    const help = await vibem(['project', 'new', '--help']);
    expect(help.code).toBe(0);
    expect(help.out.join('\n')).toMatch(/usage: vibem project new <name>/);
    expect(help.out.join('\n')).toMatch(/options:/);
    for (const argv of [
      ['token', 'new', '-h'],
      ['repo', 'add', '--bogus', '--help'],
    ]) {
      const r = await vibem(argv);
      expect(r.code).toBe(0);
      expect(r.out[0]).toMatch(/^usage: vibem /);
    }
    // Bug 204: a long value placeholder never runs into its description.
    const add = (await vibem(['task', 'add', '--help'])).out;
    const type = add.findIndex((l) => l.includes('--type '));
    expect(add[type]).not.toMatch(/>\S/);
    expect(add.join('\n')).toMatch(/--type <[^\n]*>( {2,}|\n {10,})task type/);
    const ttl = await vibem(['node', 'token', 'create', '--ttl', '604801']);
    expect(ttl.code).toBe(2);
    expect(ttl.err.join('\n')).toMatch(/--ttl must be an integer in 60–604800/);
    // After `--` it is an argument, not a flag.
    expect((await vibem(['project', 'new', '--', '--help'])).out.join('\n')).not.toMatch(/^usage:/);
  });
});
