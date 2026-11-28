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

function within(a: string, b: string): boolean {
  return b === '' || a === b || a.startsWith(`${b}/`);
}

/**
 * Whether two globs may own a common path — conservative: true when one glob's fixed directory contains the other's
 * (so `src/a/**` and `src/b/**` are disjoint, `src/**` and `src/a/*.ts` overlap, `*.md` overlaps everything).
 */
export function globsOverlap(a: string, b: string): boolean {
  const ba = globBase(a);
  const bb = globBase(b);
  return within(ba, bb) || within(bb, ba);
}

/** Pairs of overlapping globs between two lanes (empty = disjoint). */
export function overlappingGlobs(a: readonly string[], b: readonly string[]): [string, string][] {
  const out: [string, string][] = [];
  for (const x of a) for (const y of b) if (globsOverlap(x, y)) out.push([x, y]);
  return out;
}
