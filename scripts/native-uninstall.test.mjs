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
  ]) {
    const [name, path] = line.split('=');
    const parts = text.split(new RegExp(`^( *)${line}$`, 'm'));
    if (parts.length !== 3) throw new Error(`install.sh has no single line ${line}: this test would use the real path`);
    text = `${parts[0]}${parts[1]}${name}='${at('default')}${path}'${parts[2]}`;
  }
  return text;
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
