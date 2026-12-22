// VM-2222: shared by the rel-update-* tests. A Docker install made by this tree's install.sh in a temp dir, with a
// stand-in `docker` that keeps what matters: which version runs, whether the master is up, what was restored.
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '../../../..');

// `up` holds the version of the running container (compose up reads it from .env in the working directory).
const DOCKER = `#!/bin/sh
echo "docker $*" >>"$STUB/calls"
now() { sed -n 's/^VIBEM_INSTALL_VERSION=//p' .env; }
case "$*" in
  "compose version --short") echo 2.31.0 ;;
  "compose ps -q "*) if [ -s "$STUB/up" ]; then echo cid; fi ;;
  "compose pull") if [ -e "$STUB/pull-fails-$(now)" ]; then echo "net/http: TLS handshake timeout" >&2; exit 18; fi ;;
  "compose up "*) now >"$STUB/up" ;;
  "compose stop master") : >"$STUB/up"; echo stop >>"$STUB/events" ;;
  "compose run --rm --no-deps -T master vibem-master restore "*) echo restore >>"$STUB/events" ;;
  "compose run -d "*) echo cid ;;
  "compose logs "*) echo "Setup code: ABCD-1234" ;;
  "exec cid vibem-master backup") echo /data/backups/before-the-update ;;
  "info --format {{.Architecture}}") echo x86_64 ;;
  "version --format {{.Server.Version}}") echo 27.4.0 ;;
  "inspect "*) if [ "$(cat "$STUB/up")" = "$(cat "$STUB/broken" 2>/dev/null)" ]; then echo unhealthy; else echo healthy; fi ;;
  "wait "*) echo 0 ;;
  "exec "*) echo true ;;
esac
exit 0
`;
// The network: every download goes through curl; with the file \`offline\` present it fails like a machine without one.
const CURL = `#!/bin/sh
if [ -e "$STUB/offline" ]; then echo "curl: (6) Could not resolve host" >&2; exit 6; fi
case "$*" in *docker-compose.yml*) if [ -e "$STUB/offline-after-files" ]; then : >"$STUB/offline-next"; fi ;; esac
case "$*" in *docker-compose.release.yml*) if [ -e "$STUB/offline-next" ]; then /usr/bin/curl "$@"; rc=$?; : >"$STUB/offline"; exit $rc; fi ;; esac
exec /usr/bin/curl "$@"
`;

export interface DockerInstall {
  stub: string;
  install(...args: string[]): { status: number | null; stdout: string; stderr: string };
  /** A flag file of the stand-ins (see above). */
  flag(name: string, text?: string): void;
  clear(name: string): void;
  /** The version of the running container, what .env names, and the master's stops and restores. */
  state(): { runs: string; env: string | undefined; events: string[] };
  /** The releases GitHub lists: `releases/latest` and `releases` (newest first). */
  releases(latest: string, all?: string[]): void;
  remove(): void;
}

export function dockerInstall(versions: string[]): DockerInstall {
  const dir = mkdtempSync(join(tmpdir(), 'vibem-rel-update-'));
  const stub = join(dir, 'stub');
  mkdirSync(stub);
  for (const v of versions) {
    mkdirSync(join(dir, 'raw', v), { recursive: true });
    for (const f of ['docker-compose.yml', 'docker-compose.release.yml', 'install.sh']) copyFileSync(join(ROOT, f), join(dir, 'raw', v, f));
  }
  for (const [name, text] of [['docker', DOCKER], ['curl', CURL], ['ss', '#!/bin/sh\nexit 0\n']] as const) {
    writeFileSync(join(stub, name), text);
    chmodSync(join(stub, name), 0o755);
  }
  writeFileSync(join(stub, 'up'), '');
  const env = {
    PATH: `${stub}:/usr/bin:/bin`,
    HOME: dir,
    STUB: stub,
    VIBEM_INSTALL_OS: 'Linux',
    VIBEM_INSTALL_RAW_URL: `file://${join(dir, 'raw')}`,
    VIBEM_INSTALL_API_URL: `file://${join(dir, 'api')}`,
    VIBEM_INSTALL_MIN_DISK_GB: '0',
  };
  const read = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : '');
  return {
    stub,
    install: (...args) => {
      const r = spawnSync('/bin/sh', [join(ROOT, 'install.sh'), '--dir', join(dir, 'vm'), ...args], { cwd: dir, env, encoding: 'utf8' });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    },
    flag: (name, text = '') => writeFileSync(join(stub, name), text),
    clear: (name) => rmSync(join(stub, name), { force: true }),
    state: () => ({
      runs: read(join(stub, 'up')).trim(),
      env: /^VIBEM_INSTALL_VERSION=(.*)$/m.exec(read(join(dir, 'vm/.env')))?.[1],
      events: read(join(stub, 'events')).trim().split('\n').filter(Boolean),
    }),
    releases: (latest, all = [latest]) => {
      const one = (tag: string) => `{\n    "tag_name": "${tag}",\n    "prerelease": ${tag.includes('-')}\n  }`;
      mkdirSync(join(dir, 'api/releases'), { recursive: true });
      writeFileSync(join(dir, 'api/releases/latest'), `${one(latest)}\n`);
      // file://…/releases is a directory here, so the list has its own file and curl is pointed at it.
      writeFileSync(join(dir, 'api/list.json'), `[\n  ${all.map(one).join(',\n  ')}\n]\n`);
    },
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
