/**
 * Provider refs (`<provider>:owner/repo`, task VM-48): a short spelling of a repo on the project's git provider. The
 * prefix is the provider's name (`home-gitea:agent/app`) or its kind (`gitea:agent/app` on any Gitea provider). The
 * master resolves a ref to the provider's clone URL when the repo is saved, so nodes, run tokens and merges only ever
 * see URLs; a ref that names another provider, a provider without repos or a repo the provider does not have → 400.
 */
import { parseProviderRef } from '@vibem/shared';
import { HttpError } from '../errors.js';
import { GitProviderError, type GitProvider } from './provider.js';
import { normalizeRemote } from './protect.js';

export { parseProviderRef };

/** The project's provider as a ref resolves against it: the row name (`home-gitea`) and the instance. */
export interface RefProvider {
  name: string;
  git: Pick<GitProvider, 'name' | 'capabilities' | 'getRepo'>;
}

const invalid = (message: string, details: Record<string, unknown> = {}) =>
  new HttpError(400, 'validation_failed', message, { field: 'remote', ...details });

/**
 * The clone URL a provider ref stands for; any other remote comes back unchanged. Throws 400 when the ref cannot be
 * resolved on the project's provider and 503 when the provider cannot be asked.
 */
export async function resolveProviderRef(remote: string, provider: RefProvider): Promise<string> {
  const ref = parseProviderRef(remote);
  if (!ref) return remote;
  const { git, name } = provider;
  if (ref.provider !== name && ref.provider !== git.name) {
    throw invalid(
      `provider ref ${remote}: "${ref.provider}" is not this project's git provider (${name}); ` +
        `use ${name}:${ref.owner}/${ref.repo} or the repo's clone URL`,
      { reason: 'provider_ref_unresolvable' },
    );
  }
  if (!git.capabilities.repos) {
    throw invalid(`provider ref ${remote}: git provider ${name} hosts no repos; use the repo's clone URL`, {
      reason: 'provider_ref_unresolvable',
    });
  }
  let found;
  try {
    found = await git.getRepo(ref.repo);
  } catch (err) {
    if (err instanceof GitProviderError) {
      throw new HttpError(503, 'unavailable', `git provider ${name}: ${err.message}`, { provider_error: err.code });
    }
    throw err;
  }
  const url = found ? normalizeRemote(found.cloneUrl) : null;
  // The provider looks repos up under its owner; the built-in provider has no owners (`<master>/git/<name>.git`).
  const owner = url?.path.split('/').at(-2);
  if (!found || !url || (git.name !== 'builtin' && owner?.toLowerCase() !== ref.owner.toLowerCase())) {
    throw invalid(
      `provider ref ${remote}: git provider ${name} has no repo ${ref.owner}/${ref.repo}` +
        (found && owner ? ` (refs resolve to repos of the provider owner ${owner}; use the clone URL for others)` : ''),
      { reason: 'provider_ref_unresolvable' },
    );
  }
  return found.cloneUrl;
}
