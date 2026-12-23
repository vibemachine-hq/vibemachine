/**
 * Worktree context providers (SPEC §17.17, task 164): after the node checked out a run's repos it adds a **repo map**
 * (file tree + top-level symbol outline, cached per commit) and **code search** hits for the task's terms to the
 * prompt the master assembled, each within its own token budget from `run.start` `context`. Both read git's view of
 * the worktree (`git ls-files`, `git grep`): tracked files only, `.gitignore` respected, no extra tool in any image
 * (decision 45) — `git grep` stands in for ripgrep. They run right after checkout, before the agent starts; a resumed
 * session's repos were already the run's, so git reads them through worktree-git.ts (VM-2255).
 */
import { join } from 'node:path';
import type { ContextProvider, ContextRequest, ContextSnippet } from '@vibem/shared';
import type { GitRunner } from './workspace.js';
import { readPlainFile, withWorktreeGit } from './worktree-git.js';

/** ≈ 4 characters per token, like the master's estimate. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

/** Git without repo-controlled helpers (fsmonitor, pager); the session repo may belong to the session owner (root nodes). */
const SAFE = [
  '-c',
  'safe.directory=*',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.pager=cat',
  '-c',
  'core.quotePath=false',
];

/** Files whose top-level symbols are outlined (by extension). */
const OUTLINE: { ext: RegExp; re: RegExp }[] = [
  {
    ext: /\.(m|c)?[jt]sx?$/,
    re: /^export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|enum|const|let)\s+([A-Za-z_$][\w$]*)/,
  },
  { ext: /\.py$/, re: /^(def|class|async def)\s+([A-Za-z_]\w*)/ },
  { ext: /\.go$/, re: /^(func|type)\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/ },
  { ext: /\.rs$/, re: /^pub(?:\([^)]*\))?\s+(fn|struct|enum|trait|type|const|mod)\s+([A-Za-z_]\w*)/ },
  {
    ext: /\.(java|kt|cs|swift)$/,
    re: /^(?:public\s+)?(?:final\s+|abstract\s+|data\s+)?(class|interface|enum|object|struct)\s+([A-Za-z_]\w*)/,
  },
];
/** Files larger than this are listed but not outlined. */
const OUTLINE_MAX_BYTES = 256 * 1024;
/** Most files a repo map looks at (huge monorepos are cut, the most relevant first). */
const MAP_MAX_FILES = 5_000;
/** Symbols listed per file. */
const SYMBOLS_PER_FILE = 12;
/** Hits shown per file in code search. */
const HITS_PER_FILE = 3;
const HIT_MAX_CHARS = 160;

interface Repo {
  name: string;
  dir: string;
}

function reposOf(r: ContextRequest): Repo[] {
  if (r.worktrees?.length) return [...r.worktrees];
  return r.worktree ? [{ name: '.', dir: r.worktree }] : [];
}

/** Path relevance to the terms: number of distinct terms in the path (case-insensitive). */
function pathScore(path: string, terms: readonly string[]): number {
  const p = path.toLowerCase();
  return terms.filter((t) => p.includes(t.toLowerCase())).length;
}

/** Cuts text to a token budget at a line break. */
function fit(text: string, tokens: number): { text: string; truncated: boolean } {
  const max = tokens * 4;
  if (text.length <= max) return { text, truncated: false };
  const cut = text.slice(0, Math.max(0, max - 16));
  const nl = cut.lastIndexOf('\n');
  return { text: `${nl > 0 ? cut.slice(0, nl) : cut}\n… (cut)`, truncated: true };
}

export interface RepoMapOptions {
  git: GitRunner;
  readFile?: (path: string) => Promise<string>;
  /** Cached outlines (per commit); default {@link REPO_MAP_CACHE}. */
  cacheSize?: number;
}

/**
 * Outlines kept (VM-1917): a commit's outline is reused by the runs that start on it; a moving branch makes a new one
 * per merge, so only the last few are worth keeping.
 */
export const REPO_MAP_CACHE = 8;

/**
 * An independent copy of a string (VM-1917). V8 keeps a substring (`split`, a regex capture, `slice`) as a view into
 * its parent, so a cached symbol pinned its whole file's text: the outline cache held the source of every outlined
 * file of up to 32 commits — the steamdeck node's steady heap climb with every run on a new commit.
 */
export function ownString(s: string): string {
  return Buffer.from(s, 'utf8').toString('utf8');
}

/** File tree + top-level symbols of every repo, most task-relevant files first (SPEC §17.17). */
export class RepoMapProvider implements ContextProvider {
  readonly name = 'repo_map';
  readonly capabilities = { needsWorktree: true, costly: false };
  /** `<commit>` → file → symbols (a commit fixes the content, so the outline is reusable across runs and repos). */
  private readonly cache = new Map<string, Map<string, string[]>>();
  private readonly read: (path: string) => Promise<string>;

  constructor(private readonly opts: RepoMapOptions) {
    this.read =
      opts.readFile ?? (async (p) => (await readPlainFile(p, OUTLINE_MAX_BYTES))?.bytes.toString('utf8') ?? '');
  }

  async gather(request: ContextRequest): Promise<ContextSnippet[]> {
    const out: ContextSnippet[] = [];
    let left = request.budgetTokens;
    const repos = reposOf(request);
    for (const repo of repos) {
      if (left < 40) break;
      const outline = await this.outline(repo.dir).catch(() => null);
      if (!outline) continue;
      const share = Math.max(40, Math.floor(left / Math.max(1, repos.length - out.length)));
      const files = [...outline.keys()]
        .map((f) => ({ f, s: pathScore(f, request.terms), t: isTest(f) ? 1 : 0, d: f.split('/').length }))
        .sort((a, b) => b.s - a.s || a.t - b.t || a.d - b.d || a.f.localeCompare(b.f));
      const lines: string[] = [];
      for (const { f } of files) {
        const symbols = outline.get(f) ?? [];
        lines.push(symbols.length ? `${f}: ${symbols.join(', ')}` : f);
      }
      const head = repos.length > 1 ? `${repo.name} (${repo.dir})\n` : '';
      const { text, truncated } = fit(`${head}${lines.join('\n')}`, share);
      const tokens = estimateTokens(text);
      left -= tokens;
      out.push({
        source: `repo_map:${repo.name}`,
        title: `${repo.name}: ${files.length} files${truncated ? ' (cut)' : ''}`,
        text,
        tokens,
        score: 1,
      });
    }
    return out;
  }

  /** file → top-level symbols at the repo's HEAD (cached per commit). */
  private async outline(dir: string): Promise<Map<string, string[]>> {
    const commit = (await this.opts.git.run([...SAFE, 'rev-parse', 'HEAD'], { cwd: dir })).trim();
    const cached = this.cache.get(commit);
    if (cached) {
      this.cache.delete(commit);
      this.cache.set(commit, cached);
      return cached;
    }
    const listed = await this.opts.git.run([...SAFE, 'ls-files', '-z'], { cwd: dir });
    const files = listed.split('\0').filter(Boolean).slice(0, MAP_MAX_FILES).sort();
    const outline = new Map<string, string[]>();
    for (const f of files) {
      const lang = OUTLINE.find((o) => o.ext.test(f));
      let symbols: string[] = [];
      if (lang && !/(^|\/)(dist|build|vendor|node_modules)\//.test(f) && !isTest(f) && !/\.d\.[mc]?ts$/.test(f)) {
        const body = await this.read(join(dir, f)).catch(() => '');
        if (body.length <= OUTLINE_MAX_BYTES) symbols = symbolsOf(body, lang.re).map(ownString);
      }
      // Copies, not views into the file's text or the `ls-files` output (VM-1917).
      outline.set(ownString(f), symbols);
    }
    this.cache.set(ownString(commit), outline);
    while (this.cache.size > (this.opts.cacheSize ?? REPO_MAP_CACHE))
      this.cache.delete(this.cache.keys().next().value!);
    return outline;
  }
}

const isTest = (f: string): boolean => /(^|\/)(tests?|__tests__|spec)\/|[._](test|spec)\.\w+$/.test(f);

function symbolsOf(body: string, re: RegExp): string[] {
  const out: string[] = [];
  for (const line of body.split('\n')) {
    const m = re.exec(line);
    if (!m?.[2]) continue;
    const kind = m[1]!.replace(/\*$/, '');
    const short = kind === 'function' || kind === 'def' || kind === 'fn' || kind === 'func' || kind === 'async def';
    out.push(short ? `${m[2]}()` : kind === 'class' || kind === 'struct' ? `class ${m[2]}` : m[2]);
    if (out.length >= SYMBOLS_PER_FILE) {
      out.push('…');
      break;
    }
  }
  return out;
}

export interface CodeSearchOptions {
  git: GitRunner;
}

/** `git grep` for the task's terms: files matching the most distinct terms first, a few hits each (SPEC §17.17). */
export class CodeSearchProvider implements ContextProvider {
  readonly name = 'code_search';
  readonly capabilities = { needsWorktree: true, costly: false };
  constructor(private readonly opts: CodeSearchOptions) {}

  async gather(request: ContextRequest): Promise<ContextSnippet[]> {
    const terms = request.terms.filter((t) => t.length >= 3).slice(0, 12);
    if (!terms.length) return [];
    const hits: { repo: Repo; file: string; lines: string[]; terms: Set<string> }[] = [];
    const repos = reposOf(request);
    for (const repo of repos) {
      let out: string;
      try {
        out = await this.opts.git.run(
          [...SAFE, 'grep', '-n', '-I', '-i', '-F', '--no-color', ...terms.flatMap((t) => ['-e', t]), '--'],
          { cwd: repo.dir },
        );
      } catch {
        continue; // exit 1 = no match (or not a repo)
      }
      const byFile = new Map<string, { lines: string[]; terms: Set<string> }>();
      for (const raw of out.split('\n')) {
        const m = /^(.+?):(\d+):(.*)$/.exec(raw);
        if (!m) continue;
        const [, file, line, text] = m as unknown as [string, string, string, string];
        if (/(^|\/)(dist|build|vendor|node_modules)\/|\.(lock|min\.js|map)$|-lock\.(json|yaml)$/.test(file)) continue;
        const entry = byFile.get(file) ?? { lines: [], terms: new Set<string>() };
        const lower = text.toLowerCase();
        for (const t of terms) if (lower.includes(t.toLowerCase())) entry.terms.add(t.toLowerCase());
        if (entry.lines.length < HITS_PER_FILE) {
          const shown = text.trim();
          entry.lines.push(`  ${line}: ${shown.length > HIT_MAX_CHARS ? `${shown.slice(0, HIT_MAX_CHARS)}…` : shown}`);
        }
        byFile.set(file, entry);
      }
      for (const [file, e] of byFile) hits.push({ repo, file, ...e });
    }
    hits.sort(
      (a, b) =>
        b.terms.size - a.terms.size ||
        pathScore(b.file, terms) - pathScore(a.file, terms) ||
        Number(isTest(a.file)) - Number(isTest(b.file)) ||
        a.file.localeCompare(b.file),
    );
    const out: ContextSnippet[] = [];
    let used = 0;
    for (const h of hits) {
      const path = repos.length > 1 ? `${h.repo.name}/${h.file}` : h.file;
      const text = `${path} (${[...h.terms].sort().join(', ')})\n${h.lines.join('\n')}`;
      const tokens = estimateTokens(text) + 1;
      if (used + tokens > request.budgetTokens) continue;
      used += tokens;
      out.push({ source: `code_search:${path}`, title: path, text, tokens, score: h.terms.size / terms.length });
    }
    return out;
  }
}

/** What `run.start` asks for (protocol field `run.context`). */
export interface WorktreeContextSpec {
  terms: readonly string[];
  repo_map_tokens: number;
  code_search_tokens: number;
}

export interface WorktreeContextSection {
  name: 'repo_map' | 'code_search';
  tokens: number;
  items: number;
  truncated?: boolean;
}

export interface WorktreeContextResult {
  /** Text appended to the prompt ('' when nothing was found). */
  text: string;
  sections: WorktreeContextSection[];
}

/** Runs the worktree providers for one run and renders their sections (each provider failure is only skipped). */
export class WorktreeContext {
  constructor(
    private readonly providers: { repoMap: ContextProvider; codeSearch: ContextProvider },
    private readonly log?: (line: string) => void,
  ) {}

  static forGit(host: GitRunner, log?: (line: string) => void): WorktreeContext {
    const git: GitRunner = {
      run: (args, opts = {}) =>
        opts.cwd
          ? withWorktreeGit(opts.cwd, (env) => host.run(args, { ...opts, env: { ...opts.env, ...env } }))
          : host.run(args, opts),
    };
    return new WorktreeContext(
      { repoMap: new RepoMapProvider({ git }), codeSearch: new CodeSearchProvider({ git }) },
      log,
    );
  }

  async gather(
    spec: WorktreeContextSpec,
    repos: readonly Repo[],
    ids: { projectId: string; taskIds?: readonly string[] },
  ): Promise<WorktreeContextResult> {
    const parts: string[] = [];
    const sections: WorktreeContextSection[] = [];
    const base = { projectId: ids.projectId, taskIds: ids.taskIds ?? [], terms: spec.terms, worktrees: repos };
    const run = async (
      name: WorktreeContextSection['name'],
      p: ContextProvider,
      budget: number,
      title: string,
    ): Promise<void> => {
      if (budget <= 0 || !repos.length) return;
      try {
        const snippets = await p.gather({ ...base, budgetTokens: budget });
        if (!snippets.length) return;
        const text = `${title}\n\n${snippets.map((s) => s.text).join('\n')}`;
        parts.push(text);
        sections.push({
          name,
          tokens: estimateTokens(text),
          items: snippets.length,
          ...(snippets.some((s) => s.title.endsWith('(cut)')) ? { truncated: true } : {}),
        });
      } catch (err) {
        this.log?.(`context provider ${name} failed: ${(err as Error).message}`);
      }
    };
    await run(
      'repo_map',
      this.providers.repoMap,
      spec.repo_map_tokens,
      '## Repository map (tracked files: top-level symbols)',
    );
    if (spec.terms.length) {
      await run(
        'code_search',
        this.providers.codeSearch,
        spec.code_search_tokens,
        `## Code search (git grep: ${spec.terms.join(', ')})`,
      );
    }
    return { text: parts.join('\n\n'), sections };
  }
}
