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

/** `host` and `owner/repo` of an http(s) or ssh remote URL (scp-like included), without `.git`; null otherwise. */
function remoteHostPath(remote: string): { host: string; path: string } | null {
  const r = remote.trim();
  const scp = /^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):([^:\s]+)$/.exec(r);
  let host: string;
  let path: string;
  if (scp) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    const url = /^(?:https?|ssh|git\+ssh|ssh\+git):\/\/(?:[^@/\s]+@)?(\[[^\]]+\]|[^:/\s]+)(?::\d+)?\/(\S+)$/i.exec(r);
    if (!url) return null;
    host = url[1]!;
    path = url[2]!;
  }
  path = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  return path.includes('/') ? { host: host.toLowerCase(), path } : null;
}

/**
 * Where the owner adds a deploy key for `remote` (VM-2176): the provider's deploy-key page on GitHub, GitLab,
 * Bitbucket Cloud, or a Gitea/Forgejo host (a host name that says so, or codeberg.org); null for other hosts.
 */
export function deployKeyPage(remote: string): { provider: string; url: string } | null {
  const at = remoteHostPath(remote);
  if (!at) return null;
  const { host, path } = at;
  if (host === 'github.com') return { provider: 'GitHub', url: `https://github.com/${path}/settings/keys` };
  if (host === 'gitlab.com' || /(^|\.)gitlab\./.test(host)) {
    return { provider: 'GitLab', url: `https://${host}/${path}/-/settings/repository#js-deploy-keys-settings` };
  }
  if (host === 'bitbucket.org')
    return { provider: 'Bitbucket', url: `https://bitbucket.org/${path}/admin/access-keys/` };
  if (host === 'codeberg.org' || /(^|[.-])(gitea|forgejo)([.-]|$)/.test(host)) {
    return {
      provider: host === 'codeberg.org' || host.includes('forgejo') ? 'Forgejo' : 'Gitea',
      url: `https://${host}/${path}/settings/keys`,
    };
  }
  return null;
}

/**
 * The vault name suggested for a repo's own SSH key (VM-2176): `<PROJECT>_<REPO>_SSH`, upper case, anything but
 * letters and digits as `_` (a secret name is an environment variable name).
 */
export function repoSshKeyName(project: string, repo: string): string {
  const part = (s: string) =>
    s
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
  const name = [part(project), part(repo), 'SSH'].filter(Boolean).join('_');
  return (/^[0-9]/.test(name) ? `R_${name}` : name).slice(0, 128);
}
