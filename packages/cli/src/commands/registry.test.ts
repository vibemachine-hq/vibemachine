import { describe, expect, it } from 'vitest';
import { COMMAND_ALIASES, resolveCommand } from '../resolve.js';
import { COMMANDS } from './index.js';
import { COMMAND_MODULES, loadAllCommands, loadCommandsFor } from './registry.js';

describe('lazy command registry (VM-1127)', () => {
  it('lists the same commands as COMMANDS, in the same order', async () => {
    expect(await loadAllCommands()).toEqual(COMMANDS);
  });

  it("names exactly the first words of each module's commands (add a new first word to its module's words)", async () => {
    for (const m of COMMAND_MODULES) {
      const firsts = [...new Set((await m.load()).map((c) => c.path[0]))];
      expect([...m.words].sort(), `module of ${firsts.join(', ')}`).toEqual(firsts.sort());
    }
  });

  it('resolves every command, alias and list → ls from its subset as from the full list', async () => {
    const lines = [
      ...COMMANDS.map((c) => [...c.path]),
      ...COMMAND_ALIASES.map((a) => [...a.from, 'x']),
      ['task', 'list'],
      ['node', 'list', '--json'],
    ];
    for (const line of lines) {
      const subset = await loadCommandsFor(line);
      expect(resolveCommand(subset, line).command?.path, line.join(' ')).toEqual(
        resolveCommand(COMMANDS, line).command?.path,
      );
    }
  });

  it('loads only the modules of the first word; all of them for options first and unknown words', async () => {
    expect((await loadCommandsFor(['--version'])).map((c) => c.path[0])).toContain('version');
    expect((await loadCommandsFor(['--version'])).length).toBeLessThan(COMMANDS.length / 4);
    expect(new Set((await loadCommandsFor(['inbox', 'mine'])).map((c) => c.path[0]))).toEqual(
      new Set(['inbox', 'ask', 'followup', 'notice', 'propose', 'approve-request']),
    );
    expect(await loadCommandsFor(['nope'])).toHaveLength(COMMANDS.length);
    expect(await loadCommandsFor(['--api', 'http://x', 'task'])).toHaveLength(COMMANDS.length);
    expect(await loadCommandsFor([])).toHaveLength(COMMANDS.length);
  });
});
