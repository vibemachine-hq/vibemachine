/**
 * Build identity (task VM-533, SPEC §17.40 "Build identity"): one name for a build everywhere — `/version`, Settings ›
 * About, `vibem --version`, node listings, run stamps, image labels — and the tags its images carry, so two builds of
 * the same package version never look alike.
 *
 * - ident `<version>+<short sha>` (`0.4.0+3ecb144f`), `-dirty` appended for a build from a dirty tree, `+unknown`
 *   without a commit (built from sources or without the commit passed in);
 * - image tag stem `<version>-<short sha>[-dirty]` (Docker tags cannot hold `+`); a build without a commit has none;
 * - node image tags per architecture: `<stem>-<arch>` (the build's own, immutable) plus the moving aliases
 *   `<version>-<arch>` and `latest-<arch>`; the multi-arch manifest is `<stem>` (alias `<version>`).
 *
 * Zod-free (exported from `@vibem/shared/light` for the CLI).
 */

/** Length of the short commit in idents and tags. */
export const SHORT_SHA_LENGTH = 8;

const SHA = /^[0-9a-f]{7,40}$/;

export interface BuildStamp {
  version: string;
  /** Full or short commit; null/undefined = unknown. */
  commit?: string | null;
  /** Built from a tree with uncommitted changes; null = unknown (counts as clean). */
  dirty?: boolean | null;
}

/** The commit's first 8 hex digits, or null when it is not a commit. */
export function shortCommit(commit: string | null | undefined): string | null {
  const c = commit?.trim().toLowerCase();
  return c && SHA.test(c) ? c.slice(0, SHORT_SHA_LENGTH) : null;
}

/** `0.4.0+3ecb144f`, `0.4.0+3ecb144f-dirty`, `0.4.0+unknown`. */
export function buildIdent(b: BuildStamp): string {
  const sha = shortCommit(b.commit);
  return `${b.version}+${sha ? `${sha}${b.dirty ? '-dirty' : ''}` : 'unknown'}`;
}

/** The tag stem of the build's images: `0.4.0-3ecb144f` (`-dirty`); null without a commit. */
export function buildTag(b: BuildStamp): string | null {
  const sha = shortCommit(b.commit);
  return sha ? `${b.version}-${sha}${b.dirty ? '-dirty' : ''}` : null;
}

export interface NodeImageTags {
  /** `<stem>-<arch>`: this very build; null when the build has no commit. */
  build: string | null;
  /** Moving aliases: `<version>-<arch>`, `latest-<arch>`. */
  aliases: string[];
}

/** The tags of the node image of `arch` for a build (see the module comment). */
export function nodeImageTags(b: BuildStamp, arch: string): NodeImageTags {
  const stem = buildTag(b);
  return { build: stem ? `${stem}-${arch}` : null, aliases: [`${b.version}-${arch}`, `latest-${arch}`] };
}

/**
 * The commit a tag names, when it is a build tag of `version` (`0.4.0-3ecb144f`, `0.4.0-3ecb144f-dirty`, each with an
 * optional `-<arch>` suffix): `{commit, dirty}`, else null (an alias, another version, anything else).
 */
export function parseBuildTag(tag: string, version: string): { commit: string; dirty: boolean } | null {
  if (!tag.startsWith(`${version}-`)) return null;
  const m = /^([0-9a-f]{7,40})(-dirty)?(?:-[a-z0-9]+)?$/.exec(tag.slice(version.length + 1));
  if (!m) return null;
  // `0.4.0-abcdef12-dirty` reads as dirty, not as an architecture called "dirty".
  return { commit: m[1]!, dirty: m[2] !== undefined };
}

/** Two commits name the same build when one is a prefix of the other (a short and a full sha). */
export function sameCommit(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = a?.trim().toLowerCase();
  const y = b?.trim().toLowerCase();
  if (!x || !y || !SHA.test(x) || !SHA.test(y)) return false;
  return x.length <= y.length ? y.startsWith(x) : x.startsWith(y);
}
