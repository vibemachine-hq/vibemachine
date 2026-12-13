import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('install.sh minimum runtime versions (VM-1856)', () => {
  let dir;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-install-versions-'));
    const docker = join(dir, 'docker');
    writeFileSync(
      docker,
      [
        '#!/bin/sh',
        'case "$*" in',
        '  info) exit 0 ;;',
        '  "version --format {{.Server.Version}}") printf "%s\\n" "$VIBEM_TEST_DOCKER_VERSION" ;;',
        '  "compose version --short") printf "%s\\n" "$VIBEM_TEST_COMPOSE_VERSION" ;;',
        '  *) exit 1 ;;',
        'esac',
        '',
      ].join('\n'),
    );
    chmodSync(docker, 0o755);
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function run(dockerVersion, composeVersion) {
    return spawnSync('sh', [join(ROOT, 'install.sh')], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        VIBEM_TEST_DOCKER_VERSION: dockerVersion,
        VIBEM_TEST_COMPOSE_VERSION: composeVersion,
      },
    });
  }

  function expectUpgradeGuidance(result, requirement) {
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(requirement);
    expect(result.stderr).toContain('https://docs.docker.com/engine/install/');
    expect(result.stderr).toContain('remove conflicting distro packages such as docker.io first');
    expect(result.stderr).toContain(
      'https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh',
    );
    expect(result.stderr).toContain('--native');
  }

  it('explains how to replace an old Docker Engine package', () => {
    expectUpgradeGuidance(run('20.10.24+dfsg1', '2.24.0'), 'Docker 20.10.24+dfsg1 is too old: 23 or newer is needed');
  });

  it('explains how to upgrade the Compose plugin', () => {
    expectUpgradeGuidance(run('23.0.0', '2.20.0'), 'Docker Compose 2.20.0 is too old: 2.24 or newer is needed');
  });

  it('accepts current Docker and Compose versions', () => {
    const result = run('23.0.0', '2.24.0');
    // Later installer checks fail because this is a test host, so only verify that both version guards passed.
    expect(result.stdout).toContain('Docker 23.0.0, Compose 2.24.0');
    expect(result.stderr).not.toContain('is too old');
  });
});
