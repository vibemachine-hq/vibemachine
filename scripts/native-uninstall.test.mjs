import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// images/native/install.sh --uninstall of installs with moved paths (VM-2371): it removes what the installer made, by
// name, from the paths of the install's install.conf. The script from a stub bundle in a temp dir, with stand-ins for
// the commands that would touch the machine. Real users and default paths: scripts/native-user-it.sh.
//
// An uninstaller with a bug deletes real directories: run containers and nodes keep their workspaces below its default
// /var/lib/vibemachine. So nothing here may reach outside the temp dir, whatever the script does: its default paths
// are rewritten into it (installerText), and the `rm` it finds refuses every other path.
let dir;
const at = (...p) => join(dir, ...p);
const put = (path, text = 'x') => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const script = (path, text) => {
  put(path, `#!/bin/sh\n${text}\n`);
  chmodSync(path, 0o755);
};

/** install.sh with its default directories in the temp dir. */
function installerText() {
  let text = readFileSync(join(ROOT, 'images/native/install.sh'), 'utf8');
  for (const line of [
    'prefix=/opt/vibemachine',
    'data=/var/lib/vibemachine',
    'etc=/etc/vibemachine',
    'bin=/usr/local/bin',
    'unitdir=/etc/systemd/system',
    'unitdir=/Library/LaunchDaemons',
    'sudoersdir=/etc/sudoers.d',
  ]) {
    const [name, path] = line.split('=');
    const parts = text.split(new RegExp(`^( *)${line}$`, 'm'));
    if (parts.length !== 3) throw new Error(`install.sh has no single line ${line}: this test would use the real path`);
    text = `${parts[0]}${parts[1]}${name}='${at('default')}${path}'${parts[2]}`;
  }
  // systemd runs where the test says so (the systemctl it finds is a stand-in).
  const booted = '[ -d /run/systemd/system ]';
  if (text.split(booted).length !== 2) throw new Error(`install.sh has no single ${booted}`);
  return text.replace(booted, `[ -d '${at('run-systemd')}' ]`);
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'vibem-native-uninstall-')));
  mkdirSync(at('home/Library'), { recursive: true });
  for (const name of ['chown', 'systemctl']) script(at('stub', name), 'exit 0');
  script(
    at('stub/rm'),
    `for a in "$@"; do
  case "$a" in
    *..*) echo "rm outside the test: $a" >&2; exit 97 ;;
    -* | '${dir}'/* | /tmp/tmp.*) ;;
    *) echo "rm outside the test: $a" >&2; exit 97 ;;
  esac
done
exec /bin/rm "$@"`,
  );
  // No job is loaded, no Docker.
  script(at('stub/launchctl'), '[ "$1" != print ]');
  script(at('stub/docker'), 'exit 1');
  script(at('stub/git'), 'echo git version 2.47.0');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs an install.sh: `os` linux, or darwin as a user without root (LaunchAgents, default paths below HOME). */
function run(os, from, ...args) {
  const r = spawnSync('/bin/sh', [join(from, 'install.sh'), ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      PATH: `${at('stub')}:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: at('home'),
      VIBEM_INSTALL_OS: os === 'darwin' ? 'Darwin' : 'Linux',
      VIBEM_INSTALL_UID: '501',
      VIBEM_INSTALL_MACHINE: 'arm64',
    },
  });
  return { status: r.status, out: r.stdout + r.stderr };
}

/** The unpacked stub bundle. */
function bundle(os) {
  const b = at('bundle');
  for (const d of ['app/master/dist', 'app/web', 'app/cli/dist/bundle']) mkdirSync(join(b, d), { recursive: true });
  put(join(b, 'VERSION'), '1.0.0\n');
  put(join(b, 'ARCH'), 'arm64\n');
  if (os === 'darwin') put(join(b, 'OS'), 'darwin\n');
  script(join(b, 'node/bin/node'), 'echo v22.0.0');
  put(join(b, 'install.sh'), installerText());
  return b;
}

function install(os, ...args) {
  const b = bundle(os);
  const r = run(os, b, '--role', 'master', '--no-start', '--user', userInfo().username, ...args);
  expect(r.status, r.out).toBe(0);
  return b;
}

const moved = (over = {}) =>
  Object.entries({ prefix: 'app', data: 'data', etc: 'etc', bin: 'bin', 'systemd-dir': 'units', ...over }).flatMap(
    ([k, v]) => [`--${k}`, at(v)],
  );

it('the stand-in rm refuses paths outside the temp dir', () => {
  const r = spawnSync(at('stub/rm'), ['-rf', '/nonexistent/vibemachine'], { encoding: 'utf8' });
  expect(r.status).toBe(97);
});

describe.each(['linux', 'darwin'])('directories with other files (%s)', (os) => {
  const paths = () => moved({ prefix: 'usr-local', data: 'ssd' });
  let b;
  beforeEach(() => {
    for (const d of ['usr-local', 'ssd', 'bin', 'etc']) put(at(d, 'photos/holiday.jpg'), 'not ours');
    b = install(os, ...paths());
  });

  it('--uninstall removes the app and the commands only', () => {
    const r = run(os, b, '--uninstall', ...paths());
    expect(r.status, r.out).toBe(0);
    for (const gone of ['usr-local/releases', 'usr-local/current', 'bin/vibem'])
      expect(existsSync(at(gone))).toBe(false);
    for (const d of ['usr-local', 'ssd', 'bin', 'etc']) expect(existsSync(at(d, 'photos/holiday.jpg'))).toBe(true);
    expect(existsSync(at('ssd/master'))).toBe(true);
    expect(r.out).toContain(`kept ${at('usr-local')}: it still holds photos`);
  });

  it('--purge removes the data and settings, not the other files there', () => {
    const r = run(os, b, '--uninstall', '--purge', ...paths());
    expect(r.status, r.out).toBe(0);
    for (const gone of ['ssd/master', 'ssd/node', 'ssd/logs', 'etc/vibemachine.env', 'etc/install.conf']) {
      expect(existsSync(at(gone)), gone).toBe(false);
    }
    for (const d of ['usr-local', 'ssd', 'bin', 'etc']) expect(existsSync(at(d, 'photos/holiday.jpg'))).toBe(true);
    expect(r.out).toContain(`kept ${at('ssd')}: it still holds photos`);
  });
});

it('data and settings below --prefix survive an --uninstall and go with --purge', () => {
  const paths = moved({ prefix: 'srv', data: 'srv/data', etc: 'srv/etc' });
  const b = install('linux', ...paths);
  put(at('srv/data/master/vibemachine.db'), 'the database');
  const r = run('linux', b, '--uninstall', ...paths);
  expect(r.out).toContain(`data in ${at('srv/data')} and settings in ${at('srv/etc')} were kept`);
  expect(existsSync(at('srv/data/master/vibemachine.db'))).toBe(true);
  expect(existsSync(at('srv/releases'))).toBe(false);
  expect(run('linux', b, '--uninstall', '--purge', '--etc', at('srv/etc')).status).toBe(0);
  expect(existsSync(at('srv'))).toBe(false);
});

it('a linked data directory is named, its target stays', () => {
  const b = install('linux', ...moved());
  rmSync(at('data/master'), { recursive: true });
  put(at('disk/vibemachine.db'));
  symlinkSync(at('disk'), at('data/master'));
  const r = run('linux', b, '--uninstall', '--purge', ...moved());
  expect(r.out).toContain(`note: ${at('data/master')} is a link; what it points to stays: ${at('disk')}`);
  expect(existsSync(at('disk/vibemachine.db'))).toBe(true);
});

// Host-runtime sessions are transient units that outlive the services (VM-2922). The stand-in systemctl keeps the
// running units as files in active/; a unit named *deaf* ignores a stop, *stuck* a SIGKILL too. `sleep` does not wait.
describe('sessions of the host runtime', () => {
  const unit = (state, name) => {
    put(at(state, 'runtime/host/units', `${name}.json`), '{}');
    put(at('active', name));
    put(at('default/etc/sudoers.d', `vibem-full-${name}`));
  };
  const active = (name) => existsSync(at('active', name));
  const sudo = (name) => existsSync(at('default/etc/sudoers.d', `vibem-full-${name}`));
  let b;
  beforeEach(() => {
    b = install('linux', ...moved());
    mkdirSync(at('run-systemd'));
    script(at('stub/sleep'), 'exit 0');
    script(
      at('stub/systemctl'),
      `echo "$*" >>'${at('calls')}'
for u in "$@"; do :; done
u="\${u%.service}"
f='${at('active')}'/"$u"
case "$1 $u" in
  show*) if [ -e "$f" ]; then echo ActiveState=active; else echo ActiveState=inactive; fi ;;
  stop*deaf* | stop*stuck* | kill*stuck*) ;;
  stop* | kill*) rm -f "$f" ;;
esac`,
    );
  });

  it.each([[[]], [['--purge']]])('--uninstall %j stops them, in every node data directory', (purge) => {
    unit('data/node', 'vibem-run-01a');
    unit('data/node/data', 'vibem-run-01deaf');
    unit('ssd/node', 'vibem-run-01c');
    put(at('etc/vibemachine-node.env'), `VIBEM_NODE_DATA=${at('ssd/node')}\n`);
    // Another install's session.
    unit('other/node', 'vibem-run-01other');
    const r = run('linux', b, '--uninstall', ...purge, ...moved());
    expect(r.status, r.out).toBe(0);
    for (const u of ['vibem-run-01a', 'vibem-run-01deaf', 'vibem-run-01c']) {
      expect(active(u), u).toBe(false);
      expect(sudo(u), u).toBe(false);
    }
    expect(active('vibem-run-01other')).toBe(true);
    expect(sudo('vibem-run-01other')).toBe(true);
    const calls = readFileSync(at('calls'), 'utf8');
    expect(calls).toContain('kill --signal=SIGKILL vibem-run-01deaf.service');
    expect(calls).not.toContain('kill --signal=SIGKILL vibem-run-01a.service');
    // A reinstalled node reports how they ended.
    expect(existsSync(at('data/node/runtime/host/units/vibem-run-01a.json'))).toBe(purge.length === 0);
  });

  it('one that cannot be stopped is named and fails the uninstall', () => {
    unit('data/node', 'vibem-run-01stuck');
    const r = run('linux', b, '--uninstall', ...moved());
    expect(r.status).toBe(1);
    expect(r.out).toContain('the session vibem-run-01stuck still runs');
    expect(r.out).toContain('VibeMachine was not removed completely');
  });
});

// A master and a node install with their own directories and a shared service and command directory (VM-2875).
describe.each(['linux', 'darwin'])('two installs that share the service and command directories (%s)', (os) => {
  const paths = (name) => moved({ prefix: `${name}/app`, data: `${name}/data`, etc: `${name}/etc` });
  const service = (name) =>
    at('units', os === 'darwin' ? `com.vibemachine.${name}.plist` : `vibemachine-${name}.service`);
  // The shared directories stand for the default ones of a real machine.
  const shared = () => ['--bin', at('bin'), '--systemd-dir', at('units')];
  const label = (name) => (os === 'darwin' ? `com.vibemachine.${name}` : `vibemachine-${name}.service`);
  beforeEach(() => {
    install(os, ...paths('m'));
    put(at('n/data/node/node.json'), '{}'); // joined: the install asks for no token
    const r = run(os, at('bundle'), '--role', 'node', '--no-start', '--user', userInfo().username, ...paths('n'));
    expect(r.status, r.out).toBe(0);
    mkdirSync(at('run-systemd'));
    for (const name of ['systemctl', 'launchctl'])
      script(at('stub', name), `echo "$*" >>'${at('calls')}'\n[ "$1" != print ]`);
  });

  it.each([
    ['m', 'master', 'n', 'node'],
    ['n', 'node', 'm', 'master'],
  ])('--uninstall --purge of %s leaves the other alone', (mine, own, theirs, other) => {
    for (const s of [service(own), service(other), at(`bin/vibem-${own}`), at(`bin/vibem-${other}`)])
      expect(existsSync(s), s).toBe(true);
    const r = run(os, at(mine, 'app/current'), '--uninstall', '--purge', ...shared());
    expect(r.status, r.out).toBe(0);
    for (const gone of [service(own), at(`bin/vibem-${own}`), at(mine, 'app'), at(mine, 'data'), at(mine, 'etc')])
      expect(existsSync(gone), gone).toBe(false);
    for (const kept of [service(other), at(`bin/vibem-${other}`), at(theirs, 'app/current'), at(theirs, 'etc')])
      expect(existsSync(kept), kept).toBe(true);
    // `vibem` is the one of the install that came last.
    expect(existsSync(at('bin/vibem'))).toBe(mine === 'm');
    expect(r.out).toContain(`kept ${service(other)}: it belongs to the install in ${at(theirs, 'app')}`);
    const calls = readFileSync(at('calls'), 'utf8');
    expect(calls).toContain(label(own));
    expect(calls).not.toContain(label(other));
    // The other one is still found and goes completely.
    const last = run(os, at(theirs, 'app/current'), '--uninstall', '--purge', ...shared());
    expect(last.status, last.out).toBe(0);
    for (const gone of [service(other), at(`bin/vibem-${other}`), at('bin/vibem'), at(theirs, 'app')])
      expect(existsSync(gone), gone).toBe(false);
  });

  // The master's install created its service user and the host-run user (VM-2964). The stand-ins record what is deleted.
  describe('users the purged install created', () => {
    const edit = (path, change) => writeFileSync(path, change(readFileSync(path, 'utf8')));
    const purge = ({ nodeUser, nodeEnv = '' }) => {
      edit(at('m/etc/install.conf'), (t) =>
        t
          .replace(/^VIBEM_INSTALL_USER=.*$/m, 'VIBEM_INSTALL_USER=vmsvc')
          .replace(/^VIBEM_INSTALL_USER_CREATED=.*$/m, 'VIBEM_INSTALL_USER_CREATED=1')
          .replace(/^VIBEM_INSTALL_RUN_USER_CREATED=.*$/m, 'VIBEM_INSTALL_RUN_USER_CREATED=vmrun'),
      );
      // install.sh writes no UserName without root, so the plist gets it here, in its format.
      edit(service('node'), (t) =>
        os === 'darwin'
          ? t.replace('  <key>EnvironmentVariables', `  <key>UserName</key><string>${nodeUser}</string>\n$&`)
          : t.replace(/^User=.*$/m, `User=${nodeUser}`),
      );
      put(at('n/etc/vibemachine-node.env'), nodeEnv);
      for (const u of ['vmsvc', 'vmrun']) put(at('users', u));
      const last = 'for u in "$@"; do :; done';
      script(
        at('stub/id'),
        `${last}\ncase "$u" in vm*) [ -e '${at('users')}'/"$u" ]; exit ;; esac\nexec /usr/bin/id "$@"`,
      );
      script(at('stub/userdel'), `${last}\nrm -f '${at('users')}'/"$u"`);
      script(at('stub/dscl'), `case "$*" in ". -delete /Users/"*) rm -f '${at('users')}'/"\${3#/Users/}" ;; esac`);
      const r = run(os, at('m/app/current'), '--uninstall', '--purge', ...shared());
      expect(r.status, r.out).toBe(0);
      return { out: r.out, left: ['vmsvc', 'vmrun'].filter((u) => existsSync(at('users', u))) };
    };

    it('the service user stays, with a note, while the other service runs as it', () => {
      const { out, left } = purge({ nodeUser: 'vmsvc' });
      expect(left, out).toEqual(['vmsvc']);
      expect(out).toContain('kept system user vmsvc: a service of another install needs it');
      expect(out).toContain('removed system user vmrun');
    });

    it('the host-run user stays while the other service is a root one with host runs', () => {
      const { out, left } = purge({ nodeUser: 'root' });
      expect(left, out).toEqual(['vmrun']);
      expect(out).toContain('kept system user vmrun: a service of another install needs it');
    });

    it.each([
      ['another user', { nodeUser: 'somebody' }],
      ['root without host runs', { nodeUser: 'root', nodeEnv: 'VIBEM_HOST_RUNTIME=off\n' }],
    ])('both go when the other service runs as %s', (_, node) => {
      const { out, left } = purge(node);
      expect(left, out).toEqual([]);
      expect(out).not.toContain('kept system user');
    });
  });
});

describe('the paths come from install.conf', () => {
  const base = () => at('home/Library/VibeMachine-native');

  it('default paths: everything goes', () => {
    install('darwin');
    const r = run('darwin', join(base(), 'app/current'), '--uninstall', '--purge');
    expect(r.out).toContain('VibeMachine removed with its data and settings.');
    expect(existsSync(base())).toBe(false);
  });

  it('data moved with --data goes with --purge, also when --uninstall ran before', () => {
    const b = install('darwin', '--data', at('disk/vibem'));
    expect(run('darwin', join(base(), 'app/current'), '--uninstall').status).toBe(0);
    expect(existsSync(at('disk/vibem/master'))).toBe(true);
    // Nothing is installed any more for whoever looks for install.conf (install.sh --update).
    expect(existsSync(join(base(), 'etc/install.conf'))).toBe(false);
    expect(run('darwin', b, '--uninstall', '--purge').status).toBe(0);
    expect(existsSync(at('disk/vibem'))).toBe(false);
    expect(existsSync(base())).toBe(false);
  });

  it('an app moved with --prefix goes', () => {
    install('darwin', '--prefix', at('disk/app'));
    const r = run('darwin', at('disk/app/current'), '--uninstall');
    expect(r.out).toContain('VibeMachine removed; data in');
    expect(existsSync(at('disk/app'))).toBe(false);
  });

  it('everything moved: found through the service file', () => {
    install('darwin', '--prefix', at('app'), '--data', at('data'), '--etc', at('etc'), '--bin', at('bin'));
    const r = run('darwin', at('app/current'), '--uninstall', '--purge');
    expect(r.status, r.out).toBe(0);
    for (const d of ['app', 'data', 'etc', 'bin/vibem']) expect(existsSync(at(d)), d).toBe(false);
  });

  it.each([
    ['bin', 'bin'],
    ['systemd-dir', 'units'],
  ])('everything moved on Linux: found through --%s; the default directories are not touched', (opt, d) => {
    const elsewhere = at('default/var/lib/vibemachine/node/workspaces/work');
    put(elsewhere);
    install('linux', ...moved());
    const r = run('linux', at('app/current'), '--uninstall', '--purge', `--${opt}`, at(d));
    expect(r.status, r.out).toBe(0);
    for (const gone of ['app', 'data', 'etc', 'bin/vibem', 'units/vibemachine-master.service']) {
      expect(existsSync(at(gone)), gone).toBe(false);
    }
    expect(existsSync(elsewhere)).toBe(true);
  });

  it('settings of another install are refused, nothing is removed', () => {
    install('darwin');
    put(at('second/releases/1.0.0/install.sh'), installerText());
    symlinkSync('releases/1.0.0', at('second/current'));
    const r = run('darwin', at('second/current'), '--uninstall', '--purge');
    expect(r.status).toBe(1);
    expect(r.out).toContain('belongs to another install');
    expect(existsSync(join(base(), 'data/master'))).toBe(true);
    expect(existsSync(join(base(), 'app/current'))).toBe(true);
  });
});
