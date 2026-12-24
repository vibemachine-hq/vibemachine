// The native installer tells run containers the master's LAN address (VM-2906): VIBEM_RUN_MASTER_URL in vibemachine.env,
// written on a first install and into the settings of an older one, never over a value that is there. A stub bundle in a
// temp dir with stand-ins for the commands that would touch the machine; every path is given, nothing is started.
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let dir;
const at = (...p) => join(dir, ...p);
const put = (path, text) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const script = (path, text) => {
  put(path, `#!/bin/sh\n${text}\n`);
  chmodSync(path, 0o755);
};
const ROUTE = 'case "$*" in *"route get"*) echo "192.0.2.1 via 10.0.1.1 dev eth0 src 10.0.1.30 uid 0" ;; esac';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-native-url-'));
  mkdirSync(at('home/Library'), { recursive: true });
  for (const name of ['chown', 'systemctl', 'hostname']) script(at('stub', name), 'exit 0');
  script(at('stub/launchctl'), '[ "$1" != print ]');
  script(at('stub/docker'), 'exit 1');
  script(at('stub/git'), 'echo git version 2.47.0');
  script(at('stub/ip'), ROUTE);
  script(at('stub/route'), 'echo "  interface: en0"');
  script(at('stub/ipconfig'), 'echo 10.0.1.44');
  for (const d of ['app/master/dist', 'app/web', 'app/cli/dist/bundle'])
    mkdirSync(at('bundle', d), { recursive: true });
  put(at('bundle/VERSION'), '1.0.0\n');
  put(at('bundle/ARCH'), 'arm64\n');
  script(at('bundle/node/bin/node'), 'echo v22.0.0');
  copyFileSync(join(ROOT, 'images/native/install.sh'), at('bundle/install.sh'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const envFile = () => at('etc/vibemachine.env');
const urls = () => readFileSync(envFile(), 'utf8').match(/^VIBEM_RUN_MASTER_URL=.*$/gm) ?? [];

/** Installs (or upgrades) the stub bundle; returns the installer's output. */
function install({ os = 'linux', env = {}, args = [] } = {}) {
  if (os === 'darwin') put(at('bundle/OS'), 'darwin\n');
  const paths = { prefix: 'app', data: 'data', etc: 'etc', bin: 'bin', 'systemd-dir': 'units' };
  const r = spawnSync(
    '/bin/sh',
    [
      at('bundle/install.sh'),
      '--no-start',
      '--user',
      userInfo().username,
      ...Object.entries(paths).flatMap(([k, v]) => [`--${k}`, at(v)]),
      ...args,
    ],
    {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: `${at('stub')}:/usr/bin:/bin:/usr/sbin:/sbin`,
        HOME: at('home'),
        VIBEM_INSTALL_OS: os === 'darwin' ? 'Darwin' : 'Linux',
        VIBEM_INSTALL_UID: '501',
        VIBEM_INSTALL_MACHINE: 'arm64',
        ...env,
      },
    },
  );
  expect(r.status, r.stdout + r.stderr).toBe(0);
  return r.stdout + r.stderr;
}

it('writes the LAN address and port once; an upgrade keeps an edited value', () => {
  expect(install({ args: ['--port', '3107'] })).toContain('run containers reach the master at http://10.0.1.30:3107');
  expect(urls()).toEqual(['VIBEM_RUN_MASTER_URL=http://10.0.1.30:3107']);
  writeFileSync(envFile(), readFileSync(envFile(), 'utf8').replace('10.0.1.30', '10.0.1.99'));
  install();
  expect(urls()).toEqual(['VIBEM_RUN_MASTER_URL=http://10.0.1.99:3107']);
});

it('an upgrade adds it to older settings, with the installed port, also after a last line without a newline', () => {
  install({ args: ['--port', '3107'] });
  const old = readFileSync(envFile(), 'utf8').split('# How run containers')[0];
  writeFileSync(envFile(), `${old}VIBEM_LOG_LEVEL=debug`);
  install({ args: ['--port', '3999'] });
  expect(urls()).toEqual(['VIBEM_RUN_MASTER_URL=http://10.0.1.30:3107']);
  expect(readFileSync(envFile(), 'utf8')).toMatch(/^VIBEM_LOG_LEVEL=debug$/m);
});

it('takes the value given to install.sh; a master on one address of its own gets none', () => {
  install({ env: { VIBEM_RUN_MASTER_URL: 'http://vibem.example.com:3100' } });
  expect(urls()).toEqual(['VIBEM_RUN_MASTER_URL=http://vibem.example.com:3100']);
  writeFileSync(envFile(), 'VIBEM_ROLE=master+node\nVIBEM_PORT=3100\n');
  appendFileSync(envFile(), 'VIBEM_HOST=10.0.1.31\n');
  install();
  expect(urls()).toEqual([]);
});

it('says what to set when the machine has no LAN address', () => {
  script(at('stub/ip'), 'exit 0');
  expect(install()).toContain('run containers cannot reach the master until VIBEM_RUN_MASTER_URL=http://');
  expect(urls()).toEqual([]);
});

it('macOS: only with a running Docker (host runs keep 127.0.0.1)', () => {
  install({ os: 'darwin' });
  expect(urls()).toEqual([]);
  script(at('stub/docker'), 'exit 0');
  install({ os: 'darwin' });
  expect(urls()).toEqual(['VIBEM_RUN_MASTER_URL=http://10.0.1.44:3100']);
});

it('ends with the log and doctor commands for a master that does not answer (VM-2880)', () => {
  const end = (o) => install(o).trimEnd().split('\n').slice(-3);
  const doctor = `${at('bin/vibem-master')} doctor --fix`;
  expect(end({})).toEqual([
    'If the master does not answer:',
    '  read its log:         journalctl -u vibemachine-master -n 100',
    `  check and repair it:  ${doctor}`,
  ]);
  // As root: the log with sudo, doctor as the service user (it compares the owner of the data with who runs it).
  const { username } = userInfo();
  expect(end({ env: { VIBEM_INSTALL_UID: '0' } })).toEqual([
    'If the master does not answer:',
    '  read its log:         sudo journalctl -u vibemachine-master -n 100',
    `  check and repair it:  sudo ${username === 'root' ? '' : `-u ${username} `}${doctor}`,
  ]);
  expect(end({ os: 'darwin' }).slice(1)).toEqual([
    `  read its log:         tail -n 100 ${at('data/logs/vibemachine-master.log')}`,
    `  check and repair it:  ${doctor}`,
  ]);
});
