export * from './provider.js';
export * from './naming.js';
export { GiteaProvider, type GiteaProviderOptions } from './gitea.js';
export type { FetchLike } from './fetch.js';
export { FakeGitProvider } from './fake.js';
export { GitHubProvider, GITHUB_DEGRADED, type GitHubProviderOptions } from './github.js';
export { GitLabProvider, GITLAB_DEGRADED, type GitLabProviderOptions } from './gitlab.js';
export { createGitProvider, createHostedProvider, type GitProviderEnv, type HostedProviderConfig } from './factory.js';
export {
  isSshRemote,
  normalizeRemote,
  normalizeSshRemote,
  protectRepoBranches,
  providerRepoName,
  providerRepoNameSsh,
  reconcileBranchProtection,
} from './protect.js';
export {
  parseCredential,
  repoCredential,
  remoteCredentialsEnv,
  REMOTE_CREDS_ENV,
  TOKEN_USERNAME,
  type RemoteCredential,
} from './remote-creds.js';
export {
  gitLsRemote,
  gitRemoteInfo,
  RemotePoller,
  type LsRemote,
  type RemoteHeads,
  type RemoteInfo,
  type RemotePollerOptions,
} from './poll.js';
export {
  enqueueMirrorPush,
  MIRROR_GATE,
  MIRROR_PUSH_JOB,
  MIRROR_SCAN_GATE,
  MIRROR_SCAN_OPTIONS,
  MIRROR_RESET_GATE,
  MIRROR_RESET_OPTIONS,
  mirrorPushRunner,
  mirrorScanConfig,
  MirrorTriggers,
  type GitExec,
  type MirrorPushOptions,
} from './mirrors.js';
export { hostGitleaks, scanRange, type GitleaksRunner, type MirrorScan, type ScanFinding } from './mirror-scan.js';
export {
  deployKeySecret,
  DeployKeys,
  generateDeployKey,
  HOST_KEY_FAILURE,
  hostPattern,
  KnownHosts,
  knownHostView,
  lineFingerprint,
  publicKeyOf,
  sshKeyScan,
  sshRemote,
  type DeployKey,
  type KeyScan,
  type KnownHostView,
} from './ssh.js';
export { BuiltinGitProvider, BUILTIN_OWNER, type BuiltinAccess, type BuiltinGitOptions } from './builtin.js';
export { registerGitHttp, type ApiTokenCheck } from './http.js';
