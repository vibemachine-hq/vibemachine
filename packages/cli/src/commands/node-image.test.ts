import { describe, expect, it } from 'vitest';
import { main } from '../index.js';
import { fakeIO } from '../../test/io.js';
import { NODE_IMAGE_GONE } from './nodes.js';

describe('vibem node image (removed, VM-1581)', () => {
  it.each([
    [['node', 'image', 'build', 'pi']],
    [['node', 'image', 'build', '--all-arches']],
    [['node', 'image', 'build', 'pi', '--run', '--wait']],
    [['node', 'image', 'ls']],
    [['node', 'image', 'build-line']],
  ])('%j says the images come from GHCR and exits 1 without calling the master', async (argv) => {
    const io = fakeIO();
    expect(await main(argv, io)).toBe(1);
    expect(io.stderr).toEqual([NODE_IMAGE_GONE]);
    expect(NODE_IMAGE_GONE).toMatch(/come from GHCR/);
  });
});
