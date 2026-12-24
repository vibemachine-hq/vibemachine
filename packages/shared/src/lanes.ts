/**
 * Owned-path globs of parallel lanes (SPEC §17.35): matching changed paths against a lane, and the conservative
 * overlap check that keeps open lanes disjoint. Globs are relative to a repo root: `**` spans directories, `*` and `?`
 * stay within one segment, `{a,b}` alternates; a glob without wildcards owns that file or directory (and below).
 */

const META = /[*?[{]/;

function escape(ch: string): string {
  return /[.+^$()|\\\]]/.test(ch) ? `\\${ch}` : ch;
}

/** Regular expression for a lane glob (whole path). */
export function laneGlobRegExp(glob: string): RegExp {
  const g = glob.replace(/\/+$/, '');
  if (!META.test(g)) return new RegExp(`^${[...g].map(escape).join('')}(?:/.*)?$`);
  let out = '';
  let depth = 0;
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === '/' && g.slice(i + 1) === '**') {
      out += '(?:/.*)?'; // `dir/**` owns the directory itself too
      break;
    }
    if (c === '*') {
      if (g[i + 1] === '*') {
        const slash = g[i + 2] === '/';
        out += slash ? '(?:.*/)?' : '.*';
        i += slash ? 2 : 1;
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else if (c === '{') {
      out += '(?:';
      depth++;
    } else if (c === '}' && depth > 0) {
      out += ')';
      depth--;
    } else if (c === ',' && depth > 0) out += '|';
    else out += escape(c);
  }
  return new RegExp(`^${out}$`);
}

/** Whether `path` (relative, `/`-separated) is owned by one of the globs. */
export function pathInGlobs(path: string, globs: readonly string[]): boolean {
  const p = path.replace(/^\.\//, '');
  return globs.some((g) => laneGlobRegExp(g).test(p));
}

/** The fixed directory part of a glob: everything before the segment holding the first wildcard. */
export function globBase(glob: string): string {
  const g = glob.replace(/\/+$/, '');
  const at = g.search(META);
  if (at < 0) return g;
  const cut = g.lastIndexOf('/', at);
  return cut < 0 ? '' : g.slice(0, cut);
}

/** The literal start of a segment, up to its first wildcard. */
const literalPrefix = (seg: string) => {
  const at = seg.search(META);
  return at < 0 ? seg : seg.slice(0, at);
};

/**
 * Whether two path segments (no `/`) may name the same entry: equal literals; a literal the other's wildcard matches;
 * two wildcards whose literal prefixes are compatible (`N*` / `Nodes*` yes, `Nodes*` / `Search*` no). Braces and
 * character classes count as compatible (conservative).
 */
function segmentsMeet(a: string, b: string): boolean {
  const wa = META.test(a);
  const wb = META.test(b);
  if (!wa && !wb) return a === b;
  if (/[[{]/.test(a) || /[[{]/.test(b)) return true;
  if (!wa) return laneGlobRegExp(b).test(a);
  if (!wb) return laneGlobRegExp(a).test(b);
  const pa = literalPrefix(a);
  const pb = literalPrefix(b);
  return pa.startsWith(pb) || pb.startsWith(pa);
}

/** A glob with more alternatives than this is not written out: it counts as overlapping. */
const MAX_ALTERNATIVES = 64;

/** The outermost brace groups of a glob with their alternatives; null when a brace is not closed. */
function braceGroups(glob: string): { start: number; end: number; parts: string[] }[] | null {
  const groups: { start: number; end: number; parts: string[] }[] = [];
  let depth = 0;
  let start = 0;
  let from = 0;
  let parts: string[] = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '{' && ++depth === 1) {
      start = i;
      from = i + 1;
      parts = [];
    } else if (c === ',' && depth === 1) {
      parts.push(glob.slice(from, i));
      from = i + 1;
    } else if (c === '}' && depth > 0 && --depth === 0) {
      groups.push({ start, end: i, parts: [...parts, glob.slice(from, i)] });
    }
  }
  return depth === 0 ? groups : null;
}

/**
 * The glob with every brace group that spans a `/` written out (`{a/b,c}/**` → `a/b/**`, `c/**`), so that it can be cut
 * at its slashes (VM-2478); groups within one segment stay. Null when it cannot be told (a brace not closed, too many).
 */
function alternatives(glob: string): string[] | null {
  const out: string[] = [];
  const todo = [glob];
  while (todo.length > 0) {
    const g = todo.pop()!;
    const groups = braceGroups(g);
    if (!groups) return null;
    const group = groups.find((x) => x.parts.some((p) => p.includes('/')));
    if (group) todo.push(...group.parts.map((p) => g.slice(0, group.start) + p + g.slice(group.end + 1)));
    else out.push(g);
    if (out.length + todo.length > MAX_ALTERNATIVES) return null;
  }
  return out;
}

/**
 * Whether two globs may own a common path — conservative (task VM-300): segment by segment from the root, `**` overlaps
 * everything below it, other segments must meet (`segmentsMeet`); when one glob ends first they overlap (a glob
 * without wildcards owns its directory). So `src/a/**` / `src/b/**` and `pages/SearchPage.tsx` / `pages/NodesPage*`
 * are disjoint, `src/**` / `src/a/*.ts`, `pages/NodesPage.tsx` / `pages/NodesPage*` and `*.md` / `README.md` overlap.
 * Braces that span a `/` are compared by their alternatives.
 */
export function globsOverlap(a: string, b: string): boolean {
  const as = alternatives(a);
  const bs = alternatives(b);
  if (!as || !bs) return true;
  return as.some((x) => bs.some((y) => segmentsOverlap(x, y)));
}

function segmentsOverlap(a: string, b: string): boolean {
  const sa = a.replace(/^\.\//, '').replace(/\/+$/, '').split('/');
  const sb = b.replace(/^\.\//, '').replace(/\/+$/, '').split('/');
  for (let i = 0; i < Math.min(sa.length, sb.length); i++) {
    const x = sa[i]!;
    const y = sb[i]!;
    if (x.includes('**') || y.includes('**')) return true;
    if (!segmentsMeet(x, y)) return false;
  }
  return true;
}

/** Pairs of overlapping globs between two lanes (empty = disjoint). */
export function overlappingGlobs(a: readonly string[], b: readonly string[]): [string, string][] {
  const out: [string, string][] = [];
  for (const x of a) for (const y of b) if (globsOverlap(x, y)) out.push([x, y]);
  return out;
}
