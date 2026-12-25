/**
 * Diffs for the transcript (task 65, DESIGN `DiffBlock`): from file-editing tool calls (Claude `Edit`, `MultiEdit`,
 * `Write`, `NotebookEdit`; Codex `apply_patch` changes) and from unified diff text (git output in a tool result).
 * Pure functions; the line diff is an LCS with a size cap so a huge edit never blocks the UI.
 */

export type DiffLineKind = 'ctx' | 'add' | 'del' | 'hunk';
export interface DiffLine {
  k: DiffLineKind;
  s: string;
}
export interface DiffFile {
  path: string;
  /** A added, M modified, D deleted. */
  status: 'A' | 'M' | 'D';
  lines: DiffLine[];
  add: number;
  del: number;
  /** A binary change (git's `Binary files … differ` / `GIT binary patch`): no lines to show (VM-693). */
  binary?: boolean;
}

/** Above this many cells (old lines × new lines) the diff is "everything removed, everything added". */
const LCS_CAP = 400_000;
/** Unchanged lines kept around each change. */
const CONTEXT = 3;

/** Line diff of `a` → `b` with hunks of `CONTEXT` unchanged lines around changes. */
export function lineDiff(a: string, b: string): DiffLine[] {
  const x = a === '' ? [] : a.split('\n');
  const y = b === '' ? [] : b.split('\n');
  // Common prefix / suffix first: most edits touch a few lines of a long string.
  let pre = 0;
  while (pre < x.length && pre < y.length && x[pre] === y[pre]) pre++;
  let suf = 0;
  while (suf < x.length - pre && suf < y.length - pre && x[x.length - 1 - suf] === y[y.length - 1 - suf]) suf++;
  const xm = x.slice(pre, x.length - suf);
  const ym = y.slice(pre, y.length - suf);
  const mid: DiffLine[] = [];
  if (xm.length * ym.length > LCS_CAP) {
    for (const s of xm) mid.push({ k: 'del', s });
    for (const s of ym) mid.push({ k: 'add', s });
  } else {
    const n = xm.length;
    const m = ym.length;
    const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i]![j] = xm[i] === ym[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && xm[i] === ym[j]) {
        mid.push({ k: 'ctx', s: xm[i]! });
        i++;
        j++;
      } else if (i < n && (j >= m || dp[i + 1]![j]! >= dp[i]![j + 1]!)) mid.push({ k: 'del', s: xm[i++]! });
      else mid.push({ k: 'add', s: ym[j++]! });
    }
  }
  const all: DiffLine[] = [
    ...x.slice(0, pre).map((s): DiffLine => ({ k: 'ctx', s })),
    ...mid,
    ...x.slice(x.length - suf).map((s): DiffLine => ({ k: 'ctx', s })),
  ];
  return trimContext(all);
}

/** Keeps `CONTEXT` unchanged lines around changes; longer unchanged runs become a `hunk` marker. */
function trimContext(lines: DiffLine[]): DiffLine[] {
  const changed = lines.map((l) => l.k !== 'ctx');
  if (!changed.some(Boolean)) return [];
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((_, i) => {
    if (!changed[i]) return;
    for (let d = -CONTEXT; d <= CONTEXT; d++) if (i + d >= 0 && i + d < lines.length) keep[i + d] = true;
  });
  const out: DiffLine[] = [];
  let skipped = 0;
  lines.forEach((l, i) => {
    if (keep[i]) {
      if (skipped) out.push({ k: 'hunk', s: `⋯ ${skipped} unchanged line${skipped === 1 ? '' : 's'}` });
      skipped = 0;
      out.push(l);
    } else skipped++;
  });
  if (skipped) out.push({ k: 'hunk', s: `⋯ ${skipped} unchanged line${skipped === 1 ? '' : 's'}` });
  return out;
}

function file(path: string, status: DiffFile['status'], lines: DiffLine[]): DiffFile {
  return {
    path,
    status,
    lines,
    add: lines.filter((l) => l.k === 'add').length,
    del: lines.filter((l) => l.k === 'del').length,
  };
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const rec = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** Files changed by a tool call, or null when the tool does not edit files. */
export function diffsOfTool(name: string, input: unknown): DiffFile[] | null {
  const i = rec(input);
  if (!i) return null;
  const path = str(i.file_path) || str(i.path) || str(i.notebook_path);
  switch (name) {
    case 'Edit':
      return path ? [file(path, 'M', lineDiff(str(i.old_string), str(i.new_string)))] : null;
    case 'MultiEdit': {
      if (!path || !Array.isArray(i.edits)) return null;
      const lines: DiffLine[] = [];
      i.edits.forEach((e, n) => {
        const ed = rec(e);
        if (!ed) return;
        if (n > 0) lines.push({ k: 'hunk', s: `edit ${n + 1}` });
        lines.push(...lineDiff(str(ed.old_string), str(ed.new_string)));
      });
      return [file(path, 'M', lines)];
    }
    case 'Write': {
      if (!path) return null;
      // A final newline ends the last line; it is not one more (empty) line.
      const content = str(i.content).replace(/\n$/, '');
      return [file(path, 'A', content === '' ? [] : content.split('\n').map((s): DiffLine => ({ k: 'add', s })))];
    }
    case 'NotebookEdit': {
      if (!path) return null;
      const src = str(i.new_source);
      return [file(path, 'M', src === '' ? [] : src.split('\n').map((s): DiffLine => ({ k: 'add', s })))];
    }
    case 'apply_patch': {
      // Codex file_change: `changes` is a list of {path, kind} (newer CLIs: an object keyed by path, maybe with a
      // `unified_diff`); a string `patch`/`input` is the raw apply_patch text.
      const raw = str(i.patch) || str(i.input);
      if (raw) return parseApplyPatch(raw);
      const changes: (Record<string, unknown> | null)[] = Array.isArray(i.changes)
        ? i.changes.map(rec)
        : rec(i.changes)
          ? Object.entries(rec(i.changes)!).map(([p, v]): Record<string, unknown> => ({ path: p, ...rec(v) }))
          : [];
      const files = changes.flatMap((c) => {
        if (!c) return [];
        const p = str(c.path);
        const kind = str(c.kind) || str(c.type);
        const status: DiffFile['status'] = kind === 'add' ? 'A' : kind === 'delete' ? 'D' : 'M';
        const ud = str(c.unified_diff) || str(c.diff);
        const lines = ud ? (parseUnified(ud)[0]?.lines ?? []) : str(c.content) ? addLines(str(c.content)) : [];
        return p ? [file(p, status, lines)] : [];
      });
      return files;
    }
    default:
      return null;
  }
}

function addLines(text: string): DiffLine[] {
  return text.split('\n').map((s): DiffLine => ({ k: 'add', s }));
}

/** Does this text look like a unified diff (git diff / diff -u output)? */
export function looksLikeDiff(text: string): boolean {
  return /^(diff --git |--- \S.*\n\+\+\+ \S)/m.test(text) && /^@@ /m.test(text);
}

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

/** A name as git prints it: `"b/\320\264.md"` (C-style, UTF-8 bytes in octal) → `b/д.md`; an unquoted one as it is. */
export function unquoteGitPath(name: string): string {
  if (name.length < 2 || !name.startsWith('"') || !name.endsWith('"')) return name;
  const bytes: number[] = [];
  const utf8 = new TextEncoder();
  for (const m of name.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|[^\\]+/gs)) {
    if (m[1]) bytes.push(parseInt(m[1], 8));
    else if (m[2] && ESCAPES[m[2]] !== undefined) bytes.push(ESCAPES[m[2]]!);
    else for (const b of utf8.encode(m[2] ?? m[0])) bytes.push(b);
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** The new name in a `diff --git` line (either name may be quoted), or null when the line is not one. */
function gitHeaderPath(line: string): string | null {
  const m = /^diff --git (?:"a\/.*"|a\/.*) ("b\/(?:[^"\\]|\\.)*"|b\/.*)$/.exec(line);
  return m ? unquoteGitPath(m[1]!).slice(2) : null;
}

/**
 * Files of a unified diff; lines outside hunks are dropped, but git's header lines still set the status (`new file
 * mode` A, `deleted file mode` D) and mark binary changes, which have no `---`/`+++` lines (VM-693).
 */
export function parseUnified(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let cur: { path: string; status: DiffFile['status']; lines: DiffLine[]; binary?: boolean } | null = null;
  let inHunk = false;
  const done = () => {
    if (cur) files.push({ ...file(cur.path, cur.status, cur.lines), ...(cur.binary ? { binary: true } : {}) });
    cur = null;
  };
  for (const line of text.split('\n')) {
    const git = gitHeaderPath(line);
    if (git !== null) {
      done();
      cur = { path: git, status: 'M', lines: [] };
      inHunk = false;
      continue;
    }
    if (cur && !inHunk) {
      if (line.startsWith('new file mode ')) cur.status = 'A';
      else if (line.startsWith('deleted file mode ')) cur.status = 'D';
      else if (/^Binary files .* differ$/.test(line) || line === 'GIT binary patch') cur.binary = true;
    }
    if (line.startsWith('--- ') && !inHunk) {
      if (!cur) cur = { path: '', status: 'M', lines: [] };
      if (line.slice(4).trim() === '/dev/null') cur.status = 'A';
      else if (!cur.path) cur.path = unquoteGitPath(line.slice(4).trim()).replace(/^a\//, '');
      continue;
    }
    if (line.startsWith('+++ ') && !inHunk) {
      if (!cur) cur = { path: '', status: 'M', lines: [] };
      const p = unquoteGitPath(line.slice(4).trim());
      if (p === '/dev/null') cur.status = 'D';
      else cur.path = p.replace(/^b\//, '');
      continue;
    }
    if (line.startsWith('@@')) {
      cur ??= { path: '', status: 'M', lines: [] };
      cur.lines.push({ k: 'hunk', s: line });
      inHunk = true;
      continue;
    }
    if (!cur || !inHunk) continue;
    if (line.startsWith('+')) cur.lines.push({ k: 'add', s: line.slice(1) });
    else if (line.startsWith('-')) cur.lines.push({ k: 'del', s: line.slice(1) });
    else if (line.startsWith(' ')) cur.lines.push({ k: 'ctx', s: line.slice(1) });
    else if (line.startsWith('\\')) continue;
    else inHunk = false;
  }
  done();
  return files;
}

/** Codex `apply_patch` envelope (`*** Begin Patch` / `*** Update File: p` / `@@` / `+` `-` lines). */
export function parseApplyPatch(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let cur: { path: string; status: DiffFile['status']; lines: DiffLine[] } | null = null;
  const done = () => {
    if (cur) files.push(file(cur.path, cur.status, cur.lines));
    cur = null;
  };
  for (const line of text.split('\n')) {
    const head = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (head) {
      done();
      cur = { path: head[2]!.trim(), status: head[1] === 'Add' ? 'A' : head[1] === 'Delete' ? 'D' : 'M', lines: [] };
      continue;
    }
    if (!cur || line.startsWith('*** ')) continue;
    if (line.startsWith('@@')) cur.lines.push({ k: 'hunk', s: line });
    else if (line.startsWith('+')) cur.lines.push({ k: 'add', s: line.slice(1) });
    else if (line.startsWith('-')) cur.lines.push({ k: 'del', s: line.slice(1) });
    else if (line.startsWith(' ')) cur.lines.push({ k: 'ctx', s: line.slice(1) });
  }
  done();
  return files;
}
