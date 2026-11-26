// Worktree context providers (task 164): repo map with symbol outline cached per commit, git grep code search,
// budgets, and the rendered prompt sections.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodeSearchProvider, RepoMapProvider, WorktreeContext } from './context.js';
import { hostGit, type GitRunner } from './workspace.js';

let dir: string;

async function repo(files: Record<string, string>): Promise<string> {
  for (const [path, body] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), body);
  }
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return dir;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vibem-ctx-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const files = {
  'src/cart/totals.ts':
    'export function computeTotals(items: number[]) {\n  return items.reduce((a, b) => a + b, 0);\n}\nexport interface Totals { sum: number }\nconst hidden = 1;\n',
  'src/cart/totals.test.ts': 'import { computeTotals } from "./totals";\n// computeTotals tax\n',
  'src/user.py': 'class User:\n    pass\n\ndef load_user(id):\n    return User()\n',
  'README.md': '# Shop\nCart totals include tax.\n',
  'dist/bundle.js': 'export function computeTotals() {}\n',
  '.gitignore': 'ignored.ts\n',
  'ignored.ts': 'export const computeTotals = 1;\n',
};

describe('RepoMapProvider', () => {
  it('lists tracked files with their top-level symbols, task-relevant paths first; cached per commit', async () => {
    await repo(files);
    const calls: string[][] = [];
    const real = hostGit();
    const git: GitRunner = { run: (args, opts) => (calls.push([...args]), real.run(args, opts)) };
    const p = new RepoMapProvider({ git });
    const [snippet] = await p.gather({
      projectId: 'p',
      taskIds: [],
      terms: ['cart'],
      budgetTokens: 2000,
      worktree: dir,
    });
    const lines = snippet!.text.split('\n');
    expect(lines[0]).toBe('src/cart/totals.ts: computeTotals(), Totals');
    expect(snippet!.text).toContain('src/user.py: class User, load_user()');
    expect(snippet!.text).toContain('src/cart/totals.test.ts\n'); // tests listed, not outlined
    expect(snippet!.text).toContain('dist/bundle.js'); // tracked: listed, not outlined
    expect(snippet!.text).not.toContain('dist/bundle.js:');
    expect(snippet!.text).not.toContain('ignored.ts');
    expect(snippet!.text).not.toContain('hidden');
    // Same commit → no second ls-files.
    await p.gather({ projectId: 'p', taskIds: [], terms: [], budgetTokens: 2000, worktree: dir });
    expect(calls.filter((c) => c.includes('ls-files'))).toHaveLength(1);
  });

  it('cuts the map to the budget', async () => {
    const many = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [`src/m${i}.ts`, `export const v${i} = ${i};\n`]),
    );
    await repo(many);
    const [snippet] = await new RepoMapProvider({ git: hostGit() }).gather({
      projectId: 'p',
      taskIds: [],
      terms: [],
      budgetTokens: 100,
      worktree: dir,
    });
    expect(snippet!.tokens).toBeLessThanOrEqual(100);
    expect(snippet!.text).toMatch(/… \(cut\)$/);
    expect(snippet!.title).toMatch(/200 files \(cut\)/);
  });
});

describe('CodeSearchProvider', () => {
  it('git grep for the terms: files with more distinct terms first, few hits each, skips build output', async () => {
    await repo(files);
    const hits = await new CodeSearchProvider({ git: hostGit() }).gather({
      projectId: 'p',
      taskIds: [],
      terms: ['computeTotals', 'tax'],
      budgetTokens: 1000,
      worktree: dir,
    });
    expect(hits.map((h) => h.title)).toEqual(['src/cart/totals.test.ts', 'README.md', 'src/cart/totals.ts']);
    expect(hits[0]!.text).toBe(
      'src/cart/totals.test.ts (computetotals, tax)\n  1: import { computeTotals } from "./totals";\n  2: // computeTotals tax',
    );
    expect(hits.some((h) => h.title.startsWith('dist/') || h.title === 'ignored.ts')).toBe(false);
    // No match / budget too small → nothing.
    const none = await new CodeSearchProvider({ git: hostGit() }).gather({
      projectId: 'p',
      taskIds: [],
      terms: ['nothinghere'],
      budgetTokens: 1000,
      worktree: dir,
    });
    expect(none).toEqual([]);
  });
});

describe('WorktreeContext', () => {
  it('renders both sections with token accounting; 0 budgets and failing providers are skipped', async () => {
    await repo(files);
    const ctx = WorktreeContext.forGit(hostGit());
    const r = await ctx.gather(
      { terms: ['computeTotals'], repo_map_tokens: 1000, code_search_tokens: 500 },
      [{ name: 'workspace', dir }],
      { projectId: 'p' },
    );
    expect(r.text).toMatch(/^## Repository map \(tracked files: top-level symbols\)\n\n/);
    expect(r.text).toContain('src/cart/totals.ts: computeTotals(), Totals');
    expect(r.text).toContain(
      '## Code search (git grep: computeTotals)\n\nsrc/cart/totals.ts (computetotals)\n  1: export',
    );
    expect(r.sections.map((s) => s.name)).toEqual(['repo_map', 'code_search']);
    expect(r.sections.every((s) => s.tokens > 0 && s.items > 0)).toBe(true);

    const off = await ctx.gather({ terms: ['x'], repo_map_tokens: 0, code_search_tokens: 0 }, [{ name: 'w', dir }], {
      projectId: 'p',
    });
    expect(off).toEqual({ text: '', sections: [] });

    const logs: string[] = [];
    const broken = new WorktreeContext(
      {
        repoMap: {
          name: 'repo_map',
          capabilities: { needsWorktree: true, costly: false },
          gather: () => Promise.reject(new Error('boom')),
        },
        codeSearch: new CodeSearchProvider({ git: hostGit() }),
      },
      (l) => logs.push(l),
    );
    const partial = await broken.gather(
      { terms: ['computeTotals'], repo_map_tokens: 1000, code_search_tokens: 500 },
      [{ name: 'w', dir }],
      { projectId: 'p' },
    );
    expect(partial.sections.map((s) => s.name)).toEqual(['code_search']);
    expect(logs).toEqual(['context provider repo_map failed: boom']);
  });

  it('a multi-repo workspace names each repo', async () => {
    await repo(files);
    const r = await WorktreeContext.forGit(hostGit()).gather(
      { terms: ['load_user'], repo_map_tokens: 1000, code_search_tokens: 500 },
      [
        { name: 'workspace', dir },
        { name: 'lib', dir },
      ],
      { projectId: 'p' },
    );
    expect(r.text).toContain(`workspace (${dir})\n`);
    expect(r.text).toContain(`lib (${dir})\n`);
    expect(r.text).toContain('lib/src/user.py (load_user)');
  });
});
