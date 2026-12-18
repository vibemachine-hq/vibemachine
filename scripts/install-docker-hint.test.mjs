import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The lines of the hint: from "e.g.:" up to "then add your user". */
function hintLines(stderr) {
  const lines = stderr.split('\n');
  const start = lines.findIndex((l) => l.endsWith('e.g.:'));
  expect(start).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((l, i) => i > start && l.startsWith('then add your user'));
  expect(end).toBeGreaterThan(start);
  return lines.slice(start, end + 1);
}

function expectHint(stderr) {
  const lines = hintLines(stderr);
  // A concrete first way right after "e.g.:", never an "or" with nothing before it.
  expect(lines[1]).toMatch(/^ {2}curl -fsSL https:\/\/get\.docker\.com \| sh\b/);
  expect(stderr).not.toMatch(/e\.g\.:\n\s*or /);
  const rest = lines.slice(2, -1);
  expect(rest.every((l) => l.startsWith('  or '))).toBe(true);
  expect(rest.at(-1)).toContain('releases/latest/download/install.sh | sudo sh -s -- --native');
}

describe('install.sh Docker hint (VM-2115)', () => {
  let dir;
  let noDocker;
  let fakeDocker;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-install-hint-'));
    // A PATH with every command of this one except docker.
    noDocker = join(dir, 'no-docker');
    fakeDocker = join(dir, 'fake-docker');
    for (const d of [noDocker, fakeDocker]) spawnSync('mkdir', ['-p', d]);
    for (const p of (process.env.PATH ?? '').split(delimiter)) {
      let names;
      try {
        names = readdirSync(p);
      } catch {
        continue;
      }
      for (const name of names) {
        if (name === 'docker') continue;
        const target = join(p, name);
        try {
          if (!statSync(target).isFile()) continue;
          symlinkSync(target, join(noDocker, name));
        } catch {
          // first one on PATH wins, like the shell
        }
      }
    }
    // Docker without the Compose plugin.
    const docker = join(fakeDocker, 'docker');
    writeFileSync(
      docker,
      [
        '#!/bin/sh',
        'case "$*" in',
        '  info) exit 0 ;;',
        '  "version --format {{.Server.Version}}") echo 27.0.0 ;;',
        '  *) exit 1 ;;',
        'esac',
        '',
      ].join('\n'),
    );
    chmodSync(docker, 0o755);
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function run(path) {
    return spawnSync('sh', [join(ROOT, 'install.sh')], { encoding: 'utf8', env: { ...process.env, PATH: path } });
  }

  it('names a concrete install command first when Docker is missing', () => {
    const result = run(noDocker);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('install.sh: Docker is not installed');
    expectHint(result.stderr);
  });

  it('shows the same hint when the Compose plugin is missing', () => {
    const result = run(`${fakeDocker}${delimiter}${process.env.PATH}`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('the Docker Compose plugin (docker compose) is missing');
    expectHint(result.stderr);
  });
});
