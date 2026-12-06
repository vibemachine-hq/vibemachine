// The clone step script for host runs (task VM-972): found beside the node's code in installs without the source tree
// (the image's /app/master deploy, the native bundle), else in the source checkout's images/vibemachine-run.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { CLONE_SCRIPT_NAME, hostCloneScript } from './runs.js';

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

const repoRoot = join(import.meta.dirname, '..', '..', '..');

describe('hostCloneScript (VM-972)', () => {
  it('finds the copy the node build ships in dist/ of a deploy without the source tree', () => {
    tmp = mkdtempSync(join(tmpdir(), 'vibem-clone-script-'));
    // The layout of /app/master in the image and app/master in the native bundle (pnpm deploy --legacy).
    const dist = join(tmp, 'app', 'master', 'node_modules', '@vibem', 'node', 'dist');
    mkdirSync(dist, { recursive: true });
    expect(hostCloneScript(pathToFileURL(join(dist, 'runs.js')).href)).toBeUndefined();
    writeFileSync(join(dist, CLONE_SCRIPT_NAME), '// clone step\n');
    expect(hostCloneScript(pathToFileURL(join(dist, 'runs.js')).href)).toBe(join(dist, CLONE_SCRIPT_NAME));
  });

  it('falls back to the source file in a checkout, and the build copies exactly that file', () => {
    const source = join(repoRoot, 'images', 'vibemachine-run', CLONE_SCRIPT_NAME);
    expect(hostCloneScript()).toBe(source);
    // The build step that ships it (packages/node/package.json) and the image's build stage that provides it.
    const build = (
      JSON.parse(readFileSync(join(repoRoot, 'packages', 'node', 'package.json'), 'utf8')) as {
        scripts: { build: string };
      }
    ).scripts.build;
    expect(build).toContain(`'../../images/vibemachine-run/${CLONE_SCRIPT_NAME}', 'dist/${CLONE_SCRIPT_NAME}'`);
    const dockerfile = readFileSync(join(repoRoot, 'images', 'vibemachine', 'Dockerfile'), 'utf8');
    const buildStage = dockerfile.slice(0, dockerfile.indexOf('pnpm -r'));
    expect(buildStage).toContain(`COPY images/vibemachine-run/${CLONE_SCRIPT_NAME} images/vibemachine-run/`);
  });
});
