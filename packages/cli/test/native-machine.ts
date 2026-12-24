// A native install to test on (from the core bug hunt VM-2222). Runs the real images/native/install.sh from stub bundles
// in a temp dir, as this user, with stand-ins for the commands that would touch the machine, and `vibem self-update` with
// its real processSystem(). Time is a file: the stand-in `sleep`, and now()/sleep() of self-update, move it.
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  processSystem,
  selfUpdate,
  type SelfUpdateOptions,
  type SelfUpdateResult,
  type SelfUpdateSystem,
} from '../src/self-update.js';

const ROOT = resolve(import.meta.dirname, '../../..');

// launchd with one domain ($STUB/domain, default gui/501; $STUB/gui-session names a login session next to it): a job is loaded or not; every start sets $STUB/started. The
// first bootstrap of the release in $STUB/bootstrap-fails-once-for is refused, as launchd does after a bootout (VM-2173);
// a plist for the other session type always (Aqua without LimitLoadToSessionType: gui/<uid> only, VM-2951).
const LAUNCHCTL = `#!/bin/sh
echo "launchctl $*" >>"$STUB/calls"
d="$(cat "$STUB/domain")"
start() { cat "$STUB/clock" >"$STUB/started"; readlink "$(readlink "$STUB/current")" >"$STUB/runs"; }
case "$1" in
  print) [ "$2" != "$(cat "$STUB/gui-session" 2>/dev/null)" ] || exit 0
    case "$2" in "$d") exit 0 ;; "$d"/*) [ -e "$STUB/loaded" ] && exit 0 ;; esac; exit 113 ;;
  bootout) case "$2" in "$d"/*) [ -e "$STUB/loaded" ] || exit 3; rm -f "$STUB/loaded" "$STUB/runs"; exit 0 ;; esac; echo "Boot-out failed: 125: Domain does not support specified action" >&2; exit 125 ;;
  kickstart) case "$3" in "$d"/*) [ -e "$STUB/loaded" ] || exit 113; start; exit 0 ;; esac; exit 113 ;;
  bootstrap) [ "$2" = "$d" ] || { echo "Bootstrap failed: 125: Domain does not support specified action" >&2; exit 125; }
    t=Aqua; grep -q '<key>LimitLoadToSessionType</key><string>Background</string>' "$3" && t=Background
    case "$2/$t" in gui/*/Background | user/*/Aqua) echo "Bootstrap failed: 5: Input/output error" >&2; exit 5 ;; esac
    if [ "$(cat "$STUB/bootstrap-fails-once-for" 2>/dev/null)" = "$(basename "$(readlink "$(readlink "$STUB/current")")")" ]; then rm -f "$STUB/bootstrap-fails-once-for"; echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; fi
    : >"$STUB/loaded"; start; exit 0 ;;
esac
exit 0
`;
// The bundled node: --version, and the health question of install.sh (healthy $STUB/slow seconds after the start).
const NODE = `#!/bin/sh
[ "$1" = --version ] && { echo v22.0.0; exit 0; }
[ "$1" = -e ] && exec "$STUB/healthy"
# vibem-master backup | restore <path> --force. A restore next to a running master is refused, as the real one is: the
# master holds the lock of its data directory (packages/master/src/admin.ts whileStopped, lock.ts).
if [ "\${2:-}" = backup ]; then
  [ -n "$VIBEM_DATA_DIR" ] || { echo "error: no master database at .data/vibem.db (check VIBEM_DATA_DIR / VIBEM_DB_PATH)" >&2; exit 1; }
  echo "$STUB/backup-1"
fi
if [ "\${2:-}" = restore ]; then
  if [ -s "$STUB/runs" ]; then echo "restore refused" >>"$STUB/events"; echo "error: another master is using this data; stop it first" >&2; exit 1; fi
  echo "restored" >>"$STUB/events"
fi
exit 0
`;
// Healthy when the job runs, its release is not named in $STUB/broken, and $STUB/slow seconds went by since its start.
const HEALTHY = `#!/bin/sh
[ -s "$STUB/runs" ] || exit 1
[ "$(cat "$STUB/runs")" != "releases/$(cat "$STUB/broken" 2>/dev/null)" ] || exit 1
[ "$(($(cat "$STUB/clock") - $(cat "$STUB/started")))" -ge "$(cat "$STUB/slow" 2>/dev/null || echo 0)" ]
`;

// systemd with a master unit that runs or not: every start sets $STUB/started, as launchctl above (VM-2972).
const SYSTEMCTL = `#!/bin/sh
echo "systemctl $*" >>"$STUB/calls"
case "$1" in
  start | restart) cat "$STUB/clock" >"$STUB/started"; readlink "$(readlink "$STUB/current")" >"$STUB/runs" ;;
  stop | disable) rm -f "$STUB/runs" ;;
esac
exit 0
`;

// runuser -u <user> -- <command>. Nothing here is really chowned, so a settings file (0640) whose last recorded group is not
// the user's is made unreadable while the command runs, as it is on a real machine.
const RUNUSER = `#!/bin/sh
u="$2"
shift 3
hidden=""
for f in "$STUB"/../etc/*.env; do
  [ -f "$f" ] || continue
  f="$(readlink -f "$f")"
  g="$(sed -n "s#^chown [^: ]*:\\([^ ]*\\) .*$f.*#\\1#p" "$STUB/calls" | tail -n1)"
  [ "$g" = "$u" ] || { chmod 000 "$f"; hidden="$hidden $f"; }
done
rc=0
"$@" || rc=$?
for f in $hidden; do chmod 640 "$f"; done
exit $rc
`;

/** install.sh for a machine that runs systemd, whatever the host has: a GitHub runner does, a run container not (VM-2972). */
function installerText(systemdRun: string): string {
  const text = readFileSync(join(ROOT, 'images/native/install.sh'), 'utf8');
  const booted = '[ -d /run/systemd/system ]';
  if (text.split(booted).length !== 2) throw new Error(`install.sh has no single ${booted}`);
  return text.replace(booted, `[ -d '${systemdRun}' ]`);
}

export interface NativeMachine {
  dir: string;
  stub: string;
  /** What install.sh gets as --prefix, --data, --etc, --bin and --systemd-dir. */
  paths: { prefix: string; data: string; etc: string; bin: string; units: string };
  pathArgs: string[];
  bundle(version: string): string;
  tarball(version: string): { file: string; sha256: string };
  install(bundle: string, args?: string[], env?: Record<string, string>): { status: number | null; out: string };
  selfUpdate(
    o: Partial<SelfUpdateOptions>,
    over?: Partial<SelfUpdateSystem>,
  ): Promise<{ result: SelfUpdateResult; log: string[] }>;
  put(name: string, text: string): void;
  read(name: string): string;
  remove(): void;
}

export function nativeMachine(os: 'linux' | 'darwin', o: { uid?: number } = {}): NativeMachine {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vibem-rel-native-')));
  const stub = join(dir, 'stub');
  mkdirSync(join(dir, 'home/Library'), { recursive: true });
  mkdirSync(stub);
  const paths = {
    prefix: join(dir, 'app'),
    data: join(dir, 'data'),
    etc: join(dir, 'etc'),
    bin: join(dir, 'bin'),
    units: join(dir, os === 'darwin' ? 'LaunchAgents' : 'units'),
  };
  const script = (name: string, text: string) => {
    writeFileSync(join(stub, name), text);
    chmodSync(join(stub, name), 0o755);
  };
  script('launchctl', LAUNCHCTL);
  script('healthy', HEALTHY);
  script(
    'sleep',
    '#!/bin/sh\necho "$(($(cat "$STUB/clock") + $1))" >"$STUB/clock.new" && mv "$STUB/clock.new" "$STUB/clock"\n',
  );
  script('chown', '#!/bin/sh\necho "chown $*" >>"$STUB/calls"\n');
  script('systemctl', SYSTEMCTL);
  script('docker', '#!/bin/sh\nexit 1\n');
  script('runuser', RUNUSER);
  script('usermod', '#!/bin/sh\nexit 0\n');
  script('git', '#!/bin/sh\necho git version 2.47.0\n');
  // No user management on this machine; the users $STUB/users names exist, each with a group of its own name.
  script(
    'id',
    `#!/bin/sh
for u in $(cat "$STUB/users" 2>/dev/null); do
  case "$*" in "$u") echo "uid=1($u)"; exit 0 ;; "-gn $u" | "-nG $u") echo "$u"; exit 0 ;; esac
done
exec /usr/bin/id "$@"
`,
  );
  writeFileSync(join(stub, 'clock'), '1000\n');
  writeFileSync(join(stub, 'started'), '0\n');
  writeFileSync(join(stub, 'domain'), `gui/${o.uid ?? 501}\n`);
  const env: Record<string, string> = {
    PATH: `${stub}:/usr/bin:/bin`,
    HOME: join(dir, 'home'),
    STUB: stub,
    VIBEM_INSTALL_OS: os === 'darwin' ? 'Darwin' : 'Linux',
    VIBEM_INSTALL_MACHINE: 'arm64',
    ...(o.uid === undefined ? {} : { VIBEM_INSTALL_UID: String(o.uid) }),
  };
  const bundle = (version: string) => {
    const b = join(dir, 'bundles', `vibemachine-${version}-${os}-arm64`);
    for (const d of ['app/master/dist', 'app/web', 'app/cli/dist/bundle', 'node/bin'])
      mkdirSync(join(b, d), { recursive: true });
    writeFileSync(join(b, 'VERSION'), `${version}\n`);
    writeFileSync(join(b, 'ARCH'), 'arm64\n');
    if (os === 'darwin') writeFileSync(join(b, 'OS'), 'darwin\n');
    writeFileSync(join(b, 'app/marker'), version);
    writeFileSync(join(b, 'node/bin/node'), NODE);
    chmodSync(join(b, 'node/bin/node'), 0o755);
    writeFileSync(join(b, 'install.sh'), installerText(stub));
    chmodSync(join(b, 'install.sh'), 0o755);
    return b;
  };
  const read = (name: string) => (existsSync(join(stub, name)) ? readFileSync(join(stub, name), 'utf8') : '');
  const pathArgs = [
    '--prefix',
    paths.prefix,
    '--data',
    paths.data,
    '--etc',
    paths.etc,
    '--bin',
    paths.bin,
    '--systemd-dir',
    paths.units,
  ];
  return {
    dir,
    stub,
    paths,
    pathArgs,
    bundle,
    tarball: (version) => {
      const b = bundle(version);
      const file = `${b}.tar.gz`;
      spawnSync('/usr/bin/tar', ['-czf', file, '-C', join(dir, 'bundles'), b.slice(b.lastIndexOf('/') + 1)]);
      return { file, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') };
    },
    install: (b, args = [], extra = {}) => {
      spawnSync('/bin/ln', ['-sfn', join(paths.prefix, 'current'), join(stub, 'current')]);
      const r = spawnSync('/bin/sh', [join(b, 'install.sh'), ...args], {
        cwd: dir,
        env: { ...env, ...extra },
        encoding: 'utf8',
      });
      return { status: r.status, out: r.stdout + r.stderr };
    },
    selfUpdate: async (opts, over = {}) => {
      const real = await processSystem();
      const log: string[] = [];
      const clock = () => Number(read('clock')) * 1000;
      const sys: SelfUpdateSystem = {
        ...real,
        exec: (cmd, args, x) =>
          Promise.resolve().then(() => {
            const r = spawnSync(cmd, [...args], { cwd: dir, env: { ...env, ...x?.env }, encoding: 'utf8' });
            if (r.stderr)
              log.push(
                ...r.stderr
                  .trim()
                  .split('\n')
                  .map((l) => `${cmd.split('/').pop()}: ${l}`),
              );
            return { code: r.status ?? 127, stdout: x?.capture ? r.stdout : '' };
          }),
        httpOk: () => Promise.resolve(spawnSync(join(stub, 'healthy'), [], { env }).status === 0),
        now: clock,
        sleep: (ms) => {
          writeFileSync(join(stub, 'clock'), `${Number(read('clock')) + ms / 1000}\n`);
          return Promise.resolve();
        },
        isRoot: () => (o.uid ?? 0) === 0,
        uid: () => o.uid ?? 0,
        systemdUp: () => Promise.resolve(true),
        launchdUp: () => Promise.resolve(true),
        ...over,
      };
      const result = await selfUpdate({ confPath: join(paths.etc, 'install.conf'), ...opts }, sys, (l) => log.push(l));
      return { result, log };
    },
    put: (name, text) => writeFileSync(join(stub, name), text),
    read,
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
