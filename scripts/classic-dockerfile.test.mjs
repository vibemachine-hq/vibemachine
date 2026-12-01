// scripts/lib/classic-dockerfile.sh (VM-232): classic-builder copies of BuildKit Dockerfiles for deploy containers —
// cache mounts dropped, COPY --chmod split into COPY + RUN chmod (as root), other BuildKit-only syntax refused.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIB = join(ROOT, 'scripts/lib/classic-dockerfile.sh');

describe('classic_dockerfile (VM-232)', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-classic-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Converts `text` (or a file of the repo); returns the copy, or throws with stderr. */
  const convert = (text, file) => {
    const input = file ? join(ROOT, file) : join(dir, 'Dockerfile');
    if (!file) writeFileSync(input, text);
    const out = join(dir, 'out');
    execFileSync('bash', ['-c', '. "$1"; classic_dockerfile "$2" "$3"', 'sh', LIB, input, out], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return readFileSync(out, 'utf8');
  };

  it('drops cache mounts and splits COPY --chmod, as root after a USER', () => {
    const out = convert(
      [
        'FROM node:22 AS build',
        'RUN --mount=type=cache,id=x,target=/pnpm/store pnpm install',
        'RUN --mount=type=cache,target=/a --mount=type=cache,target=/b \\',
        '    pnpm deploy /out',
        'FROM node:22',
        'COPY --from=build --chown=node:node /out /app',
        'COPY --chmod=755 a.sh /usr/local/bin/a',
        'USER node',
        'COPY --chmod=0644 --chown=node:node b.txt /home/node/b.txt',
        'FROM node:22',
        'COPY --chmod=755 c.sh /c',
        '',
      ].join('\n'),
    );
    expect(out.split('\n')).toEqual([
      'FROM node:22 AS build',
      'RUN pnpm install',
      'RUN \\',
      '    pnpm deploy /out',
      'FROM node:22',
      'COPY --from=build --chown=node:node /out /app',
      'COPY a.sh /usr/local/bin/a',
      'RUN chmod 755 /usr/local/bin/a',
      'USER node',
      'COPY --chown=node:node b.txt /home/node/b.txt',
      'USER root',
      'RUN chmod 0644 /home/node/b.txt',
      'USER node',
      // A new stage starts as root again.
      'FROM node:22',
      'COPY c.sh /c',
      'RUN chmod 755 /c',
      '',
    ]);
  });

  it.each([
    ['a heredoc', 'RUN <<EOF\necho hi\nEOF'],
    ['COPY --link', 'COPY --link a /a'],
    ['RUN --network', 'RUN --network=host curl x'],
    ['--chmod with two sources', 'COPY --chmod=755 a b /dir/'],
    ['--chmod into a directory', 'COPY --chmod=755 a /dir/'],
  ])('refuses %s instead of building something else', (_why, line) => {
    expect(() => convert(`FROM node:22\n${line}\n`)).toThrow(/classic_dockerfile: .*Dockerfile:2/);
    expect(() => readFileSync(join(dir, 'out'))).toThrow();
  });

  it.each(['images/vibemachine/Dockerfile', 'images/vibemachine-run/Dockerfile'])(
    'converts %s: nothing BuildKit-only is left',
    (file) => {
      const out = convert(undefined, file);
      expect(out).not.toMatch(/--mount=|--chmod=/);
      expect(out).toMatch(/^RUN chmod 755 /m);
    },
  );
});
