import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  parseEnvFile,
  parseSha256,
  restoredConf,
  selfUpdate,
  SelfUpdateError,
  type ExecResult,
  type MasterAuth,
  type SelfUpdateOptions,
  type SelfUpdateSystem,
} from './self-update.js';

const P = '/opt/vibemachine';
const CONF = '/etc/vibemachine/install.conf';
const BUNDLE = 'bundle-bytes-1.1.0';
const SHA = createHash('sha256').update(BUNDLE).digest('hex');
const confText = (role = 'master') =>
  [
    '# VibeMachine native install',
    `VIBEM_INSTALL_PREFIX=${P}`,
    'VIBEM_INSTALL_DATA=/var/lib/vibemachine',
    'VIBEM_INSTALL_ETC=/etc/vibemachine',
    'VIBEM_INSTALL_BIN=/usr/local/bin',
    'VIBEM_INSTALL_UNITDIR=/etc/systemd/system',
    `VIBEM_INSTALL_ROLE=${role}`,
    'VIBEM_INSTALL_ARCH=arm64',
    'VIBEM_INSTALL_VERSION=1.0.0',
  ].join('\n');

/** An in-memory machine: files, symlinks (relative to their directory), exec handlers and a clock. */
class FakeSystem implements SelfUpdateSystem {
  files = new Map<string, string>();
  links = new Map<string, string>();
  dirs = new Set<string>();
  execs: string[] = [];
  root = true;
  systemd = true;
  healthy: (url: string) => boolean = () => true;
  /** What the new bundle unpacks to. */
  bundle: { version: string; arch: string; os?: string } = { version: '1.1.0', arch: 'arm64' };
  launchd = false;
  userId = 0;
  /** `launchctl kickstart` fails (the job is not loaded). */
  kickstartCode = 0;
  /** How many `launchctl print` calls still find a booted-out job (it shuts down, VM-2173). */
  launchdDraining = 0;
  /** The user's launchd domain with a login session. */
  launchdSession = 'gui/501';
  installCode = 0;
  /** install.sh switches `current` (a failing install.sh may fail before or after). */
  installSwitches = true;
  /** Runs after each `systemctl restart` (node agents write their health file). */
  onRestart: () => void = () => {};
  /** Runs after install.sh (it restarts the units). */
  onInstall: () => void = () => {};
  t = 1_000_000;
  /** Auth of each download / fetchText (undefined = none). */
  auths: (MasterAuth | undefined)[] = [];
  mtimes = new Map<string, number>();
  private n = 0;

  resolve(p: string): string {
    for (const [l, target] of this.links) {
      if (p.startsWith(`${l}/`)) return this.resolve(`${l.slice(0, l.lastIndexOf('/'))}/${target}${p.slice(l.length)}`);
    }
    return p;
  }
  readText(p: string) {
    return Promise.resolve(this.files.get(this.resolve(p)) ?? null);
  }
  exists(p: string) {
    const r = this.resolve(p);
    const inside = [...this.files.keys()].some((k) => k.startsWith(`${r}/`));
    return Promise.resolve(this.files.has(r) || this.links.has(p) || this.dirs.has(r) || inside);
  }
  readlink(p: string) {
    return Promise.resolve(this.links.get(p) ?? null);
  }
  writeText(p: string, text: string) {
    this.files.set(p, text);
    return Promise.resolve();
  }
  setLink(link: string, target: string) {
    this.links.set(link, target);
    return Promise.resolve();
  }
  remove(p: string) {
    for (const m of [this.files, this.links] as Map<string, string>[]) {
      for (const k of [...m.keys()]) if (k === p || k.startsWith(`${p}/`)) m.delete(k);
    }
    for (const d of [...this.dirs]) if (d === p || d.startsWith(`${p}/`)) this.dirs.delete(d);
    return Promise.resolve();
  }
  rename(from: string, to: string) {
    const move = (k: string) => (k === from ? to : k.startsWith(`${from}/`) ? to + k.slice(from.length) : null);
    for (const m of [this.files, this.links] as Map<string, string>[]) {
      for (const [k, v] of [...m]) {
        const n = move(k);
        if (n !== null) {
          m.delete(k);
          m.set(n, v);
        }
      }
    }
    for (const d of [...this.dirs]) {
      const n = move(d);
      if (n !== null) {
        this.dirs.delete(d);
        this.dirs.add(n);
      }
    }
    return Promise.resolve();
  }
  makeTempDir(dir: string, prefix: string) {
    const d = `${dir}/${prefix}${++this.n}`;
    this.dirs.add(d);
    return Promise.resolve(d);
  }
  download(url: string, dest: string, auth?: MasterAuth) {
    this.auths.push(auth);
    const master = url.startsWith('https://m.example.com:3100/api/v1/native-bundles/');
    if (!url.startsWith('https://example.com/') && !master) return Promise.reject(new Error(`${url} answered 404`));
    this.files.set(dest, BUNDLE);
    return Promise.resolve();
  }
  fetchText(url: string, auth?: MasterAuth) {
    this.auths.push(auth);
    const t = this.files.get(url);
    return t === undefined ? Promise.reject(new Error(`${url} answered 404`)) : Promise.resolve(t);
  }
  httpOk(url: string) {
    return Promise.resolve(this.healthy(url));
  }
  sha256(p: string) {
    return Promise.resolve(
      createHash('sha256')
        .update(this.files.get(p) ?? '')
        .digest('hex'),
    );
  }
  stat(p: string) {
    const t = this.files.get(p);
    return Promise.resolve(t === undefined ? null : { bytes: t.length, mtimeMs: this.mtimes.get(p) ?? 0 });
  }
  copy(from: string, to: string) {
    this.files.set(to, this.files.get(from)!);
    return Promise.resolve();
  }
  exec(cmd: string, args: readonly string[]): Promise<ExecResult> {
    this.execs.push([cmd.split('/').pop(), ...args].join(' '));
    if (cmd === 'tar') {
      const top = `${args[args.indexOf('-C') + 1]}/vibemachine-${this.bundle.version}-linux-${this.bundle.arch}`;
      this.files.set(`${top}/VERSION`, `${this.bundle.version}\n`);
      this.files.set(`${top}/ARCH`, `${this.bundle.arch}\n`);
      this.files.set(`${top}/install.sh`, '#!/bin/sh');
      if (this.bundle.os) this.files.set(`${top}/OS`, `${this.bundle.os}\n`);
      this.dirs.add(top);
      return Promise.resolve({ code: 0, stdout: '' });
    }
    if (cmd.endsWith('/vibem-master') || cmd === 'runuser' || cmd === 'sudo')
      return Promise.resolve({ code: 0, stdout: 'note\n/var/lib/x/backups/b1\n' });
    if (cmd.endsWith('/install.sh')) {
      if (this.installSwitches) {
        const v = this.bundle.version;
        this.files.set(`${P}/releases/${v}/VERSION`, `${v}\n`);
        this.links.set(`${P}/previous`, this.links.get(`${P}/current`)!);
        this.links.set(`${P}/current`, `releases/${v}`);
        // Like the real install.sh, it keeps the current and the previous release only.
        const keep = new Set([`releases/${v}`, this.links.get(`${P}/previous`)]);
        for (const k of [...this.files.keys()]) {
          const m = /^\/opt\/vibemachine\/(releases\/[^./][^/]*)\//.exec(k);
          if (m && !keep.has(m[1])) this.files.delete(k);
        }
        // Like the real install.sh, it rewrites install.conf with its own version.
        const conf = this.files.get(CONF);
        if (conf) this.files.set(CONF, conf.replace(/^VIBEM_INSTALL_VERSION=.*$/m, `VIBEM_INSTALL_VERSION=${v}`));
        this.onInstall();
      }
      return Promise.resolve({ code: this.installCode, stdout: '' });
    }
    if (cmd === 'systemctl') this.onRestart();
    if (cmd === 'launchctl' && args[0] === 'kickstart') {
      if (this.kickstartCode) return Promise.resolve({ code: this.kickstartCode, stdout: '' });
      this.onRestart();
    }
    if (cmd === 'launchctl' && args[0] === 'bootstrap') this.onRestart();
    if (cmd === 'launchctl' && args[0] === 'print' && args[1] === this.launchdSession) {
      return Promise.resolve({ code: 0, stdout: '' });
    }
    if (cmd === 'launchctl' && args[0] === 'print') {
      if (this.launchdDraining <= 0) return Promise.resolve({ code: 113, stdout: '' });
      this.launchdDraining--;
    }
    return Promise.resolve({ code: 0, stdout: '' });
  }
  list(dir: string) {
    const names = new Set<string>();
    for (const k of [...this.files.keys(), ...this.dirs]) {
      if (k.startsWith(`${dir}/`)) names.add(k.slice(dir.length + 1).split('/')[0]!);
    }
    return Promise.resolve([...names]);
  }
  isRoot() {
    return this.root;
  }
  systemdUp() {
    return Promise.resolve(this.systemd);
  }
  launchdUp() {
    return Promise.resolve(this.launchd);
  }
  uid() {
    return this.userId;
  }
  now() {
    return this.t;
  }
  sleep(ms: number) {
    this.t += ms;
    return Promise.resolve();
  }
}

let sys: FakeSystem;
let log: string[];
const run = (o: Partial<SelfUpdateOptions> = {}) =>
  selfUpdate({ confPath: CONF, to: 'https://example.com/b.tar.gz', healthTimeoutS: 10, ...o }, sys, (l) => log.push(l));
const leftovers = () => [...sys.dirs, ...sys.files.keys()].filter((k) => k.includes('/.update-'));

beforeEach(() => {
  sys = new FakeSystem();
  log = [];
  sys.files.set(CONF, confText());
  sys.files.set('/etc/vibemachine/vibemachine.env', 'VIBEM_ROLE=master\nVIBEM_PORT=3555\n');
  sys.files.set(`${P}/releases/1.0.0/VERSION`, '1.0.0\n');
  sys.links.set(`${P}/current`, 'releases/1.0.0');
  sys.files.set('https://example.com/b.tar.gz.sha256', `${SHA}  b.tar.gz\n`);
});

describe('vibem self-update (task VM-583)', () => {
  it('downloads, verifies, backs up, installs and waits for the master on its configured port', async () => {
    const urls: string[] = [];
    sys.healthy = (u) => (urls.push(u), urls.length >= 3);
    const r = await run();
    expect(r).toEqual({ status: 'updated', from: '1.0.0', to: '1.1.0', backup: '/var/lib/x/backups/b1' });
    expect(sys.execs[0]).toMatch(/^tar -xzf \/opt\/vibemachine\/releases\/\.update-1\/bundle\.tar\.gz -C /);
    expect(sys.execs.slice(1)).toEqual([
      'vibem-master backup',
      'install.sh --prefix /opt/vibemachine --data /var/lib/vibemachine --etc /etc/vibemachine --bin /usr/local/bin ' +
        '--systemd-dir /etc/systemd/system',
    ]);
    expect(urls[0]).toBe('http://127.0.0.1:3555/api/v1/health');
    expect(sys.links.get(`${P}/current`)).toBe('releases/1.1.0');
    expect(sys.links.get(`${P}/previous`)).toBe('releases/1.0.0');
    expect(leftovers()).toEqual([]);
  });

  it('refuses a bundle whose checksum does not match, before anything changes', async () => {
    sys.files.set('https://example.com/b.tar.gz.sha256', `${'0'.repeat(64)}  b.tar.gz\n`);
    await expect(run()).rejects.toThrow(/checksum mismatch: the bundle has sha256 [0-9a-f]{64}, expected 0{64}/);
    expect(sys.execs).toEqual([]);
    expect(sys.links.get(`${P}/current`)).toBe('releases/1.0.0');
    expect(leftovers()).toEqual([]);
    // No checksum at all is refused too; --sha256 replaces the file.
    sys.files.delete('https://example.com/b.tar.gz.sha256');
    await expect(run()).rejects.toThrow(/no checksum at https:\/\/example.com\/b.tar.gz.sha256 .*give --sha256/);
    await expect(run({ sha256: 'xyz' })).rejects.toThrow(/--sha256 must be 64 hex digits/);
    expect((await run({ sha256: SHA.toUpperCase() })).status).toBe('updated');
  });

  it('takes a file with the .sha256 next to it', async () => {
    sys.files.set('/tmp/b.tar.gz', BUNDLE);
    await expect(run({ to: '/tmp/b.tar.gz' })).rejects.toThrow(/no \/tmp\/b.tar.gz.sha256 next to the bundle/);
    sys.files.set('/tmp/b.tar.gz.sha256', `${SHA}  b.tar.gz\n`);
    expect((await run({ to: '/tmp/b.tar.gz' })).status).toBe('updated');
    await expect(run({ to: '/tmp/none.tar.gz' })).rejects.toThrow(/no bundle at \/tmp\/none.tar.gz/);
  });

  it('refuses without an install, without root, without systemd, for another arch; same version is up to date', async () => {
    sys.root = false;
    await expect(run()).rejects.toThrow(/run it as root/);
    sys.root = true;
    sys.systemd = false;
    await expect(run()).rejects.toThrow(/systemd is not running here: give --no-restart/);
    sys.systemd = true;
    sys.bundle.arch = 'amd64';
    await expect(run()).rejects.toThrow(/the bundle is for linux\/amd64, this install is linux\/arm64/);
    sys.bundle = { version: '1.0.0', arch: 'arm64' };
    expect(await run()).toEqual({ status: 'up_to_date', from: '1.0.0', to: '1.0.0', backup: null });
    expect(sys.execs.filter((e) => !e.startsWith('tar'))).toEqual([]);
    expect(leftovers()).toEqual([]);
    sys.files.delete(CONF);
    await expect(run()).rejects.toBeInstanceOf(SelfUpdateError);
    await expect(run()).rejects.toThrow(/no native install here/);
  });

  it('--no-restart installs without health check; a failed backup stops before the switch', async () => {
    sys.systemd = false;
    sys.healthy = () => false;
    expect((await run({ noRestart: true })).status).toBe('installed');
    expect(sys.execs.at(-1)).toMatch(/install.sh .* --no-start$/);
    expect(log.at(-1)).toMatch(/systemctl restart vibemachine-master/);

    sys.links.set(`${P}/current`, 'releases/1.0.0');
    sys.systemd = true;
    const real = sys.exec.bind(sys);
    sys.exec = (cmd, args) =>
      cmd.endsWith('/vibem-master') ? Promise.resolve({ code: 1, stdout: '' }) : real(cmd, args);
    await expect(run()).rejects.toThrow(/the master backup failed \(exit 1\); --no-backup skips it/);
  });

  it('rolls back when the new master does not become healthy: old release current, failed one removed', async () => {
    sys.healthy = () => sys.links.get(`${P}/current`) === 'releases/1.0.0';
    const r = await run();
    expect(r).toMatchObject({ status: 'rolled_back', from: '1.0.0', to: '1.1.0', backup: '/var/lib/x/backups/b1' });
    expect(r.error).toMatch(/not healthy after 10 s \(the master does not answer http:\/\/127.0.0.1:3555/);
    expect(sys.links.get(`${P}/current`)).toBe('releases/1.0.0');
    expect(sys.links.has(`${P}/previous`)).toBe(false);
    expect(sys.files.has(`${P}/releases/1.1.0/VERSION`)).toBe(false);
    expect(leftovers()).toEqual([]);
    // The backup from before the update goes back before the old release starts (VM-1485).
    expect(sys.execs.slice(-4)).toEqual([
      'install.sh --prefix /opt/vibemachine --data /var/lib/vibemachine --etc /etc/vibemachine --bin /usr/local/bin ' +
        '--systemd-dir /etc/systemd/system',
      'systemctl stop vibemachine-master.service',
      'vibem-master restore /var/lib/x/backups/b1 --force',
      'systemctl restart vibemachine-master.service',
    ]);
    expect(log.join('\n')).toMatch(/restoring the backup \/var\/lib\/x\/backups\/b1/);
    // install.conf names the restored release again, not the failed one (VM-668).
    expect(sys.files.get(CONF)).toBe(confText());
    expect(log.join('\n')).toMatch(/rolling back to 1.0.0[\s\S]*rolled back: 1.0.0 runs again/);
  });

  it('a rollback keeps the release before the restored one as previous: a second step back works (VM-669)', async () => {
    sys.files.set(`${P}/releases/0.9.0/VERSION`, '0.9.0\n');
    sys.links.set(`${P}/previous`, 'releases/0.9.0');
    sys.healthy = () => sys.links.get(`${P}/current`) === 'releases/1.0.0';
    expect(await run()).toMatchObject({ status: 'rolled_back', from: '1.0.0', to: '1.1.0' });
    expect(sys.links.get(`${P}/current`)).toBe('releases/1.0.0');
    expect(sys.links.get(`${P}/previous`)).toBe('releases/0.9.0');
    expect(sys.files.get(`${P}/releases/0.9.0/VERSION`)).toBe('0.9.0\n');
    expect(sys.files.has(`${P}/releases/1.1.0/VERSION`)).toBe(false);
    expect(leftovers()).toEqual([]);

    // install.sh failing before the switch: the parked release is back too.
    sys.installSwitches = false;
    sys.installCode = 2;
    await expect(run()).rejects.toThrow(/before switching/);
    expect(sys.links.get(`${P}/previous`)).toBe('releases/0.9.0');
    expect(sys.files.get(`${P}/releases/0.9.0/VERSION`)).toBe('0.9.0\n');

    // A successful update keeps two releases: 1.0.0 becomes previous, 0.9.0 goes.
    sys.installSwitches = true;
    sys.installCode = 0;
    sys.healthy = () => true;
    expect((await run()).status).toBe('updated');
    expect(sys.links.get(`${P}/previous`)).toBe('releases/1.0.0');
    expect(sys.files.has(`${P}/releases/0.9.0/VERSION`)).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it('a failed downgrade to the previous version restores both releases (VM-669)', async () => {
    sys.files.set(`${P}/releases/0.9.0/VERSION`, '0.9.0\n');
    sys.links.set(`${P}/previous`, 'releases/0.9.0');
    sys.bundle = { ...sys.bundle, version: '0.9.0' };
    sys.healthy = () => sys.links.get(`${P}/current`) === 'releases/1.0.0';
    expect(await run()).toMatchObject({ status: 'rolled_back', from: '1.0.0', to: '0.9.0' });
    expect(sys.links.get(`${P}/current`)).toBe('releases/1.0.0');
    expect(sys.links.get(`${P}/previous`)).toBe('releases/0.9.0');
    expect(sys.files.get(`${P}/releases/0.9.0/VERSION`)).toBe('0.9.0\n');
  });

  it('rolls back when install.sh fails after the switch; reports a failed rollback with the backup', async () => {
    sys.installCode = 1;
    expect(await run()).toMatchObject({ status: 'rolled_back', error: 'install.sh of 1.1.0 failed (exit 1)' });
    expect(sys.links.get(`${P}/current`)).toBe('releases/1.0.0');
    expect(sys.files.get(CONF)).toMatch(/^VIBEM_INSTALL_VERSION=1\.0\.0$/m);

    sys.installCode = 0;
    sys.healthy = () => false;
    const r = await run();
    expect(r.status).toBe('rollback_failed');
    expect(log.at(-1)).toMatch(/1.0.0 is not healthy after the rollback either: .*\/var\/lib\/x\/backups\/b1/);

    // Failing before the switch changes nothing.
    sys.installSwitches = false;
    sys.installCode = 2;
    sys.execs = [];
    await expect(run()).rejects.toThrow(/install.sh of 1.1.0 failed \(exit 2\) before switching; 1.0.0 still runs/);
    expect(sys.execs.some((e) => e.startsWith('systemctl'))).toBe(false);
  });

  it('a node waits for an agent started after the restart and connected; no backup', async () => {
    sys.files.set(CONF, confText('node'));
    sys.files.set('/etc/vibemachine/vibemachine-node.env', 'VIBEM_NODE_CONFIG=/srv/n/node.json\n');
    const health = '/srv/n/node-health.json';
    const old = new Date(sys.t - 60_000).toISOString();
    sys.files.set(health, JSON.stringify({ started_at: old, state: 'connected' }));
    let polls = 0;
    sys.sleep = (ms) => {
      sys.t += ms;
      // The new agent starts, connects after a while.
      if (++polls === 2)
        sys.files.set(health, JSON.stringify({ started_at: new Date(sys.t).toISOString(), state: 'connecting' }));
      if (polls === 4)
        sys.files.set(health, JSON.stringify({ started_at: new Date(sys.t).toISOString(), state: 'connected' }));
      return Promise.resolve();
    };
    expect(await run()).toEqual({ status: 'updated', from: '1.0.0', to: '1.1.0', backup: null });
    expect(sys.execs.some((e) => e.includes('vibem-master'))).toBe(false);
    // A master install with a service user backs up as that user.
    sys.files.set(CONF, `${confText()}\nVIBEM_INSTALL_USER=vibemachine`);
    sys.links.set(`${P}/current`, 'releases/1.0.0');
    sys.execs = [];
    await run();
    expect(sys.execs[1]).toBe('runuser -u vibemachine -- /usr/local/bin/vibem-master backup');
    sys.files.set(CONF, confText('node'));
    expect(polls).toBe(4);

    // An agent that never reconnects: rollback restarts vibemachine-node.
    sys.links.set(`${P}/current`, 'releases/1.0.0');
    sys.sleep = (ms) => ((sys.t += ms), Promise.resolve());
    sys.onRestart = () =>
      sys.files.set(health, JSON.stringify({ started_at: new Date(sys.t).toISOString(), state: 'connected' }));
    sys.onInstall = () =>
      sys.files.set(health, JSON.stringify({ started_at: new Date(sys.t).toISOString(), state: 'incompatible' }));
    const r = await run();
    expect(r).toMatchObject({ status: 'rolled_back' });
    expect(r.error).toMatch(/the node agent is incompatible, not connected to the master/);
    expect(sys.execs.at(-1)).toBe('systemctl restart vibemachine-node.service');
  });
});

describe('vibem self-update on macOS (launchd, task VM-2168)', () => {
  const darwinConf = (unitdir: string, extra: string[] = []) =>
    [...confText().split('\n'), 'VIBEM_INSTALL_OS=darwin', `VIBEM_INSTALL_UNITDIR=${unitdir}`, ...extra].join('\n');

  beforeEach(() => {
    sys.systemd = false;
    sys.launchd = true;
    sys.bundle = { version: '1.1.0', arch: 'arm64', os: 'darwin' };
  });

  it('LaunchDaemons: root, backup as the service user with sudo, rollback through launchctl', async () => {
    sys.files.set(CONF, darwinConf('/Library/LaunchDaemons', ['VIBEM_INSTALL_USER=vibemachine']));
    expect((await run()).status).toBe('updated');
    expect(sys.execs[1]).toBe('sudo -H -u vibemachine -- /usr/local/bin/vibem-master backup');
    expect(sys.execs[2]).toMatch(/--systemd-dir \/Library\/LaunchDaemons$/);

    sys.links.set(`${P}/current`, 'releases/1.0.0');
    sys.execs = [];
    sys.healthy = () => sys.links.get(`${P}/current`) === 'releases/1.0.0';
    expect((await run()).status).toBe('rolled_back');
    expect(sys.execs.slice(-4)).toEqual([
      'launchctl bootout system/com.vibemachine.master',
      'launchctl print system/com.vibemachine.master',
      'sudo -H -u vibemachine -- /usr/local/bin/vibem-master restore /var/lib/x/backups/b1 --force',
      'launchctl kickstart -k system/com.vibemachine.master',
    ]);
    // bootout returns while the job still shuts down: the restore waits until launchd has let go of it (VM-2173).
    sys.links.set(`${P}/current`, 'releases/1.0.0');
    sys.execs = [];
    sys.launchdDraining = 2;
    const t0 = sys.t;
    expect((await run()).status).toBe('rolled_back');
    const bootout = sys.execs.indexOf('launchctl bootout system/com.vibemachine.master');
    expect(sys.execs.slice(bootout, bootout + 5)).toEqual([
      'launchctl bootout system/com.vibemachine.master',
      'launchctl print system/com.vibemachine.master',
      'launchctl print system/com.vibemachine.master',
      'launchctl print system/com.vibemachine.master',
      'sudo -H -u vibemachine -- /usr/local/bin/vibem-master restore /var/lib/x/backups/b1 --force',
    ]);
    expect(sys.t - t0).toBeGreaterThanOrEqual(2000);
    // A job that is not loaded (the bootout above) is bootstrapped from its plist.
    sys.links.set(`${P}/current`, 'releases/1.0.0');
    sys.execs = [];
    sys.kickstartCode = 113;
    expect((await run()).status).toBe('rolled_back');
    expect(sys.execs.slice(-2)).toEqual([
      'launchctl kickstart -k system/com.vibemachine.master',
      'launchctl bootstrap system /Library/LaunchDaemons/com.vibemachine.master.plist',
    ]);

    sys.root = false;
    await expect(run()).rejects.toThrow(/run it as root/);
  });

  it('LaunchAgents: as the user without sudo, the gui domain, no sudo for the backup', async () => {
    sys.files.set(CONF, darwinConf('/Users/me/Library/LaunchAgents', ['VIBEM_INSTALL_USER=me']));
    await expect(run()).rejects.toThrow(/runs as your user \(LaunchAgents\): run it without sudo/);
    sys.root = false;
    sys.userId = 501;
    sys.healthy = () => sys.links.get(`${P}/current`) === 'releases/1.0.0';
    expect((await run()).status).toBe('rolled_back');
    expect(sys.execs[1]).toBe('vibem-master backup');
    // Without the prints that look for the job's domain.
    expect(sys.execs.filter((e) => !e.startsWith('launchctl print')).slice(-3)).toEqual([
      'launchctl bootout gui/501/com.vibemachine.master',
      'vibem-master restore /var/lib/x/backups/b1 --force',
      'launchctl kickstart -k gui/501/com.vibemachine.master',
    ]);
    sys.links.set(`${P}/current`, 'releases/1.0.0');
    expect((await run({ noRestart: true })).status).toBe('installed');
    expect(log.at(-1)).toMatch(/launchctl kickstart -k gui\/501\/com.vibemachine.master/);
  });

  it('refuses a Linux bundle, no launchctl, and an update from the master without --to', async () => {
    sys.files.set(CONF, darwinConf('/Library/LaunchDaemons'));
    sys.bundle = { version: '1.1.0', arch: 'arm64' };
    await expect(run()).rejects.toThrow(/the bundle is for linux\/arm64, this install is darwin\/arm64/);
    sys.launchd = false;
    await expect(run()).rejects.toThrow(/launchctl is not on PATH: give --no-restart/);
    await expect(
      selfUpdate({ confPath: CONF, healthTimeoutS: 10, noRestart: true }, sys, (l) => log.push(l)),
    ).rejects.toThrow(/the master serves Linux bundles only: give --to vibemachine-<version>-darwin-arm64.tar.gz/);
    // And a darwin bundle on a Linux install.
    sys.files.set(CONF, confText());
    sys.systemd = true;
    sys.bundle = { version: '1.1.0', arch: 'arm64', os: 'darwin' };
    await expect(run()).rejects.toThrow(/the bundle is for darwin\/arm64, this install is linux\/arm64/);
  });
});

describe('vibem self-update without --to: the master’s bundles (task VM-590)', () => {
  const runAuto = (o: Partial<SelfUpdateOptions> = {}) =>
    selfUpdate({ confPath: CONF, healthTimeoutS: 10, ...o }, sys, (l) => log.push(l));
  const drop = (dir: string, version: string, arch = 'arm64', data = BUNDLE) => {
    const f = `${dir}/vibemachine-${version}-linux-${arch}.tar.gz`;
    sys.files.set(f, data);
    sys.files.set(`${f}.sha256`, `${createHash('sha256').update(data).digest('hex')}  x\n`);
  };

  it('a master takes the newest bundle of its arch from <data>/master/bundles or VIBEM_NATIVE_BUNDLE_DIR', async () => {
    const dir = '/var/lib/vibemachine/master/bundles';
    await expect(runAuto()).rejects.toThrow(
      /no bundle for linux\/arm64 in \/var\/lib\/vibemachine\/master\/bundles: drop vibemachine-<version>-linux-arm64/,
    );
    drop(dir, '0.9.0', 'arm64', 'old');
    drop(dir, '1.1.0');
    drop(dir, '2.0.0', 'amd64', 'other arch');
    expect(await runAuto()).toEqual({ status: 'updated', from: '1.0.0', to: '1.1.0', backup: '/var/lib/x/backups/b1' });
    expect(log[0]).toBe(`bundle vibemachine-1.1.0-linux-arm64.tar.gz from ${dir} (the newest)`);
    expect(sys.auths).toEqual([]);

    // Already on it: nothing is unpacked. The newest older than the running release: up to date (--version forces).
    sys.execs = [];
    expect(await runAuto()).toMatchObject({ status: 'up_to_date', from: '1.1.0', to: '1.1.0' });
    expect(sys.execs).toEqual([]);
    sys.files.set('/etc/vibemachine/vibemachine.env', 'VIBEM_PORT=3555\nVIBEM_NATIVE_BUNDLE_DIR=/srv/b\n');
    drop('/srv/b', '0.9.0', 'arm64', 'old');
    expect(await runAuto()).toMatchObject({ status: 'up_to_date', from: '1.1.0', to: '1.1.0' });
    expect(log.at(-1)).toMatch(/the newest bundle in \/srv\/b is 0.9.0, older than 1.1.0 \(--version installs it\)/);
    sys.bundle.version = '0.9.0';
    expect(await runAuto({ version: '0.9.0' })).toMatchObject({ status: 'updated', to: '0.9.0' });
    await expect(runAuto({ version: '3.0.0' })).rejects.toThrow(
      /no bundle of version 3.0.0 for linux\/arm64; it has 0.9.0/,
    );
    await expect(runAuto({ sha256: SHA })).rejects.toThrow(/--sha256 needs --to/);
  });

  it('a node lists its master’s bundles with its node token and CA, prefers the master’s build', async () => {
    sys.files.set(CONF, confText('node'));
    const nodeJson = '/var/lib/vibemachine/node/node.json';
    await expect(runAuto()).rejects.toThrow(/node.json holds no master URL and node token \(has this node joined\?\)/);
    sys.files.set(
      nodeJson,
      JSON.stringify({ master: 'https://m.example.com:3100/', name: 'b', node_id: 'n1', token: 'vbn_x', ca: 'PEM' }),
    );
    await expect(runAuto()).rejects.toThrow(/cannot list the master's bundles: .*answered 404; give --to/);
    const listUrl = 'https://m.example.com:3100/api/v1/native-bundles?filter[arch]=arm64&limit=500';
    const item = (version: string, arch = 'arm64', master_build = false) => ({
      master_build,
      file: `vibemachine-${version}-linux-${arch}.tar.gz`,
      version,
      arch,
      sha256: SHA,
      modified_at: '2026-12-01T00:00:00Z',
    });
    sys.files.set(listUrl, JSON.stringify({ items: [item('1.2.0'), item('1.1.0', 'arm64', true)], next_cursor: null }));
    sys.onInstall = () =>
      sys.files.set(
        '/var/lib/vibemachine/node/node-health.json',
        JSON.stringify({ started_at: new Date(sys.t).toISOString(), state: 'connected' }),
      );
    expect(await runAuto()).toEqual({ status: 'updated', from: '1.0.0', to: '1.1.0', backup: null });
    expect(log.join('\n')).toMatch(
      /bundle vibemachine-1.1.0-linux-arm64.tar.gz from the master at https:\/\/m.example.com:3100 \(the master's own build 1.1.0\)/,
    );
    expect(log.join('\n')).toMatch(
      /downloading https:\/\/m.example.com:3100\/api\/v1\/native-bundles\/vibemachine-1.1.0/,
    );
    // The refused listing above, the listing, the download: all with the node token and the pinned CA.
    expect(sys.auths).toEqual(Array(3).fill({ token: 'vbn_x', ca: 'PEM' }));

    // No bundle of the master's build: the newest; none for the arch: an error.
    sys.links.set(`${P}/current`, 'releases/1.0.0');
    sys.bundle.version = '1.2.0';
    sys.files.set(listUrl, JSON.stringify({ items: [item('1.2.0'), item('1.1.0')], next_cursor: null }));
    expect(await runAuto()).toMatchObject({ status: 'updated', to: '1.2.0' });
    expect(log.join('\n')).toMatch(
      /1.2.0-linux-arm64.tar.gz from the master at https:\/\/m.example.com:3100 \(the newest\)/,
    );
    sys.files.set(listUrl, JSON.stringify({ items: [], next_cursor: null }));
    await expect(runAuto()).rejects.toThrow(
      /the master at https:\/\/m.example.com:3100 serves no bundle for linux\/arm64/,
    );
  });
});

describe('restoredConf (VM-668)', () => {
  it('sets the version line to the restored release, adds it when missing, keeps an unknown version out', () => {
    expect(restoredConf(confText().replace('=1.0.0', '=0.9.0'), '1.0.0')).toBe(confText());
    expect(restoredConf('VIBEM_INSTALL_ROLE=master', '1.0.0')).toBe(
      'VIBEM_INSTALL_ROLE=master\nVIBEM_INSTALL_VERSION=1.0.0\n',
    );
    expect(restoredConf('A=1\n', 'unknown version')).toBe('A=1\n');
  });
});

describe('parsers', () => {
  it('reads env files and sha256 lines', () => {
    expect(parseEnvFile('# c\nA=1\nexport B=\'two words\'\nC="x"\n bad line\n')).toEqual({
      A: '1',
      B: 'two words',
      C: 'x',
    });
    expect(parseSha256(`${SHA.toUpperCase()}  f.tar.gz`)).toBe(SHA);
    expect(parseSha256('abc')).toBeNull();
  });
});
