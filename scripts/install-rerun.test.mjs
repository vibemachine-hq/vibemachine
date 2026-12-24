// VM-2238: install.sh run again on an installed master keeps what the first install was told (port, registry, run image,
// extra compose files, --from-source), as docs/INSTALL.md promises. Without --port it moved the master back to 3100, and
// a new port held by another service was not noticed while the master ran. Stand-ins for docker, ss and git.
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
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

describe('install.sh run again on an installed master (VM-2238)', () => {
  let dir;
  let env;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-inst-rerun-'));
    const stub = join(dir, 'stub');
    mkdirSync(stub);
    mkdirSync(join(dir, 'raw', VERSION), { recursive: true });
    for (const f of ['docker-compose.yml', 'docker-compose.release.yml']) {
      copyFileSync(join(ROOT, f), join(dir, 'raw', VERSION, f));
    }
    const put = (name, text) => {
      writeFileSync(join(stub, name), text);
      chmodSync(join(stub, name), 0o755);
    };
    put('docker', DOCKER);
    // Another service listens on 3100, which is why this master was installed with --port.
    put('ss', '#!/bin/sh\necho "LISTEN 0 4096 0.0.0.0:3100 0.0.0.0:*"\n');
    // `git clone … <dir>` makes the checkout, so that the next run fetches in it.
    put('git', '#!/bin/sh\nif [ "$1" = clone ]; then for d; do :; done; mkdir -p "$d/.git"; fi\n');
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
    writeFileSync(env.STUB_CALLS, '');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const install = (...args) => {
    const r = spawnSync('/bin/sh', [join(ROOT, 'install.sh'), '--dir', join(dir, 'vm'), ...args], {
      cwd: dir,
      env,
      encoding: 'utf8',
    });
    const file = readFileSync(join(dir, 'vm/.env'), 'utf8');
    const get = (k) => new RegExp(`^${k}=(.*)$`, 'm').exec(file)?.[1];
    return {
      ...r,
      env: { port: get('VIBEM_PORT'), host: get('VIBEM_PUBLIC_HOSTS'), run: get('VIBEM_RUN_MASTER_URL') },
    };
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

  it('ends with the log and doctor commands for a master that does not answer (VM-2880)', () => {
    const r = install('--version', VERSION, '--host', '192.0.2.10', '--port', '3107');
    expect(r.stdout.trimEnd().split('\n').slice(-3)).toEqual([
      'If the master does not answer:',
      `  read its log:         cd ${join(dir, 'vm')} && docker compose logs --tail 100 master`,
      `  check and repair it:  cd ${join(dir, 'vm')} && docker compose run --rm --no-deps master vibem-master doctor --fix`,
    ]);
  });

  it('a plain re-run keeps the port, like the address', () => {
    install('--version', VERSION, '--host', '192.0.2.10', '--port', '3107');
    const again = install();
    expect(again.status).toBe(0);
    expect(again.env).toEqual({ port: '3107', host: '192.0.2.10', run: 'http://192.0.2.10:3107' });
  });

  it('the dry run of a re-run names the port the master has', () => {
    install('--version', VERSION, '--host', '192.0.2.10', '--port', '3107');
    const dry = install('--dry-run');
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain('master URL: http://192.0.2.10:3107');
  });

  it('moving a running master to a port another service holds is refused, and .env stays as it was', () => {
    // 3100 is taken (the `ss` stand-in); the running master holds 3107.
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

  const file = () => readFileSync(join(dir, 'vm/.env'), 'utf8');
  const FIRST = ['--version', VERSION, '--host', '192.0.2.10', '--port', '3107'];

  it('a running master moves to a free port', () => {
    install(...FIRST);
    const moved = install('--port', '3108');
    expect(moved.status, moved.stderr).toBe(0);
    expect(moved.env.port).toBe('3108');
  });

  it('keeps an own run image; an empty variable goes back to the default', () => {
    Object.assign(env, { VIBEM_RUN_IMAGE: 'registry.example.com/run:1', VIBEM_REGISTRY: 'registry.example.com/vibem' });
    install(...FIRST);
    delete env.VIBEM_RUN_IMAGE;
    delete env.VIBEM_REGISTRY;
    install();
    expect(file()).toContain('VIBEM_RUN_IMAGE=registry.example.com/run:1');
    Object.assign(env, { VIBEM_RUN_IMAGE: '', VIBEM_REGISTRY: '' });
    expect(install().status).toBe(0);
    expect(file()).not.toMatch(/^VIBEM_(RUN_IMAGE|REGISTRY)=/m);
  });

  it("does not copy the user's own lines above the marker", () => {
    install(...FIRST);
    writeFileSync(join(dir, 'vm/.env'), `${file()}VIBEM_RUN_IMAGE=registry.example.com/mine:1\n`);
    install();
    expect(file().match(/^VIBEM_RUN_IMAGE=.*$/gm)).toEqual(['VIBEM_RUN_IMAGE=registry.example.com/mine:1']);
  });

  it('stays with --from-source until --published', () => {
    install(...FIRST, '--from-source');
    expect(install('--dry-run').stdout).toContain('built here from');
    expect(install().status).toBe(0);
    expect(file()).toContain('VIBEM_INSTALL_METHOD=install.sh-source');
    expect(file()).toMatch(/^COMPOSE_FILE=src\/docker-compose\.yml$/m);

    const back = install('--published');
    expect(back.status, back.stderr).toBe(0);
    expect(file()).toMatch(/^VIBEM_INSTALL_METHOD=install\.sh$/m);
    expect(file()).toMatch(/^COMPOSE_FILE=docker-compose\.yml:docker-compose\.release\.yml$/m);
    // The run image built here is no published one.
    expect(file()).not.toMatch(/^VIBEM_RUN_IMAGE=/m);
  });
});
