/**
 * Inline secrets for repo credentials and mirror credentials (task VM-68): `credential` fields take a vault secret
 * name or `{"value"}` / `{"secret"}`; a pasted value becomes `REPO_<PROJECT>_<REPO>` / `MIRROR_<PROJECT>_<REPO>_<MIRROR>`
 * (rotated when it was created for the same repo/mirror). Resolved in the routes, which already allow credentials to the
 * owner only, before the services see the input.
 */
import type { Repo, RepoMirror, RepoMirrorInput, SecretInput } from '@vibem/shared';
import { HttpError } from '../errors.js';
import { secretInputName, type InlineSecrets } from '../secrets/index.js';

/** A repo write with every credential resolved to a secret name. */
export type ResolvedRepoInput<T> = Omit<T, 'credential' | 'mirrors'> & {
  credential?: string | null;
  mirrors?: RepoMirror[];
};

interface RepoSecretInput {
  name?: string;
  remote?: string;
  credential?: SecretInput | null;
  mirrors?: RepoMirrorInput[];
}

export function resolveRepoSecrets<T extends RepoSecretInput>(
  body: T,
  ctx: { inline: InlineSecrets | undefined; project: string; current?: Repo; actor: string },
): ResolvedRepoInput<T> {
  const repo = body.name ?? ctx.current?.name ?? 'repo';
  const one = (
    input: SecretInput | null | undefined,
    owner: { kind: string; id: string; suggest: string; current: string | null | undefined },
  ): string | null | undefined => {
    if (input === null || input === undefined) return input;
    // A name goes to the service as before: it refuses deploy keys (400) and checks the secret exists (404).
    const named = secretInputName(input);
    if (named !== undefined) return named;
    if (!ctx.inline) throw new HttpError(503, 'unavailable', 'no secret vault on this master');
    return ctx.inline.resolve(input, { ...owner, current: owner.current ?? null, actor: ctx.actor });
  };
  const { credential, mirrors, ...rest } = body;
  const out = { ...rest } as ResolvedRepoInput<T>;
  if (credential !== undefined) {
    // The service refuses credentials on ssh remotes: refuse before a pasted value is stored.
    const remote = body.remote ?? ctx.current?.remote ?? '';
    if (
      credential !== null &&
      typeof credential === 'object' &&
      'value' in credential &&
      !/^https?:\/\//i.test(remote)
    ) {
      throw new HttpError(
        400,
        'validation_failed',
        'credentials apply to http(s) remotes; ssh remotes use deploy keys',
      );
    }
    out.credential = one(credential, {
      kind: 'repo',
      id: `${ctx.project}/${repo}`,
      suggest: `REPO_${ctx.project}_${repo}`,
      current: ctx.current?.credential,
    });
  }
  if (mirrors !== undefined) {
    out.mirrors = mirrors.map((m) => ({
      ...m,
      credential:
        one(m.credential, {
          kind: 'repo_mirror',
          id: `${ctx.project}/${repo}/${m.name}`,
          suggest: `MIRROR_${ctx.project}_${repo}_${m.name}`,
          current: ctx.current?.mirrors.find((c) => c.name.toLowerCase() === m.name.toLowerCase())?.credential,
        }) ?? null,
    }));
  }
  return out;
}

/** Secret names a repo references (its credential and its mirrors'). */
export function repoSecretNames(repo: Pick<Repo, 'credential' | 'mirrors'>): string[] {
  return [repo.credential, ...repo.mirrors.map((m) => m.credential)].filter((n): n is string => !!n);
}
