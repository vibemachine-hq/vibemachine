import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
  const r = spawnSync('/bin/sh', [join(from, 'install.sh'), ...args], { ...runOptions(os), encoding: 'utf8' });
  return { status: r.status, out: r.stdout + r.stderr };
}
const runOptions = (os) => ({
  cwd: dir,
  env: {
    PATH: `${at('stub')}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: at('home'),
    VIBEM_INSTALL_OS: os === 'darwin' ? 'Darwin' : 'Linux',
    VIBEM_INSTALL_UID: '501',
    VIBEM_INSTALL_MACHINE: 'arm64',
  },
});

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

it('an install on the data an --uninstall kept remembers the user and which users were created (VM-2938)', () => {
  const b = install('linux', ...moved());
  const conf = at('etc/install.conf');
  const user = userInfo().username;
  put(
    conf,
    readFileSync(conf, 'utf8')
      .replace(/^VIBEM_INSTALL_USER_CREATED=.*$/m, 'VIBEM_INSTALL_USER_CREATED=1')
      .replace(/^VIBEM_INSTALL_RUN_USER_CREATED=.*$/m, 'VIBEM_INSTALL_RUN_USER_CREATED=vmrun')
      .replace(/^VIBEM_INSTALL_MEMORY_MAX=.*$/m, 'VIBEM_INSTALL_MEMORY_MAX=3G'),
  );
  expect(run('linux', b, '--uninstall', ...moved()).status).toBe(0);
  expect(existsSync(conf)).toBe(false);
  // Without --user: the kept data is that user's.
  const r = run('linux', b, '--role', 'master', '--no-start', ...moved());
  expect(r.status, r.out).toBe(0);
  const lines = readFileSync(conf, 'utf8').split('\n');
  for (const l of ['USER_CREATED=1', 'RUN_USER_CREATED=vmrun', `USER=${user}`, 'MEMORY_MAX=3G'])
    expect(lines).toContain(`VIBEM_INSTALL_${l}`);
  expect(existsSync(at('etc/uninstalled.conf'))).toBe(false);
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

// A macOS session is a process group of its own that outlives the services (VM-2937). Real process groups; `date` takes
// the BSD options and the boot id is a stand-in.
describe('sessions of the host runtime on macOS', () => {
  const groups = [];
  let b;
  beforeEach(() => {
    b = install('darwin', ...moved());
    script(at('stub/sysctl'), 'echo BOOT-1');
    script(at('stub/date'), '[ "$1 $2" = "-j -f" ] || exec /usr/bin/date "$@"\nexec /usr/bin/date -u -d "$4 UTC" "$5"');
  });
  afterEach(() => {
    for (const g of groups.splice(0)) if (alive(g)) process.kill(-g, 'SIGKILL');
  });
  const alive = (g) => {
    try {
      return process.kill(-g, 0);
    } catch {
      return false;
    }
  };
  /** Starts a session and writes its state file as DarwinHostRuntime does; `leader` changes what it says. */
  const session = async (name, { sh = 'echo up; exec sleep 300', state = 'data/node', leader = (l) => l } = {}) => {
    const child = spawn('/bin/sh', ['-c', sh], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    groups.push(child.pid);
    await new Promise((up) => child.stdout.once('data', up));
    const ps = spawnSync('ps', ['-o', 'lstart=', '-p', String(child.pid)], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    });
    const l = leader({ boot: 'BOOT-1', startedAt: Date.parse(`${ps.stdout.trim()} UTC`) / 1000 });
    const labels = { 'vibem.managed': 'true', 'vibem.kind': 'run' };
    put(
      at(state, 'runtime/host/units', `${name}.json`),
      JSON.stringify({ runId: name, labels, pgid: child.pid, ...(l ? { leader: l } : {}) }),
    );
    put(at('default/etc/sudoers.d', `vibem-full-${name}`));
    return child.pid;
  };
  /** Not spawnSync: the sessions are this process's children, which it must reap. */
  const uninstall = (...args) =>
    new Promise((done) => {
      const p = spawn('/bin/sh', [join(b, 'install.sh'), '--uninstall', ...args, ...moved()], runOptions('darwin'));
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      p.on('close', (status) => done({ status, out }));
    });

  it.each([[[]], [['--purge']]])('--uninstall %j ends them, in every node data directory', async (purge) => {
    // `sleep` of the script stays real for one second at most.
    script(at('stub/sleep'), 'exec /bin/sleep 0.1');
    const own = [
      await session('vibem-run-01a'),
      // Deaf to SIGINT, like a program that catches it.
      await session('vibem-run-01deaf', { state: 'data/node/data', sh: "trap '' INT; echo up; sleep 300; sleep 300" }),
    ];
    const other = await session('vibem-run-01other', { state: 'other/node' });
    const r = await uninstall(...purge);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('stopping the running sessions: vibem-run-01a vibem-run-01deaf');
    for (const g of own) expect(alive(g)).toBe(false);
    expect(alive(other)).toBe(true);
    expect(readdirSync(at('default/etc/sudoers.d'))).toEqual(['vibem-full-vibem-run-01other']);
    expect(existsSync(at('data/node/runtime/host/units/vibem-run-01a.json'))).toBe(purge.length === 0);
  });

  it.each([
    ['of an earlier boot', (l) => ({ ...l, boot: 'BOOT-0' }), false],
    ['with another start time', (l) => ({ ...l, startedAt: l.startedAt - 60 }), false],
    ['without a leader on record', () => null, true],
  ])('a group %s goes on', async (_, leader, named) => {
    const g = await session('vibem-run-01a', { leader });
    const r = await uninstall();
    expect(r.status, r.out).toBe(0);
    expect(alive(g)).toBe(true);
    expect(r.out.includes(`process group ${g} may be left of the session vibem-run-01a`), r.out).toBe(named);
    expect(r.out).not.toContain('stopping the running sessions');
  });
});

// Containers outlive the services as well (VM-2937). The stand-in docker keeps each one as a directory with its labels
// (node, kind), its image's node label and `running`; one named *stuck* cannot be stopped.
describe.each(['linux', 'darwin'])('containers of the node (%s)', (os) => {
  const NODE = '01MANVA2886GC554G5MF7VJXH3';
  const OTHER = '01MANS7T5PQXTF4Q9DBA8WJFK0';
  const container = (name, { node = NODE, kind = 'run', image = '' } = {}) => {
    for (const [f, v] of Object.entries({ node, kind, image, running: '' })) put(at('containers', name, f), v);
  };
  const running = () => readdirSync(at('containers')).filter((c) => existsSync(at('containers', c, 'running')));
  let b;
  beforeEach(() => {
    b = install(os, ...moved());
    script(
      at('stub/docker'),
      `echo "$DOCKER_HOST $*" >>'${at('docker-calls')}'
cd '${at('containers')}' || exit 1
for last in "$@"; do :; done
case "$*" in
  'ps '*)
    for c in *; do
      case "$*" in 'ps -aq'*) ;; *) [ -e "$c/running" ] || continue ;; esac
      case "$last" in label=vibem.node=*) [ "$(cat "$c/node")" = "\${last##*=}" ] || continue ;; esac
      echo "$c"
    done ;;
  'inspect -f {{.Image}}'*) echo "$last" ;;
  'inspect -f {{.Name}}'*) shift 3; for c in "$@"; do echo "/$c"; done ;;
  'inspect '*) cat "$last/kind" ;;
  'image inspect'*) [ "$(cat "$last/image")" != gone ] && cat "$last/image" ;;
  'stop '*) shift 3; for c in "$@"; do case "$c" in *stuck*) ;; *) rm -f "$PWD/$c/running" ;; esac; done ;;
  'rm '*) shift 3; for c in "$@"; do case "$c" in *stuck*) ;; *) rm -rf "$PWD/$c" ;; esac; done ;;
  *) exit 1 ;;
esac`,
    );
  });

  it.each([
    ['a joined node', 'data/node/node.json', JSON.stringify({ name: 'n', node_id: NODE, token: 't' }, null, 2)],
    ['the node of a master', 'data/node/node-id', `${NODE}\n`],
  ])('--uninstall stops those of %s, --purge removes them', (_, file, text) => {
    put(at(file), text);
    container('run-1');
    container('stack-1', { kind: 'test_stack' });
    container('theirs', { node: OTHER });
    container('old', { node: '' });
    // Started by hand from an image that a run built: the labels are the image's.
    container('deployed', { kind: 'test_stack', image: NODE });
    container('deployed-gone', { kind: 'test_stack', image: 'gone' });
    const left = ['deployed', 'deployed-gone', 'old', 'theirs'];
    const r = run(os, b, '--uninstall', ...moved());
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('stopping the running containers of this node: run-1 stack-1\n');
    expect(r.out).toContain("other containers with VibeMachine's label still run");
    expect(running()).toEqual(left);
    expect(existsSync(at('containers/run-1'))).toBe(true);
    const p = run(os, b, '--uninstall', '--purge', ...moved());
    expect(p.status, p.out).toBe(0);
    expect(readdirSync(at('containers'))).toEqual(left);
  });

  it('one that cannot be stopped is named and fails the uninstall', () => {
    put(at('data/node/node-id'), NODE);
    container('stuck');
    const r = run(os, b, '--uninstall', '--purge', ...moved());
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('the container stuck still runs');
  });

  it('asks the Docker of the services', () => {
    put(at('data/node/node-id'), NODE);
    container('run-1');
    if (os === 'darwin') {
      const plist = at('units/com.vibemachine.master.plist');
      const key = '<key>DOCKER_HOST</key><string>unix:///colima.sock</string>';
      put(plist, readFileSync(plist, 'utf8').replace(/<key>EnvironmentVariables<\/key>\s*<dict>\n/, `$&    ${key}\n`));
    } else {
      put(at('etc/vibemachine.env'), 'DOCKER_HOST=unix:///colima.sock\n');
    }
    writeFileSync(at('docker-calls'), '');
    expect(run(os, b, '--uninstall', ...moved()).status).toBe(0);
    const hosts = readFileSync(at('docker-calls'), 'utf8').trim().split('\n');
    expect(new Set(hosts.map((l) => l.split(' ')[0]))).toEqual(new Set(['unix:///colima.sock']));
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
