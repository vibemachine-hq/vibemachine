// The GitProvider interface lives in `@vibem/shared` with the other extension interfaces (SPEC §17.4, task 152).
export {
  GitProviderError,
  NoGitProvider,
  type CommitFilesInput,
  type CommitFilesResult,
  type CreateRepoInput,
  type GitProvider,
  type GitProviderCapabilities,
  type GitProviderErrorCode,
  type GitProviderKind,
  type GitProviderStatus,
  type RemoteRepo,
  type RepoAccess,
  type ScopedToken,
  type ScopedTokenInput,
  type SeedFile,
  type SeedInput,
} from '@vibem/shared';
