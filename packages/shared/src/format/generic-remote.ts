// Generic git remotes (SPEC §17.33, VM-833): zod-free, shared by the CLI (`@vibem/shared/light`) and the web.

/** Whether a remote is an SSH one (`ssh://…` or scp-like `user@host:path`). */
export function isSshRemoteUrl(remote: string): boolean {
  return (
    /^(?:ssh|git\+ssh|ssh\+git):\/\//i.test(remote.trim()) ||
    /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^:\s]+$/.test(remote.trim())
  );
}

/**
 * A repo on a remote without a provider integration (SPEC §17.33, VM-833): an SSH remote, one with its own vault
 * credential, or one the project has no provider access to. Null for provider-hosted repos and repos without a remote.
 * `auth` says what the master and node authenticate with, `missing` what such a repo does not get.
 */
export function genericRemoteInfo(r: {
  remote: string;
  credential: string | null;
  provider_access: boolean;
}): { auth: string; missing: string[] } | null {
  if (!r.remote) return null;
  const ssh = isSshRemoteUrl(r.remote);
  if (!ssh && !r.credential && r.provider_access) return null;
  const auth = ssh
    ? r.credential
      ? `ssh key ${r.credential} (vault)`
      : 'the project deploy key'
    : r.credential
      ? `credential ${r.credential} (vault)`
      : 'anonymous';
  return {
    auth,
    missing: [
      'pull requests and issue sync',
      'repo creation',
      'per-run scoped tokens',
      'branch protection',
      // Only http(s) remotes with a credential are polled for external pushes (task 334).
      ssh || !r.credential ? 'external-push events' : 'push webhooks (polled instead)',
    ],
  };
}
