// The shell reader behind the provisioning guard (task 520).
import { describe, expect, it } from 'vitest';
import { parseShell, quoteArgv } from './provision-shell.js';

const words = (src: string) => parseShell(src)?.commands.map((c) => c.words.map((w) => w.value));

describe('parseShell', () => {
  it('splits lists, pipelines and subshells into simple commands with quotes removed', () => {
    expect(words(`a "b c" 'd'\\ e; f | g && (h) || i & j\nk`)).toEqual([
      ['a', 'b c', 'd e'],
      ['f'],
      ['g'],
      ['h'],
      ['i'],
      ['j'],
      ['k'],
    ]);
  });

  it('drops redirections from the words and keeps them apart', () => {
    const p = parseShell('cat x 2>/dev/null >>out <in &>both')!;
    expect(p.commands[0]!.words.map((w) => w.value)).toEqual(['cat', 'x']);
    expect(p.commands[0]!.redirects.map((r) => [r.op, r.target.value])).toEqual([
      ['>', '/dev/null'],
      ['>>', 'out'],
      ['<', 'in'],
      ['>', 'both'],
    ]);
  });

  it('pulls out command, backtick and process substitutions, also inside double quotes and here-documents', () => {
    const p = parseShell('echo "$(a)" `b` <(c) $((1+2)) ${x}\ncat <<EOF\n$(d)\nEOF\ncat <<\'E\'\n$(e)\nE')!;
    expect(p.substitutions).toEqual(['a', 'b', 'c', 'd']);
    expect(p.commands[0]!.words.slice(1).every((w) => w.dynamic)).toBe(true);
  });

  it('ignores comments', () => {
    expect(words('ls # rm -rf /\npwd')).toEqual([['ls'], ['pwd']]);
  });

  it.each(['echo "x', "echo 'x", 'echo $(x', 'cat <<EOF\nno end', 'echo ${x:-$(id)}', 'cat >'])(
    'cannot follow: %j',
    (src) => {
      expect(parseShell(src)).toBeNull();
    },
  );

  it('argv words stay single words', () => {
    expect(words(quoteArgv(['echo', "it's", '$(x)', 'a b']))).toEqual([['echo', "it's", '$(x)', 'a b']]);
  });
});
