/** The `:slug` of a project page path (`/projects/<slug>/…`), decoded; null for anything else (VM-707). */
export function projectSlugOf(pathname: string): string | null {
  const m = /^\/projects\/([^/]+)/.exec(pathname);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]!);
  } catch {
    return m[1]!; // a cut-off percent sequence stays as it is (VM-2566)
  }
}
