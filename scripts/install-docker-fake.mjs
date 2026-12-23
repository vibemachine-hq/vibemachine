// Shared by the tests of `install.sh --update` on a Docker install (VM-2389, VM-2222): an install made by this tree's
// install.sh in a temp dir, with a stand-in `docker` that keeps what matters: which version runs in which container,
// whether the master is up, what was backed up and restored.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// The container: `cid` its id (a new one with every replacement), `image` its image, `up` the version while it runs.
// `compose up` reads both from .env in the working directory, as compose does.
const DOCKER = `#!/bin/sh
echo "docker $*" >>"$STUB/calls"
now() { sed -n 's/^VIBEM_INSTALL_VERSION=//p' .env; }
image() {
  if grep -q '^COMPOSE_FILE=src/' .env; then echo "vibemachine:$(sed -n 's/^VIBEM_TAG=//p' .env)"; return; fi
  i="$(sed -n 's/^VIBEM_IMAGE=//p' .env)"
  [ -n "$i" ] || i="ghcr.io/vibemachine-hq/vibemachine:$(sed -n 's/^VIBEM_TAG=//p' .env)"
  echo "$i"
}
case "$*" in
  "compose version --short") echo 2.31.0 ;;
  "compose ps -q "*) if [ -s "$STUB/up" ]; then cat "$STUB/cid"; fi ;;
  "compose ps -aq "*) cat "$STUB/cid" 2>/dev/null ;;
  "compose config --images "*) image ;;
  "build "*) if [ -e "$STUB/build-fails" ]; then echo Killed >&2; exit 137; fi ;;
  "compose pull") if [ -e "$STUB/pull-fails-$(now)" ]; then echo "net/http: TLS handshake timeout" >&2; exit 18; fi ;;
  "compose up "*)
    if [ -e "$STUB/up-fails-$(now)" ]; then : >"$STUB/up"; echo "cannot create the container" >&2; exit 1; fi
    if [ "$(image)" != "$(cat "$STUB/image" 2>/dev/null)" ]; then echo "c$(wc -l <"$STUB/calls" | tr -d ' ')" >"$STUB/cid"; fi
    image >"$STUB/image"
    now >"$STUB/up"
    # The shell's variables win over .env, as in compose.
    echo "\${VIBEM_RUN_IMAGE:-$(sed -n 's/^VIBEM_RUN_IMAGE=//p' .env)}" >"$STUB/run-image"
    ;;
  "compose stop master") : >"$STUB/up"; echo stop >>"$STUB/events" ;;
  "compose run --rm --no-deps -T master vibem-master restore "*) echo restore >>"$STUB/events" ;;
  "compose run -d "*) echo job ;;
  "compose logs "*) echo "Setup code: ABCD-1234" ;;
  "exec "*" vibem-master backup")
    if [ -e "$STUB/backup-fails" ]; then exit 1; fi
    echo /data/backups/before-the-update
    ;;
  "info --format {{.Architecture}}") echo x86_64 ;;
  "version --format {{.Server.Version}}") echo 27.4.0 ;;
  "inspect "*)
    for id; do :; done
    [ "$id" = "$(cat "$STUB/cid" 2>/dev/null)" ] || { echo "No such object: $id" >&2; exit 1; }
    case "$*" in
      *Config.Image*) cat "$STUB/image" ;;
      *State.Running*) if [ -s "$STUB/up" ]; then echo true; else echo false; fi ;;
      *) if [ "$(cat "$STUB/up")" = "$(cat "$STUB/broken" 2>/dev/null)" ]; then echo unhealthy; else echo healthy; fi ;;
    esac
    ;;
  "wait "*) echo 0 ;;
  "exec "*) echo true ;;
esac
exit 0
`;
// The network: every download goes through curl; with the file `offline` present it fails like a machine without one,
// `offline-after-files` cuts it once the compose files are there.
const CURL = `#!/bin/sh
if [ -e "$STUB/offline" ]; then echo "curl: (6) Could not resolve host" >&2; exit 6; fi
# \`releases\` is a directory here (it holds \`latest\`): the list has its own file.
case "$2" in */api/releases) set -- "$1" "\${2%releases}list.json" "$3" "$4" ;; esac
/usr/bin/curl "$@"
rc=$?
case "$*" in *docker-compose.release.yml*) if [ -e "$STUB/offline-after-files" ]; then : >"$STUB/offline"; fi ;; esac
exit $rc
`;

/** An empty machine with the given releases on "GitHub"; `install()` runs install.sh on it. */
export function dockerInstall(versions) {
  const dir = mkdtempSync(join(tmpdir(), 'vibem-rel-update-'));
  const stub = join(dir, 'stub');
  mkdirSync(stub);
  for (const v of versions) {
    mkdirSync(join(dir, 'raw', v), { recursive: true });
    copyFileSync(join(ROOT, 'install.sh'), join(dir, 'raw', v, 'install.sh'));
    // Each release's compose files name it, so a test sees whose files are installed.
    for (const f of ['docker-compose.yml', 'docker-compose.release.yml']) {
      writeFileSync(join(dir, 'raw', v, f), `# ${v}\n${readFileSync(join(ROOT, f), 'utf8')}`);
    }
  }
  for (const [name, text] of [
    ['docker', DOCKER],
    ['curl', CURL],
    ['ss', '#!/bin/sh\nexit 0\n'],
  ]) {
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
    VIBEM_INSTALL_GIT_URL: `file://${join(dir, 'git')}`,
  };
  const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : '');
  return {
    stub,
    /** The install directory. */
    vm: join(dir, 'vm'),
    /** The files of a release on "GitHub". */
    raw: (v) => join(dir, 'raw', v),
    install: (...args) => {
      const r = spawnSync('/bin/sh', [join(ROOT, 'install.sh'), '--dir', join(dir, 'vm'), ...args], {
        cwd: dir,
        env,
        encoding: 'utf8',
      });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    },
    /** A flag file of the stand-ins (see above). */
    flag: (name, text = '') => writeFileSync(join(stub, name), text),
    clear: (name) => rmSync(join(stub, name), { force: true }),
    /** The releases as tags of a git repo, for --from-source. */
    gitReleases: () => {
      const git = (...a) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: join(dir, 'git') });
      mkdirSync(join(dir, 'git'));
      git('init', '-q');
      for (const v of versions) {
        copyFileSync(join(dir, 'raw', v, 'docker-compose.yml'), join(dir, 'git/docker-compose.yml'));
        git('add', '.');
        git('commit', '-q', '-m', v);
        git('tag', v);
      }
    },
    /** The run image the last started master was given. */
    runImage: () => read(join(stub, 'run-image')).trim(),
    /** The docker calls so far. */
    calls: () => read(join(stub, 'calls')).trim().split('\n'),
    /** The version of the running container, what .env names, and the master's stops and restores. */
    state: () => ({
      runs: read(join(stub, 'up')).trim(),
      env: /^VIBEM_INSTALL_VERSION=(.*)$/m.exec(read(join(dir, 'vm/.env')))?.[1],
      events: read(join(stub, 'events')).trim().split('\n').filter(Boolean),
    }),
    /** The releases GitHub lists: `releases/latest` and `releases` (newest first). */
    releases: (latest, all = [latest]) => {
      const one = (tag) => `{\n    "tag_name": "${tag}",\n    "prerelease": ${tag.includes('-')}\n  }`;
      mkdirSync(join(dir, 'api/releases'), { recursive: true });
      writeFileSync(join(dir, 'api/releases/latest'), `${one(latest)}\n`);
      writeFileSync(join(dir, 'api/list.json'), `[\n  ${all.map(one).join(',\n  ')}\n]\n`);
    },
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
