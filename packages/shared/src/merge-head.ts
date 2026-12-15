/** Resolve a review's SHA in a freshly fetched bare repo (VM-1995). Never substitute a moved tip.
 * A short SHA must resolve unambiguously to a commit on the run branch, even for an unborn base. */
export async function mergeHead(
  git: (args: string[]) => Promise<string>,
  tip: string,
  sha?: string,
): Promise<string | null> {
  if (sha === undefined || sha === tip) return tip;
  if (!/^[0-9a-f]{7,64}$/.test(sha)) return null;
  try {
    const commit = (await git(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`])).trim();
    if (!commit.startsWith(sha)) return null;
    await git(['merge-base', '--is-ancestor', commit, tip]);
    return commit;
  } catch {
    return null;
  }
}
