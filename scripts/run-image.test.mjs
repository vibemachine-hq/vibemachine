// scripts/lib/run-image.sh (VM-116): the run image per instance — inputs hash, retag instead of rebuild, the image a
// master was started with, pruning. A throwaway git repo and a fake `docker` on PATH that logs its calls.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const LIB = resolve(dirname(fileURLToPath(import.meta.url)), 'lib/run-image.sh');

const FAKE_DOCKER = `#!/usr/bin/env bash
echo "docker $*" >> "$FAKE_LOG"
case "$1" in
  images) [ -n "\${FAKE_IMAGES:-}" ] && printf '%s\\n' $FAKE_IMAGES ;;
  inspect) [ "$2" = "no-such-container" ] && exit 1
    printf 'PATH=/usr/bin\\nVIBEM_RUN_IMAGE=vibemachine-run:dev-aaa\\nX=1\\n' ;;
  rmi) [ "$2" = "vibemachine-run:dev-busy" ] && exit 1 ;;
esac
exit 0
`;

describe('run image per instance (VM-116)', () => {
  let dir;
  let env;

  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const write = (file, text) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  };
  const commit = (msg) => {
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg);
    return git('rev-parse', 'HEAD');
  };
  const sh = (script, extra = {}) =>
    execFileSync('bash', ['-c', `set -euo pipefail; . ${LIB}; ${script}`], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...env, ...extra },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const calls = () => readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-run-image-'));
    const bin = join(dir, '.bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'docker'), FAKE_DOCKER);
    chmodSync(join(bin, 'docker'), 0o755);
    env = {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: dir,
      FAKE_LOG: join(dir, '.docker.log'),
      RUN_IMAGE_MIN_FREE_GB: '0',
      GIT_CONFIG_NOSYSTEM: '1',
    };
    writeFileSync(env.FAKE_LOG, '');
    git('init', '-q', '-b', 'main');
    write('.gitignore', '.bin/\n.docker.log\n');
    write('images/vibemachine-run/Dockerfile', 'FROM node:22\n');
    write('package.json', '{}\n');
    write('packages/cli/src/index.ts', 'export {};\n');
    write('packages/master/src/index.ts', 'export {};\n');
    commit('init');
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('the inputs hash follows the run image inputs only (incl. uncommitted work without a commit)', () => {
    const first = git('rev-parse', 'HEAD');
    const h1 = sh(`run_image_inputs ${first}`);
    expect(h1).toMatch(/^[0-9a-f]{16}$/);
    expect(sh('run_image_inputs')).toBe(sh('run_image_inputs')); // stable
    write('packages/master/src/index.ts', 'export const x = 1;\n');
    const second = commit('master change');
    expect(sh(`run_image_inputs ${second}`)).toBe(h1);
    write('packages/cli/src/index.ts', 'export const y = 1;\n');
    const clean = sh('run_image_inputs');
    expect(clean).not.toBe(sh(`run_image_inputs ${second}`)); // uncommitted cli change counts without a commit
    const third = commit('cli change');
    expect(sh(`run_image_inputs ${third}`)).not.toBe(h1);
    write('packages/cli/src/new.ts', 'export {};\n'); // untracked file in the build context
    expect(sh('run_image_inputs')).not.toBe(sh(`run_image_inputs ${third}`));
  });

  it('retags an image built from the same inputs instead of rebuilding', () => {
    const out = sh('run_image_ensure dev abc123 0123456789abcdef', { FAKE_IMAGES: 'sha256:feed' });
    expect(out).toBe('vibemachine-run:dev-abc123');
    expect(calls()).toContain('docker tag sha256:feed vibemachine-run:dev-abc123');
    expect(calls().some((c) => c.startsWith('docker build'))).toBe(false);
    expect(calls()[0]).toBe(
      'docker images --filter label=org.vibemachine.run-image.inputs=0123456789abcdef --format {{.ID}} vibemachine-run',
    );
  });

  it('builds with the inputs label when no such image exists', () => {
    const out = sh('run_image_ensure prod abc123 0123456789abcdef /src');
    expect(out).toBe('vibemachine-run:prod-abc123');
    expect(calls()).toContain(
      'docker build -f /src/images/vibemachine-run/Dockerfile --label org.vibemachine.run-image.inputs=0123456789abcdef ' +
        '-t vibemachine-run:prod-abc123 /src',
    );
  });

  it('refuses to build with too little disk', () => {
    expect(() => sh('run_image_ensure dev abc 0123456789abcdef', { RUN_IMAGE_MIN_FREE_GB: '999999' })).toThrow(
      /GB needed/,
    );
  });

  it('reads the run image a master was started with; prunes the instance’s other tags only', () => {
    expect(sh('run_image_of vibem-dev-master-1')).toBe('vibemachine-run:dev-aaa');
    sh('run_image_prune dev vibemachine-run:dev-new vibemachine-run:dev-aaa', {
      FAKE_IMAGES:
        'vibemachine-run:dev-new vibemachine-run:dev-aaa vibemachine-run:dev-old vibemachine-run:dev-busy ' +
        'vibemachine-run:prod-x vibemachine-run:latest',
    });
    const rmi = calls().filter((c) => c.startsWith('docker rmi'));
    expect(rmi).toEqual(['docker rmi vibemachine-run:dev-old', 'docker rmi vibemachine-run:dev-busy']);
  });

  it('nothing to prune and no container are no errors for a deploy under set -euo pipefail (VM-2221)', () => {
    const prune = 'run_image_prune prod vibemachine-run:prod-new ""; echo done';
    expect(sh(prune)).toBe('done'); // no image at all
    expect(sh(prune, { FAKE_IMAGES: 'vibemachine-run:dev-old vibemachine-run:latest' })).toBe('done');
    expect(calls().some((c) => c.startsWith('docker rmi'))).toBe(false);
    expect(sh('run=$(run_image_of no-such-container); echo "[$run]"')).toBe('[]');
  });
});
