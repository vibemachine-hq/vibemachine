// scripts/image-build.sh and scripts/qemu-check.sh never take or leave a foreign base image under the shared node tag
// (VM-2915). A fake `docker` on PATH logs its calls and answers for an amd64 engine.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const FAKE_DOCKER = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_LOG"
case "$1" in
  version) echo "$FAKE_ENGINE" ;;
  image) [ -n "$FAKE_BASE" ] || exit 1; echo "$FAKE_BASE" ;;
  run) echo aarch64 ;;
esac
`;

describe('native image builds (VM-2915)', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-image-build-'));
    writeFileSync(join(dir, 'docker'), FAKE_DOCKER, { mode: 0o755 });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const docker = (script, args, extra) => {
    const log = join(dir, 'log');
    execFileSync('bash', [resolve(SCRIPTS, script), ...args], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_LOG: log, VIBEM_QEMU_CHECK_IMAGE: '', ...extra },
      stdio: 'pipe',
    });
    return readFileSync(log, 'utf8').trim().split('\n');
  };
  const build = (engine, base, classic = '1') =>
    docker('image-build.sh', ['-t', 'x:y'], {
      FAKE_ENGINE: engine,
      FAKE_BASE: base,
      VIBEM_IMAGE_BUILD_CLASSIC: classic,
    }).find((l) => l.startsWith('build '));

  it.each([
    ['amd64', 'amd64', null],
    ['amd64', '', null],
    ['amd64', 'arm64', 'amd64/node:22-bookworm-slim'],
    ['arm64', 'amd64', 'arm64v8/node:22-bookworm-slim'],
  ])('%s engine, base tag "%s": base %s', (engine, base, own) => {
    const line = build(engine, base);
    expect(line).toContain(`--platform linux/${engine} `);
    if (own) expect(line).toContain(`--build-arg NODE_IMAGE=${own} `);
    else expect(line).not.toContain('NODE_IMAGE');
  });

  it('BuildKit finds the base of the platform itself', () => {
    const line = build('amd64', 'arm64', '0');
    expect(line).toContain('--platform linux/amd64 ');
    expect(line).not.toContain('NODE_IMAGE');
  });

  it('the QEMU probe leaves the shared tag alone', () => {
    const [line] = docker('qemu-check.sh', ['arm64'], {});
    expect(line).toMatch(/^run .*--platform linux\/arm64 .* arm64v8\/node:22-bookworm-slim -m$/);
  });
});
