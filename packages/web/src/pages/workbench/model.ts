/**
 * Workbench · Files (task 168, SPEC §14.1, DESIGN `WbFiles`): URL state, the `/files/*` queries, the tree built from
 * the flat `FilesTree` entries, and which viewer a `FilesRead` gets. Pure helpers, tested without a DOM.
 */
import type { FilesDiff, FilesRead, FilesTree, Repo } from '@vibem/shared';
import { parseUnified, type DiffFile } from '../../transcript/diff.js';

/** What the Files pane shows; every field lives in the URL so views can be linked. */
export interface FilesState {
  /** Repo name; null = the workspace repo, else the first repo (`shownRepo`, the API default too). */
  repo: string | null;
  /** A live run's worktree (wins over `ref`). */
  run: string | null;
  /** Branch, tag or commit of the mirror; null = the repo's default branch. */
  ref: string | null;
  /** The open file. */
  path: string | null;
  /** Show the diff against `base` (default: the repo's merge target) instead of a file. */
  diff: boolean;
  base: string | null;
  /** Second image shown beside the open one. */
  compare: string | null;
  /** 1-based line of `path` to jump to and highlight (a content-search hit). */
  line: number | null;
}

const KEYS = ['repo', 'run', 'ref', 'path', 'base', 'compare'] as const;

export function parseFilesState(p: URLSearchParams): FilesState {
  const get = (k: string) => p.get(k)?.trim() || null;
  return {
    repo: get('repo'),
    run: get('run'),
    ref: get('ref'),
    path: get('path'),
    diff: p.get('diff') === '1',
    base: get('base'),
    compare: get('compare'),
    line: lineParam(p.get('line')),
  };
}

function lineParam(v: string | null): number | null {
  const n = Number(v);
  return v && Number.isInteger(n) && n > 0 ? n : null;
}

/** URL params of a state (empty values left out). */
export function filesParams(s: FilesState): URLSearchParams {
  const p = new URLSearchParams();
  for (const k of KEYS) {
    const v = s[k];
    if (v) p.set(k, v);
  }
  if (s.diff) p.set('diff', '1');
  if (s.line) p.set('line', String(s.line));
  return p;
}

/** The source part of every `/files/*` query: a live run, else a ref (else the API's default branch). */
export function sourceQuery(s: Pick<FilesState, 'repo' | 'run' | 'ref'>): Record<string, string> {
  const q: Record<string, string> = {};
  if (s.repo) q['repo'] = s.repo;
  if (s.run) q['run'] = s.run;
  else if (s.ref) q['ref'] = s.ref;
  return q;
}

/** The Source select's value for a typed ref (with its field). */
export const OTHER_REF = 'other';

/**
 * What the Source select shows: a run, a listed branch, or {@link OTHER_REF} for any other ref. `typing` = the owner
 * chose "Other ref…" and has not opened one yet; the files stay on the current source meanwhile (VM-2579).
 */
export function sourceValue(s: Pick<FilesState, 'run' | 'ref'>, branches: readonly string[], typing: boolean): string {
  if (typing) return OTHER_REF;
  if (s.run) return `run:${s.run}`;
  return s.ref && !branches.includes(s.ref) ? OTHER_REF : (s.ref ?? '');
}

/** The repo the pane shows: the named one, else the workspace repo, else the first repo of any role (VM-694). */
export function shownRepo<R extends Pick<Repo, 'name' | 'role'>>(repos: readonly R[], name: string | null): R | null {
  return repos.find((r) => r.name === name) ?? repos.find((r) => r.role === 'workspace') ?? repos[0] ?? null;
}

export const filesKey = (projectId: string, op: string, q: Record<string, string>) =>
  ['files', projectId, op, q] as const;

// ── tree ────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type TreeEntry = FilesTree['entries'][number];

/** Children of every directory (`''` = the root): directories first, then by name. */
export function childrenOf(entries: readonly TreeEntry[]): Map<string, TreeEntry[]> {
  const out = new Map<string, TreeEntry[]>();
  const known = new Set(entries.map((e) => e.path));
  const add = (parent: string, e: TreeEntry) => {
    const list = out.get(parent);
    if (list) list.push(e);
    else out.set(parent, [e]);
  };
  for (const e of entries) {
    const parent = parentOf(e.path);
    // A truncated or file-only listing may skip directory entries: synthesise them so every file is reachable.
    let dir = parent;
    while (dir && !known.has(dir)) {
      known.add(dir);
      add(parentOf(dir), { path: dir, type: 'dir', size: null });
      dir = parentOf(dir);
    }
    add(parent, e);
  }
  for (const list of out.values()) {
    list.sort((a, b) => {
      const da = a.type === 'dir' ? 0 : 1;
      const db = b.type === 'dir' ? 0 : 1;
      return da - db || baseName(a.path).localeCompare(baseName(b.path));
    });
  }
  return out;
}

export function parentOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** Directories to open so `path` is visible. */
export function ancestors(path: string): string[] {
  const out: string[] = [];
  for (let dir = parentOf(path); dir; dir = parentOf(dir)) out.unshift(dir);
  return out;
}

/** Files whose path contains the filter (case-insensitive), for the quick name filter above the tree. */
export function filterFiles(entries: readonly TreeEntry[], filter: string, max = 200): TreeEntry[] {
  const f = filter.trim().toLowerCase();
  if (!f) return [];
  const out: TreeEntry[] = [];
  for (const e of entries) {
    if (e.type !== 'dir' && e.path.toLowerCase().includes(f)) {
      out.push(e);
      if (out.length >= max) break;
    }
  }
  return out;
}

/** Uncommitted changes of a live worktree (entries with a status). */
export function uncommitted(entries: readonly TreeEntry[]): number {
  return entries.filter((e) => e.status !== undefined).length;
}

/**
 * The tree while the diff shows (VM-2810): each file's status is the one against the diff's base, and deleted files are
 * in it too, so every changed file can be reached from the tree.
 */
export function withDiff(entries: readonly TreeEntry[], files: FilesDiff['files']): TreeEntry[] {
  const status = new Map(files.map((f) => [f.path, f.status]));
  const out = entries.map((e): TreeEntry => {
    const { status: _worktree, ...bare } = e;
    const s = status.get(e.path);
    status.delete(e.path);
    return s ? { ...bare, status: s } : bare;
  });
  for (const [path, s] of status) out.push({ path, type: 'file', size: null, status: s });
  return out;
}

/** Element id of a changed file's block in the diff. */
export const diffAnchor = (path: string): string => `diff-${encodeURIComponent(path)}`;

/** One block per changed file, in the node's order (VM-2810): a file the patch does not hold still has its heading. */
export function diffBlocks(d: Pick<FilesDiff, 'files' | 'patch'>): DiffFile[] {
  const parsed = new Map(parseUnified(d.patch).map((f) => [f.path, f]));
  const blocks = d.files.map((f): DiffFile => {
    // The node's status wins over the patch's guess (VM-693: binary records carry no ---/+++ lines).
    const status = f.status === 'A' || f.status === '?' ? 'A' : f.status === 'D' ? 'D' : 'M';
    const block = parsed.get(f.path);
    parsed.delete(f.path);
    return block
      ? { ...block, status }
      : { path: f.path, status, lines: [], add: f.additions ?? 0, del: f.deletions ?? 0 };
  });
  return [...blocks, ...parsed.values()];
}

/** Directories holding at least one changed entry (any depth), so a collapsed folder can show it has changes. */
export function changedDirs(entries: readonly TreeEntry[]): Set<string> {
  const out = new Set<string>();
  for (const e of entries) {
    if (e.status === undefined) continue;
    for (const d of ancestors(e.path)) out.add(d);
  }
  return out;
}

// ── viewer ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export type ViewerKind = 'markdown' | 'image' | 'svg' | 'pdf' | 'code' | 'binary' | 'too_large' | 'empty';

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export function viewerKind(r: Pick<FilesRead, 'path' | 'mime' | 'encoding' | 'too_large' | 'size'>): ViewerKind {
  if (r.too_large) return 'too_large';
  if (r.encoding === null) return 'binary';
  if (r.size === 0) return 'empty';
  if (r.encoding === 'base64') {
    if (IMAGE_MIMES.has(r.mime)) return 'image';
    if (r.mime === 'application/pdf') return 'pdf';
    return 'binary';
  }
  if (r.mime === 'image/svg+xml' || /\.svg$/i.test(r.path)) return 'svg';
  if (r.mime === 'text/markdown' || /\.(md|markdown|mdx)$/i.test(r.path)) return 'markdown';
  return 'code';
}

/** Whether a tree path looks like an image the viewer can show (candidates for "Compare with"). */
export function isImagePath(path: string): boolean {
  return /\.(png|jpe?g|gif|webp|svg)$/i.test(path);
}

/**
 * An `<img>` source of an image or SVG answer. SVG goes through a data URL into `<img>`, where its scripts never
 * run (never inline it into the DOM).
 */
export function imageSrc(r: Pick<FilesRead, 'mime' | 'encoding' | 'content'>): string | null {
  if (r.content === null) return null;
  if (r.encoding === 'base64') return `data:${r.mime};base64,${r.content}`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(r.content)}`;
}

/** Bytes of an answer for a download / PDF blob. */
export function contentBytes(r: Pick<FilesRead, 'encoding' | 'content'>): Uint8Array<ArrayBuffer> | null {
  if (r.content === null) return null;
  if (r.encoding === 'utf8') return new TextEncoder().encode(r.content) as Uint8Array<ArrayBuffer>;
  const bin = atob(r.content);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 0 B, 950 B, 12.3 KB, 4.1 MB. */
export function fileSize(n: number | null | undefined): string {
  if (n === null || n === undefined) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Image zoom steps of the viewer (`fit` = scale down to the pane). */
export const ZOOMS = ['fit', 0.5, 1, 2, 4] as const;
export type Zoom = (typeof ZOOMS)[number];

export function nextZoom(z: Zoom, dir: 1 | -1): Zoom {
  const i = ZOOMS.indexOf(z);
  return ZOOMS[Math.min(ZOOMS.length - 1, Math.max(0, i + dir))]!;
}

/** Display names of languages by extension (VM-710, DESIGN §4 CodeViewer header: language · lines · size). */
const LANGUAGES: Record<string, string> = {
  ts: 'TypeScript',
  tsx: 'TypeScript',
  mts: 'TypeScript',
  cts: 'TypeScript',
  js: 'JavaScript',
  jsx: 'JavaScript',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  json: 'JSON',
  md: 'Markdown',
  markdown: 'Markdown',
  py: 'Python',
  sh: 'Shell',
  bash: 'Shell',
  css: 'CSS',
  scss: 'SCSS',
  html: 'HTML',
  yml: 'YAML',
  yaml: 'YAML',
  toml: 'TOML',
  go: 'Go',
  rs: 'Rust',
  java: 'Java',
  kt: 'Kotlin',
  c: 'C',
  h: 'C',
  cpp: 'C++',
  cs: 'C#',
  rb: 'Ruby',
  php: 'PHP',
  sql: 'SQL',
  xml: 'XML',
  svg: 'SVG',
  txt: 'Text',
  dockerfile: 'Dockerfile',
  lock: 'Lockfile',
};

/** The language of a file for people: `TypeScript`, else the mime's subtype (`x-typescript` → `typescript`). */
export function languageName(path: string, mime: string): string {
  const name = baseName(path);
  const ext = /^dockerfile$/i.test(name)
    ? 'dockerfile'
    : name.includes('.')
      ? name.slice(name.lastIndexOf('.') + 1)
      : '';
  const known = LANGUAGES[ext.toLowerCase()];
  if (known) return known;
  const sub = mime.split(';')[0]!.split('/')[1] ?? '';
  return sub.replace(/^x-/, '') || mime;
}

/** Lines of a text file (a trailing newline ends the last line, it does not start another). */
export function lineCount(content: string): number {
  if (!content) return 0;
  return content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
}

/** A path split for a header that keeps the file name visible: `src/a/` and `file.ts`. */
export function splitPath(path: string): { dir: string; name: string } {
  const i = path.lastIndexOf('/');
  return { dir: i >= 0 ? path.slice(0, i + 1) : '', name: path.slice(i + 1) };
}

/** Git status letters of a tree entry as a word for the viewer header (`M` → modified). */
export const STATUS_WORD: Record<string, string> = {
  M: 'modified',
  A: 'added',
  D: 'deleted',
  R: 'renamed',
  '?': 'untracked',
};
