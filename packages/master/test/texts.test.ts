// Texts the master and the nodes write (inbox items, notices, config and migration notes, errors, prompts, API schemas
// and route summaries, vibem --help, the UI) name no task of VibeMachine's own backlog: the numbers mean nothing on
// another installation (VM-2994, VM-3037, VM-3042). Most of them are built from templates, so the sources' string
// literals are read instead of the results; comments may name tasks. An example of a task key uses another prefix
// (`APP-12`).
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const PACKAGES = fileURLToPath(new URL('../../', import.meta.url));
const BACKLOG_NUMBER = /\bVM-\d+|\btasks? \d{2,}\b/;
/** Ids of data migrations are stored keys, not texts. */
const MIGRATION_ID = /^VM-\d+(-[a-z]+)+$/;

/** The string literals and template parts of a source that name a backlog task, as `line: text`. */
function backlogNumbers(source: string, name = 'x.ts'): string[] {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest);
  const hits = [...source.matchAll(new RegExp(BACKLOG_NUMBER, 'g'))].map((m) => m.index);
  const found: string[] = [];
  const visit = (n: ts.Node): void => {
    if (!hits.some((i) => i >= n.pos && i < n.end)) return;
    if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n) || ts.isJsxText(n)) {
      const at = BACKLOG_NUMBER.exec(n.text);
      if (at && !MIGRATION_ID.test(n.text)) {
        const line = file.getLineAndCharacterOfPosition(n.getStart(file)).line + 1;
        found.push(`${line}: ${n.text.slice(Math.max(0, at.index - 40), at.index + 20)}`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return found;
}

describe('texts written for people name no backlog task', () => {
  it('finds a number in strings and templates, not in comments and migration ids', () => {
    const source = [
      '// a comment (VM-1)',
      "const id = 'VM-12-some-notes';",
      "const a = 'gone (VM-34)';",
      'const b = `${a} moved (VM-56) to ${id}`;',
      'const c = `log in (task 215)`;',
    ].join('\n');
    expect(backlogNumbers(source).map((f) => f.split(':')[0])).toEqual(['3', '4', '5']);
    expect(backlogNumbers('const d = <p>Gone since VM-78.</p>;', 'x.tsx')).toHaveLength(1);
  });

  it.each(['master/src', 'node/src', 'cli/src', 'shared/src', 'agent-adapters/src', 'web/src'])(
    '%s',
    (dir) => {
      const files = readdirSync(join(PACKAGES, dir), { recursive: true, encoding: 'utf8' }).filter(
        (f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f),
      );
      expect(files.length).toBeGreaterThan(0);
      const found = files.flatMap((f) => {
        const source = readFileSync(join(PACKAGES, dir, f), 'utf8');
        if (!BACKLOG_NUMBER.test(source)) return [];
        return backlogNumbers(source, f).map((hit) => `${dir}/${f}:${hit}`);
      });
      expect(found).toEqual([]);
    },
    60_000,
  ); // parses several hundred files: about 3 s alone, more on a busy node
});
