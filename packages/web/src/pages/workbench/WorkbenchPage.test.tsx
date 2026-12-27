// Workbench · Files (task 168): tree, code/markdown/image/svg viewers, diff, live run source.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { FilesDiff, FilesRead, FilesTree, Project, Repo, Run, Terminal } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it, beforeAll } from 'vitest';
import { projectKey, ProjectPage } from '../ProjectPage.js';
import { filesKey } from './model.js';
import { terminalsKey } from './TerminalPane.js';
import { reposKey } from '../repos/queryKeys.js';
import { preloadPages } from '../../ui/lazyPage.js';

// Pages load on demand (VM-3085); a server render shows only loaded ones.
beforeAll(() => preloadPages());

const P = '01JPROJ0000000000000000001';
const project = { id: P, slug: 'shop', name: 'Shop', status: 'active', version: 1 } as unknown as Project;
const repos = [
  { id: 'R1', name: 'workspace', role: 'workspace', default_branch: 'main', merge_to: 'main' },
  { id: 'R2', name: 'api', role: 'code', default_branch: 'main', merge_to: 'develop' },
] as unknown as Repo[];
const tree: FilesTree = {
  commit: 'abcdef0123456789',
  truncated: false,
  entries: [
    { path: 'src', type: 'dir', size: null },
    { path: 'src/app.ts', type: 'file', size: 40, status: 'M' },
    { path: 'README.md', type: 'file', size: 30 },
    { path: 'shots', type: 'dir', size: null },
    { path: 'shots/a.png', type: 'file', size: 70 },
    { path: 'shots/b.png', type: 'file', size: 70 },
    { path: 'logo.svg', type: 'file', size: 50 },
  ],
};
const read = (path: string, o: Partial<FilesRead>): FilesRead => ({
  path,
  size: 40,
  mime: 'text/plain',
  encoding: 'utf8',
  content: '',
  too_large: false,
  hint: null,
  ...o,
});
const PNG = 'iVBORw0KGgo=';

function render(path: string, extra: (c: QueryClient) => void = () => undefined) {
  const c = new QueryClient();
  c.setQueryData(projectKey('shop'), project);
  c.setQueryData(reposKey(P), repos);
  c.setQueryData(['runs', 'live', P], [{ id: '01RUN00000000000000000LIVE', mode: 'dev' }] as unknown as Run[]);
  // VM-694: the tree request names the shown repo even without ?repo= in the URL.
  c.setQueryData(filesKey(P, 'tree', { repo: 'workspace' }), tree);
  extra(c);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location={path}>
        <Routes>
          <Route path="/projects/:slug/*" element={<ProjectPage />} />
        </Routes>
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('workbench files without a ready node (VM-619)', () => {
  const withNodes = (nodes: unknown[]) => (c: QueryClient) => {
    c.setQueryData(['nodes', 'list'], nodes);
  };
  it('no node at all: Add node, Diff disabled with the reason, no file prompt', () => {
    const html = render('/projects/shop/workbench', withNodes([]));
    expect(html).toContain('data-testid="no-ready-node"');
    expect(html).toContain('No node is ready: files come from a node');
    expect(html).toMatch(/href="\/nodes"[^>]*>Add node</);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*title="Needs a ready node[^"]*"[^>]*>.*?Diff vs main/);
    expect(html).toContain('Files and the diff open here once a node is ready.');
    expect(html).not.toContain('Pick a file in the tree');
  });
  it('a joined node that is down: named with a link to it, no Add node', () => {
    const html = render(
      '/projects/shop/workbench',
      withNodes([{ id: 'N1', name: 'pi5-master', status: 'unreachable', last_heartbeat: null }]),
    );
    expect(html).toContain('pi5-master is unreachable — ');
    expect(html).toMatch(/href="\/nodes\/N1"[^>]*>Open node</);
    expect(html).not.toContain('Add node');
  });
});

describe('workbench files (task 168)', () => {
  it('shows sub tabs, the source bar with live runs and the file tree', () => {
    const html = render('/projects/shop/workbench');
    expect(html).toContain('aria-label="Workbench sections"');
    expect(html).toContain('>Files</a>');
    // The design's order (VM-1447): Files · Terminal · Browser · Containers.
    const at = (l: string) => html.indexOf(`>${l}</a>`);
    expect(at('Files')).toBeLessThan(at('Terminal'));
    expect(at('Terminal')).toBeLessThan(at('Browser'));
    expect(at('Browser')).toBeLessThan(at('Containers'));
    expect(html).toContain('aria-label="Repository"');
    // The repeated role is dropped (VM-619): "workspace", but "api (code)".
    expect(html).toContain('>workspace</option>');
    expect(html).not.toContain('workspace (workspace)');
    expect(html).toContain('api (code)');
    expect(html).toContain('live run 0000live · dev');
    expect(html).toContain('main (default)');
    expect(html).toContain('Diff vs main');
    expect(html).toContain('role="tree"');
    expect(html).toContain('>README.md<');
    expect(html).toContain('abcdef01');
    expect(html).not.toContain('coming soon');
  });

  it('code with line numbers and highlighting', () => {
    const q = { repo: 'workspace', path: 'src/app.ts' };
    const html = render('/projects/shop/workbench/files?path=src/app.ts', (c) =>
      c.setQueryData(filesKey(P, 'read', q), read('src/app.ts', { content: 'const a = 1;\nexport { a };\n' })),
    );
    expect(html).toContain('aria-label="File content"');
    expect(html).toMatch(/>1<\/span>/);
    expect(html).toContain('const');
    // Language · lines · size, not the raw mime (VM-710).
    expect(html).toContain('TypeScript · 2 lines · 40 B');
    expect(html).toContain('aria-label="Download app.ts"');
  });

  it('markdown renders with a Source toggle', () => {
    const q = { repo: 'workspace', path: 'README.md' };
    const html = render('/projects/shop/workbench/files?path=README.md', (c) =>
      c.setQueryData(
        filesKey(P, 'read', q),
        read('README.md', { mime: 'text/markdown', content: '# Shop\n\n**bold**' }),
      ),
    );
    expect(html).toContain('<strong');
    expect(html).toContain('aria-label="Markdown view"');
  });

  it('images: zoom controls and a side-by-side compare', () => {
    const html = render('/projects/shop/workbench/files?path=shots/a.png&compare=shots/b.png', (c) => {
      c.setQueryData(
        filesKey(P, 'read', { repo: 'workspace', path: 'shots/a.png' }),
        read('shots/a.png', { mime: 'image/png', encoding: 'base64', content: PNG }),
      );
      c.setQueryData(
        filesKey(P, 'read', { repo: 'workspace', path: 'shots/b.png' }),
        read('shots/b.png', { mime: 'image/png', encoding: 'base64', content: PNG }),
      );
    });
    expect(html).toContain('aria-label="Zoom in"');
    expect(html).toContain('aria-label="Image compare"');
    expect(html).toContain(`src="data:image/png;base64,${PNG}"`);
    expect(html).toContain('alt="b.png"');
  });

  it('SVG shows as an image, never inline', () => {
    const q = { repo: 'workspace', path: 'logo.svg' };
    const html = render('/projects/shop/workbench/files?path=logo.svg', (c) =>
      c.setQueryData(
        filesKey(P, 'read', q),
        read('logo.svg', { mime: 'image/svg+xml', content: '<svg onload="alert(1)"></svg>' }),
      ),
    );
    expect(html).toContain('src="data:image/svg+xml;charset=utf-8,');
    expect(html).not.toContain('<svg onload');
  });

  it('too large and binary files: the hint and a Download link to the raw file (VM-692)', () => {
    const q = { repo: 'workspace', path: 'README.md' };
    const big = (size: number, hint: string) =>
      render('/projects/shop/workbench/files?path=README.md', (c) =>
        c.setQueryData(
          filesKey(P, 'read', q),
          read('README.md', { encoding: null, content: null, too_large: true, size, hint }),
        ),
      );
    const html = big(3_900_000, '3.7 MB is more than the 2.0 MB the viewer shows: use Download to get it.');
    expect(html).toContain('Too large to show here.');
    expect(html).toContain('use Download to get it.');
    expect(html).toContain('aria-label="Download README.md"');
    expect(html).toContain(`href="/api/v1/projects/${P}/files/raw?repo=workspace&amp;path=README.md"`);
    // Above the download limit: only the hint, no Download.
    const huge = big(40 * 1024 * 1024, 'Clone the repo to get it.');
    expect(huge).toContain('Clone the repo to get it.');
    expect(huge).not.toContain('aria-label="Download');
    const font = render('/projects/shop/workbench/files?path=shots/a.png', (c) =>
      c.setQueryData(
        filesKey(P, 'read', { repo: 'workspace', path: 'shots/a.png' }),
        read('shots/a.png', {
          mime: 'font/woff2',
          encoding: null,
          content: null,
          size: 2048,
          hint: 'Binary file (2 KB): use Download to open it.',
        }),
      ),
    );
    expect(font).toContain('Binary file — no preview.');
    expect(font).toContain('aria-label="Download a.png"');
    expect(font).toContain('files/raw?repo=workspace&amp;path=shots%2Fa.png');
  });

  it('diff against the merge target', () => {
    const diff: FilesDiff = {
      base: 'main',
      head: 'worktree',
      truncated: false,
      files: [{ path: 'src/app.ts', status: 'M', additions: 1, deletions: 1 }],
      patch:
        'diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-const a = 0;\n+const a = 1;\n',
    };
    const html = render('/projects/shop/workbench/files?diff=1', (c) =>
      c.setQueryData(filesKey(P, 'diff', { repo: 'workspace' }), diff),
    );
    // The pressed look of the other switches, not the main button (VM-2810).
    expect(html).toMatch(/<button[^>]*aria-pressed="true"[^>]*class="[^"]*bg-s3[^"]*"[^>]*>.*?Diff vs main/);
    expect(html).not.toContain('aria-label="Changed files"');
    expect(html).toContain('aria-label="Open src/app.ts"');
    expect(html).toContain('1 file ');
    expect(html).toContain('+1');
    expect(html).toContain('−1');
    expect(html).toContain('src/app.ts');
  });

  it('diff: one block per file, long files closed, the tree marks the diff (VM-2810)', () => {
    const diff: FilesDiff = {
      base: 'main',
      head: 'worktree',
      truncated: false,
      files: [
        { path: 'big.txt', status: 'A', additions: 1200, deletions: 0 },
        { path: 'gone/old.ts', status: 'D', additions: 0, deletions: 1 },
        { path: 'notes.md', status: '?', additions: null, deletions: null },
      ],
      patch: [
        'diff --git a/big.txt b/big.txt',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/big.txt',
        '@@ -0,0 +1,1200 @@',
        ...Array.from({ length: 1200 }, (_, i) => `+row${i}`),
        'diff --git a/gone/old.ts b/gone/old.ts',
        'deleted file mode 100644',
        '--- a/gone/old.ts',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-bye',
      ].join('\n'),
    };
    const html = render('/projects/shop/workbench/files?diff=1', (c) =>
      c.setQueryData(filesKey(P, 'diff', { repo: 'workspace' }), diff),
    );
    expect(html).toContain('>Show 1,200 lines<');
    expect(html).not.toContain('row0');
    expect(html).toContain('id="diff-gone%2Fold.ts"');
    expect(html).not.toContain('aria-label="Open gone/old.ts"');
    expect(html).toContain('New file, not added to git yet');
    // The deleted file is in the tree, its folder open, and leads to its block.
    expect(html).toMatch(/<button type="button" title="gone\/old.ts"[^>]*line-through/);
  });

  it('binary changes: A/M/D from the API, images before/after, other binaries "Binary file changed" (VM-693)', () => {
    const base = 'b'.repeat(40);
    const diff: FilesDiff = {
      base,
      head: 'c'.repeat(40),
      truncated: false,
      files: [
        { path: 'shots/new.png', status: 'A', additions: null, deletions: null },
        { path: 'shots/a.png', status: 'M', additions: null, deletions: null },
        { path: 'font.woff2', status: 'M', additions: null, deletions: null },
      ],
      patch: [
        'diff --git a/shots/new.png b/shots/new.png',
        'new file mode 100644',
        'Binary files /dev/null and b/shots/new.png differ',
        'diff --git a/shots/a.png b/shots/a.png',
        'Binary files a/shots/a.png and b/shots/a.png differ',
        'diff --git a/font.woff2 b/font.woff2',
        'Binary files a/font.woff2 and b/font.woff2 differ',
      ].join('\n'),
    };
    const png = (path: string) => read(path, { mime: 'image/png', encoding: 'base64', content: PNG });
    const html = render('/projects/shop/workbench/files?diff=1', (c) => {
      c.setQueryData(filesKey(P, 'diff', { repo: 'workspace' }), diff);
      c.setQueryData(filesKey(P, 'read', { repo: 'workspace', path: 'shots/new.png' }), png('shots/new.png'));
      c.setQueryData(filesKey(P, 'read', { repo: 'workspace', path: 'shots/a.png' }), png('shots/a.png'));
      c.setQueryData(filesKey(P, 'read', { repo: 'workspace', ref: base, path: 'shots/a.png' }), png('shots/a.png'));
    });
    expect(html).not.toContain('No line changes recorded.');
    expect(html).toContain('Binary file changed.');
    expect(html.match(/>binary</g)).toHaveLength(3);
    // The added image's block says A; the changed one compares before and after.
    expect(html).toMatch(/>A<\/span><span[^>]*title="shots\/new.png"/);
    expect(html).toContain(`before · ${base.slice(0, 8)}`);
    expect(html.match(/aria-label="Image compare"/g)).toHaveLength(1);
    expect(html.match(new RegExp(`src="data:image/png;base64,${PNG}"`, 'g'))).toHaveLength(3);
  });

  it('a folder holding changed files shows a dot (task 347)', () => {
    const html = render('/projects/shop/workbench');
    expect(html.match(/aria-label="contains changes"/g)).toHaveLength(1);
  });

  it('a search hit jumps to its line and highlights it; the header path truncates (task 347)', () => {
    const q = { repo: 'workspace', path: 'src/app.ts' };
    const html = render('/projects/shop/workbench/files?path=src/app.ts&line=2', (c) =>
      c.setQueryData(filesKey(P, 'read', q), read('src/app.ts', { content: 'const a = 1;\nexport { a };\n' })),
    );
    expect(html).toMatch(/<div id="L2" data-line="2" aria-current="location" class="[^"]*bg-yellow\/20/);
    expect(html).toContain('id="L1"');
    expect(html.match(/aria-current="location"/g)).toHaveLength(1);
    // The directories truncate, the file name stays (VM-710).
    expect(html).toMatch(
      /<h2 class="[^"]*" title="src\/app.ts"><span class="[^"]*truncate[^"]*">src\/<\/span><span class="[^"]*shrink-0[^"]*">app.ts<\/span>/,
    );
  });

  it('markdown: h1 > h2 > h3 sizes; a search hit opens the source (task 347)', () => {
    const q = { repo: 'workspace', path: 'README.md' };
    const md = read('README.md', { mime: 'text/markdown', content: '# Shop\n\n## Setup\n\n### Notes' });
    const preview = render('/projects/shop/workbench/files?path=README.md', (c) =>
      c.setQueryData(filesKey(P, 'read', q), md),
    );
    expect(preview).toContain(':text-[22px]');
    expect(preview).toContain(':text-[18px]');
    expect(preview).not.toContain('aria-label="File content"');
    const hit = render('/projects/shop/workbench/files?path=README.md&line=3', (c) =>
      c.setQueryData(filesKey(P, 'read', q), md),
    );
    expect(hit).toContain('aria-label="File content"');
    expect(hit).toContain('aria-current="location"');
  });
});

describe('workbench terminal (task 483)', () => {
  const term = (o: Partial<Terminal>): Terminal => ({
    id: '01JTERM000000000000000000A',
    kind: 'run',
    run_id: '01RUN00000000000000000LIVE',
    project_id: P,
    container: 'vibem-run-01run00000000000000000live',
    cols: 120,
    rows: 32,
    idle_minutes: 60,
    started_at: '2026-11-28T08:00:00Z',
    last_used_at: '2026-11-28T08:00:00Z',
    clients: 0,
    node_id: 'N1',
    node_name: 'pi5-master',
    writable: false,
    attach_path: '/api/v1/terminals/01JTERM000000000000000000A/attach',
    ...o,
  });

  it('tabs with read-only state, the read-only banner, the status bar; the form folds into New terminal (VM-2809)', () => {
    const html = render('/projects/shop/workbench/terminal', (c) =>
      c.setQueryData(terminalsKey(P), [
        term({}),
        term({
          id: '01JTERM000000000000000000B',
          kind: 'container',
          run_id: null,
          container: 'vibem-env-shop-db',
          writable: true,
        }),
      ]),
    );
    expect(html).toContain('run 0000live · pi5-master · read-only');
    expect(html).toContain('env-shop-db · pi5-master');
    expect(html).toContain('Read-only — the run is still working');
    expect(html).toContain('120×32');
    expect(html).toContain('aria-label="New terminal"');
    expect(html).not.toContain('Open terminal');
    // The status bar is dark in both themes, so its pill takes the dark theme's green.
    expect(html).toMatch(/class="vm-dark [^"]*border-t/);
    expect(html).toContain('aria-label="Extra keys"');
  });

  it('a link from a run shows its terminal, or the form for it when there is none (VM-2809)', () => {
    const open = (run: string) =>
      render(`/projects/shop/workbench/terminal?run=${run}`, (c) =>
        c.setQueryData(terminalsKey(P), [
          term({ id: '01JTERM000000000000000000B', kind: 'container', run_id: null, container: 'vibem-env-shop-db' }),
          term({}),
        ]),
      );
    const own = open('01run00000000000000000live');
    expect(own).toMatch(/aria-selected="true"[^>]*title="run 0000live/);
    expect(own).not.toContain('role="dialog"');
    expect(open('01run00000000000000000othr')).toContain('role="dialog"');
  });

  it('empty state without terminals', () => {
    const html = render('/projects/shop/workbench/terminal', (c) => c.setQueryData(terminalsKey(P), []));
    expect(html).toContain('No terminal open');
    expect(html).toContain('Open terminal');
    // Only the chosen target is explained (VM-2769).
    expect(html).toContain('data-testid="terminal-where">A new branch;');
    expect(html).not.toContain('take the run over');
    expect(html).not.toContain('(coming soon)');
  });
});
