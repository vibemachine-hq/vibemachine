/**
 * The repository permissions a fine-grained GitHub token needs (VM-3187), by their names on GitHub's token page: what
 * the integration test asks for (`github-adapter.ts`; its contract test compares the two) and Workflows, which cannot
 * be asked for without a push. Checks is not among them: GitHub offers it to no such token.
 */
export const GITHUB_TOKEN_PERMISSIONS = [
  { name: 'Administration', level: 'write' },
  { name: 'Contents', level: 'write' },
  { name: 'Issues', level: 'write' },
  { name: 'Pull requests', level: 'write' },
  { name: 'Actions', level: 'write' },
  { name: 'Webhooks', level: 'write' },
  { name: 'Workflows', level: 'write' },
  { name: 'Commit statuses', level: 'read' },
] as const satisfies readonly { name: string; level: 'read' | 'write' }[];

/** `Administration, Contents and Issues (read and write) and Commit statuses (read)`. */
export function githubTokenPermissionsText(): string {
  const names = (level: 'read' | 'write') => {
    const all: string[] = GITHUB_TOKEN_PERMISSIONS.filter((p) => p.level === level).map((p) => p.name);
    const last = all.pop()!;
    return all.length ? `${all.join(', ')} and ${last}` : last;
  };
  return `${names('write')} (read and write) and ${names('read')} (read)`;
}
