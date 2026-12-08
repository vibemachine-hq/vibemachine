// Commit identity (task VM-1337), zod-free and outside `extensions/` so `@vibem/shared/node` can export it (VM-1342).

/** Author and committer of a commit VibeMachine makes (task VM-1337, config `git.identity`). */
export interface GitIdentity {
  name: string;
  email: string;
}

/** `git.identity`'s built-in default (VM-1337): the identity run sessions always committed with. */
export const DEFAULT_GIT_IDENTITY: Readonly<GitIdentity> = {
  name: 'VibeMachine agent',
  email: 'agent@vibemachine.invalid',
};

/** Author and committer env of a commit VibeMachine makes (VM-1337); default {@link DEFAULT_GIT_IDENTITY}. */
export function gitIdentityEnv(identity: GitIdentity = DEFAULT_GIT_IDENTITY): Record<string, string> {
  return {
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  };
}
