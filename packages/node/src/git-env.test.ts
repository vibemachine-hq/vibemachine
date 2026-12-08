// The node's git env (task VM-1103): repo-locating variables of the node's own env never reach its git calls.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gitEnv } from './git-env.js';
import { hostGit } from './workspace.js';

describe('gitEnv (VM-1103)', () => {
  it('drops the variables that point git at another repository, keeps the rest; extra wins', () => {
    const env = gitEnv(
      { GIT_TERMINAL_PROMPT: '0' },
      {
        PATH: '/usr/bin',
        HOME: '/home/n',
        GIT_DIR: '/decoy/.git',
        GIT_WORK_TREE: '/decoy',
        GIT_INDEX_FILE: '/decoy/.git/index',
        GIT_COMMON_DIR: '/decoy/.git',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.worktree',
        GIT_CONFIG_VALUE_0: '/decoy',
        GIT_SSH_COMMAND: 'ssh -i key',
        GIT_TERMINAL_PROMPT: '1',
      },
    );
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/n',
      GIT_SSH_COMMAND: 'ssh -i key',
      GIT_TERMINAL_PROMPT: '0',
    });
  });

  it('an explicit GIT_DIR of the caller is kept', () => {
    expect(gitEnv({ GIT_DIR: '/mine' }, { GIT_DIR: '/inherited' })).toEqual({ GIT_DIR: '/mine' });
  });

  it("the workspace manager's git runner works on the repo in cwd despite an inherited GIT_DIR", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'vibem-git-env-')));
    const saved = process.env.GIT_DIR;
    try {
      for (const name of ['mine', 'decoy']) execFileSync('git', ['init', '-q', join(root, name)]);
      process.env.GIT_DIR = join(root, 'decoy', '.git');
      const top = await hostGit().run(['rev-parse', '--show-toplevel'], { cwd: join(root, 'mine') });
      expect(String(top).trim()).toBe(join(root, 'mine'));
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
