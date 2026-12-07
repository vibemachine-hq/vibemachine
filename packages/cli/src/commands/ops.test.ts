import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { helpOf, optionsOf, type Command } from '../command.js';
import { COMMANDS } from './index.js';
import { completionScript } from './ops.js';

const cmd = (path: string[], extra: Partial<Command> = {}): Command => ({
  path,
  summary: path.join(' '),
  run: () => Promise.resolve(),
  ...extra,
});

const registry: Command[] = [
  cmd(['gc'], { options: { wait: { type: 'boolean', short: 'w', description: 'wait' } } }),
  cmd(['job', 'ls'], { list: true }),
  cmd(['job', 'show']),
  cmd(['task', 'done'], { write: true }),
  cmd(['tasks']),
];

/** Runs the bash completion function for the given words (the last one is being completed). */
function complete(script: string, words: string[]): string[] {
  const out = execFileSync(
    'bash',
    [
      '-c',
      `${script}\nCOMP_WORDS=("$@"); COMP_CWORD=$(( $# - 1 )); _vibem; printf '%s\\n' "\${COMPREPLY[@]}"`,
      'x',
      ...words,
    ],
    { encoding: 'utf8' },
  );
  return out.split('\n').filter(Boolean);
}

describe('completion scripts', () => {
  it('list every command path with its options (generated from the registry)', () => {
    for (const shell of ['bash', 'zsh']) {
      const script = completionScript(shell, COMMANDS);
      for (const c of COMMANDS) {
        const opts = Object.entries(optionsOf(c))
          .filter(([, o]) => !o.hidden)
          .flatMap(([n, o]) => [`--${n}`, ...(o.short ? [`-${o.short}`] : [])]);
        expect(script).toContain(`'${c.path.join(' ')}|${opts.join(' ')}'`);
      }
    }
    // A command added later appears without touching the completion code.
    expect(completionScript('bash', [...registry, cmd(['new', 'thing'])])).toContain(
      `'new thing|--json --api --help -h --confirm --approval-wait'`,
    );
    expect(() => completionScript('fish', registry)).toThrow(/unsupported shell/);
  });

  it.skipIf(!existsSync('/bin/bash') && !existsSync('/usr/bin/bash'))('bash completes words and options', () => {
    const script = completionScript('bash', registry);
    expect(complete(script, ['vibem', ''])).toEqual(['gc', 'job', 'task', 'tasks']);
    expect(complete(script, ['vibem', 'ta'])).toEqual(['task', 'tasks']);
    expect(complete(script, ['vibem', 'job', ''])).toEqual(['ls', 'show']);
    expect(complete(script, ['vibem', 'job', 'ls', '--l'])).toEqual(['--limit']);
    expect(complete(script, ['vibem', 'task', 'done', 'SM-1', '--if'])).toEqual(['--if-version']);
    expect(complete(script, ['vibem', 'gc', '-'])).toEqual(expect.arrayContaining(['--wait', '-w', '--json']));
    expect(complete(script, ['vibem', 'gc', ''])).toEqual([]);
    expect(complete(script, ['vibem', 'nope', ''])).toEqual([]);
  });
});

describe('-p means --project everywhere (task 363)', () => {
  it('every command with a --project option accepts -p unless -p means something else there', () => {
    const missing = COMMANDS.filter((c) => {
      const opts = optionsOf(c);
      return opts.project && opts.project.short !== 'p' && !Object.values(opts).some((o) => o.short === 'p');
    }).map((c) => c.path.join(' '));
    expect(missing).toEqual([]);
    for (const path of ['browser open', 'mcp ls', 'project rm']) {
      const c = COMMANDS.find((x) => x.path.join(' ') === path)!;
      expect(optionsOf(c).project?.short, path).toBe('p');
    }
  });

  it('id commands accept -p and ignore it, without listing it in help (task 465)', () => {
    for (const path of ['runbook show', 'schedule run', 'task show']) {
      const c = COMMANDS.find((x) => x.path.join(' ') === path)!;
      expect(optionsOf(c).project, path).toMatchObject({ short: 'p', hidden: true });
      expect(helpOf(c).join('\n'), path).not.toMatch(/--project/);
    }
  });
});
