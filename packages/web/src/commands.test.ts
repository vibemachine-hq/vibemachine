// A page names its own button, not a command (VM-2848): every text that still names a `vibem` command, with its reason.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC = new URL('.', import.meta.url).pathname;
/** `vibem <word>`, `vibem-master <word>`, `vibem-node <word>`; not a compose project (`-p vibem run`). */
const COMMAND = /(?<!-p )\bvibem(?:-master|-node)? +[a-z][a-z-]*/g;

/** `hint`: beside the button or page the text names, inside `<ExpertOnly>`. Any other text gives why no page does it. */
const ALLOWED: Record<string, Record<string, string>> = {
  'auth/RepairHelp.tsx': {
    'vibem-master reset-password': 'signed out: no page can be opened',
    'vibem-master token': 'signed out: no page can be opened',
    'vibem-master doctor': 'the master does not start',
  },
  'pages/InboxPage.tsx': { 'vibem tool': 'not shown: recognises the updates digest the master wrote' },
  'pages/NodesPage.tsx': {
    'vibem node': 'hint',
  },
  'pages/controller/ProjectControllerTab.tsx': { 'vibem controller': 'hint' },
  'pages/pipelines/PipelineEditor.tsx': { 'vibem pipeline': 'hint' },
  'pages/projects/ProjectArchive.tsx': { 'vibem project': 'hint' },
  'pages/provisions/ProvisionPages.tsx': { 'vibem runbook': 'hint' },
  'pages/repos/MoveProvider.tsx': { 'vibem repo': 'hint' },
  'pages/settings/BackupsSettings.tsx': {
    'vibem-master backup': 'names where a backup came from',
    'vibem-master restore': 'a restore runs while the master is stopped',
    'vibem self-update': 'the master does not update itself (VM-1582)',
  },
  'pages/settings/DiagnosticsSettings.tsx': { 'vibem-master doctor': 'the master is down: no page can be opened' },
  'pages/settings/ProjectFiles.tsx': { 'vibem files': 'a browser cannot see symbolic links and executable bits' },
  'pages/settings/SecretsTransfer.tsx': { 'vibem secret': 'hint' },
  'pages/templates/Templates.tsx': { 'vibem template': 'hint' },
};

interface Hit {
  file: string;
  command: string;
  hint: boolean;
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [path] : [];
  });
}

/** The commands in the texts of a file: strings, templates and JSX, not comments. */
function commandsIn(file: string, source: string): Hit[] {
  const hits: Hit[] = [];
  const visit = (node: ts.Node, hint: boolean) => {
    const inside = hint || (ts.isJsxElement(node) && node.openingElement.tagName.getText(tree).endsWith('ExpertOnly'));
    if (
      ts.isJsxText(node) ||
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddleOrTemplateTail(node)
    ) {
      for (const [command] of node.text.replace(/\s+/g, ' ').matchAll(COMMAND)) {
        hits.push({ file, command: command.replace(/ +/g, ' '), hint: inside });
      }
    }
    ts.forEachChild(node, (c) => visit(c, inside));
  };
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  visit(tree, false);
  return hits;
}

describe('texts that name a command', () => {
  const hits = sources(SRC).flatMap((path) => {
    const source = readFileSync(path, 'utf8');
    return source.search(COMMAND) < 0 ? [] : commandsIn(path.slice(SRC.length), source);
  });

  it('finds commands in strings, templates and JSX, and which are expert hints', () => {
    const source =
      "// vibem comment\nconst a = 'use `vibem task add`'; const b = `vibem repo ${x}`;\n" +
      'const c = <p>Edit<ExpertOnly> or <code>vibem state --set</code></ExpertOnly></p>;';
    expect(commandsIn('x.tsx', source)).toEqual([
      { file: 'x.tsx', command: 'vibem task', hint: false },
      { file: 'x.tsx', command: 'vibem repo', hint: false },
      { file: 'x.tsx', command: 'vibem state', hint: true },
    ]);
  });

  it('only the listed ones, each with its reason; hints only in expert mode', () => {
    const wrong = hits.filter((h) => {
      const reason = ALLOWED[h.file]?.[h.command];
      return !reason || (reason === 'hint' && !h.hint);
    });
    expect(wrong, 'name the button of the page, or list the text with its reason').toEqual([]);
  });

  it('lists nothing that is gone', () => {
    const listed = Object.entries(ALLOWED).flatMap(([file, cs]) => Object.keys(cs).map((c) => `${file}: ${c}`));
    const found = new Set(hits.map((h) => `${h.file}: ${h.command}`));
    expect(listed.filter((l) => !found.has(l))).toEqual([]);
  });
});
