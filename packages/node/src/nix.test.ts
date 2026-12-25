// Nix packages on a node (SPEC §17.32, task 297) with a fake runner standing in for the helper container: it plays
// the bootstrap and writes profile manifests the way `nix profile` does. The real Nix run is
// packages/node/test/nix.it.test.ts (VIBEM_IT_NIX=1).
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeDataDir } from './data-dir.js';
import { bootstrapScript, NIX_CONF, NIX_SHA256, NixError, NixManager, nixArch, type NixRunner } from './nix.js';

const REV = 'a'.repeat(40);
const REV2 = 'b'.repeat(40);
let tmp: string;
let store: string;
let gen = 0;

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-nix-'));
  store = join(tmp, 'nix');
  await mkdir(store, { recursive: true });
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/** Writes a new generation of `profile` holding `pkgs` (attr → version) from `rev`, like `nix profile` does. */
async function writeProfile(profile: string, pkgs: Record<string, string>, rev = REV) {
  gen++;
  const hash = String(gen).padStart(32, '0');
  const dir = join(store, 'store', `${hash}-profile`);
  await mkdir(join(dir, 'bin'), { recursive: true });
  const elements = Object.fromEntries(
    Object.entries(pkgs).map(([attr, v]) => [
      attr.split('.').pop()!,
      {
        active: true,
        attrPath: `legacyPackages.aarch64-linux.${attr}`,
        originalUrl: `github:NixOS/nixpkgs/${rev}`,
        storePaths: [`/nix/store/${String(gen).padStart(32, 'p')}-${attr.split('.').pop()}-${v}`],
      },
    ]),
  );
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({ version: 3, elements }));
  const profiles = join(store, 'var', 'vibem', 'profiles');
  await mkdir(profiles, { recursive: true });
  const link = `${profile}-${gen}-link`;
  await symlink(`/nix/store/${hash}-profile`, join(profiles, link));
  await unlink(join(profiles, profile)).catch(() => undefined);
  await symlink(link, join(profiles, profile));
}

class FakeNix implements NixRunner {
  scripts: string[] = [];
  /** Per run: what the "container" does (default: bootstrap only). */
  next: ((script: string) => Promise<string>)[] = [];
  async run(script: string): Promise<string> {
    this.scripts.push(script);
    if (script.includes('nix-store" --load-db')) {
      await mkdir(join(store, 'var', 'nix', 'profiles'), { recursive: true });
      await symlink('/nix/store/x-user-environment', join(store, 'var', 'nix', 'profiles', 'default'));
      return `nix (Nix) 2.31.2`;
    }
    const step = this.next.shift();
    return step ? step(script) : '';
  }
}

describe('NixManager (task 297)', () => {
  it('bootstraps once, then installs the missing packages of a profile from the pinned revision', async () => {
    const fake = new FakeNix();
    const nix = new NixManager({ storeDir: store, runner: fake, arch: 'aarch64' });
    expect(await nix.bootstrapped()).toBe(false);
    fake.next.push(async () => {
      await writeProfile('shared', { ripgrep: '15.1.0', jq: '1.8.1' });
      return 'VIBEM_ADD shared ripgrep\nVIBEM_ADD shared jq';
    });
    const res = await nix.converge({ revision: REV, profiles: [{ scope: 'shared', attrs: ['ripgrep', 'jq'] }] });
    expect(fake.scripts).toHaveLength(2);
    expect(fake.scripts[0]).toContain(`sha256sum -c`);
    expect(fake.scripts[0]).toContain(NIX_SHA256.aarch64);
    expect(await readFile(join(store, 'var', 'vibem', 'etc', 'nix.conf'), 'utf8')).toBe(NIX_CONF);
    // A node running as root (VM-3023): no `nixbld` group in the run image, and the bootstrap reads this config.
    expect(NIX_CONF).toMatch(/^build-users-group =$/m);
    expect(fake.scripts[0]!.indexOf('export NIX_CONF_DIR=/nix/var/vibem/etc')).toBeGreaterThan(-1);
    expect(fake.scripts[0]!.indexOf('export NIX_CONF_DIR=')).toBeLessThan(fake.scripts[0]!.indexOf('--load-db'));
    const script = fake.scripts[1]!;
    expect(script).toContain("ln -sfn '/nix/var/vibem/profiles/shared' '/nix/var/nix/gcroots/vibem/shared'");
    expect(script).toContain(
      `nix profile add --profile '/nix/var/vibem/profiles/shared' 'github:NixOS/nixpkgs/${REV}#ripgrep'`,
    );
    expect(script).not.toContain('nix profile remove');
    expect(res.profiles).toEqual([
      {
        scope: 'shared',
        installed: ['ripgrep', 'jq'],
        removed: [],
        failed: [],
        packages: [
          { attr: 'jq', version: '1.8.1', revision: REV, store_paths: [expect.stringMatching(/-jq-1\.8\.1$/)] },
          { attr: 'ripgrep', version: '15.1.0', revision: REV, store_paths: [expect.any(String)] },
        ],
      },
    ]);
    expect(await nix.bootstrapped()).toBe(true);
    // Converged already: no container at all.
    await nix.converge({ revision: REV, profiles: [{ scope: 'shared', attrs: ['jq', 'ripgrep'] }] });
    expect(fake.scripts).toHaveLength(2);
  });

  it('removes extra packages, reinstalls ones from another revision, reports failures and leaves other profiles alone', async () => {
    const fake = new FakeNix();
    const nix = new NixManager({ storeDir: store, runner: fake, arch: 'aarch64' });
    await nix.ensureBootstrapped();
    await writeProfile('shared', { ripgrep: '15.1.0', jq: '1.8.1' });
    await writeProfile('project-01PROJ', { ffmpeg: '8.0' }, REV2);
    fake.next.push(async () => {
      await writeProfile('project-01PROJ', { ffmpeg: '8.0.1' });
      return 'VIBEM_RM project-01PROJ ffmpeg\nVIBEM_ADD project-01PROJ ffmpeg\nVIBEM_FAIL project-01PROJ nope error: flake has no attribute nope';
    });
    const res = await nix.converge({
      revision: REV,
      profiles: [{ scope: 'project', project_id: '01PROJ', attrs: ['ffmpeg', 'nope'] }],
    });
    const script = fake.scripts.at(-1)!;
    expect(script).toContain(`nix profile remove --profile '/nix/var/vibem/profiles/project-01PROJ' 'ffmpeg'`);
    expect(script).toContain(`'github:NixOS/nixpkgs/${REV}#nope'`);
    expect(script).not.toContain('profiles/shared');
    expect(res.profiles[0]).toMatchObject({
      scope: 'project',
      project_id: '01PROJ',
      installed: ['ffmpeg'],
      removed: ['ffmpeg'],
      failed: [{ attr: 'nope', error: 'error: flake has no attribute nope' }],
      packages: [{ attr: 'ffmpeg', version: '8.0.1', revision: REV }],
    });
    // An empty list empties the profile.
    fake.next.push(async () => 'VIBEM_RM shared jq\nVIBEM_RM shared ripgrep');
    await nix.converge({ revision: REV, profiles: [{ scope: 'shared', attrs: [] }] });
    expect(fake.scripts.at(-1)).toMatch(/nix profile remove .*'jq'/);
    expect(fake.scripts.at(-1)).toMatch(/nix profile remove .*'ripgrep'/);
    expect((await nix.list()).map((p) => [p.scope, p.packages.map((x) => x.attr)])).toEqual([
      ['project', ['ffmpeg']],
      ['shared', ['jq', 'ripgrep']], // the fake did not write a new generation
    ]);
  });

  it('lists each profile with its generation and what its last converge failed, with the log lines (VM-1267)', async () => {
    const fake = new FakeNix();
    const nix = new NixManager({
      storeDir: store,
      runner: fake,
      arch: 'aarch64',
      now: () => new Date('2026-12-08T04:00:00Z'),
    });
    await nix.ensureBootstrapped();
    await writeProfile('shared', { ripgrep: '15.1.0' });
    const sharedGen = gen;
    fake.next.push(async (script) => {
      expect(script).toContain(`tail -n 12 | tr '\\n' '\\037'`);
      await writeProfile('project-01PROJ', { jq: '1.8.1' });
      return `VIBEM_ADD project-01PROJ jq\nVIBEM_FAIL project-01PROJ bun error: hash mismatch\x1f  specified: sha256-a\x1f  got: sha256-b\x1f`;
    });
    await nix.converge({ revision: REV, profiles: [{ scope: 'project', project_id: '01PROJ', attrs: ['jq', 'bun'] }] });
    const listed = await nix.list();
    expect(listed).toEqual([
      expect.objectContaining({
        scope: 'project',
        project_id: '01PROJ',
        generation: gen,
        failed: [
          {
            attr: 'bun',
            error: 'error: hash mismatch specified: sha256-a got: sha256-b',
            log: 'error: hash mismatch\n  specified: sha256-a\n  got: sha256-b',
            at: '2026-12-08T04:00:00.000Z',
          },
        ],
      }),
      expect.objectContaining({ scope: 'shared', generation: sharedGen, failed: [] }),
    ]);
    // A clean converge of the profile clears its failures; other profiles' records stay.
    fake.next.push(async () => 'VIBEM_FAIL shared fd error: boom');
    await nix.converge({ revision: REV, profiles: [{ scope: 'shared', attrs: ['ripgrep', 'fd'] }] });
    fake.next.push(async () => 'VIBEM_RM project-01PROJ bun');
    await nix.converge({ revision: REV, profiles: [{ scope: 'project', project_id: '01PROJ', attrs: ['jq'] }] });
    const after = await nix.list();
    expect(after.map((p) => [p.scope, p.failed?.map((f) => f.attr)])).toEqual([
      ['project', []],
      ['shared', ['fd']],
    ]);
    // A profile that does not exist yet has no generation; an unreadable record file reads as no failures.
    await writeFile(join(store, 'var', 'vibem', 'failures.json'), '{not json');
    expect(await nix.list([{ scope: 'project', project_id: '02NEW' }])).toEqual([
      { scope: 'project', project_id: '02NEW', packages: [], generation: null, failed: [] },
    ]);
  });

  it('refuses bad revisions, attributes and project ids before running anything', async () => {
    const fake = new FakeNix();
    const nix = new NixManager({ storeDir: store, runner: fake, arch: 'aarch64' });
    await expect(nix.converge({ revision: 'main', profiles: [] })).rejects.toThrow(NixError);
    await expect(
      nix.converge({ revision: REV, profiles: [{ scope: 'shared', attrs: ["rg'; rm -rf /"] }] }),
    ).rejects.toThrow(/invalid package attribute/);
    await expect(
      nix.converge({ revision: REV, profiles: [{ scope: 'project', project_id: '../x', attrs: [] }] }),
    ).rejects.toThrow(/invalid project id/);
    await expect(nix.converge({ revision: REV, profiles: [{ scope: 'project', attrs: [] }] })).rejects.toThrow(
      /project_id/,
    );
    expect(fake.scripts).toEqual([]);
    expect(() => bootstrapScript('mips')).toThrow(/checksum/);
    expect(nixArch('arm64')).toBe('aarch64');
    expect(nixArch('x64')).toBe('x86_64');
  });

  it('a failed bootstrap is a bootstrap_failed error; gc reports what it freed', async () => {
    const failing: NixRunner = { run: () => Promise.reject(new Error('exit 22: curl: (22) 404')) };
    const broken = new NixManager({ storeDir: store, runner: failing, arch: 'aarch64' });
    await expect(broken.converge({ revision: REV, profiles: [] })).rejects.toMatchObject({ code: 'bootstrap_failed' });
    expect(await broken.gc()).toEqual({ freed_mb: 0, deleted_paths: 0 }); // nothing to collect without Nix

    const fake = new FakeNix();
    const nix = new NixManager({ storeDir: store, runner: fake, arch: 'aarch64' });
    await nix.ensureBootstrapped();
    fake.next.push(async () => '893 store paths deleted, 250.19 MiB freed');
    expect(await nix.gc()).toEqual({ freed_mb: 250.2, deleted_paths: 893 });
    expect(fake.scripts.at(-1)).toContain('--delete-generations old');
    expect(fake.scripts.at(-1)).toContain('nix-store --gc');
  });

  it('one writer at a time: concurrent converges run one after another', async () => {
    const fake = new FakeNix();
    const nix = new NixManager({ storeDir: store, runner: fake, arch: 'aarch64' });
    await nix.ensureBootstrapped();
    let running = 0;
    let max = 0;
    const step = async () => {
      running++;
      max = Math.max(max, running);
      await new Promise((r) => setTimeout(r, 20));
      running--;
      return '';
    };
    fake.next.push(step, step);
    await Promise.all([
      nix.converge({ revision: REV, profiles: [{ scope: 'shared', attrs: ['jq'] }] }),
      nix.converge({ revision: REV, profiles: [{ scope: 'project', project_id: 'P1', attrs: ['jq'] }] }),
    ]);
    expect(max).toBe(1);
  });
});

describe('Nix in sessions (task 297)', () => {
  it('sessions get /nix read-only and their project + shared profiles on PATH', async () => {
    const data = new NodeDataDir(join(tmp, 'data'), { homes: [join(tmp, 'home')] });
    await data.init();
    // Mounted (empty) before the bootstrap too: a first install during the session shows up in it.
    const before = await data.sessionData({ projectId: '01PROJ' });
    expect(before.mounts).toContainEqual({ source: data.path('nix'), target: '/nix', readonly: true });
    store = data.path('nix');
    const nix = new NixManager({ storeDir: store, runner: new FakeNix(), arch: 'aarch64' });
    await nix.ensureBootstrapped();
    await writeProfile('shared', { ripgrep: '15.1.0' });
    await writeProfile('project-01PROJ', { ffmpeg: '8.0' });
    const s = await data.sessionData({ projectId: '01PROJ' });
    expect(s.mounts).toContainEqual({ source: store, target: '/nix', readonly: true });
    expect(s.env.PATH!.split(':').slice(0, 2)).toEqual([
      '/nix/var/vibem/profiles/project-01PROJ/bin',
      '/nix/var/vibem/profiles/shared/bin',
    ]);
    expect(s.env.MANPATH).toBe(
      '/nix/var/vibem/profiles/project-01PROJ/share/man:/nix/var/vibem/profiles/shared/share/man:',
    );
    expect(s.env.LD_LIBRARY_PATH).toBeUndefined();
    // Another project gets its own (not yet existing) profile and the shared one, never 01PROJ's.
    const other = (await data.sessionData({ projectId: '01OTHER' })).env.PATH!;
    expect(other.split(':').slice(0, 2)).toEqual([
      '/nix/var/vibem/profiles/project-01OTHER/bin',
      '/nix/var/vibem/profiles/shared/bin',
    ]);
    expect(other).not.toContain('01PROJ');
  });
});

describe('pins (task 298)', () => {
  it('attr@commit takes that package from another revision and keeps it when the main revision moves', async () => {
    const fake = new FakeNix();
    const nix = new NixManager({ storeDir: store, runner: fake, arch: 'aarch64' });
    await nix.ensureBootstrapped();
    await writeProfile('shared', { ripgrep: '15.1.0' }, REV2);
    // ripgrep pinned at REV2 (installed from REV2): nothing to do although the revision is REV.
    await nix.converge({ revision: REV, profiles: [{ scope: 'shared', attrs: [`ripgrep@${REV2}`] }] });
    expect(fake.scripts).toHaveLength(1); // the bootstrap only
    // Unpinned: re-installed from REV.
    fake.next.push(async () => 'VIBEM_RM shared ripgrep\nVIBEM_ADD shared ripgrep');
    await nix.converge({ revision: REV, profiles: [{ scope: 'shared', attrs: ['ripgrep'] }] });
    expect(fake.scripts.at(-1)).toContain(`'github:NixOS/nixpkgs/${REV}#ripgrep'`);
    // A pin to a third revision installs from it.
    const REV3 = 'd'.repeat(40);
    fake.next.push(async () => '');
    await nix.converge({ revision: REV, profiles: [{ scope: 'shared', attrs: [`ripgrep@${REV3}`] }] });
    expect(fake.scripts.at(-1)).toContain(`'github:NixOS/nixpkgs/${REV3}#ripgrep'`);
  });
});

describe('checks of custom catalog entries (VM-2844)', () => {
  // The check script itself is plain POSIX shell: run it for real.
  const shell = async (script: string) => execFileSync('sh', ['-c', script], { encoding: 'utf8' });
  const at = new Date(0).toISOString();
  const setup = async () => {
    const fake = new FakeNix();
    const nix = new NixManager({ storeDir: store, runner: fake, arch: 'aarch64', now: () => new Date(0) });
    await nix.ensureBootstrapped();
    await writeProfile('shared', { hello: '2.12', jq: '1.8.1' });
    const converge = (smoke?: Record<string, string>, attrs = ['hello', 'jq']) =>
      nix.converge({ revision: REV, profiles: [{ scope: 'shared', attrs, ...(smoke ? { smoke } : {}) }] });
    return { fake, nix, converge };
  };

  it('a failed check keeps its output and runs again; a passed one waits for a new command or package', async () => {
    const { fake, nix, converge } = await setup();
    const smoke = { hello: `echo "it's" broken; echo why >&2; exit 3`, jq: 'true' };
    fake.next.push(shell);
    const failed = [{ attr: 'hello', command: smoke.hello, output: "exit 3\nit's broken\nwhy", at }];
    expect((await converge(smoke)).profiles[0]).toMatchObject({ failed: [], failed_checks: failed });
    expect((await nix.list())[0]!.failed_checks).toEqual(failed);
    // Only the failed one again, with its new command.
    fake.next.push(shell);
    const fixed = await converge({ ...smoke, hello: 'exit 0' });
    expect(fake.scripts.at(-1)).not.toContain("sh -c 'true'");
    expect(fixed.profiles[0]).not.toHaveProperty('failed_checks');
    // All passed: nothing runs. A new version of a package: its check does.
    const runs = fake.scripts.length;
    await converge({ ...smoke, hello: 'exit 0' });
    expect(fake.scripts).toHaveLength(runs);
    await writeProfile('shared', { hello: '2.13', jq: '1.8.1' });
    fake.next.push(shell);
    await converge({ hello: 'exit 0' });
    expect(fake.scripts).toHaveLength(runs + 1);
  });

  it('a removed command drops its failure; a package that is not installed is not checked', async () => {
    const { fake, nix, converge } = await setup();
    fake.next.push(shell);
    await converge({ hello: 'exit 1' });
    expect((await nix.list())[0]!.failed_checks).toHaveLength(1);
    await converge();
    expect((await nix.list())[0]).not.toHaveProperty('failed_checks');
    const runs = fake.scripts.length;
    fake.next.push(async () => 'VIBEM_FAIL shared nope no such attribute');
    await converge({ nope: 'nope --version' }, ['hello', 'jq', 'nope']);
    expect(fake.scripts).toHaveLength(runs + 1); // the install only
  });

  it('says so when the container of the check could not run; the converge still succeeds', async () => {
    const { fake, converge } = await setup();
    fake.next.push(async () => {
      throw new NixError('exit 137', 'failed');
    });
    expect((await converge({ hello: 'hello' })).profiles[0]!.failed_checks![0]!.output).toBe(
      'The check did not run: exit 137',
    );
  });
});

describe('package versions from store paths (task 296)', () => {
  it('drops the output name of multi-output packages', async () => {
    const nix = new NixManager({ storeDir: store, runner: new FakeNix(), arch: 'aarch64' });
    await nix.ensureBootstrapped();
    await writeProfile('shared', {
      jq: '1.8.2-man',
      sqlite: '3.53.3-bin',
      imagemagick: '7.1.2-35',
      shellcheck: '0.11.0-doc',
    });
    const [shared] = await nix.list([{ scope: 'shared' }]);
    expect(Object.fromEntries(shared!.packages.map((p) => [p.attr, p.version]))).toEqual({
      imagemagick: '7.1.2-35',
      jq: '1.8.2',
      shellcheck: '0.11.0',
      sqlite: '3.53.3',
    });
  });
});
