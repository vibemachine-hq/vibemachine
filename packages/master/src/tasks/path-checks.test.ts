// Checks by touched path at review (VM-1745): the review answer names the required commands of the task's merged
// paths the run's shell commands (from its raw transcript) do not show.
import { describe, expect, it } from 'vitest';
import { reviewChecks, shellCommands, type TranscriptReader } from './path-checks.js';

const claudeBash = (id: string, command: string) =>
  JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
  });
const codexExec = (command: string) =>
  JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command, exit_code: 0 } });

/** A reader over `lines` in pages of `size`. */
const reader =
  (lines: string[], size = 2): TranscriptReader =>
  (_run, opts) => {
    const from = opts.afterSeq ?? 0;
    const items = lines.slice(from, from + size).map((line, i) => ({ seq: from + i + 1, line }));
    const next = from + items.length;
    return { items, next_after_seq: next < lines.length ? next : null };
  };

const MAP = {
  verification: {
    paths: [
      {
        paths: ['packages/shared/src/config/**'],
        commands: ['pnpm vitest run packages/shared/src/config', 'pnpm typecheck'],
        e2e: ['e2e/screens-settings.spec.ts'],
      },
    ],
  },
};
const task = (paths: string[]) => ({
  merged: { workspace: { sha: 'abc', at: '2026-12-14T08:00:00Z', run_id: null, base: 'develop', paths } },
});

describe('review checks (VM-1745)', () => {
  it('reads every page of the transcript and keeps the shell commands', () => {
    const lines = [
      claudeBash('t1', 'git status'),
      '{"type":"system"}',
      'not json',
      claudeBash('t2', 'timeout 600 pnpm vitest run packages/shared/src/config 2>&1 | tail'),
      codexExec('pnpm typecheck'),
    ];
    expect(shellCommands(reader(lines), 'R1')).toEqual([
      'git status',
      'timeout 600 pnpm vitest run packages/shared/src/config 2>&1 | tail',
      expect.stringContaining('pnpm typecheck'),
    ]);
  });

  it('names the required commands the log does not show; null when the map names nothing', () => {
    const ran = ['cd ws && pnpm vitest run packages/shared/src/config'];
    expect(
      reviewChecks({ global: undefined, project: MAP }, task(['packages/shared/src/config/a.ts']), () => ran),
    ).toEqual({
      commands: ['pnpm vitest run packages/shared/src/config', 'pnpm typecheck'],
      e2e: ['e2e/screens-settings.spec.ts'],
      missing: ['pnpm typecheck'],
    });
    // The global layer's map counts too; untouched paths or no merge record: nothing to say.
    expect(reviewChecks({ global: MAP, project: {} }, task(['README.md']), () => ran)).toBeNull();
    expect(reviewChecks({ global: MAP, project: {} }, { merged: null }, () => ran)).toBeNull();
    expect(reviewChecks({ global: undefined, project: undefined }, task(['x']), () => ran)).toBeNull();
  });
});
