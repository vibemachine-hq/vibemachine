/** The path of a repo at its git provider, read from its remote (one helper for the poller and the issue intake, VM-2461). */
import type { Repo } from '@vibem/shared';

/** Which server the remote is on: the provider kind and, when known, the integration's address. */
export interface RemoteServer {
  provider?: string;
  url?: string | null;
}

/**
 * The repo's path at the provider (`owner/name`, GitLab `group/sub/name`) from its http(s) remote, without the path the
 * server itself is served below (Gitea `ROOT_URL https://host/git/`, GitLab `relative_url_root`): Gitea and Forgejo
 * repos are always `owner/name`; GitLab groups nest, so there the path of the integration's address is removed.
 */
export function remotePath(repo: Pick<Repo, 'remote'>, server: RemoteServer = {}): string | null {
  let segments: string[];
  try {
    segments = new URL(repo.remote).pathname
      .replace(/\/+$/, '')
      .replace(/\.git$/, '')
      .split('/')
      .filter(Boolean);
  } catch {
    return null;
  }
  if (server.provider === 'gitea' || server.provider === 'forgejo') {
    segments = segments.slice(-2);
  } else if (server.provider === 'gitlab' && server.url) {
    let base: string[] = [];
    try {
      base = new URL(server.url).pathname.split('/').filter(Boolean);
    } catch {
      // no address to take a path from
    }
    if (segments.length >= base.length + 2 && base.every((s, i) => s === segments[i]))
      segments = segments.slice(base.length);
  }
  return segments.length >= 2 ? segments.join('/') : null;
}
