import { describe, expect, it } from 'vitest';
import {
  projectFilePathProblem,
  projectFilesCanonical,
  projectFilesSize,
  projectLinkProblem,
  type ProjectFileManifestEntry,
} from './project-files-rules.js';
import { ProjectFilesAdd } from './project-files.js';

const entry = (path: string): ProjectFileManifestEntry => ({
  path,
  type: 'dir',
  size: 0,
  sha256: null,
  executable: false,
  target: null,
});

describe('project files rules (VM-3075)', () => {
  it('takes relative paths in any script and refuses what could leave the folder', () => {
    for (const ok of ['a', 'Game.app/Contents/MacOS/Game', 'données/карта 1.bin', '..data/x'])
      expect(projectFilePathProblem(ok)).toBeNull();
    for (const bad of ['', '/etc/passwd', '../x', 'a/../b', 'a//b', 'a/', './a', 'a\\b', 'a\nb', 'ж'.repeat(200)])
      expect(projectFilePathProblem(bad), JSON.stringify(bad)).not.toBeNull();
  });

  it('takes links that stay inside the files, as in a macOS framework', () => {
    expect(projectLinkProblem('X.framework/Versions/Current', 'A')).toBeNull();
    expect(projectLinkProblem('X.framework/X', 'Versions/Current/X')).toBeNull();
    expect(projectLinkProblem('a/b/link', '../../top')).toBeNull();
    expect(projectLinkProblem('a/link', '../../top')).toMatch(/outside/);
    expect(projectLinkProblem('a/link', 'b/../../../top')).toMatch(/outside/);
    expect(projectLinkProblem('link', '/etc/passwd')).toMatch(/absolute/);
  });

  it('names a version independently of the order of its entries', () => {
    const [a, b] = [entry('a'), entry('b')];
    expect(projectFilesCanonical([a, b])).toBe(projectFilesCanonical([b, a]));
    expect(projectFilesCanonical([a])).not.toBe(projectFilesCanonical([{ ...a, executable: true }]));
  });

  it('checks announced entries: a file needs its size, a link a safe target', () => {
    const ok = (e: object) => ProjectFilesAdd.safeParse({ entries: [e] }).success;
    expect(ok({ path: 'a.bin', size: 3 })).toBe(true);
    expect(ok({ path: 'a.bin' })).toBe(false);
    expect(ok({ path: 'dir', type: 'dir' })).toBe(true);
    expect(ok({ path: 'l', type: 'symlink', target: 'a.bin' })).toBe(true);
    expect(ok({ path: 'l', type: 'symlink' })).toBe(false);
    expect(ok({ path: 'l', type: 'symlink', target: '../x' })).toBe(false);
  });

  it('formats sizes', () => {
    expect([0, 4096, 12 * 1024 ** 2, 3.1 * 1024 ** 3].map(projectFilesSize)).toEqual([
      '0 B',
      '4 KB',
      '12 MB',
      '3.1 GB',
    ]);
  });
});
