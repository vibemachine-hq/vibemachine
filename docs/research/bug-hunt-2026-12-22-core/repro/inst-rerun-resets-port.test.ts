// VM-2222: running install.sh again without `--port` moves a master installed with `--port 3107` back to port 3100. The
// address is read back from the old .env (`old VIBEM_PUBLIC_HOSTS`), the port is not: `port=3100` is the option's default
// and .env is written from it. The port check is skipped too, because the master runs (on its own port).
// Expected (docs/INSTALL.md "Re-running it is safe: `.env` … and the data are kept, so it also repairs or moves an install to
// another `--version`"; "use a stable one with `--host` … and re-run install.sh after it changes"): the port is kept.
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../../../..');
const VERSION = 'v0.0.0-rerun';

const DOCKER = `#!/bin/sh
echo "docker $*" >>"$STUB_CALLS"
case "$*" in
  "compose version --short") echo 2.31.0 ;;
  "compose ps -q "*) if [ -e "$STUB_UP" ]; then echo cid; fi ;;
  "compose up "*) : >"$STUB_UP" ;;
  "compose run -d "*) echo cid ;;
  "compose logs "*) echo "Setup code: ABCD-1234" ;;
  "info --format {{.Architecture}}") echo x86_64 ;;
  "version --format {{.Server.Version}}") echo 27.4.0 ;;
  "inspect "*) echo healthy ;;
  "wait "*) echo 0 ;;
  "exec "*) echo true ;;
esac
exit 0
`;

describe('install.sh run again on an installed master (VM-2222)', () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-inst-rerun-'));
    const stub = join(dir, 'stub');
    mkdirSync(stub);
    mkdirSync(join(dir, 'raw', VERSION), { recursive: true });
    for (const f of ['docker-compose.yml', 'docker-compose.release.yml']) {
      copyFileSync(join(ROOT, f), join(dir, 'raw', VERSION, f));
    }
    const put = (name: string, text: string) => {
      writeFileSync(join(stub, name), text);
      chmodSync(join(stub, name), 0o755);
    };
    put('docker', DOCKER);
    // Another service listens on 3100, which is why this master was installed with --port.
    put('ss', '#!/bin/sh\necho "LISTEN 0 4096 0.0.0.0:3100 0.0.0.0:*"\n');
    env = {
      PATH: `${stub}:/usr/bin:/bin`,
      HOME: dir,
      VIBEM_INSTALL_OS: 'Linux',
      VIBEM_INSTALL_RAW_URL: `file://${join(dir, 'raw')}`,
      VIBEM_INSTALL_API_URL: `file://${join(dir, 'no-api')}`,
      VIBEM_INSTALL_MIN_DISK_GB: '0',
      STUB_CALLS: join(dir, 'calls'),
      STUB_UP: join(dir, 'up'),
    };
    writeFileSync(env.STUB_CALLS!, '');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const install = (...args: string[]) => {
    const r = spawnSync('/bin/sh', [join(ROOT, 'install.sh'), '--dir', join(dir, 'vm'), ...args], { cwd: dir, env, encoding: 'utf8' });
    const file = readFileSync(join(dir, 'vm/.env'), 'utf8');
    const get = (k: string) => new RegExp(`^${k}=(.*)$`, 'm').exec(file)?.[1];
    return { ...r, env: { port: get('VIBEM_PORT'), host: get('VIBEM_PUBLIC_HOSTS'), run: get('VIBEM_RUN_MASTER_URL') } };
  };

  it('control: the first install takes --port, and a re-run that repeats it keeps it', () => {
    const first = install('--version', VERSION, '--host', '192.0.2.10', '--port', '3107');
    expect(first.stderr).toBe('');
    expect(first.status).toBe(0);
    expect(first.env).toEqual({ port: '3107', host: '192.0.2.10', run: 'http://192.0.2.10:3107' });
    const again = install('--port', '3107');
    expect(again.status).toBe(0);
    expect(again.env).toEqual({ port: '3107', host: '192.0.2.10', run: 'http://192.0.2.10:3107' });
  });

  it('a plain re-run keeps the port, like the address', () => {
    install('--version', VERSION, '--host', '192.0.2.10', '--port', '3107');
    const again = install();
    expect(again.status).toBe(0);
    // While the bug is there: { port: '3100', host: '192.0.2.10', run: 'http://192.0.2.10:3100' }.
    expect(again.env).toEqual({ port: '3107', host: '192.0.2.10', run: 'http://192.0.2.10:3107' });
  });

  it('the dry run of a re-run names the port the master has', () => {
    install('--version', VERSION, '--host', '192.0.2.10', '--port', '3107');
    const dry = install('--dry-run');
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain('master URL: http://192.0.2.10:3107');
  });

  it('moving a running master to a port another service holds is refused, and .env stays as it was', () => {
    // 3100 is taken (the `ss` stand-in). The port check is skipped because the master runs, on its own port 3107.
    install('--version', VERSION, '--host', '192.0.2.10', '--port', '3107');
    const moved = install('--port', '3100');
    expect(moved.env.port, moved.stdout).toBe('3107');
    expect(moved.status).toBe(1);
    expect(moved.stderr).toContain('port 3100 is in use');
  });

  it('a plain re-run keeps the registry and the extra compose file, as --update does', () => {
    const custom = { VIBEM_REGISTRY: 'registry.example.com/vibem', VIBEM_INSTALL_EXTRA_COMPOSE: 'extra.yml' };
    writeFileSync(join(dir, 'extra.yml'), 'services: {}\n');
    const file = () => readFileSync(join(dir, 'vm/.env'), 'utf8');
    Object.assign(env, custom);
    install('--version', VERSION, '--host', '192.0.2.10', '--port', '3107');
    expect(file()).toContain('VIBEM_REGISTRY=registry.example.com/vibem');
    expect(file()).toContain(':extra.yml');
    for (const k of Object.keys(custom)) delete env[k];
    install('--port', '3107');
    expect(file()).toContain('VIBEM_REGISTRY=registry.example.com/vibem');
    expect(file()).toContain(':extra.yml');
  });

  it('a re-run with a new address keeps the port', () => {
    install('--version', VERSION, '--host', '192.0.2.10', '--port', '3107');
    const again = install('--host', '192.0.2.77');
    expect(again.env).toEqual({ port: '3107', host: '192.0.2.77', run: 'http://192.0.2.77:3107' });
  });
});
