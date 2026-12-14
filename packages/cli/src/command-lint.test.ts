// VM-1766: every `vibem …` command quoted in built-in prompts, skills, agent-facing sources and the agent docs parses
// against the CLI definition. 20 runs failed on `--priority high` and 30 merge runs on `task ls --type` before.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { COMMANDS } from './commands/index.js';
import { lintCommand, lintText, vibemSpans } from './command-lint.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * The agent docs at the root and in docs/. docs/API.md and docs/SPEC.md use a condensed synopsis
 * (`ls|start <probe> [--node n]|agent <id>`), docs/DECISIONS.md and the changelog are history: not linted.
 */
const NOT_LINTED = new Set(['docs/API.md', 'docs/SPEC.md', 'docs/DECISIONS.md', 'CHANGELOG.md']);
const docs = () =>
  ['.', 'docs']
    .flatMap((d) => readdirSync(join(ROOT, d)).map((f) => (d === '.' ? f : `${d}/${f}`)))
    .filter((f) => f.endsWith('.md') && !NOT_LINTED.has(f));

function sourceFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.(ts|tsx|mjs|sh)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name))
    .map((e) => relative(ROOT, join(e.parentPath, e.name)));
}

function corpus(): string[] {
  const packages = readdirSync(join(ROOT, 'packages')).map((p) => `packages/${p}/src`);
  return [...packages.flatMap(sourceFiles), ...sourceFiles('scripts'), ...docs()];
}

describe('vibem command lint (VM-1766)', () => {
  it('fails on planted bad examples: unknown command, subcommand, option, short option, extra arguments', () => {
    const planted = [
      'File it with `vibem task add "<title>" --type bug --urgency high`.',
      'Then `vibem tsk ls`.',
      '- \\`vibem task frobnicate VM-1\\` inside a template string',
      'List with `vibem task ls -z`.',
      'And `vibem next VM-1 extra`.',
      'Rate it `vibem task add "<title>" --priority soon --mode nightly`.',
    ].join('\n');
    expect(lintText(COMMANDS, planted).map((p) => [p.line, p.message])).toEqual([
      [1, 'unknown option --urgency of vibem task add'],
      [2, 'unknown command tsk'],
      [3, 'unknown subcommand frobnicate of vibem task'],
      [4, 'unknown option -z of vibem task ls'],
      [5, 'vibem next takes no arguments (got 2)'],
      [6, '--priority soon: not one of <0-3|urgent|high|medium|low>'],
      [6, '--mode nightly: not one of <dev|test|any>'],
    ]);
  });

  it('accepts what the CLI parses: words for --priority, task ls --type, aliases, placeholders, alternatives', () => {
    for (const ok of [
      'vibem task add "<title>" -d "<details>" --type bug --priority high',
      'vibem task ls --type bug,feature --status ready',
      'vibem task add "<title>" --priority 0 --mode test --type <type>',
      'vibem task set <KEY> --priority=low',
      'vibem tasks list --open',
      'vibem task start <KEY>',
      'vibem task add … --parent <KEY>',
      'vibem run|node|job wait',
      'vibem repo clone/fetch',
      'vibem config get|set <key>',
      'vibem followup "<X>" --when merged:<KEY>|deployed:<KEY>[@pipeline]|answered:<id> [--for controller]',
      'vibem task cancel <KEY> -m "<why>" --duplicate-of <KEY>',
      'vibem project ls | head -3',
      'vibem task',
      'vibem <resource> <action>',
      'vibem --help',
    ]) {
      expect(lintCommand(COMMANDS, ok), ok).toEqual([]);
    }
    expect(lintCommand(COMMANDS, 'vibem task ls --type bug --kind x')).toEqual([
      'unknown option --kind of vibem task ls',
    ]);
  });

  it('finds escaped spans in TS template strings and skips interpolated ones', () => {
    expect(vibemSpans('a \\`vibem next\\` b `vibem task show ${key}` c\n`vibem inbox\n  mine`')).toEqual([
      { command: 'vibem next', line: 1 },
      { command: 'vibem inbox mine', line: 2 },
    ]);
  });

  it('every vibem command in prompts, skills, sources and agent docs parses against the CLI', () => {
    const files = corpus();
    // The built-in prompts and skills are in the corpus (a moved file must not silently drop out).
    expect(files).toEqual(
      expect.arrayContaining(['packages/master/src/prompts/builder.ts', 'packages/master/src/skills/builtin.ts']),
    );
    const problems = files.flatMap((f) =>
      lintText(COMMANDS, readFileSync(join(ROOT, f), 'utf8')).map((p) => `${f}:${p.line}: ${p.message} — ${p.command}`),
    );
    expect(problems).toEqual([]);
  });
});
