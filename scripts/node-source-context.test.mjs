// The master's build context (VM-298): the `source` stage of images/vibemachine/Dockerfile packs the tarball nodes
// build the node image and the run image from (`GET /nodes/source.tar.gz`). Every path either Dockerfile copies from
// the build context must be in it, or a node's `image.build` fails with "lstat …/context/<path>: no such file".
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NODE_DOCKERFILE = 'images/vibemachine/Dockerfile';
const BUILT_FROM_SOURCE = [NODE_DOCKERFILE, 'images/vibemachine-run/Dockerfile'];

/** Instructions per stage, continuation lines joined: [{ stage, op, args }]. */
function instructions(file) {
  const text = readFileSync(join(ROOT, file), 'utf8').replace(/\\\n/g, ' ');
  const out = [];
  let stage = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [op, ...rest] = line.split(/\s+/);
    const upper = op.toUpperCase();
    if (upper === 'FROM') {
      const as = rest.findIndex((w) => w.toUpperCase() === 'AS');
      stage = as >= 0 ? rest[as + 1] : null;
    }
    out.push({ stage, op: upper, args: rest });
  }
  return out;
}

/** Context sources of COPY/ADD (no --from), normalised without leading `./` or trailing `/`. */
function contextSources(list) {
  return list
    .filter((i) => (i.op === 'COPY' || i.op === 'ADD') && !i.args.some((a) => a.startsWith('--from=')))
    .flatMap((i) => i.args.filter((a) => !a.startsWith('--')).slice(0, -1))
    .map((p) => p.replace(/^\.\//, '').replace(/\/+$/, ''));
}

/** The paths the `source` stage packs. */
function packed() {
  return contextSources(instructions(NODE_DOCKERFILE).filter((i) => i.stage === 'source'));
}

const covers = (packedPaths, path) => packedPaths.some((p) => p === '.' || path === p || path.startsWith(`${p}/`));

describe('node source tarball (VM-298)', () => {
  it('the source stage exists and packs both image directories', () => {
    const paths = packed();
    expect(paths).toContain('images/vibemachine');
    expect(paths).toContain('images/vibemachine-run');
  });

  it.each(BUILT_FROM_SOURCE)('carries every context path %s copies', (file) => {
    const paths = packed();
    const needed = contextSources(instructions(file).filter((i) => i.stage !== 'source'));
    expect(needed.length).toBeGreaterThan(3);
    expect(needed.filter((p) => !covers(paths, p))).toEqual([]);
  });

  it('packs nothing beyond what the two Dockerfiles need (no other files of the checkout)', () => {
    const needed = BUILT_FROM_SOURCE.flatMap((f) =>
      contextSources(instructions(f).filter((i) => i.stage !== 'source')),
    );
    const unused = packed().filter((p) => !needed.some((n) => n === p || n.startsWith(`${p}/`)));
    expect(unused).toEqual([]);
  });
});
