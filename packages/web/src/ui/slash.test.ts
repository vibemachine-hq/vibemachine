// Slash commands in the composer (task VM-80): parsing, the registry, filtering and what picking does.
import { describe, expect, it } from 'vitest';
import {
  builtinOf,
  filterSlash,
  helpLines,
  parseSlash,
  pickAction,
  slashQuery,
  slashRegistry,
  type SlashCommand,
} from './slash.js';

const b = (name: string, args?: string): SlashCommand => ({
  name,
  description: `${name} it`,
  source: 'builtin',
  ...(args ? { args } : {}),
});
const builtins = [b('help'), b('status'), b('fresh'), b('compact', '[what to keep]'), b('model', '[model]')];

describe('slash commands (task VM-80)', () => {
  it('parses /name and its arguments at the start of a message only', () => {
    expect(parseSlash('/help')).toEqual({ name: 'help', args: '' });
    expect(parseSlash('  /compact keep the plan \n and tasks ')).toEqual({
      name: 'compact',
      args: 'keep the plan \n and tasks',
    });
    expect(parseSlash('/vibem:inbox-triage now')).toEqual({ name: 'vibem:inbox-triage', args: 'now' });
    expect(parseSlash('please /help')).toBeNull();
    expect(parseSlash('/')).toBeNull();
    expect(parseSlash('/path/to/file')).toBeNull();
  });

  it('the autocomplete query is / plus a name being typed, nothing after a space', () => {
    expect(slashQuery('/')).toBe('');
    expect(slashQuery('/st')).toBe('st');
    expect(slashQuery('/model ')).toBeNull();
    expect(slashQuery('hi /x')).toBeNull();
    expect(slashQuery(' /x')).toBeNull();
  });

  it('agent commands join after the built-ins, deduplicated, never shadowing a built-in', () => {
    const reg = slashRegistry(builtins, ['compact', 'review', '/review', 'vibem:inbox-triage', 'bad name', '']);
    expect(reg.map((c) => `${c.source}:${c.name}`)).toEqual([
      'builtin:help',
      'builtin:status',
      'builtin:fresh',
      'builtin:compact',
      'builtin:model',
      'agent:review',
      'agent:vibem:inbox-triage',
    ]);
  });

  it('filters by prefix first (built-ins before agent commands), then a skill part, then a substring', () => {
    const reg = slashRegistry(builtins, ['statusline', 'vibem:inbox-triage', 'my-fresh-thing']);
    expect(filterSlash(reg, '').length).toBe(reg.length);
    expect(filterSlash(reg, 'st').map((c) => c.name)).toEqual(['status', 'statusline']);
    expect(filterSlash(reg, 'INBOX').map((c) => c.name)).toEqual(['vibem:inbox-triage']);
    expect(filterSlash(reg, 'fresh').map((c) => c.name)).toEqual(['fresh', 'my-fresh-thing']);
    expect(filterSlash(reg, 'zzz')).toEqual([]);
  });

  it('only registered built-ins run locally; unknown and agent commands go to the agent as text', () => {
    const reg = slashRegistry(builtins, ['review']);
    expect(builtinOf(reg, '/compact keep tasks')).toEqual({ command: reg[3], args: 'keep tasks' });
    expect(builtinOf(reg, '/review')).toBeNull();
    expect(builtinOf(reg, '/foo bar')).toBeNull();
    expect(builtinOf(reg, 'hello')).toBeNull();
  });

  it('picking runs a built-in without arguments, otherwise completes the name', () => {
    expect(pickAction(b('help'))).toEqual({ run: true });
    expect(pickAction(b('model', '[model]'))).toEqual({ run: false, text: '/model ' });
    expect(pickAction({ name: 'review', description: '', source: 'agent' })).toEqual({ run: false, text: '/review ' });
  });

  it('/help lists every command with its hint and why it is unavailable', () => {
    const reg = slashRegistry([b('help'), { ...b('fresh'), unavailable: 'no session' }, b('model', '[model]')], ['x']);
    expect(helpLines(reg)).toEqual([
      '/help — help it',
      '/fresh — fresh it (unavailable: no session)',
      '/model [model] — model it',
      '/x — agent command',
    ]);
  });
});
