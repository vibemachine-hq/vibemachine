// VM-2222: on macOS the documented one-liner `curl … install.sh | sh` stops after "Pulling the images" and exits 0
// without starting anything. The script itself is on stdin; `docker compose run -T` (reading the Docker socket's group,
// VM-2165) is attached with `-i` on by default ("Keep STDIN open even if not attached (default true)"), so the docker CLI
// reads the rest of the script from the pipe and sh (bash on macOS, which reads a piped script byte by byte) sees its end.
// Expected (docs/INSTALL.md › macOS, "The Docker Compose line installs the master … on a Mac too"): the master starts.
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../../../..');
const VERSION = 'v0.0.0-pipe';

// A docker CLI of a healthy Mac runtime. `compose run` without -d copies its stdin to the container, as the real one
// does unless it gets `-i=false` or `</dev/null`.
const DOCKER = `#!/bin/sh
echo "docker $*" >>"$STUB_CALLS"
case "$*" in
  "compose run "*) case " $* " in *" -d "*) echo cid ;; *) cat >/dev/null; echo 0 ;; esac ;;
  "compose version --short") echo 2.31.0 ;;
  "compose ps -q "*) if [ -e "$STUB_UP" ]; then echo cid; fi ;;
  "compose up "*) : >"$STUB_UP" ;;
  "compose logs "*) echo "Setup code: ABCD-1234" ;;
  "context show") echo desktop-linux ;;
  "info --format {{.OperatingSystem}}") echo "Docker Desktop" ;;
  "info --format {{.Architecture}}") echo aarch64 ;;
  "info --format {{.MemTotal}}") echo 8200000000 ;;
  "info --format {{.NCPU}}") echo 4 ;;
  "version --format {{.Server.Version}}") echo 27.4.0 ;;
  "inspect "*) echo healthy ;;
  "wait "*) echo 0 ;;
  "exec "*) echo true ;;
esac
exit 0
`;

describe('install.sh on macOS through the documented pipe (VM-2222)', () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-inst-pipe-'));
    const stub = join(dir, 'stub');
    mkdirSync(stub);
    mkdirSync(join(dir, 'home/Library'), { recursive: true });
    mkdirSync(join(dir, 'raw', VERSION), { recursive: true });
    for (const f of ['docker-compose.yml', 'docker-compose.release.yml']) {
      copyFileSync(join(ROOT, f), join(dir, 'raw', VERSION, f));
    }
    const put = (name: string, text: string) => {
      writeFileSync(join(stub, name), text);
      chmodSync(join(stub, name), 0o755);
    };
    put('docker', DOCKER);
    put('lsof', '#!/bin/sh\nexit 1\n');
    put('scutil', '#!/bin/sh\necho test-mac\n');
    put('sw_vers', '#!/bin/sh\necho 15.2\n');
    // macOS /bin/sh is bash in POSIX mode; it reads a script from a pipe without reading ahead, as POSIX asks of sh.
    symlinkSync('/bin/bash', join(stub, 'sh'));
    env = {
      PATH: `${stub}:/usr/bin:/bin`,
      HOME: join(dir, 'home'),
      VIBEM_INSTALL_OS: 'Darwin',
      VIBEM_INSTALL_RAW_URL: `file://${join(dir, 'raw')}`,
      VIBEM_INSTALL_API_URL: `file://${join(dir, 'no-api')}`,
      VIBEM_INSTALL_MIN_DISK_GB: '0',
      STUB_CALLS: join(dir, 'calls'),
      STUB_UP: join(dir, 'up'),
    };
    writeFileSync(env.STUB_CALLS!, '');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const ARGS = `--version ${VERSION} --host 192.0.2.44`;
  const run = (line: string) =>
    spawnSync('/bin/bash', ['-c', line], { cwd: dir, env: { ...env, INSTALL: join(ROOT, 'install.sh') }, encoding: 'utf8' });

  it('control: the same install from a file starts the master', () => {
    const r = run(`sh "$INSTALL" ${ARGS} </dev/null`);
    expect(r.stderr).toBe('');
    expect(r.stdout).toContain(`VibeMachine ${VERSION} is running: http://192.0.2.44:3100`);
    expect(existsSync(env.STUB_UP!)).toBe(true);
    expect(r.status).toBe(0);
  });

  it('curl … | sh -s -- starts the master too', () => {
    const r = run(`cat "$INSTALL" | sh -s -- ${ARGS}`);
    const calls = readFileSync(env.STUB_CALLS!, 'utf8');
    expect(calls).toMatch(/compose run --rm --no-deps -T --user 0:0 --entrypoint sh master/);
    // While the bug is there the last output is "==> Pulling the images of …", exit 0, and `compose up` never ran.
    expect({ status: r.status, started: calls.includes('compose up -d'), tail: r.stdout.trim().split('\n').slice(-1) }).toMatchObject({
      status: 0,
      started: true,
    });
    expect(r.stdout).toContain(`VibeMachine ${VERSION} is running`);
  });
});
