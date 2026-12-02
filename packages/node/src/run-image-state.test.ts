import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RunImageState } from './run-image-state.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'vibem-run-image-'));
  dirs.push(d);
  return d;
};

describe('RunImageState (VM-314)', () => {
  it("helpers use the node's own image until a run resolved one; the choice survives a restart", () => {
    const file = join(tmp(), 'runtime', 'run-image');
    const logs: string[] = [];
    const state = new RunImageState('vibemachine-run:latest', file, (m) => logs.push(m));
    expect(state.current()).toBe('vibemachine-run:latest');
    state.resolved('vibemachine-run:prod-abc');
    expect(state.current()).toBe('vibemachine-run:prod-abc');
    expect(readFileSync(file, 'utf8')).toBe('vibemachine-run:prod-abc\n');
    expect(logs).toEqual(['run image for helper containers: vibemachine-run:prod-abc']);
    // The same image again: nothing to do.
    state.resolved('vibemachine-run:prod-abc');
    expect(logs).toHaveLength(1);
    expect(new RunImageState('vibemachine-run:latest', file).current()).toBe('vibemachine-run:prod-abc');
  });

  it('ignores a damaged file and invalid references; works without a file', () => {
    const file = join(tmp(), 'run-image');
    writeFileSync(file, 'not an image; rm -rf /\n');
    const state = new RunImageState('own:1', file);
    expect(state.current()).toBe('own:1');
    state.resolved('bad ref with spaces');
    expect(state.current()).toBe('own:1');
    const memory = new RunImageState('own:1');
    memory.resolved('other:2');
    expect(memory.current()).toBe('other:2');
  });
});
