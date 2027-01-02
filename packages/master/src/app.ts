import { Readable } from 'node:stream';
import { clonesFromUrl } from './git/clone-host.js';
import { PACKAGES_UPDATE_JOB, packagesUpdateRunner } from './nodes/packages-update.js';
import { cycleRunEvent } from './tasks/cycles.js';
import { NodeAgentMemoryMonitor } from './nodes/agent-memory.js';
import {
  TEST_NODE_LABEL,
  TEST_NODE_RUN_LABEL,
  TEST_NODE_TAINT,
  API_PREFIX,
  ARTIFACT_MAX_BYTES,
  DEFAULT_CONFIG,
  MASTER_LOG_KEEP_LINES,
  PROTOCOL_VERSION,
  accountLimitedUntil,
  buildIdent,
  REGISTRY_AUTH_ENV,
  REGISTRY_IMAGES_PROTOCOL,
  REGISTRY_KEEP_DEFAULT,
  VERSION,
  buildOpenApi,
  ownerTimeZone,
  resolveConfig,
  routes,
  type ConfigOverrides,
  type JsonObject,
  parseExternalSecretRef,
  parseQueryString,
  type Health,
  type InboxItem,
  type Job,
  type MasterUpdate,
  CALL_CONTEXT_HEADER,
  CONFIRM_HEADER,
  type OpenApiDocument,
  type Node,
  type Project,
  type ActivityEvent,
  type Diagnosis,
  type Task,
  type Provider,
  type Repo,
  type Run,
  type SchedulerStatus,
  type SetupGitChoice,
  type VersionInfo,
  SETTINGS_META,
  valueAtPath,
  CONFIG_REFS,
  NOTIFICATION_CHANNELS,
  type ConfigRefKind,
  nodeSetting,
  isSideMode,
  publishedImage,
  masterUpdateHowTo,
  configModeOf,
  type Account,
  effectiveRunProfile,
  runProfileKey,
  healthEpisode,
  withHealthEpisode,
  RUN_STATUSES,
} from '@vibem/shared';
import { RegistryService } from './registry/service.js';
import { NODE_UPDATE_JOB, NodeUpdates, publishedNodeRefs } from './nodes/node-update.js';
import { httpRegistryCatalog, type RegistryCatalog } from './registry/catalog.js';
import { cleanupDue, REGISTRY_CLEANUP_JOB, RegistryCleanup } from './registry/cleanup.js';
import { NodeAutoUpdater } from './nodes/auto-updater.js';
import { RegistryTokens } from './registry/builtin/auth.js';
import { BUILTIN_REGISTRY_ORIGIN, inProcessFetch, registerBuiltinRegistry } from './registry/builtin/http.js';
import type { BuiltinRegistryDeps } from './registry/facet.js';
import type { WebpushDeps } from './integrations/notify-webpush.js';
import { RegistryStore } from './registry/builtin/store.js';
import { builtinRegistryHost } from './registry/builtin/host.js';
import { projectConfigOf } from './runs/side-modes.js';
import { deviceTaskFor } from './scheduler/device-task.js';
import { sideStuckItem, sideStuckKey } from './scheduler/side-stuck.js';
import { PLACEMENT_WAIT_PREFIX, placementWaitItem, placementWaitKey } from './scheduler/placement-wait.js';
import { PlacementWaitFixes } from './scheduler/placement-wait-fixes.js';
import { LimitDrift } from './runs/limit-drift.js';
import { existsSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import websocket from '@fastify/websocket';
import { loadBuildInfo, type BuildInfo } from './build-info.js';
import { FollowupService } from './tasks/followups.js';
import { cycleFullReason } from './tasks/review-gate.js';
import { DiagnosisService } from './runs/diagnoses.js';
import { registerDiagnosisRoutes } from './api/diagnoses.js';
import { registerFlakyTestRoutes } from './api/flaky-tests.js';
import { FlakyTestService } from './tasks/flaky-tests.js';
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import { randomBytes } from 'node:crypto';
import { registerActivityRoutes } from './api/activity.js';
import { registerHistoryRoutes } from './api/history.js';
import { registerDiagnosticsRoutes, registerDoctorRoutes, registerNodeUpdateRoute } from './api/doctor.js';
import {
  automationFailures,
  jobQueueFacts,
  checkGitProvider,
  DiagnosticsService,
  DoctorService,
  lastToolPreinstall,
  previewDnsFacts,
  nodeFs,
  liveSqliteFacts,
  tlsCerts,
} from './doctor/index.js';
import { registerJobRoutes } from './api/jobs.js';
import { registerWaitRoutes } from './api/wait.js';
import { BackupService } from './backups/service.js';
import { DbMaintenance } from './dbmaint/service.js';
import { AccountHistory } from './accounts/history.js';
import { DbHealthWatch } from './dbmaint/health.js';
import { DbStatsService } from './dbmaint/stats.js';
import { registerDbMaintenanceRoutes } from './api/dbmaint.js';
import { NodeExecs } from './nodes/exec.js';
import { TestMachines } from './runs/test-machines.js';
import { registerTestMachineRoutes } from './api/test-machines.js';
import { registerArtifactRoutes } from './api/artifacts.js';
import { registerBuildRoutes } from './api/builds.js';
import { registerProjectFileRoutes } from './api/project-files.js';
import { ProjectFileService } from './project-files/service.js';
import { ProjectFileStore } from './project-files/store.js';
import { registerNativeBundleRoutes } from './api/native-bundles.js';
import { readArtifact, taskFilesLoader } from './runs/task-files.js';
import { UploadStore } from './runs/uploads.js';
import {
  PREVIEW_HOST,
  PreviewSessions,
  registerPreviewHosts,
  registerPreviewRoutes,
  registerPreviewSettingsRoutes,
} from './api/preview.js';
import { detectMasterIp, PreviewHost, type DnsResolver } from './preview/host.js';
import { ArtifactService, LocalArtifactStore } from './artifacts/index.js';
import { BuildService } from './builds/service.js';
import { registerRepoRoutes } from './api/repos.js';
import { registerGitAccountRoutes } from './api/git-account.js';
import { registerGitRoutes } from './api/git.js';
import { registerIntegrationRoutes } from './api/integrations.js';
import { IntegrationMcpProxy } from './integrations/mcp-proxy.js';
import { McpRunTokens } from './integrations/mcp-run-tokens.js';
import { IntegrationOpsService } from './integrations/ops.js';
import { LiveSmokeService } from './integrations/live-smoke.js';
import {
  fileModelListStore,
  MODEL_LIST_FIRST_MS,
  MODEL_LIST_TICK_MS,
  ProviderModels,
} from './integrations/model-catalog.js';
import { AccountIntegrationAdapter, checkApiKey, type FetchLike as ProviderFetch } from './integrations/ai-accounts.js';
import { IntegrationService } from './integrations/service.js';
import { registerGitLinkRoutes } from './api/git-links.js';
import { ProviderSync, remoteName } from './git/provider-sync.js';
import { GitWebhooks } from './webhooks/git.js';
import { CiLogAttacher } from './git/ci-log-attach.js';
import { CiWorkflowRuns } from './git/ci-workflow-runs.js';
import { sweepConfigLayers } from './config/migrate.js';
import { IntegrationPoller } from './integrations/git-poll.js';
import { RetrospectiveService } from './tasks/retrospective.js';
import { serverEnvironment } from './server-environment.js';
import { StorageMeter } from './storage-meter.js';
import { StorageUseService } from './storage-use.js';
import { registerAccountRoutes } from './api/accounts.js';
import { registerMilestoneRoutes } from './api/milestones.js';
import { registerPausePointRoutes } from './api/pause-points.js';
import { PausePointService, pauseState } from './projects/pause-points.js';
import { ControllerRequests, runShort } from './inbox/controller-requests.js';
import { OwnerOnlyCards } from './runs/owner-only-cards.js';
import { DesignReviewRouter } from './inbox/design-review-router.js';
import { OwnerCheckBuilds } from './tasks/owner-check-build.js';
import { registerLaneRoutes } from './api/lanes.js';
import { LaneService } from './lanes/index.js';
import {
  AccountLoginChecks,
  AccountProbes,
  AccountService,
  LOGIN_CHECK_FIRST_MS,
  LOGIN_CHECK_INTERVAL_MS,
  SetupTokens,
  type AccountMode,
} from './accounts/index.js';
import {
  attachmentArtifacts,
  type AttachmentSources,
  ENDED_RUN_STATUSES,
  GlobalController,
  MERGE_HOLD_GATE,
  MERGE_HOLD_OPTIONS,
  MergeService,
  mcpStamp,
  NodeRunDispatcher,
  RunService,
  RunSummaries,
  runBranch,
  runStartRepo,
  selectMode,
  stopActorText,
} from './runs/index.js';
import { RunSalvage } from './runs/salvage.js';
import { resumeBlock } from './runs/resume-block.js';
import { recordProxyPush, type PushedRuns } from './runs/git-status.js';
import {
  preinstallList,
  toolCatalog,
  TOOL_PREINSTALL_JOB,
  ToolPreinstallTrigger,
  toolPreinstallRunner,
} from './tools/preinstall.js';
import {
  retireToolItems,
  TOOL_UPDATE_JOB,
  ToolUpdateScheduler,
  toolUpdateJob,
  toolUpdateRunner,
} from './tools/updates.js';
import { npmRegistry, processMemory, realProbe as realNodeProbe, type ToolRegistry } from '@vibem/node';
import { MilestoneService } from './milestones/index.js';
import { registerInboxRoutes } from './api/inbox.js';
import { registerNeedsMeRoutes } from './api/needs-me.js';
import { needsMe } from './inbox/needs-me.js';
import {
  registerChatFileRoutes,
  registerChatRequestRoutes,
  registerControllerEventRoutes,
} from './api/chat-requests.js';
import { ChatFiles } from './runs/chat-files.js';
import { ChatProgress } from './runs/chat-progress.js';
import { ChatData } from './runs/chat-data.js';
import { ChatFollowUps } from './runs/chat-follow-ups.js';
import { ControllerEvents, diagnosisEvent, EVENT_ITEM_PREFIX, ownerCheckEvent } from './runs/controller-events.js';
import { ChatRequests, sessionOpen, type ChatRequestDeps } from './runs/chat-requests.js';
import { ChatForms } from './runs/chat-forms.js';
import { ChatLogins } from './runs/chat-logins.js';
import { ChatOwnerActions } from './runs/chat-owner-actions.js';
import { ChatSecrets } from './runs/chat-secrets.js';
import { InboxService } from './inbox/index.js';
import { PIPELINE_GATE } from './inbox/service.js';
import { MemoryService } from './memory/index.js';
import { sweepStaleMemory } from './memory/stale.js';
import { memoryRetentionSweep } from './memory/retention.js';
import { MEMORY_REVIEW_CHECK_MS, MemoryReviewNotices } from './memory/review.js';
import { PromptService } from './prompts/index.js';
import { registerPromptRoutes } from './api/prompts.js';
import { NarrowRights } from './runs/narrow-rights.js';
import { registerMemoryRoutes } from './api/memory.js';
import { registerSearchRoutes } from './api/search.js';
import { configWriter, registerConfigRoutes } from './api/config.js';
import { registerPermissionRoutes } from './api/permissions.js';
import { registerPreferencesRoutes } from './api/preferences.js';
import { PreferencesService } from './preferences/service.js';
import { ConfigService, secretSettingPaths } from './config/index.js';
import { renameInConfig, swapSecretSettings } from './config/rename-refs.js';
import { renameInLayers, type ConfigRef } from './config/refs.js';
import { clearDeletedRefs } from './config/cleanup.js';
import { gcRunner, JobService } from './jobs/index.js';
import { FolderImporter } from './projects/folder-import.js';
import { registerProjectRoutes } from './api/projects.js';
import {
  registerFolderImportRoute,
  registerProjectArchiveRoutes,
  registerSettingsArchiveRoutes,
} from './api/project-archive.js';
import { SettingsArchiver } from './config/settings-archive.js';
import { ProjectExporter } from './projects/export.js';
import { ConfigSync } from './projects/config-sync.js';
import { TemplateService } from './projects/template-service.js';
import { registerTemplateRoutes } from './api/templates.js';
import { registerConfigSyncRoutes } from './api/config-sync.js';
import { ProjectImporter } from './projects/import.js';
import { RepoHistory } from './projects/history.js';
import { WorkshopSleep } from './projects/workshop.js';
import { repairProviderAccess } from './projects/provider-access.js';
import { registerSecretRoutes } from './api/secrets.js';
import { ProjectSecretNeeds } from './projects/secret-needs.js';
import { registerTaskRoutes } from './api/tasks.js';
import { registerBrowserRoutes } from './api/browsers.js';
import { BrowserService } from './browsers/service.js';
import { registerTerminalRoutes } from './api/terminals.js';
import { TerminalService } from './terminals/service.js';
import { newId } from './db/ids.js';
import { registerAutomationRoutes } from './api/automations.js';
import {
  AutomationService,
  automationFailureItems,
  failureCount,
  failureKey,
  type AutomationActions,
} from './automations/index.js';
import { registerScheduleRoutes } from './api/schedules.js';
import { registerPipelineHooks, registerPipelineRoutes } from './api/pipelines.js';
import { PipelineBuilds } from './pipelines/builds.js';
import { PIPELINE_APPROVAL_KEY, PIPELINE_RUN_JOB, PipelineRunService } from './pipelines/executor.js';
import { PipelineTriggers } from './pipelines/triggers.js';
import { PipelineService } from './pipelines/service.js';
import { pipelineExternalRefs, pipelineSecretUses, renamePipelineSecret } from './pipelines/secret-uses.js';
import type { PipelineTargets } from './pipelines/targets.js';
import { KubernetesTarget } from './pipelines/targets/kubernetes.js';
import { PortainerTarget } from './pipelines/targets/portainer.js';
import { DockerTarget } from './pipelines/targets/docker.js';
import { HostKeys } from './pipelines/targets/host-keys.js';
import { AgentTarget } from './pipelines/targets/agent.js';
import { accountHeadroom } from './accounts/strategy.js';
import { HttpTarget } from './pipelines/targets/http.js';
import { NodeTarget } from './pipelines/targets/node.js';
import { PublishTarget } from './pipelines/targets/publish.js';
import { credentialArgs } from './git/mirrors.js';
import { withSshGit } from './git/ssh-git.js';
import { SshTarget, type SshTargetOptions } from './pipelines/targets/ssh.js';
import { registerRunbookRoutes } from './api/runbooks.js';
import { registerPushRoutes } from './api/push.js';
import { eventOf, PushService, VAPID_SUBJECT } from './push/service.js';
import { GLOBAL_CONTROLLER_ACTOR, TelegramChannel, type TelegramApi } from './push/telegram.js';
import { AnswerLinks } from './push/answer-links.js';
import { DiscordChannel } from './push/discord.js';
import { DiscordIntegrationAdapter } from './integrations/notify-discord.js';
import { MatrixChannel } from './push/matrix.js';
import { MatrixIntegrationAdapter } from './integrations/notify-matrix.js';
import { SlackChannel, type SlackConnect } from './push/slack.js';
import { SlackIntegrationAdapter } from './integrations/notify-slack.js';
import { DeliverChannel, SMTP_CHANNEL, WEBHOOK_CHANNEL } from './push/deliver-channel.js';
import { SmtpIntegrationAdapter, type SmtpTransport } from './integrations/notify-smtp.js';
import { WebhookIntegrationAdapter } from './integrations/notify-webhook.js';
import type { FetchLike } from './git/fetch.js';
import { NtfyChannel, type NtfyTransport } from './push/ntfy.js';
import { addedNotify, IntegrationChannel } from './push/integration-channel.js';
import { withNotifyRole } from './integrations/notify-role.js';
import type { PushTransport } from './push/webpush.js';
import { RunbookService } from './runbooks/service.js';
import { SCHEDULE_TICK_MS, ScheduleService } from './schedules/service.js';
import { NODE_RETURN_MS, NodeScripts } from './pipelines/node-scripts.js';
import { registerSkillRoutes } from './api/skills.js';
import { SkillService } from './skills/service.js';
import {
  fixedProjectGit,
  GitProviderService,
  repoGit,
  type GitIntegrationHosts,
  type ProjectGit,
} from './git/providers.js';
import { registerTokenRoutes } from './api/tokens.js';
import { AuthService, BrowserGuard, LiveLogins, registerAuth, TokenService } from './auth/index.js';
import type { MasterDatabase, Repositories } from './db/index.js';
import { EventBus, OutboxDispatcher, registerEventsWs } from './events/index.js';
import type { MasterEnv } from './env.js';
import { HttpError, installErrorHandlers, routerErrorBody } from './errors.js';
import type {
  Config,
  ExtensionRegistry,
  IntegrationAdapter,
  IntegrationConfig,
  MergeBranchResult,
  RunPreview,
} from '@vibem/shared';
import { giteaFactory, hostedFactory, registerMasterBuiltins, selectGitProvider } from './extensions.js';
import { BuiltinGitProvider } from './git/builtin.js';
import { moveLoopbackRemotes } from './git/builtin-remotes.js';
import { dataMigrationRecords } from './db/data-migrations.js';
import { INTEGRATIONS_MIGRATION_ID, setGlobalRepoHost, syncLegacyIntegrations } from './integrations/legacy.js';
import { legacyBridge, type LegacyBridge } from './integrations/legacy-bridge.js';
import { registerGitHttp, type OnBuiltinPush } from './git/http.js';
import { builtinRemote, publishRefUpdates } from './git/ref-events.js';
import {
  GitReadProxy,
  NODE_PROXY_ENV,
  NODE_PROXY_REPOS_ENV,
  NODE_PROXY_TOKEN_ENV,
  nodeProxyRepos,
  projectReadProxyUpstream,
  READ_PROXY_PREFIX,
  registerGitReadProxy,
} from './git/read-proxy.js';
import { GitProxyLimiter } from './git/proxy-limiter.js';
import { GitProxyTracer } from './git/proxy-trace.js';
import { LfsUpstream } from './git/lfs-upstream.js';
import { SshBridge, type SshUpstream } from './git/ssh-bridge.js';
import { httpReceivePackProbe, sshLsRemote, sshReceivePackProbe } from './git/poll.js';
import type { ReceivePackProbe } from './git/repo-access.js';
import { SshMerger, type SshMergeInput } from './git/ssh-merge.js';
import { gitPushAncestry } from './git/push-ancestry.js';
import {
  DeployKeys,
  HOST_KEY_FAILURE,
  KnownHosts,
  sshRemote,
  MIRROR_GATE,
  MIRROR_SCAN_GATE,
  MIRROR_SCAN_OPTIONS,
  MIRROR_RESET_GATE,
  MIRROR_RESET_OPTIONS,
  MIRROR_PUSH_JOB,
  mirrorPushRunner,
  mirrorScanConfig,
  MirrorTriggers,
  parseCredential,
  repoCredential,
  reconcileBranchProtection,
  RemotePoller,
  gitLsRemote,
  gitRemoteInfo,
  type LsRemote,
  remoteCredentialsEnv,
  type GitProvider,
} from './git/index.js';
import { GuardService } from './guards/index.js';
import { PROJECT_PURGE_JOB, ProjectTrash } from './projects/trash.js';
import { ConfirmationService, REPLAY_HEADER } from './confirmations/service.js';
import { AllowAll } from './auth/allow-all.js';
import { projectRestriction } from './auth/authorize.js';
import { PermissionService } from './auth/permissions.js';
import { HistoryService } from './history/index.js';
import { GitAccountService, ProjectService, RepoService } from './projects/index.js';
import { remoteOrigin } from './projects/repos.js';
import {
  correlationFromHeaders,
  createMasterMetrics,
  formatTraceparent,
  withCorrelation,
  type Correlation,
} from './observability/index.js';
import { Redactor, redactUrl } from './redact.js';
import { TaskService, type TaskActor } from './tasks/index.js';
import { DocumentReviews } from './tasks/document-review.js';
import { unclaimedReview } from './tasks/test-scope.js';
import { isVariant } from './tasks/design-variants.js';
import {
  InlineSecrets,
  redactExceptSecretInputs,
  SECRET_INPUT_FIELDS,
  CREDENTIAL_BODY_ROUTES,
  OWNER_SNIPPET_FIELDS,
  secretRenamedTo,
  vaultByFormerNames,
  SecretVault,
  SessionSecrets,
} from './secrets/index.js';
import {
  DockerActionService,
  NodeDiskMonitor,
  NodeVramMonitor,
  NodeThermalMonitor,
  NodeService,
  NodeUpdateMonitor,
  OrphanTracker,
  pruneRunner,
  prunesDue,
  scheduledPruneParams,
  type NodeChannelInfo,
} from './nodes/index.js';
import {
  registerDeviceRoutes,
  registerTestDeviceRoutes,
  registerNodeHistoryRoute,
  registerNodeRoutes,
} from './api/nodes.js';
import { MorningDigest } from './inbox/morning-digest.js';
import { WeeklyReport } from './inbox/weekly-report.js';
import { heldToolUpdates, UpdateDigest } from './updates/digest.js';
import { WhatsNew } from './updates/whats-new.js';
import { runUpdateSmoke, smokeSummary } from './updates/smoke.js';
import {
  fileStateStore,
  MasterReleaseCheck,
  memoryStateStore,
  type ReleaseSource,
  type UpdatesConfig,
} from './updates/release-check.js';
import { masterUpdateStatus } from './updates/status.js';
import { GitTarget } from './pipelines/targets/git.js';
import { TOOLS_PROTOCOL } from './nodes/service.js';
import { NodeLogService } from './nodes/node-log.js';
import { NodeResourceHistory } from './nodes/resource-history.js';
import { EventLoopProbe } from './nodes/event-loop.js';
import { MASTER_LOG_DEFAULT_TAIL, MasterLogRing } from './observability/master-log.js';
import { MasterResourceHistory } from './nodes/master-history.js';
import { actorOf } from './api/actor.js';
import { runNodeMounts } from './nodes/mounts.js';
import {
  registerBootstrapRoutes,
  registerProbeRoutes,
  registerProvisionApi,
  registerProvisionSessionRoutes,
} from './api/provision.js';
import { ProbeService } from './nodes/probes.js';
import { provisionAgentMessage, PROVISION_AGENT_REQUESTS } from './nodes/provision-agent.js';
import { DeviceService } from './nodes/devices.js';
import { TEST_DEVICE_CHECK_MS, TestDeviceService } from './nodes/test-devices.js';
import { MachineJobs } from './nodes/machine-jobs.js';
import { NodeUpdatePlans } from './nodes/update-plan.js';
import { dockerNodeImageSource, type NodeImageSource } from './nodes/node-image.js';
import { provisionAgentState, ProvisionSessionService } from './nodes/provision-sessions.js';
import { SessionWakeups, WAKEUP_TICK_MS } from './runs/wakeups.js';
import { keptMoveAllowed, LimitedSessions, LIMIT_RESUME_TICK_MS } from './runs/limit-resume.js';
import { claimIds } from './tasks/claims.js';
import type { RequestAddress } from './nodes/bootstrap-url.js';
import { ProvisionService } from './nodes/provision.js';
import type { NodeTls } from './tls/node-tls.js';
import { polyglotServer, type PolyglotServer, type RequestHandler } from './tls/polyglot.js';
import { registerPackageRoutes } from './api/packages.js';
import { registerToolLatestRoutes } from './api/tool-latest.js';
import { ToolLatestService } from './tools/latest.js';
import { NixpkgsIndex, nixosSource, type NixpkgsSource } from './packages/nixpkgs.js';
import {
  NIXPKGS_INDEX_JOB,
  NIXPKGS_PREVIEW_JOB,
  nixpkgsIndexRunner,
  nixpkgsPreviewRunner,
  PACKAGE_GC_JOB,
  PACKAGE_SYNC_JOB,
  PackageService,
  PackageSyncTrigger,
  packageGcRunner,
  packageSyncRunner,
} from './packages/service.js';
import { registerRoute } from './api/register.js';
import { registerRunRoutes, registerUsageRoutes } from './api/runs.js';
import { BudgetMonitor, TaskCostService, UsageService } from './usage/index.js';
import { registerMcpRoutes } from './api/mcp.js';
import {
  MCP_INSTALL_JOB,
  McpService,
  mcpInstallRunner,
  mcpSecretRefs,
  renameMcpSecretRefs,
  seedMcpCatalog,
  usableWithGit,
} from './mcp/index.js';
import {
  MemoryTranscriptStore,
  storedRedaction,
  TranscriptRetention,
  TranscriptService,
  type ProviderSession,
  type TranscriptStore,
} from './transcripts/index.js';
import { Scheduler } from './scheduler/service.js';
import { isPagePath, registerWebUi, sendWebEntry, webBuildReader } from './web.js';
import { registerFileRoutes } from './api/files.js';
import { registerVibemMcp } from './api/vibem-mcp.js';
import { noNodeFits, runResources } from './runs/resources.js';
import { RunLogService, runLogText } from './runs/run-log.js';
import { ReviewWatchdog } from './tasks/review-watchdog.js';
import { LiveAnswers } from './inbox/live-answers.js';
import { HealthWatch } from './doctor/watch.js';
import { HealthEvents } from './inbox/health-events.js';
import { reconcileOrphanTasks } from './tasks/release.js';
import { HealthItems } from './inbox/health.js';
import type { ServiceProbe } from './outages/probe.js';
import { isServiceRecovered, ServiceOutages } from './outages/service-outages.js';
import { queueVulnScans, VULN_SCAN_JOB, vulnScanRunner } from './security/vuln-scan.js';
import { MERGE_SCAN_GATE, MERGE_SCAN_OPTIONS, MergeSecretScan, securityConfig } from './git/merge-scan.js';
import { MasterDownItems, watchdogChannel, watchdogConfig, watchdogTargets } from './inbox/master-down.js';
import { SetupHoldMonitor } from './runs/setup-hold.js';
import { StallMonitor } from './runs/stall.js';
import { keptLimitText, LimitPolicy } from './accounts/limits.js';
import { GATE_ACTION_JOB, GateHooks, gateActionRunner } from './gates/service.js';

/** Workshop sleep sweep interval (task 441). */
const WORKSHOP_SWEEP_MS = 3600_000;
/** The daily gc job (task VM-7): first an hour after the start, then every 24 h. */
const GC_FIRST_MS = 3600_000;
const GC_INTERVAL_MS = 24 * 3600_000;
const BACKUP_FIRST_MS = 10 * 60_000;
const BACKUP_CHECK_MS = 3600_000;
/** The headers of every answer: its ids (SPEC §17.9) and the browser hardening. */
function commonHeaders(reply: FastifyReply, ctx: Correlation): void {
  reply.header('x-request-id', ctx.request_id);
  reply.header('traceparent', formatTraceparent(ctx));
  // Browser hardening (task 241): never framed (clickjacking of an auto-login address), no MIME sniffing, no
  // cross-origin referrers. The full CSP comes with the web UI (M4).
  reply.header('x-frame-options', 'DENY');
  reply.header('content-security-policy', "frame-ancestors 'none'");
  reply.header('x-content-type-options', 'nosniff');
  reply.header('referrer-policy', 'same-origin');
}

/** How often a closing server ends connections that went idle after closing started (VM-331). */
const CLOSE_REAP_MS = 50;
/** How long a stop waits for approved calls the master is executing (VM-2297). */
const CONFIRMATION_DRAIN_MS = 3000;

export interface AppDeps {
  env: MasterEnv;
  logger: FastifyBaseLogger;
  /** Database with repositories; routes added in M1 use `db.repos` (no SQL in routes). */
  db?: MasterDatabase;
  /** Injectable clock for tests. */
  now?: () => number;
  /** Owner auth (SPEC §12); built from `db` when omitted. Without either, `/auth/*` is not served. */
  auth?: AuthService;
  /** API tokens (SPEC §12); built from `db` when omitted. */
  tokens?: TokenService;
  /** Event bus behind `/events` (SPEC §4.11); built from `db` when omitted. */
  events?: EventBus;
  /** Redaction registry shared with the logger; a fresh one when omitted. */
  redactor?: Redactor;
  /** The logger's in-memory copy of the master log (VM-892, `GET /system/logs`); an empty one when omitted. */
  logRing?: MasterLogRing;
  /** Where database maintenance puts its copies (task VM-461; tests with an in-memory database). */
  dbMaintenanceDir?: string;
  /** Secrets vault (SPEC §12); built from `db` with an ephemeral key when omitted (tests). */
  vault?: SecretVault;
  /** Repo history of project archives (task VM-774); built over the project git providers when omitted. */
  repoHistory?: RepoHistory;
  /** Git provider (SPEC §4.2); selected from the extension registry by `VIBEM_GIT_PROVIDER` when omitted. */
  git?: GitProvider;
  /** Extension registry (SPEC §17.4) pre-filled by tests/plugins; built-ins are added to it. */
  extensions?: ExtensionRegistry;
  /** Run transcript storage (task 39); in memory when omitted (tests), files under the data dir in `server.ts`. */
  transcripts?: TranscriptStore;
  /** Registry of tool versions for scheduled tool updates (task 279); npm (`VIBEM_NPM_REGISTRY`) when omitted. */
  toolRegistry?: ToolRegistry;
  /** nixpkgs releases for package search and update previews (tests: a fake; task 304). */
  nixpkgsSource?: NixpkgsSource;
  /** DNS lookups of the preview Check DNS action (tests: a fake; task 271). */
  previewResolver?: DnsResolver;
  /** The master's build stamp (tests: a build of a known commit, VM-533); `dist/build-info.json` when omitted. */
  buildInfo?: BuildInfo;
  /**
   * Where the master update check looks for releases (task VM-1334): `server.ts` passes GHCR + GitHub; omitted (tests)
   * = no scheduled checks, and a check by hand reports that there is no source.
   */
  releaseSource?: ReleaseSource;
  /**
   * The periodic login check of Claude/Codex accounts (VM-2208): calls the providers' free endpoints every 6 h.
   * `server.ts` turns it on (off for test masters unless `VIBEM_ACCOUNT_LOGIN_CHECK=1`); omitted (tests) = off.
   */
  accountLoginCheck?: boolean;
  /**
   * Asks outside services whether they answer (task VM-3123): with it, runs wait while a git server, registry or package
   * source they need is down. `server.ts` passes the real one (off for test masters); omitted (tests) = not watched.
   */
  serviceProbe?: ServiceProbe;
  /**
   * The daily read of Anthropic's model list with an API-key account (VM-2218). `server.ts` turns it on (off for test
   * masters unless `VIBEM_MODEL_LIST_CHECK=1`); omitted (tests) = off.
   */
  modelListCheck?: boolean;
  /** File of the provider's model list (`server.ts`: `<data dir>/provider-models.json`); in memory when omitted. */
  modelListFile?: string;
  /** File for what the update check found (`server.ts`: `<data dir>/update-check.json`); in memory when omitted. */
  releaseStateFile?: string;
  /** Registry catalog for the cleanup and usage (task VM-317); the OCI distribution API when omitted. */
  registryCatalog?: RegistryCatalog;
  /** Start the scheduler (SPEC §7, task 48): `server.ts` from `VIBEM_SCHEDULER`; off when omitted (tests). */
  scheduler?: boolean;
  /** Sample the master's own memory into its history (task VM-723): `server.ts`; off when omitted (tests). */
  sampleMaster?: boolean;
  /** Directory of the built web UI served outside `/api/` (task 60); `server.ts` finds it, none in tests. */
  webRoot?: string | null;
  /** `git ls-remote` of generic remotes (poller, `POST /git/test`); a fake in tests (task 324). */
  lsRemote?: LsRemote;
  /** What a repo's remote has on add/change (task VM-69); a fake in tests. */
  remoteInfo?: typeof gitRemoteInfo;
  /** `git ls-remote` over SSH of a repo's access test (VM-2176); a fake in tests without an SSH server. */
  lsRemoteSsh?: (up: SshUpstream) => Promise<{ heads: Record<string, string> }>;
  /**
   * Push rights probes of a repo's access test (VM-2184): the receive-pack ref advertisement, nothing pushed. Default:
   * the real probes, except where the matching ls-remote is a fake (`lsRemote` / `lsRemoteSsh`): then none.
   */
  pushProbeSsh?: (up: SshUpstream) => Promise<void>;
  pushProbeHttp?: (remote: string, credential: { username: string; password: string }) => Promise<ReceivePackProbe>;
  /** HTTP to the AI providers' model lists (API key checks, VM-1351/VM-2189); fetch by default, a fake in tests. */
  providerFetch?: ProviderFetch;
  /** HTTP to Web Push services (task 86); fetch by default, a fake in tests. */
  pushTransport?: PushTransport;
  /** Runners of pipeline step targets (VM-988); absent = the real node, ssh and http targets (VM-848); fakes in tests. */
  pipelineTargets?: PipelineTargets;
  /** The real ssh target's key scan and `ssh` binary (VM-848): fakes in tests that have no SSH server. */
  pipelineSsh?: Pick<SshTargetOptions, 'keyscan' | 'sshBin' | 'retryDelaysMs'>;
  /** Shorter timeout minutes, retry waits and abort grace for pipeline tests. */
  pipelineTiming?: {
    minuteMs?: number;
    abortGraceMs?: number;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    /** How often an agent step reads its run's state (VM-1190; default 2000 ms). */
    agentPollMs?: number;
  };
  /** The Telegram Bot API (task 88); fetch by default, a fake in tests. */
  telegramApi?: TelegramApi;
  /** ntfy publishing (task 289); fetch by default, a fake in tests. */
  ntfyTransport?: NtfyTransport;
  /** The Discord channel's HTTP (task VM-839); fetch by default, a fake Discord in tests. */
  discordFetch?: FetchLike;
  /** Slack's HTTP and Socket Mode WebSocket (task VM-840); fetch and `ws` by default, fakes in tests. */
  slackFetch?: FetchLike;
  slackConnect?: SlackConnect;
  /** The Matrix homeserver's HTTP (task VM-840); fetch by default, a fake homeserver in tests. */
  matrixFetch?: FetchLike;
  /** Email's SMTP and the webhook's HTTP (task VM-841); the real ones by default, fakes in tests. */
  smtpTransport?: SmtpTransport;
  webhookFetch?: FetchLike;
  /**
   * The internal TLS of the node channel (task 260): the server also speaks TLS on its port with the CA's certificate
   * (`polyglot.ts`), serves the CA at `GET /nodes/ca` and puts its fingerprint on join tokens.
   */
  nodeTls?: NodeTls;
  /** Where `GET /bootstrap/node-image/<arch>` reads the node image (task 514); the local Docker daemon by default. */
  nodeImageSource?: NodeImageSource;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** The master's redactor (vault values and secret shapes; VM-1419: bodies of refused owner-only calls). */
    redactor?: Redactor;
    /** Scheduled tool updates (task 279); absent without a database or node registry. */
    toolUpdates?: ToolUpdateScheduler;
    /** Git provider used to create project repos and scoped credentials (task 14). */
    git: GitProvider;
    /** Extension implementations by kind and name (SPEC §17.4). */
    extensions: ExtensionRegistry;
    /** Runaway guards and rate limits (SPEC §17.19); undefined without a database. */
    guards: GuardService | undefined;
    /** Durable outbox consumers (SPEC §17.3); undefined without a database. Started on ready, stopped on close. */
    outbox: OutboxDispatcher | undefined;
    /** Jobs (SPEC §17.20); undefined without a database. Worker started on ready, stopped on close. */
    jobs: JobService | undefined;
    /** Inbox service (auto-resolve sweep, SPEC §17.24); undefined without a database. */
    inbox: InboxService | undefined;
    /** Deferred follow-ups (task VM-887); absent without a database. */
    followups?: FollowupService;
    /** Automatic failure diagnosis (task VM-1022); absent without a database. */
    diagnoses?: DiagnosisService;
    /** Provisioning probes (task 503): the provisioning/diagnostic sessions open sessions and run commands here. */
    probes: ProbeService | undefined;
    /** Provisioning sessions (task 509); undefined without node TLS / a database. */
    provisions: ProvisionSessionService | undefined;
    /** Owner confirmations of destructive controller calls (task 147); undefined until the inbox exists. */
    confirmations?: ConfirmationService | undefined;
    /** Owner-only refusals of sessions filed as owner_action cards (task VM-1767); absent without chat requests. */
    ownerOnlyCards?: OwnerOnlyCards | undefined;
    /** the `allow_all` preset for owner-only routes and actions (task VM-290); undefined without a database. */
    allowAll: AllowAll | undefined;
    /** `permissions.<role>` enforcement (task VM-898); undefined without a database. */
    permissions: PermissionService | undefined;
    /** Node registry and node channel (SPEC §3.3); undefined without a database. */
    nodes: NodeService | undefined;
    /** Orphaned-container tracker (task 234). */
    orphans: OrphanTracker | undefined;
    /** Run transcripts (task 39); undefined without a database. */
    transcripts: TranscriptService | undefined;
    /** Wake-ups of sleeping sessions (VM-958); undefined without a database. Tests call `tick()` directly. */
    sessionWakeups: SessionWakeups | undefined;
    /** Scheduler (SPEC §7, task 48); undefined unless enabled (`scheduler` dep) with a database and nodes. */
    scheduler: Scheduler | undefined;
    /** The git provider of a project and of a repo, as every service of the master resolves it (VM-3178). */
    projectGit: ProjectGit;
    /** Runs (start, stop, interactive sessions; task 360); undefined without a database. */
    runs: RunService | undefined;
    /** Post-run merges of ended runs (task 52); tests wait for `settled()` (VM-1141). Undefined without nodes. */
    runMerges: MergeService | undefined;
  }
}

/** Correlation computed when the request id is generated, read by the child logger and the onRequest hook. */
const correlationOf = new WeakMap<object, Correlation>();

/** API version segment of `API_PREFIX` (`v1`). */
const API_VERSION = API_PREFIX.split('/').pop() ?? 'v1';

/** Builds the master HTTP app without listening, so tests can use `app.inject`. */
export async function buildApp({
  env,
  logger,
  logRing,
  db,
  now = Date.now,
  auth,
  tokens,
  events,
  vault,
  repoHistory: repoHistoryOption,
  git,
  extensions,
  transcripts,
  toolRegistry,
  nixpkgsSource,
  nodeImageSource,
  previewResolver,
  buildInfo,
  releaseSource,
  releaseStateFile,
  accountLoginCheck = false,
  serviceProbe,
  modelListCheck = false,
  modelListFile,
  registryCatalog,
  scheduler: schedulerEnabled = false,
  sampleMaster = false,
  webRoot = null,
  lsRemote,
  remoteInfo,
  lsRemoteSsh,
  pushProbeSsh,
  pushProbeHttp,
  providerFetch,
  pushTransport,
  pipelineTargets,
  pipelineTiming,
  pipelineSsh,
  telegramApi,
  ntfyTransport,
  discordFetch,
  slackFetch,
  slackConnect,
  matrixFetch,
  smtpTransport,
  webhookFetch,
  nodeTls,
  redactor = vault?.redactor ?? new Redactor(),
  dbMaintenanceDir,
}: AppDeps): Promise<FastifyInstance> {
  // The master's build stamp, read once (VM-533: tags and "current" follow its commit).
  const masterBuildInfo = buildInfo ?? loadBuildInfo();
  const startedAt = now();
  const tlsMaterial = nodeTls?.ensure();
  let polyglot: PolyglotServer | undefined;
  const app = Fastify({
    ...(tlsMaterial
      ? {
          serverFactory: (handler: RequestHandler) =>
            (polyglot = polyglotServer(handler, { key: tlsMaterial.serverKey, cert: tlsMaterial.serverCert })).server,
        }
      : {}),
    loggerInstance: logger,
    // X-Forwarded-For / -Proto are honoured only from the configured proxies (SPEC §12): `request.ip` is then the
    // first untrusted hop, never a client-supplied value from an untrusted peer.
    trustProxy: env.trustedProxies.length > 0 ? env.trustedProxies : false,
    bodyLimit: 5 * 1024 * 1024,
    // An address the router cannot read (`/nodes/%E0%A4%A`) ends here, before routes and hooks (VM-2566): a page address
    // gets the app, which shows its not-found page; anything else the API error format.
    frameworkErrors: (err, request, rawReply) => {
      const reply = rawReply as unknown as FastifyReply; // typed for the route generics otherwise
      commonHeaders(reply, correlationOf.get(request.raw) ?? correlationFromHeaders(request.headers));
      const refuse = () => {
        const { status, body } = routerErrorBody(err);
        void reply.code(status).send(body);
      };
      const page =
        webRoot !== null &&
        err.code === 'FST_ERR_BAD_URL' &&
        request.method === 'GET' &&
        !PREVIEW_HOST.test(request.headers.host ?? '') &&
        isPagePath(request.url.split('?')[0]!, API_PREFIX);
      if (page) sendWebEntry(webRoot, reply).catch(refuse);
      else refuse();
    },
    // Bracket nesting for list filters (`filter[status][ne]=done`, SPEC §17.21).
    routerOptions: { querystringParser: parseQueryString },
    // Fastify's built-in request log writes `req.url` verbatim; ours redacts query secrets (task 116).
    logController: new RedactingLogController(),
    // Correlation (SPEC §17.9): `X-Request-Id` is kept when well-formed, `traceparent` continues the caller's trace.
    genReqId: (req) => {
      const ctx = correlationFromHeaders(req.headers);
      correlationOf.set(req, ctx);
      return ctx.request_id ?? '';
    },
    childLoggerFactory: (parent, bindings, opts, rawReq) => {
      const { reqId, ...rest } = bindings as { reqId?: string };
      return parent.child({ ...rest, request_id: reqId, trace_id: correlationOf.get(rawReq)?.trace_id }, opts);
    },
  });
  // Graceful close (VM-331): Fastify and Node reap idle keep-alive connections once, when closing starts. A response
  // still in flight then leaves its connection open for the keep-alive timeout (72 s) after it finishes — close
  // would hang that long. Keep reaping until the server has closed.
  let reaper: NodeJS.Timeout | undefined;
  app.addHook('preClose', (done) => {
    if (app.server.listening) {
      reaper = setInterval(() => app.server.closeIdleConnections(), CLOSE_REAP_MS);
      reaper.unref();
      app.server.once('close', () => clearInterval(reaper));
    }
    done();
  });
  app.addHook('onClose', async () => clearInterval(reaper));
  // PATCH bodies are JSON Merge Patches (RFC 7396): accept their own media type as JSON (task 473).
  app.addContentTypeParser(
    'application/merge-patch+json',
    { parseAs: 'string' },
    app.getDefaultJsonParser('error', 'error'),
  );
  const metrics = createMasterMetrics({
    ...(db ? { repos: db.repos } : {}),
    outbox: () => app.outbox,
    startedAt,
    now,
  });
  app.addHook('onRequest', (request, reply, done) => {
    const ctx = correlationOf.get(request.raw) ?? correlationFromHeaders(request.headers);
    commonHeaders(reply, ctx);
    withCorrelation(ctx, done);
  });
  app.addHook('onResponse', (request, reply, done) => {
    // Route templates only (`/api/v1/tasks/:id`), never raw URLs: no ids or secrets in labels.
    const route = request.routeOptions.url ?? 'unmatched';
    metrics.httpRequests.inc({ method: request.method, route, status: String(reply.statusCode) });
    metrics.httpDuration.observe({ method: request.method, route }, reply.elapsedTime / 1000);
    done();
  });
  installErrorHandlers(app);
  // Autonomous "Add node" (SPEC §17.36, task 420): provisioning tokens and the public bootstrap script.
  const provision = db
    ? new ProvisionService({
        repos: db.repos,
        ca: () => (nodeTls && tlsMaterial ? nodeTls.ca() : null),
        certHosts: () => (nodeTls && tlsMaterial ? nodeTls.addressNames() : []),
        address: {
          runMasterUrl: process.env.VIBEM_RUN_MASTER_URL?.trim() || undefined,
          publicHosts: env.publicHosts,
          listenPort: env.port,
        },
        probeDir: process.env.VIBEM_PROBE_DIR?.trim() || '/app/probe',
        now,
      })
    : undefined;
  const nodeImageName = process.env.VIBEM_NODE_IMAGE?.trim() || 'vibemachine:dev';
  /** Provisioning probes (task 503), `app.probes`: the sessions of tasks 421/424 drive them. */
  let probeService: ProbeService | undefined;
  let provisionSessions: ProvisionSessionService | undefined;
  // Root-level so `injectWS` and every WebSocket route (events, node channel) share one server.
  await app.register(websocket);

  let openApi: OpenApiDocument | undefined;
  const authService =
    auth ??
    (db
      ? new AuthService({
          repos: db.repos,
          transaction: db.transaction,
          now,
          trustedCidrs: env.trustedCidrs,
          ...(env.setupCode ? { setupCode: env.setupCode } : {}),
        })
      : undefined);
  if (authService?.setupRequired()) {
    // A fresh master can only be claimed with this code (task 239); it is printed once per start, never a configured one.
    if (authService.setupCodeGenerated) {
      process.stderr.write(`Setup code: ${authService.setupCodeDisplay}\n`);
      app.log.warn(
        `first-run setup pending: setup code ${authService.setupCodeDisplay} ` +
          '(POST /api/v1/auth/setup {password, setup_code}; a new code is generated on every start until setup)',
      );
    } else app.log.warn('first-run setup pending: use the setup code from VIBEM_SETUP_CODE');
  }
  const tokenService = tokens ?? (db ? new TokenService({ repos: db.repos, now }) : undefined);
  // Open WebSockets (events, terminals, previews, browsers) end with the login that opened them (VM-2229).
  const logins = authService && tokenService ? new LiveLogins({ auth: authService, tokens: tokenService }) : undefined;
  if (logins) app.addHook('onClose', async () => logins.stop());
  const bus =
    events ?? (db ? new EventBus({ repos: db.repos, now, redactor, transaction: db.transaction }) : undefined);
  // The master update check (task VM-1334): a newer release of the master itself, shown in Settings and the digest.
  const updatesConfig = (): UpdatesConfig =>
    resolveConfig({ global: (db?.repos.config.get()?.data ?? {}) as ConfigOverrides }).config.updates;
  const releaseCheck = db
    ? new MasterReleaseCheck({
        config: updatesConfig,
        source: releaseSource ?? null,
        store: releaseStateFile ? fileStateStore(releaseStateFile) : memoryStateStore(),
        build: masterBuildInfo,
        now,
        onChange: () => {
          try {
            updateDigest?.refresh();
          } catch (err) {
            app.log.warn({ err }, 'updates digest');
          }
        },
        log: (msg, err) => app.log.warn({ err }, msg),
      })
    : undefined;
  // The updates digest (task VM-486): one calm `update` inbox item for every available tool/node update.
  const updateDigest = db
    ? new UpdateDigest({
        repos: db.repos,
        events: bus,
        now,
        masterCommit: masterBuildInfo.commit,
        setupAt: () => db.repos.owner.firstRun()?.setup_at ?? null,
        master: () => {
          const release = releaseCheck?.notify();
          if (!release) return null;
          const how = masterUpdateHowTo({
            command: updatesConfig().command,
            install: env.install ?? null,
            tag: release.tag,
          });
          return { current: masterBuildInfo.version, release, command: how.command };
        },
      })
    : undefined;
  if (releaseCheck && releaseSource) {
    app.addHook('onReady', async () => releaseCheck.start());
    app.addHook('onClose', async () => releaseCheck.stop());
    // A changed `updates.*` (channel, check on) is looked at once more without waiting for the next tick.
    const offUpdatesConfig = bus?.subscribe((event) => {
      if (event.type !== 'config.changed') return;
      const c = event.data as { layer?: string; paths?: string[] } | undefined;
      if (c?.layer !== 'global' || !c.paths?.some((p) => p === 'updates' || p.startsWith('updates.'))) return;
      if (releaseCheck.due()) releaseCheck.check().catch((err: unknown) => app.log.warn({ err }, 'update check'));
    });
    if (offUpdatesConfig) app.addHook('onClose', async () => void offUpdatesConfig());
  }
  if (updateDigest && bus) {
    const offDigest = bus.subscribe((event) => {
      try {
        updateDigest.onEvent(event);
      } catch (err) {
        app.log.warn({ err }, 'updates digest');
      }
    });
    app.addHook('onClose', async () => void offDigest());
  }
  // What's new after a master update (task VM-1024): the build is recorded at start; an update gets its task list.
  const whatsNew = db ? new WhatsNew({ repos: db.repos, events: bus }) : undefined;
  if (whatsNew && db) {
    const { repos } = db;
    app.addHook('onReady', async () => {
      try {
        const { version, commit, built_at } = masterBuildInfo;
        const entry = whatsNew.record({ version, commit, built_at });
        if (entry?.from) {
          app.log.info({ update_id: entry.id, tasks: entry.tasks.length, source: entry.source }, 'master updated');
          const enabled = resolveConfig({ global: (repos.config.get()?.data ?? {}) as ConfigOverrides }).config
            .whats_new.smoke_check;
          // The smoke check (task VM-1132) loads pages from this app: only once `ready()` has finished.
          if (enabled) setImmediate(() => (updateSmoke = smokeAfterUpdate(entry)));
        }
      } catch (err) {
        app.log.warn({ err }, "what's new");
      }
    });
    let updateSmoke: Promise<void> | null = null;
    const smokeAfterUpdate = async (entry: MasterUpdate) => {
      try {
        const smoke = await runUpdateSmoke(
          {
            repos,
            events: bus,
            apiPrefix: API_PREFIX,
            fetch: async (path) => {
              const res = await app.inject({ method: 'GET', url: path });
              const type = res.headers['content-type'];
              return { status: res.statusCode, contentType: typeof type === 'string' ? type : null, body: res.body };
            },
          },
          entry,
        );
        app.log[smoke.ok ? 'info' : 'warn']({ update_id: entry.id, smoke }, smokeSummary(smoke));
      } catch (err) {
        app.log.warn({ err }, "what's new smoke check");
      }
    };
    app.addHook('onClose', async () => void (await updateSmoke));
  }
  if (updateDigest) {
    app.addHook('onReady', async () => {
      try {
        updateDigest.foldLegacy();
        updateDigest.refresh();
      } catch (err) {
        app.log.warn({ err }, 'updates digest');
      }
    });
    app.addHook('onClose', async () => updateDigest.stop());
  }
  const secretVault = vault ?? (db ? new SecretVault({ repos: db.repos, key: randomBytes(32), redactor }) : undefined);
  app.decorate('redactor', redactor);
  app.decorate('allowAll', db ? new AllowAll({ repos: db.repos, now, ...(bus ? { events: bus } : {}) }) : undefined);
  const permissionService = db ? new PermissionService(db.repos, now) : undefined;
  app.decorate('permissions', permissionService);
  let registryServiceRef: RegistryService | undefined;
  if (provision) {
    // The node image for provisioned machines without a registry (task 514).
    registerBootstrapRoutes(app, provision, {
      name: nodeImageName,
      source: nodeImageSource ?? dockerNodeImageSource(),
      joinTokenLive: (secret) => tokenService?.resolve(secret)?.grant.kind === 'join',
      // A joining machine pulls the published image the master runs (VM-1581: multi-arch, anonymous, no CA); a master
      // on a local build has none to offer — the script then loads the image from the master or pulls.
      registryPull: () => {
        const published = publishedImage(masterBuildInfo.image);
        return published
          ? { image: published.ref, registry: published.registry, username: null, password: null }
          : null;
      },
      ...(bus ? { events: bus } : {}),
    });
  }
  // Inline secrets (task VM-65): pasted values become auto-named vault secrets; users register as `used_by` sources.
  // A rename (task VM-105) moves every reference below in one transaction; former names resolve via the audit log.
  const renamedSecret = db ? secretRenamedTo(db.repos) : undefined;
  const inlineSecrets = secretVault ? new InlineSecrets(secretVault, bus, renamedSecret) : undefined;
  if (inlineSecrets && db) {
    inlineSecrets.addSource(
      function* () {
        for (const a of db.repos.accounts.list()) {
          if (a.secret) yield { secret: a.secret, kind: 'account', id: a.name, label: `account ${a.name}` };
        }
      },
      (from, to) => {
        for (const a of db.repos.accounts.list()) if (a.secret === from) db.repos.accounts.update(a.id, { secret: to });
      },
    );
    inlineSecrets.addSource(
      function* () {
        for (const g of db.repos.gitProviders.list()) {
          if (!g.token_secret) continue;
          yield {
            secret: g.token_secret,
            kind: 'git_provider',
            id: g.name,
            label: `git provider ${g.name}`,
            // The env-seeded provider takes its secret name from VIBEM_GITEA_TOKEN_SECRET on every start.
            ...(g.env ? { fixed: 'named by VIBEM_GITEA_TOKEN_SECRET in the master environment' } : {}),
          };
        }
      },
      (from, to) => {
        for (const g of db.repos.gitProviders.list()) {
          if (!g.env && g.token_secret === from) db.repos.gitProviders.update(g.name, { token_secret: to });
        }
      },
    );
  }
  // The built-in registry's facet deps (VM-834), set below once the master serves its registry.
  let builtinRegistryFacet: BuiltinRegistryDeps | undefined;
  // The push service behind the webpush integration adapter (VM-838), set once it exists.
  let webpushDeps: WebpushDeps | undefined;
  const registry = registerMasterBuiltins({
    env,
    vault: secretVault,
    ...(extensions ? { registry: extensions } : {}),
    builtinRegistry: () => builtinRegistryFacet,
    webpush: () => webpushDeps,
  });
  if (git) registry.register('git', git, { replace: true });
  // Git providers (decision 59, task 411): several at once, one default for new projects, each project keeps its own.
  // An explicit `git` (tests, embedders) is the only provider.
  // VIBEM_GIT_PROVIDER must name a registered provider (unknown name → startup error), with or without a registry.
  const envGit = git ?? selectGitProvider(registry, env);
  // A git provider record's integration row (VM-1159: a GitHub App row's auth reaches its provider); set below.
  let integrationHosts: GitIntegrationHosts | undefined;
  let integrationRowConfig: ((providerName: string) => IntegrationConfig | undefined) | undefined;
  const gitProviders =
    !git && db
      ? new GitProviderService({
          repos: db.repos,
          registry,
          env,
          createGitea: giteaFactory(secretVault, registry, (name) => integrationRowConfig?.(name)),
          // The setup wizard tests a Gitea token before it is in the vault (task VM-44); it is never stored here.
          probeGitea: ({ token, ...cfg }) =>
            giteaFactory({ reveal: () => token }, registry)({ ...cfg, tokenSecret: 'probe' }),
          integrations: {
            git: (name) => integrationHosts?.git(name),
            get: (name) => integrationHosts?.get(name),
            list: () => integrationHosts?.list() ?? [],
            resolve: (ref) => integrationHosts?.resolve(ref),
            default: () => integrationHosts?.default(),
            setDefault: (name) => integrationHosts?.setDefault(name),
          },
          createHosted: hostedFactory(secretVault, registry, (name) => integrationRowConfig?.(name)),
          clonesFromUrl: (name) => {
            const row = integrationRowConfig?.(name);
            return !!row && clonesFromUrl(row);
          },
          ...(secretVault ? { vault: secretVault } : {}),
          ...(inlineSecrets ? { inline: inlineSecrets } : {}),
          ...(bus ? { events: bus } : {}),
        })
      : undefined;
  gitProviders?.seed();
  // Created with the run services below; the integrations' own failure items ask it (task VM-3123).
  let serviceOutages: ServiceOutages | undefined;
  // Integrations (SPEC §17.44, task VM-817): adapters come from the extension registry (kind `adapter`).
  const integrationService = db
    ? new IntegrationService({
        repos: db.repos,
        registry,
        ...(secretVault ? { vault: secretVault } : {}),
        ...(inlineSecrets ? { inline: inlineSecrets } : {}),
        ...(bus ? { events: bus } : {}),
        redact: (text, own, mask) => redactor.redactString(text, own, mask),
        healthMinutes: () => {
          try {
            return resolveConfig({ global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides }).config.integrations
              .health_minutes;
          } catch {
            return 15; // invalid global config: the default
          }
        },
        secretCacheSeconds: () => {
          try {
            return resolveConfig({ global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides }).config.integrations
              .secret_cache_seconds;
          } catch {
            return DEFAULT_CONFIG.integrations.secret_cache_seconds; // invalid global config: the default
          }
        },
        registerSecret: (value) => redactor.addSecret(value),
        outageReported: (row) => serviceOutages?.covers(row) ?? false,
        now,
        log: (msg, data) => app.log.warn(data ?? {}, msg),
        // A notify integration routed by name (VM-1352): its name follows a rename and leaves the routes on removal.
        onNameChange: (row, from, to) => {
          if (!addedNotify(row)) return;
          if (to === null) {
            clearDeletedRefs({ repos: db.repos, ...(bus ? { events: bus } : {}), now }, 'notify', from);
          } else {
            for (const ref of CONFIG_REFS.filter((r) => r.kind === 'notify'))
              renameInLayers(db.repos, ref.path, from, to);
          }
        },
      })
    : undefined;
  if (integrationService && db) {
    integrationHosts = integrationService.gitIntegrations((name) => setGlobalRepoHost(db, name, { now }));
    integrationRowConfig = (name) => {
      const row = db.repos.integrations
        .list()
        .find((r) => r.migrated_table === 'git_providers' && r.migrated_key === name);
      return row ? integrationService.adapterConfig(row) : undefined;
    };
  }
  // External secret refs (VM-852): `<integration>:<mount>/<path>#<key>` resolve through secrets integrations.
  if (integrationService && secretVault) secretVault.attachExternal(integrationService.externalSecrets);
  if (integrationService && inlineSecrets) {
    inlineSecrets.addSource(
      () => integrationService.secretRefs(),
      (from, to) => integrationService.renameSecret(from, to),
      () => integrationService.storedExternalRefs(),
    );
  }
  // Legacy mirror (SPEC §17.44.8, task VM-819): once the integrations migration is applied, the integration rows
  // follow the legacy records the platform still runs on — at start and after writes through the old paths.
  let legacyBridgeRef: LegacyBridge | undefined;
  let legacyMirrorActive: (() => boolean) | undefined;
  if (db && integrationService) {
    const mirrorActive = () =>
      dataMigrationRecords(db.sqlite).some((r) => r.id === INTEGRATIONS_MIGRATION_ID && r.status === 'applied');
    legacyMirrorActive = mirrorActive;
    let mirrorQueued = false;
    const mirror = () => {
      if (mirrorQueued) return;
      mirrorQueued = true;
      setImmediate(() => {
        mirrorQueued = false;
        try {
          if (mirrorActive()) {
            db.transaction(() => syncLegacyIntegrations(db, { now, log: (line) => app.log.info(line) }));
            // Global roles the owner changed go back to the legacy settings the platform still runs on.
            legacyBridgeRef?.rolesToLegacy('system');
          }
        } catch (err) {
          app.log.warn({ err }, 'integrations mirror failed');
        }
      });
    };
    mirror();
    // Old-path writes that change what the mirror reads: providers, accounts, config, setup, and project create/patch
    // (its git provider, its overrides) — not every write under a project (tasks, runs).
    const LEGACY_WRITE =
      /^\/api\/v1\/(?:(?:git\/providers|accounts|config|setup)(?:\/[^?]*)?|projects(?:\/[^/?]+(?:\/config)?)?)(?:\?|$)/;
    app.addHook('onResponse', (request, reply, done) => {
      if (request.method !== 'GET' && reply.statusCode < 400 && LEGACY_WRITE.test(request.url)) mirror();
      done();
    });
    if (bus) {
      const off = bus.subscribe((envelope) => {
        // Most of these types travel as `activity`.
        const event = eventOf(envelope);
        const moved = event.type === 'project.updated' && (event.data.fields as string[] | undefined);
        if (
          /^account\.(created|updated|deleted|renamed)$|^accounts\.wipe$|^config\.changed$|^git_provider\./.test(
            event.type,
          ) ||
          // A project on another git provider: its `repo_host` role follows (VM-2327).
          (moved && moved.includes('git_provider'))
        ) {
          mirror();
        }
      });
      app.addHook('onClose', async () => off());
    }
  }
  // Live smoke tests of cloud providers (§17.44.9, VM-822): on demand and from `integration_smoke` schedules.
  const liveSmoke =
    db && secretVault
      ? new LiveSmokeService({
          repos: db.repos,
          vault: secretVault,
          ...(bus ? { events: bus } : {}),
          ...(inlineSecrets ? { usedSecrets: () => inlineSecrets.uses() } : {}),
          redact: (text, own, mask) => redactor.redactString(text, own, mask),
          now,
        })
      : undefined;
  if (integrationService) {
    // Health checks (§17.44.3): every minute, each integration when its `integrations.health_minutes` is due.
    let integrationTimer: NodeJS.Timeout | undefined;
    let integrationBusy = false;
    const integrationTick = () => {
      if (integrationBusy) return;
      integrationBusy = true;
      integrationService
        .healthTick()
        .catch((err) => app.log.warn({ err }, 'integration health check failed'))
        .finally(() => (integrationBusy = false));
    };
    // External secrets (VM-852): every 15 s the refs in use that are half a TTL old are read again, so sync users see
    // rotated values within the TTL; integration credentials that are external refs are warmed on start.
    let secretsTimer: NodeJS.Timeout | undefined;
    let secretsBusy = false;
    const secretsTick = () => {
      if (secretsBusy) return;
      secretsBusy = true;
      const external = integrationService.externalSecrets;
      external
        .warm(integrationService.externalRefs())
        .then(() => external.refreshTick())
        .catch((err) => app.log.warn({ err }, 'external secret refresh failed'))
        .finally(() => (secretsBusy = false));
    };
    app.addHook('onReady', async () => {
      integrationTimer = setInterval(integrationTick, 60_000);
      integrationTimer.unref();
      secretsTimer = setInterval(secretsTick, 15_000);
      secretsTimer.unref();
      secretsTick();
    });
    app.addHook('onClose', async () => {
      clearInterval(integrationTimer);
      clearInterval(secretsTimer);
    });
  }
  const gitProvider = git ?? gitProviders?.default() ?? envGit;
  const projectGit: ProjectGit = gitProviders ?? fixedProjectGit(gitProvider);
  // CI workflow runs as events for `ci:` follow-ups (VM-1421): from the webhook, else polled while one waits.
  const ciRuns = db
    ? new CiWorkflowRuns({
        repos: db.repos,
        ...(bus ? { events: bus } : {}),
        gitFor: projectGit,
        log: (msg, data) => app.log.warn(data ?? {}, msg),
      })
    : undefined;
  if (ciRuns) {
    app.addHook('onReady', async () => ciRuns.start());
    app.addHook('onClose', async () => ciRuns.stop());
  }
  // Agent access to integrations (SPEC §17.44.6, task VM-821): ops and the "MCP for agents" proxy on the master.
  const integrationOps =
    db && integrationService
      ? new IntegrationOpsService({
          integrations: integrationService,
          repos: db.repos,
          ...(permissionService ? { permissions: permissionService } : {}),
          ...(bus ? { events: bus } : {}),
          ...(gitProviders ? { legacyGit: (name: string) => gitProviders.get(name) } : {}),
          projectGitName: (projectId: string) => {
            try {
              return projectGit.nameFor(projectId);
            } catch {
              return undefined;
            }
          },
          now,
        })
      : undefined;
  const integrationMcp =
    db && integrationService && integrationOps
      ? new IntegrationMcpProxy({ integrations: integrationService, ops: integrationOps, repos: db.repos })
      : undefined;
  // Per-run tokens for MCP servers inside run containers (VM-1205): minted with the session secrets, revoked at run end.
  const mcpRunTokens =
    db && integrationService && integrationOps
      ? new McpRunTokens({
          integrations: integrationService,
          ops: integrationOps,
          repos: db.repos,
          registerSecret: (value) => redactor.addSecret(value),
          ...(bus
            ? {
                publish: (type: string, row: { id: string; name: string } | null, data: Record<string, unknown>) =>
                  bus.publish({
                    type,
                    actor: 'system',
                    ...(typeof data.run_id === 'string' ? { run_id: data.run_id } : {}),
                    summary: `${type.replace('integration.', '')} ${row ? `(${row.name})` : ''}`.trim(),
                    data: { ...data, ...(row ? { integration: row.name, integration_id: row.id } : {}) },
                  }),
              }
            : {}),
          log: (message) => app.log.warn(message),
        })
      : undefined;
  if (mcpRunTokens) {
    let sweepTimer: NodeJS.Timeout | undefined;
    const sweep = () => void mcpRunTokens.sweep().catch((err) => app.log.warn({ err }, 'per-run token sweep failed'));
    app.addHook('onReady', async () => {
      sweepTimer = setInterval(sweep, 10 * 60_000);
      sweepTimer.unref();
      sweep();
    });
    app.addHook('onClose', async () => clearInterval(sweepTimer));
    if (bus) {
      const off = bus.subscribe((event) => {
        if (event.type !== 'run.ended') return;
        const run = (event.data as { run?: { id?: string } }).run;
        if (run?.id) void mcpRunTokens.revokeRun(run.id).catch(() => undefined);
      });
      app.addHook('onClose', async () => void off());
    }
  }
  // Pull requests and issues of the git provider (SPEC §17.13, task VM-21): every `git.poll_minutes` and on demand.
  const providerSync = db
    ? new ProviderSync({
        repos: db.repos,
        gitFor: projectGit,
        tasks: new TaskService({ db, ...(bus ? { events: bus } : {}) }),
        // Issue intake confirm cards (task VM-1227); the inbox service is created further down.
        inbox: () => inboxService,
        // A tracker in the project's issue_sources role replaces the repo host's issues (task VM-846).
        ...(integrationService ? { trackerFor: (projectId: string) => integrationService.trackerFor(projectId) } : {}),
        ...(bus ? { events: bus } : {}),
        now,
        log: (msg, data) => app.log.warn(data ?? {}, msg),
      })
    : undefined;
  if (providerSync) {
    app.addHook('onReady', async () => providerSync.start());
    app.addHook('onClose', async () => providerSync.stop());
    if (bus) {
      const offIntake = bus.subscribe((event) => {
        if (event.type !== 'inbox.answered') return;
        void providerSync
          .intakeAnswered(event.data as Partial<InboxItem>)
          .catch((err: unknown) => app.log.warn({ err }, 'issue intake answer failed'));
      });
      app.addHook('onClose', async () => void offIntake());
    }
  }
  // Cloud git integrations without inbound webhooks (task VM-859): conditional polls within the API rate limit.
  const integrationPoller =
    db && integrationService
      ? new IntegrationPoller({
          repos: db.repos,
          integrations: integrationService,
          ...(providerSync ? { sync: providerSync } : {}),
          ...(bus ? { events: bus } : {}),
          now,
          defaultSeconds: () => {
            try {
              return resolveConfig({ global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides }).config
                .integrations.poll_seconds;
            } catch {
              return DEFAULT_CONFIG.integrations.poll_seconds; // invalid global config: the default
            }
          },
          redact: (text) => redactor.redactString(text),
          log: (msg, data) => app.log.warn(data ?? {}, msg),
        })
      : undefined;
  if (integrationPoller && integrationService) {
    integrationService.setEventsView((row) => integrationPoller.view(row));
    app.addHook('onReady', async () => integrationPoller.start());
    app.addHook('onClose', async () => integrationPoller.stop());
  }
  if (nodeTls && tlsMaterial) {
    // Internal TLS of the node channel (task 260): report the CA, re-issue the server certificate daily when needed.
    logger.info(
      { ca: tlsMaterial.fingerprint, ...(tlsMaterial.issued ? { server_cert: tlsMaterial.issued } : {}) },
      'node channel TLS ready (same port; nodes join with --ca-sha256)',
    );
    const rotate = setInterval(() => {
      try {
        const m = nodeTls.ensure();
        if (m.issued) {
          polyglot?.setContext({ key: m.serverKey, cert: m.serverCert });
          logger.info({ reason: m.issued }, 'node channel TLS certificate re-issued');
        }
      } catch (err) {
        logger.warn({ err }, 'node channel TLS certificate check failed');
      }
    }, 24 * 3_600_000);
    rotate.unref();
    app.addHook('onClose', async () => clearInterval(rotate));
  }
  app.decorate('extensions', registry);
  app.decorate('git', gitProvider);
  app.decorate('projectGit', projectGit);
  // Built-in git hosting (task 322): smart HTTP at /git/<name>.git for owner tokens and the provider's scoped tokens —
  // whenever the master hosts repos, also when another provider is the default.
  const builtinGit = git ?? registry.get('git', 'builtin');
  if (builtinGit instanceof BuiltinGitProvider) {
    // Repos made while the master only knew its loopback address follow it to the real one (VM-2906).
    const moved = db ? moveLoopbackRemotes(db.repos.repos, builtinGit, env.port) : [];
    if (moved.length) {
      app.log.info({ repos: moved.map((r) => r.remote) }, 'built-in repos moved from a loopback clone URL');
    }
    // Pushes to built-in repos publish repo.pushed / repo.tagged like provider webhooks (VM-1128).
    const onPush: OnBuiltinPush | undefined = db
      ? (name, updates) => {
          for (const repo of db.repos.repos.listAll()) {
            if (remoteName(repo) !== name || !builtinRemote(repo.remote, name)) continue;
            publishRefUpdates({ repos: db.repos, events: bus, now }, repo, updates, 'on the built-in git server');
          }
        }
      : undefined;
    registerGitHttp(app, builtinGit, (secret) => tokenService?.resolve(secret)?.grant, onPush);
  }
  // Built-in container registry (task VM-292): the OCI distribution API at /v2/ on this port, served over the same TLS
  // with the internal CA nodes already trust; only on a master with internal TLS (a real data dir).
  let builtinRegistry: { store: RegistryStore; tokens: RegistryTokens } | undefined;
  if (nodeTls && tlsMaterial && db) {
    const dir = join(env.dataDir, 'registry');
    builtinRegistry = { store: new RegistryStore(dir), tokens: new RegistryTokens({ dir }) };
    registerBuiltinRegistry(app, {
      ...builtinRegistry,
      apiGrant: (secret) => tokenService?.resolve(secret)?.grant,
      log: (msg, data) => app.log.info(data, msg),
    });
  }
  // The master's own registry clients reach the built-in registry in process, with a short-lived token of their own.
  const registryFetch = inProcessFetch(
    () => (builtinRegistry ? app : undefined),
    () =>
      `Bearer ${builtinRegistry!.tokens.mint({ sub: 'master', repos: ['*'], actions: ['pull', 'delete'], catalog: true, ttlMs: 300_000 })}`,
  );
  if (builtinRegistry) {
    const reg = builtinRegistry;
    builtinRegistryFacet = {
      tokens: reg.tokens,
      host: () => builtinRegistryHost(env, process.env),
      catalog: httpRegistryCatalog({ fetch: registryFetch }),
      origin: BUILTIN_REGISTRY_ORIGIN,
    };
  }
  // Read-only git proxy (tasks VM-236/VM-237/VM-804): every run fetches its project's repos (the global controller:
  // every project's) through the master with a per-run read token; provider and repo credentials stay here.
  const gitReadProxy = db ? new GitReadProxy(now, db.repos.gitGrants) : undefined;
  // Load limit of pack transfers through the proxy (VM-857): master-wide config, read on every admission.
  const gitProxyLimiter = db
    ? new GitProxyLimiter(() => {
        const { git } = resolveConfig({ global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides }).config;
        return {
          maxActive: git.proxy_max_active,
          maxQueued: git.proxy_max_queued,
          queueWaitMs: git.proxy_queue_wait_s * 1000,
          opTimeoutMs: git.proxy_op_timeout_min * 60_000,
        };
      }, now)
    : undefined;
  // Fetch packs beyond a few MiB wait on disk, not in memory (VM-1917); what a previous process left goes.
  const gitProxySpoolDir = join(env.dataDir, 'tmp', 'git-proxy');
  if (db && gitReadProxy) rmSync(gitProxySpoolDir, { recursive: true, force: true });
  if (db && gitReadProxy) {
    registerGitReadProxy(
      app,
      gitReadProxy,
      projectReadProxyUpstream(
        db.repos,
        (repo) => repoGit(projectGit, repo),
        secretVault,
        // SSH remotes over the master's SSH bridge (VM-960): the deploy key and pinned host keys stay here.
        secretVault
          ? {
              key: (projectId) => deployKeys?.privateKey(projectId) ?? null,
              knownHosts: (remote) => knownHosts?.lines([remote]) ?? '',
            }
          : undefined,
      ),
      (runId) => {
        const subject = permissionService?.subjectOfActor(`run:${runId}`) ?? null;
        return ['git.clone', 'git.fetch'].every((cap) => permissionService?.override(subject, cap)?.allowed !== false);
      },
      (access) => app.log.info({ git_read: access }, 'git read proxy fetch'),
      // Agents push their own run branch through the proxy (VM-806), checked here before it goes upstream.
      {
        mayPush: (runId) => {
          const subject = permissionService?.subjectOfActor(`run:${runId}`) ?? null;
          return permissionService?.override(subject, 'git.push_own')?.allowed !== false;
        },
        limits: (runId) => {
          const run = db.repos.runs.get(runId);
          const project = run ? db.repos.projects.get(run.project_id) : undefined;
          const { git } = resolveConfig({
            global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides,
            project: (project?.config_overrides ?? {}) as ConfigOverrides,
          }).config;
          return { maxBlobBytes: git.push_max_blob_mb * 1048576, maxBytes: git.push_max_mb * 1048576 };
        },
        // A fast-forward through commits the upstream has (after a per-task merge, VM-1999) is asked of the upstream.
        ancestry: gitPushAncestry({
          dir: join(env.dataDir, 'git-proxy-ancestry'),
          ssh: { dir: join(env.dataDir, 'ssh-ancestry'), onHostKeyFailure: (remote) => sshHostKeyFailure(remote) },
          log: (msg) => app.log.warn({ git_push: msg }, 'git proxy push ancestry'),
        }),
        onPush: (push) => {
          app.log.info({ git_push: push }, 'git proxy push');
          // The run's Branches card shows what the remote has (task VM-944).
          recordProxyPush(db.repos.runs as unknown as PushedRuns, push, new Date(now()).toISOString());
          if (push.result === 'ok') runService?.forgetGitStatus(push.run_id);
          bus?.publish({
            type: 'run.agent_push',
            actor: `run:${push.run_id}`,
            ...(db.repos.runs.get(push.run_id)?.project_id
              ? { project_id: db.repos.runs.get(push.run_id)!.project_id }
              : {}),
            run_id: push.run_id,
            summary: `${push.node ? 'node' : 'agent'} push ${push.result}: ${push.repo} ${push.updates.map((u) => u.ref.replace(/^refs\/heads\//, '')).join(', ')}${push.reason ? ` (${push.reason.slice(0, 200)})` : ''}`,
            data: { ...push },
          });
        },
      },
      gitProxyLimiter,
      new SshBridge({
        dir: join(env.dataDir, 'ssh-bridge'),
        // A changed host key: the master rescans and asks the owner (task 323), as for a node's report.
        onHostKeyFailure: (remote) => {
          const repo = db.repos.projects
            .list()
            .flatMap((p) => db.repos.repos.list(p.id).map((r) => ({ project: p.id, remote: r.remote })))
            .find((r) => r.remote === remote);
          void knownHosts?.recheck(remote, repo?.project ?? null);
        },
      }),
      // The run's own trace of its clones, fetches and pushes (VM-1570): `vibem run log <run> --system`, step git.
      new GitProxyTracer(
        (runId, state, detail) => void runLog?.record(runId, { step: 'git', state, source: 'master', detail }),
        now,
      ),
      gitProxySpoolDir,
    );
  }
  const outbox =
    db && bus
      ? new OutboxDispatcher({
          repos: db.repos,
          bus,
          onError: (consumer, event, err) =>
            app.log.warn({ err, consumer, seq: event.seq }, 'outbox consumer failed; will retry'),
        })
      : undefined;
  app.decorate('outbox', outbox);
  const guardService = db
    ? new GuardService({ repos: db.repos, transaction: db.transaction, now, ...(bus ? { events: bus } : {}) })
    : undefined;
  app.decorate('guards', guardService);
  if (guardService && bus) {
    // An ended run's guard counters go (VM-688).
    const off = bus.subscribe((event) => guardService.onEvent(event));
    app.addHook('onClose', async () => void off());
  }
  if (db && bus) {
    // The install's first succeeded work run (VM-1657): recorded once, local only; Settings › About shows the time
    // from setup to it.
    const off = bus.subscribe((event) => {
      if (event.type !== 'run.ended') return;
      const run = (event.data as { run?: Run | null } | undefined)?.run;
      if (run?.status !== 'succeeded' || run.mode === 'controller' || run.mode === 'chat') return;
      db.repos.owner.recordFirstRun(run.id, run.ended_at ?? new Date(now()).toISOString());
    });
    app.addHook('onClose', async () => void off());
  }
  if (outbox) {
    app.addHook('onReady', async () => outbox.start());
    app.addHook('onClose', async () => outbox.stop());
  }
  // nixpkgs search index per revision in the data dir (task 304); built lazily by nixpkgs_index jobs.
  const nixpkgs = nixpkgsSource ?? nixosSource();
  const nixpkgsIndex = new NixpkgsIndex(join(env.dataDir, 'nixpkgs'), nixpkgs);
  // Artifacts (task 155): the registry's `artifacts` store (plugins) or the local one in the data dir.
  const artifactStore =
    registry.list('artifacts')[0] ??
    new LocalArtifactStore(join(env.dataDir, 'artifacts'), { maxBytes: ARTIFACT_MAX_BYTES });
  const artifactService = db
    ? new ArtifactService({ repos: db.repos, store: artifactStore, ...(bus ? { events: bus } : {}), now })
    : undefined;
  // Staged uploads of large attachments (task VM-2106): streamed to disk, attached to a message by id.
  const uploadStore = artifactService ? new UploadStore({ dir: join(env.dataDir, 'uploads'), now }) : undefined;
  const attachmentSources = (actor: string): AttachmentSources =>
    uploadStore && artifactService
      ? {
          upload: (id) => uploadStore.get(id, actor),
          tempPath: (suffix) => uploadStore.tempPath(suffix),
          artifact: async (id) => uploadStore.stage(await artifactService.content(artifactService.load(id))),
        }
      : {};
  // CI-failure tasks carry the failing Actions job's log tail and highlights (VM-1382).
  if (db && bus) {
    const ciLogs = new CiLogAttacher({
      repos: db.repos,
      gitFor: projectGit,
      tasks: new TaskService({ db, events: bus }),
      artifacts: artifactService,
      redact: (text) => redactor.redactString(text),
      log: (msg, data) => app.log.warn(data ?? {}, msg),
    });
    const off = bus.subscribe((event) => ciLogs.onEvent(event));
    app.addHook('onClose', async () => void off());
  }
  // Backups (SPEC §15, task VM-6): only for a master with a database file in its data dir.
  const backups =
    db && env.dbPath !== ':memory:'
      ? new BackupService({
          dataDir: env.dataDir,
          sqlite: db.sqlite,
          globalConfig: () => db.repos.config.get()?.data as ConfigOverrides | undefined,
          vaultKey:
            env.masterKey || env.masterKeyFile
              ? 'external'
              : existsSync(join(env.dataDir, 'master.key'))
                ? 'data_dir'
                : 'none',
          dbPath: env.dbPath,
          version: VERSION,
          now,
        })
      : undefined;
  // Database maintenance (task VM-461): copies next to the other backups; an in-memory database gets none.
  const dbMaintenance = db
    ? new DbMaintenance({
        sqlite: db.sqlite,
        dbName: env.dbPath === ':memory:' ? 'vibemachine.db' : basename(env.dbPath),
        backupDir: dbMaintenanceDir ?? (env.dbPath === ':memory:' ? null : join(env.dataDir, 'backups')),
        repos: db.repos,
        redactor,
        ...(bus ? { events: bus } : {}),
        now,
      })
    : undefined;
  const jobs = db
    ? new JobService({
        db,
        now,
        redact: (text) => redactor.redactString(text),
        ...(bus ? { events: bus } : {}),
        onError: (err, job) => app.log.error({ err, job_id: job.id }, 'job bookkeeping failed'),
        // Pipeline runs (VM-988) and node updates (VM-1130) have queues of their own.
        kinds: { except: [PIPELINE_RUN_JOB, NODE_UPDATE_JOB] },
      })
    : undefined;
  // Pipeline runs (SPEC §17.45.5, task VM-988): `pipeline_run` jobs, at most `pipelines.max_parallel` at once.
  const pipelineJobs = db
    ? new JobService({
        db,
        now,
        redact: (text) => redactor.redactString(text),
        ...(bus ? { events: bus } : {}),
        onError: (err, job) => app.log.error({ err, job_id: job.id }, 'pipeline job bookkeeping failed'),
        kinds: { only: [PIPELINE_RUN_JOB] },
        concurrency: () =>
          resolveConfig({ global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides }).config.pipelines
            .max_parallel,
      })
    : undefined;
  if (jobs && pipelineJobs) jobs.addPeer(pipelineJobs);
  // Node updates (task VM-1130): a `node.update` waits up to 6 h for the node's runs to drain, 20 min for its update
  // offer and 10 min for its reconnect, all idle; in the main queue (one slot) gc, backups, image builds and tool jobs
  // waited behind it. One update at a time, as before.
  const nodeUpdateJobs = db
    ? new JobService({
        db,
        now,
        redact: (text) => redactor.redactString(text),
        ...(bus ? { events: bus } : {}),
        onError: (err, job) => app.log.error({ err, job_id: job.id }, 'node update job bookkeeping failed'),
        kinds: { only: [NODE_UPDATE_JOB] },
      })
    : undefined;
  if (jobs && nodeUpdateJobs) jobs.addPeer(nodeUpdateJobs);
  // Node resource history (task VM-310): heartbeats folded into 1m/15m buckets, pruned by the gc job.
  const nodeHistory = db ? new NodeResourceHistory({ repo: db.repos.nodeSamples, now }) : undefined;
  // The master's own memory (task VM-723): sampled every 15 s, also without an in-process node.
  const loopProbe = new EventLoopProbe();
  const masterHistory = db
    ? new MasterResourceHistory({
        repo: db.repos.masterSamples,
        sample: () => processMemory(realNodeProbe),
        withNode: env.role === 'master+node',
        // Event-loop delay and handles (VM-892), measured only while the history samples.
        loop: () => loopProbe.read(),
        now,
        onError: (err) => app.log.warn({ err }, 'master memory sample failed'),
      })
    : undefined;
  if (masterHistory && sampleMaster) {
    app.addHook('onReady', async () => {
      loopProbe.start();
      masterHistory.start();
    });
    app.addHook('onClose', async () => {
      await masterHistory.stop();
      loopProbe.stop();
    });
  }
  // Database statistics (task VM-1135): file, WAL and pages every minute, table sizes every 15 minutes.
  const dbStats = db
    ? new DbStatsService({
        sqlite: db.sqlite,
        // The file actually open (an injected test database is in memory whatever VIBEM_DB_PATH says).
        dbPath: db.sqlite.memory ? ':memory:' : db.sqlite.name,
        repo: db.repos.dbSamples,
        config: () => {
          try {
            return resolveConfig({ global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides }).config;
          } catch {
            return undefined;
          }
        },
        timing: db.timing,
        // Thresholds over N samples open and resolve health items (VM-1138).
        watch: new DbHealthWatch({
          health: new HealthItems({ repos: db.repos, ...(bus ? { events: bus } : {}), now }),
        }),
        now,
        onError: (err) => app.log.warn({ err }, 'database statistics sample failed'),
      })
    : undefined;
  // Account limit history for the Usage page (task VM-1008): sampled with the master's own history.
  const accountHistory = db
    ? new AccountHistory({
        repos: db.repos,
        now,
        // Runs in flight and the ready queue per account (VM-1808).
        // accountService is created further down; asked only when a report is made.
        outlook: (a) => accountService?.outlookInputs(a),
        onError: (err) => app.log.warn({ err }, 'account history sample failed'),
      })
    : undefined;
  if (accountHistory && sampleMaster) {
    app.addHook('onReady', async () => accountHistory.start());
    app.addHook('onClose', async () => accountHistory.stop());
  }
  if (dbStats && sampleMaster) {
    app.addHook('onReady', async () => dbStats.start());
    app.addHook('onClose', async () => dbStats.stop());
  }
  if (jobs && db) {
    jobs.register(
      'gc',
      // Transcript retention is built with the transcript service below; gc runs only after the app is ready.
      gcRunner(
        db.repos,
        now,
        artifactService,
        () => transcriptRetention,
        nodeHistory,
        masterHistory,
        dbStats,
        undefined,
        () =>
          memoryRetentionSweep({ repos: db.repos, now, ...(bus ? { events: bus } : {}) }, (fn) => db.transaction(fn)),
      ),
    );
    // Daily gc (retention of history, artifacts and transcripts, task VM-7): an hour after the start, then every day.
    let gcTimer: NodeJS.Timeout | undefined;
    const gcTick = () => {
      try {
        jobs.enqueue(
          { kind: 'gc', scope: 'global', key: null, max_attempts: 3, created_by: 'system' },
          { reuseActive: true },
        );
      } catch (err) {
        app.log.warn({ err }, 'daily gc not queued');
      }
    };
    app.addHook('onReady', async () => {
      gcTimer = setTimeout(() => {
        gcTick();
        gcTimer = setInterval(gcTick, GC_INTERVAL_MS);
        gcTimer.unref();
      }, GC_FIRST_MS);
      gcTimer.unref();
    });
    app.addHook('onClose', async () => clearTimeout(gcTimer));
    if (schedulerEnabled) {
      // Weekly fact review (VM-1764): hourly check (first 10 min after the start); one notice per project per week.
      const reviews = new MemoryReviewNotices({
        repos: db.repos,
        memory: new MemoryService({ db, now, ...(bus ? { events: bus } : {}) }),
        now,
        ...(bus ? { events: bus } : {}),
        uiUrl: () => {
          try {
            return (
              resolveConfig({ global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides }).config.notifications
                .ui_url ?? null
            );
          } catch {
            return null;
          }
        },
      });
      let reviewTimer: NodeJS.Timeout | undefined;
      const reviewTick = () => {
        try {
          reviews.tick();
        } catch (err) {
          app.log.warn({ err }, 'memory review notices failed');
        }
      };
      app.addHook('onReady', async () => {
        reviewTimer = setTimeout(() => {
          reviewTick();
          reviewTimer = setInterval(reviewTick, MEMORY_REVIEW_CHECK_MS);
          reviewTimer.unref();
        }, 10 * 60_000);
        reviewTimer.unref();
      });
      app.addHook('onClose', async () => clearTimeout(reviewTimer));
    }
    if (backups) {
      jobs.register('backup', backups.runner());
      // Scheduled backups (task VM-6): checked hourly (first 10 min after the start) against the newest backup's age,
      // so restarts neither skip nor repeat one.
      if (schedulerEnabled) {
        let backupTimer: NodeJS.Timeout | undefined;
        const backupTick = async () => {
          try {
            if (!(await backups.due())) return;
            jobs.enqueue(
              {
                kind: 'backup',
                scope: 'global',
                key: null,
                params: { trigger: 'scheduled' },
                max_attempts: 2,
                created_by: 'system',
              },
              { reuseActive: true },
            );
          } catch (err) {
            app.log.warn({ err }, 'scheduled backup not queued');
          }
        };
        app.addHook('onReady', async () => {
          backupTimer = setTimeout(() => {
            void backupTick();
            backupTimer = setInterval(() => void backupTick(), BACKUP_CHECK_MS);
            backupTimer.unref();
          }, BACKUP_FIRST_MS);
          backupTimer.unref();
        });
        app.addHook('onClose', async () => clearTimeout(backupTimer));
      }
    }
    app.addHook('onReady', async () => jobs.start());
    // Before the wait for requests in flight (VM-2415): a closing master starts no more jobs. Again at the end for a job
    // such a request started (`startNow`).
    app.addHook('preClose', async () => jobs.stop());
    app.addHook('onClose', async () => jobs.stop());
  }
  if (nodeUpdateJobs) {
    app.addHook('onReady', async () => nodeUpdateJobs.start());
    app.addHook('preClose', async () => nodeUpdateJobs.stop());
    app.addHook('onClose', async () => nodeUpdateJobs.stop());
  }
  app.decorate('jobs', jobs);
  // Inbox auto-resolve sweep (SPEC §17.24); the service is built with the routes below.
  let inboxService: InboxService | undefined;
  /** Chat requests (VM-994), built with the run routes below; the 'Needs me' queue (VM-1752) lists their pending ones. */
  let chatRequestsRef: ChatRequests | undefined;
  /** Auto mirror pushes after merges and pipeline-written refs (VM-1389: the pipeline git target reports to it). */
  let mirrorTriggersRef: MirrorTriggers | undefined;
  // The Telegram channel (task VM-842): the inbox asks it whether a chat turn from Telegram runs.
  let telegramRef: TelegramChannel | undefined;
  // Tasks filed by the mirror scan's "Fix and retry" (task VM-869); set once the task service exists below.
  let mirrorTaskService: TaskService | undefined;
  // SSH remotes (task 323): project deploy keys in the vault, host keys pinned on first connect.
  const deployKeys = secretVault ? new DeployKeys(secretVault) : undefined;
  const knownHosts = db
    ? new KnownHosts({
        repos: db.repos,
        ...(bus ? { events: bus } : {}),
        ask: ({ project_id, title, context }) =>
          queueMicrotask(() => {
            try {
              inboxService?.create(
                {
                  ...(project_id ? { project_id } : {}),
                  type: 'decision',
                  title,
                  context,
                  urgency: 'urgent',
                  options: [
                    { key: 'accept', label: 'Accept the new host key' },
                    { key: 'keep', label: 'Keep blocking' },
                  ],
                },
                null,
                { kind: 'controller', actor: 'system' },
              );
            } catch (err) {
              app.log.warn({ err }, 'host key item could not be created');
            }
          }),
        settle: (item) => {
          try {
            inboxService?.resolve(item, { kind: 'controller', actor: 'system' });
          } catch (err) {
            app.log.warn({ err }, 'host key item could not be closed');
          }
        },
        log: (msg) => app.log.warn(msg),
      })
    : undefined;
  if (bus && knownHosts && db) {
    const off = bus.subscribe((event) => {
      knownHosts.onEvent(event);
      // A node refused a changed host key: scan again, keep the new key pending and ask the owner (task 323).
      if (event.type !== 'run.ended') return;
      const run = (event.data as { run?: Run }).run;
      if (!run?.reason || !HOST_KEY_FAILURE.test(run.reason)) return;
      const remotes = db.repos.repos
        .list(run.project_id)
        .map((r) => r.remote)
        .filter((r) => sshRemote(r));
      for (const remote of remotes) void knownHosts.recheck(remote, run.project_id);
    });
    app.addHook('onClose', async () => void off());
  }
  // Gated actions (task 53): an owner approval with a configured gate_hooks.<gate> runs the hook as a master job.
  if (jobs && db) {
    jobs.register(
      GATE_ACTION_JOB,
      gateActionRunner({
        repos: db.repos,
        ...(secretVault ? { vault: secretVault } : {}),
        note: (item, text) => void inboxService?.message(item, text, 'system'),
        now,
      }),
    );
    if (bus) {
      const gateHooks = new GateHooks({
        repos: db.repos,
        jobs,
        // After the publishing transaction: the note is an event of its own.
        note: (item, text) => queueMicrotask(() => void inboxService?.message(item, text, 'system')),
      });
      const off = bus.subscribe((event) => gateHooks.onEvent(event));
      app.addHook('onClose', async () => void off());
    }
    // Periodic dependency vulnerability scan (task VM-1134, `security.vuln_scan`): one job per repo and period.
    jobs.register(
      VULN_SCAN_JOB,
      vulnScanRunner({
        repos: db.repos,
        git: gitProvider,
        gitFor: projectGit,
        ...(secretVault ? { vault: secretVault } : {}),
        cacheDir: join(env.dataDir, 'vuln-scan-cache'),
        trivyCache: join(env.dataDir, 'trivy-cache'),
        notice: (projectId, text) =>
          inboxService?.notice(projectId, { text }, { kind: 'controller', actor: 'system' }).id ?? null,
        fileTask: (projectId, input) => {
          const open = db.repos.tasks
            .list(projectId)
            .find((t) => t.title === input.title && !['done', 'cancelled'].includes(t.status));
          if (open) return open.key;
          return (
            mirrorTaskService?.create(
              projectId,
              { ...input, type: 'bug', labels: ['security', 'dependencies'] } as never,
              { kind: 'controller', actor: 'system' },
            ).key ?? null
          );
        },
      }),
    );
    {
      let vulnTimer: NodeJS.Timeout | undefined;
      const vulnTick = () => {
        try {
          queueVulnScans({ repos: db.repos, jobs }, now());
        } catch (err) {
          app.log.warn({ err }, 'vulnerability scans not queued');
        }
      };
      app.addHook('onReady', async () => {
        // First check 15 min after the start (not during a deploy's busy minutes), then hourly.
        vulnTimer = setTimeout(() => {
          vulnTick();
          vulnTimer = setInterval(vulnTick, 3_600_000);
          vulnTimer.unref();
        }, 15 * 60_000);
        vulnTimer.unref();
      });
      app.addHook('onClose', async () => clearTimeout(vulnTimer));
    }
    // Push-only mirror remotes (task 335): pushes are master jobs; auto pushes after merges go through push_public.
    jobs.register(
      MIRROR_PUSH_JOB,
      mirrorPushRunner({
        repos: db.repos,
        git: gitProvider,
        gitFor: projectGit,
        ...(secretVault ? { vault: secretVault } : {}),
        cacheDir: join(env.dataDir, 'mirror-cache'),
        ...(bus ? { events: bus } : {}),
        // SSH sources (VM-964): fetched over SSH with the repo's key on the master.
        ...(deployKeys && knownHosts
          ? {
              sshSource: (repo: Repo) => sshUpstreamOf(repo),
              ssh: {
                dir: join(env.dataDir, 'ssh-mirror'),
                onHostKeyFailure: (remote: string) => sshHostKeyFailure(remote),
              },
              // Their Git LFS server is the one `git-lfs-authenticate` names (VM-2967).
              lfs: new LfsUpstream((up, command) =>
                new SshBridge({
                  dir: join(env.dataDir, 'ssh-bridge'),
                  onHostKeyFailure: (remote) => sshHostKeyFailure(remote),
                }).run(up, command),
              ),
            }
          : {}),
      }),
    );
    if (bus) {
      const mirrors = (mirrorTriggersRef = new MirrorTriggers({
        repos: db.repos,
        jobs,
        ask: ({ project_id, title, context }) =>
          // After the publishing transaction (the item is an event of its own).
          queueMicrotask(() => {
            try {
              inboxService?.create(
                {
                  project_id,
                  type: 'approval',
                  gate: MIRROR_GATE,
                  title,
                  context,
                  options: [
                    { key: 'approve', label: 'Approve (push)' },
                    { key: 'reject', label: 'Reject' },
                  ],
                },
                null,
                { kind: 'controller', actor: 'system' },
              );
            } catch (err) {
              app.log.warn({ err }, 'mirror push approval could not be created');
            }
          }),
        // Pushes blocked by the pre-push scan (task VM-869): an owner-only item with the actions.
        block: ({ project_id, title, context }) =>
          queueMicrotask(() => {
            try {
              inboxService?.raiseInternalApproval({
                projectId: project_id,
                title,
                context,
                actor: 'system',
                gate: MIRROR_SCAN_GATE,
                options: MIRROR_SCAN_OPTIONS,
                urgency: 'urgent',
              });
            } catch (err) {
              app.log.warn({ err }, 'mirror scan item could not be created');
            }
          }),
        // A diverged mirror branch (task VM-1561): an owner-only item offering the reset.
        askReset: ({ project_id, title, context }) =>
          queueMicrotask(() => {
            try {
              inboxService?.raiseInternalApproval({
                projectId: project_id,
                title,
                context,
                actor: 'system',
                gate: MIRROR_RESET_GATE,
                options: MIRROR_RESET_OPTIONS,
              });
            } catch (err) {
              app.log.warn({ err }, 'mirror reset item could not be created');
            }
          }),
        fileTask: (projectId, input) =>
          mirrorTaskService?.create(
            projectId,
            { ...input, type: 'bug', priority: 1, labels: ['mirror-scan'] } as never,
            { kind: 'controller', actor: 'system' },
          ).key ?? '',
        allowFindings: (projectId, fingerprints) => {
          const project = db.repos.projects.get(projectId);
          if (!project || !configService) return;
          const current = mirrorScanConfig(db.repos, projectId).scan_allow;
          const next = [...new Set([...current, ...fingerprints])];
          configService.patchProject(project, { mirrors: { scan_allow: next } }, 'owner');
        },
        events: bus,
        health: new HealthItems({ repos: db.repos, events: bus, now }),
        log: (msg) => app.log.warn(msg),
      }));
      const off = bus.subscribe((event) => mirrors.onEvent(event));
      app.addHook('onClose', async () => void off());
    }
  }
  // Settings that name entities (tasks VM-120, VM-124: accounts, secrets, MCP servers, skills) are checked once the
  // services that know those names exist below (a `let`, so config patches during startup — the scheduler seed — run
  // before them without a reference check).
  let configRefs: () => ConfigRef[] = () => [];
  // Config (SPEC §5) with the danger switches of decision 51: password re-entry and an auto-revert sweep (task 319).
  const configService = db
    ? new ConfigService({
        db,
        now,
        // Run limits no online node fits are refused on save (task VM-117).
        checkRunLimits: (config) =>
          noNodeFits(
            db.repos.nodes.list().filter((n) => n.status !== 'unreachable'),
            runResources(config),
          ),
        refs: () => configRefs(),
        // Integration roles (VM-818): enabled integrations of the role's kind allowed for the project.
        ...(integrationService
          ? {
              checkIntegrationRoles: (before: JsonObject | null | undefined, next: JsonObject, projectId?: string) =>
                integrationService.checkRoles(before, next, projectId),
              // Run modes of ai integrations (VM-903): a mode pointed at a provider that does not serve it.
              checkModeProviders: (config: Config) => integrationService.modeProviderProblems(config),
              // The notify role switches delivery (VM-1354): its integrations become the layer's notification channels.
              rolePatch: (patch: JsonObject, effective: Config | null) =>
                withNotifyRole(patch, effective ?? undefined, (name) => db.repos.integrations.byName(name)),
            }
          : {}),
        // Danger mode's host node (task VM-471): by id or name.
        resolveNode: (ref) => {
          const n = db.repos.nodes.get(ref) ?? db.repos.nodes.list().find((x) => x.name === ref);
          return n ? { id: n.id, name: n.name } : null;
        },
        ...(inlineSecrets ? { inline: inlineSecrets } : {}),
        ...(env.schedulerLocked
          ? { envOverrides: { 'cluster.scheduler': { name: 'VIBEM_SCHEDULER_LOCK', value: 'off' } } }
          : {}),
        ...(bus ? { events: bus } : {}),
        ...(authService
          ? { verifyOwnerPassword: (pw: string, ip?: string) => authService.verifyPassword(pw, ip) }
          : {}),
      })
    : undefined;
  // `VIBEM_SCHEDULER` only seeds `cluster.scheduler` (task 530): written once while the global config does not set it;
  // from then on the Settings switch wins at runtime.
  if (configService && env.schedulerSeed && db) {
    const cluster = (db.repos.config.get()?.data ?? {}).cluster as { scheduler?: unknown } | undefined;
    if (cluster?.scheduler === undefined && env.schedulerSeed !== DEFAULT_CONFIG.cluster.scheduler) {
      configService.patchGlobal({ cluster: { scheduler: env.schedulerSeed } }, 'system');
    }
  }
  // A master that runs the skipped release or a newer one (VM-2125): the skip is spent, a later release notifies again.
  if (configService && releaseCheck) {
    try {
      const skipped = updatesConfig().skipped_version;
      if (skipped && !releaseCheck.skipped()) {
        configService.patchGlobal({ updates: { skipped_version: null } }, 'system');
      }
    } catch (err) {
      app.log.warn({ err }, 'updates: could not clear the skipped version');
    }
  }
  if (configService) {
    let dangerTimer: NodeJS.Timeout | undefined;
    app.addHook('onReady', async () => {
      dangerTimer = setInterval(() => {
        try {
          configService.revertExpiredDanger();
        } catch (err) {
          app.log.warn({ err }, 'danger switch auto-revert failed');
        }
        try {
          // Expired permission grants (task VM-900): removed and audited.
          configService.revertExpiredPermissions();
        } catch (err) {
          app.log.warn({ err }, 'permission expiry failed');
        }
      }, 30_000);
      dangerTimer.unref();
    });
    app.addHook('onClose', async () => clearInterval(dangerTimer));
  }
  app.addHook('onReady', async () => inboxService?.start());
  app.addHook('onClose', async () => inboxService?.stop());
  // Node registry: unreachable sweep on ready; node sockets closed on shutdown so nodes reconnect (SPEC §3.3).
  // Account registry (task 41): selection, session env of vault credentials, state from transcripts.
  const accountService = db
    ? new AccountService({
        db,
        repos: db.repos,
        now,
        ...(secretVault ? { vault: secretVault } : {}),
        ...(bus ? { events: bus } : {}),
        keyCheck: (provider, key) => checkApiKey(provider, key, { fetch: providerFetch }),
      })
    : undefined;
  // Limit pacing (VM-1809): why a project's dev runs are paced near an account window's limit, with `limits.pacing` on.
  const pacingHold =
    db && accountService
      ? (projectId: string): string | null => {
          const project = db.repos.projects.get(projectId);
          if (!project) return null;
          const on = resolveConfig({
            global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides,
            project: (project.config_overrides ?? {}) as ConfigOverrides,
          }).config.limits.pacing;
          return on ? (accountService.pacing(projectId)?.reason ?? null) : null;
        }
      : undefined;
  const pacingOpt = pacingHold ? { pacingHold } : {};
  if (accountService) {
    // Usage window counters summed again from the usage buckets at start (VM-1163): heals a counter that lost usage.
    app.addHook('onReady', async () => {
      try {
        const changed = accountService.resyncWindows();
        if (changed.length)
          app.log.info({ accounts: changed }, 'account usage windows summed again from usage buckets');
      } catch (err) {
        app.log.warn({ err }, 'account usage window resync failed');
      }
    });
  }
  // Claude and Codex accounts as AI integrations (VM-824): Test and health report on the account.
  if (db) {
    for (const provider of ['claude', 'codex'] as const) {
      registry.registerBuiltin(
        'adapter',
        new AccountIntegrationAdapter(provider, {
          account: (id) => db.repos.accounts.get(id),
          ...(providerFetch ? { fetch: providerFetch } : {}),
          ...(accountService
            ? {
                refused: (id, reason, key) => accountService.recordRefusedKey(id, reason, key),
                accepted: (id, key) => accountService.markChecked(id, key),
              }
            : {}),
        }),
      );
    }
  }
  // Usage per run, project and account (task 157); the account's rolling windows too (task 50).
  // Budget limits (task 55): per-run and daily budgets checked after every usage event and before scheduling; the
  // inbox and the run service it needs are created further down.
  const budgetMonitor = db
    ? new BudgetMonitor({
        repos: db.repos,
        ...(bus ? { events: bus } : {}),
        stopRun: async (run, reason) => {
          if (!runService) return;
          // A soft stop (VM-1656): the run gets 2 minutes to commit and hand off.
          await runService.softStop(run, 'budget', 'system', reason);
        },
        now,
        log: (msg, data) => app.log.warn(data ?? {}, msg),
      })
    : undefined;
  if (budgetMonitor && bus) {
    const off = bus.subscribe((event) => budgetMonitor.onEvent(event));
    app.addHook('onClose', async () => void off());
  }
  // Task cost and its outlier notice (VM-1748): each ended work run checks its tasks.
  const taskCosts = db
    ? new TaskCostService({
        repos: db.repos,
        transaction: db.transaction,
        ...(bus ? { events: bus } : {}),
        now,
        log: (msg, data) => app.log.warn(data ?? {}, msg),
      })
    : undefined;
  if (taskCosts && bus) {
    const off = bus.subscribe((event) => taskCosts.onEvent(event));
    app.addHook('onClose', async () => void off());
  }
  const usageService = db
    ? new UsageService({
        repos: db.repos,
        ...(accountService ? { accounts: accountService } : {}),
        ...(budgetMonitor ? { afterRecord: (run: Run) => budgetMonitor.check(run) } : {}),
        now,
      })
    : undefined;
  // Writes through /integrations reach the legacy records once the integrations migration is applied (VM-819).
  if (db && integrationService && legacyMirrorActive?.()) {
    legacyBridgeRef = legacyBridge({
      db,
      ...(accountService ? { accounts: accountService } : {}),
      ...(gitProviders ? { git: gitProviders } : {}),
      now,
    });
    integrationService.setLegacyBridge(legacyBridgeRef);
  }
  const transcriptStore = transcripts ?? new MemoryTranscriptStore();
  const transcriptService = db
    ? new TranscriptService({
        repos: db.repos,
        ...(usageService ? { usage: usageService } : {}),
        ...(accountService ? { accounts: accountService } : {}),
        store: transcriptStore,
        ...(bus ? { events: bus } : {}),
        redact: (text) => redactor.redactString(text),
        health: new HealthItems({ repos: db.repos, ...(bus ? { events: bus } : {}), now }),
        log: (msg, data) => app.log.warn(data ?? {}, msg),
      })
    : undefined;
  app.decorate('transcripts', transcriptService);
  // Transcript retention (task VM-7), run by the gc job; provider sessions are deleted through the node service.
  const transcriptRetention = db
    ? new TranscriptRetention({
        repos: db.repos,
        store: transcriptStore,
        ...(transcriptService
          ? {
              backfill: (id: string) => transcriptService.indexRun(id),
              redaction: storedRedaction(db.sqlite, (id) => transcriptService.redactStored(id), now),
            }
          : {}),
        sessions: {
          prune: (nodeId: string, sessions: readonly ProviderSession[]) =>
            nodeService ? nodeService.pruneSessions(nodeId, sessions) : Promise.resolve([]),
        },
        log: (msg) => app.log.warn(msg),
      })
    : undefined;
  // Built-in MCP servers of the run image (SPEC §13): inserted when missing, owner edits kept.
  if (db) seedMcpCatalog(db.repos);
  // Skills library (SPEC §13.2, task 145): stamped on runs, delivered through run.start.
  const skillService = db
    ? new SkillService({ repos: db.repos, transaction: db.transaction, ...(bus ? { events: bus } : {}) })
    : undefined;
  const mcpService = db
    ? new McpService({
        repos: db.repos,
        ...(integrationMcp ? { generated: integrationMcp } : {}),
        repoHost: (projectId) => projectGit.forProject(projectId)?.name,
        allowInsecureSecrets: env.nodeSecretsInsecure === true,
        now,
        ...(secretVault ? { vault: secretVault } : {}),
        ...(inlineSecrets ? { inline: inlineSecrets } : {}),
        ...(bus ? { events: bus } : {}),
      })
    : undefined;
  if (db) {
    // The registry's references (CONFIG_REFS) with the names that exist now. Lenient on scope: a name counts when an
    // entity of that name exists anywhere (project-scoped MCP servers/skills/secrets included).
    const known: Record<ConfigRefKind, (projectId?: string) => ReadonlySet<string>> = {
      account: () => new Set(db.repos.accounts.list().map((a) => a.name)),
      secret: () => new Set((secretVault?.list() ?? []).map((x) => x.name)),
      mcp: () => new Set(db.repos.mcpCatalog.list().map((m) => m.name)),
      skill: (projectId) =>
        new Set((skillService?.list(projectId ? { project: projectId } : {}, null) ?? []).map((k) => k.name)),
      project: () => new Set(db.repos.projects.list().map((p) => p.slug)),
      // Notification targets (VM-1352): the built-in channels and the notify integrations the owner added.
      notify: () =>
        new Set<string>([
          ...NOTIFICATION_CHANNELS,
          ...db.repos.integrations
            .list()
            .filter(addedNotify)
            .map((r) => r.name),
        ]),
    };
    configRefs = () => CONFIG_REFS.map((r) => ({ ...r, known: known[r.kind] }));
  }
  if (inlineSecrets && db) {
    // Secret-name settings (Telegram bot token, ntfy token…) in the global layer and every project's overrides.
    inlineSecrets.addSource(
      function* () {
        const layers: [string, unknown][] = [['global', db.repos.config.get()?.data]];
        for (const p of db.repos.projects.list()) layers.push([`project:${p.slug}`, p.config_overrides]);
        for (const [layer, data] of layers) {
          for (const path of secretSettingPaths(data)) {
            const secret = valueAtPath(data, path);
            if (typeof secret !== 'string' || !secret) continue;
            const what = path.startsWith('gate_hooks.')
              ? `gate hook ${path.split('.')[1]}`
              : `setting ${SETTINGS_META[path]?.label ?? path}`;
            const label = `${what}${layer === 'global' ? '' : ` (${layer.slice(8)})`}`;
            yield { secret, kind: 'setting', id: layer === 'global' ? path : `${layer}:${path}`, label };
          }
        }
      },
      (from, to) => void renameInConfig(db.repos, swapSecretSettings(from, to)),
    );
    // Repo credentials and mirror credentials (task VM-68).
    inlineSecrets.addSource(
      function* () {
        for (const p of db.repos.projects.list()) {
          for (const r of db.repos.repos.list(p.id)) {
            const id = `${p.slug}/${r.name}`;
            if (r.credential) yield { secret: r.credential, kind: 'repo', id, label: `repo ${id}` };
            for (const m of r.mirrors) {
              if (m.credential) {
                yield {
                  secret: m.credential,
                  kind: 'repo_mirror',
                  id: `${id}/${m.name}`,
                  label: `mirror ${m.name} of ${id}`,
                };
              }
            }
          }
        }
      },
      (from, to) => {
        for (const r of db.repos.repos.listAll()) {
          const mirrors = r.mirrors.some((m) => m.credential === from);
          if (r.credential !== from && !mirrors) continue;
          db.repos.repos.update(r.id, {
            ...(r.credential === from ? { credential: to } : {}),
            ...(mirrors
              ? { mirrors: r.mirrors.map((m) => (m.credential === from ? { ...m, credential: to } : m)) }
              : {}),
          });
        }
      },
    );
    // Webhook signing secrets of automation rules (task VM-82).
    inlineSecrets.addSource(
      function* () {
        for (const a of db.repos.automations.list()) {
          if (a.then.kind === 'webhook' && a.then.secret) {
            yield { secret: a.then.secret, kind: 'automation', id: a.id, label: `automation ${a.name}` };
          }
        }
      },
      (from, to) => {
        for (const a of db.repos.automations.list()) {
          if (a.then.kind === 'webhook' && a.then.secret === from) {
            db.repos.automations.update(a.id, { then: { ...a.then, secret: to } });
          }
        }
      },
    );
    inlineSecrets.addSource(
      function* () {
        for (const m of db.repos.mcpCatalog.list()) {
          for (const secret of mcpSecretRefs([m])) {
            yield { secret, kind: 'mcp_server', id: m.name, label: `MCP server ${m.name}` };
          }
        }
      },
      (from, to) => {
        for (const m of db.repos.mcpCatalog.list()) {
          if (!mcpSecretRefs([m]).includes(from)) continue;
          db.repos.mcpCatalog.update(m.name, {
            env: renameMcpSecretRefs(m.env, from, to),
            headers: renameMcpSecretRefs(m.headers, from, to),
          });
        }
      },
    );
    // Pipelines (task VM-2190): step credentials, secret headers, `secrets` and webhook trigger keys.
    inlineSecrets.addSource(
      () => pipelineSecretUses(db.repos.pipelines.list(), (id) => db.repos.projects.get(id)?.slug, renamedSecret),
      (from, to) => {
        for (const p of db.repos.pipelines.list()) {
          const next = renamePipelineSecret(p, from, to);
          if (next) db.repos.pipelines.update(p.id, next);
        }
      },
      () => db.repos.pipelines.list().flatMap(pipelineExternalRefs),
    );
    // Test devices (VM-3120).
    inlineSecrets.addSource(
      function* () {
        for (const d of db.repos.testDevices.list()) {
          if (!d.credential) continue;
          yield { secret: d.credential, kind: 'test_device', id: d.id, label: `test device ${d.name}` };
        }
      },
      (from, to) => {
        for (const d of db.repos.testDevices.list()) {
          if (d.credential === from) db.repos.testDevices.update(d.id, { credential: to });
        }
      },
    );
    // Node env vars (VM-1221, VM-2445); their external refs follow a rename of their integration (VM-2322).
    inlineSecrets.addSource(
      function* () {
        for (const n of db.repos.nodes.list()) {
          for (const e of n.env ?? []) {
            if (!e.secret || parseExternalSecretRef(e.secret)) continue;
            yield {
              secret: e.secret,
              kind: 'node_env',
              id: `${n.name}/${e.name}`,
              label: `env ${e.name} of node ${n.name}`,
            };
          }
        }
      },
      (from, to) => {
        for (const n of db.repos.nodes.list()) {
          if (!n.env?.some((e) => e.secret === from)) continue;
          db.repos.nodes.update(n.id, { env: n.env.map((e) => (e.secret === from ? { ...e, secret: to } : e)) });
        }
      },
      () => db.repos.nodes.list().flatMap((n) => (n.env ?? []).flatMap((e) => (e.secret ? [e.secret] : []))),
    );
  }
  // Automation scripts (task 356): built once the node service exists; the session secrets and the automation service
  // reach them lazily.
  let nodeScripts: NodeScripts | undefined;
  const buildService = db
    ? new BuildService({ db, store: artifactStore, log: logger, ...(bus ? { events: bus } : {}) })
    : undefined;
  // Workspace terminals (task 481) fetch git credentials like scripts; the service is built with the routes.
  let terminalService: TerminalService | undefined;
  /** Salvage of lost runs by restarted nodes (task VM-155); built once the run dispatcher exists. */
  let runSalvage: RunSalvage | undefined;
  // Test devices (task VM-3120), and the devices discovered on nodes (task 518).
  const holdsDevices = (runId: string) => {
    const run = db?.repos.runs.get(runId);
    return !!run && !ENDED_RUN_STATUSES.has(run.status);
  };
  const testDevices = db
    ? new TestDeviceService({
        repos: db.repos,
        now,
        ...(bus ? { events: bus } : {}),
        runActive: holdsDevices,
        ...(secretVault ? { vault: secretVault } : {}),
        ...(inlineSecrets ? { inline: inlineSecrets } : {}),
        log: (msg, data) => app.log.warn(data, msg),
      })
    : undefined;
  if (testDevices) {
    const round = () =>
      void testDevices.tick().catch((err: unknown) => app.log.warn({ err }, 'checking the test devices failed'));
    let timer: NodeJS.Timeout | undefined;
    app.addHook('onReady', async () => {
      round();
      timer = setInterval(round, TEST_DEVICE_CHECK_MS);
      timer.unref();
    });
    app.addHook('onClose', async () => clearInterval(timer));
  }
  const deviceService = db
    ? new DeviceService({
        repos: db.repos,
        now,
        ...(bus ? { events: bus } : {}),
        ...(testDevices ? { testDevices } : {}),
        runActive: holdsDevices,
      })
    : undefined;
  // Limits refresh probes (task 541); built once the node service exists, read lazily by its secrets hook.
  let accountProbes: AccountProbes | undefined;
  let setupTokens: SetupTokens | undefined;
  // The node agents' own logs (task VM-470): stored redacted, 500 lines / 24 h per node.
  const nodeLogService = db
    ? new NodeLogService({ repo: db.repos.nodeLogs, redact: (text) => redactor.redactString(text), now })
    : undefined;
  const nodeService =
    db && tokenService
      ? new NodeService({
          db,
          tokens: tokenService,
          now,
          ...(nodeLogService ? { nodeLogs: nodeLogService } : {}),
          registryCaHost: () => registryServiceRef?.builtinHost() ?? null,
          mountForbidden: [env.dataDir],
          ...(env.nodeLostAfterMs ? { lostAfterMs: env.nodeLostAfterMs } : {}),
          ...(accountService ? { accounts: accountService } : {}),
          ...(deviceService ? { devices: deviceService } : {}),
          ...(transcriptService ? { transcripts: transcriptService } : {}),
          ...(bus ? { events: bus } : {}),
          // Large attachments stream from the artifact store into the run's workspace (task VM-2106): a file of the
          // run's own messages or of one of its tasks, only for a run placed on the asking node.
          ...(artifactService && db
            ? {
                attachmentContent: async (nodeId: string, runId: string, artifactId: string) => {
                  // A pipeline step's input builds (VM-3142): the script's id takes the run's place.
                  if (nodeScripts?.mayFetch(nodeId, runId, artifactId)) {
                    const file = db.repos.artifacts.get(artifactId);
                    if (!file) throw HttpError.notFound('the file of the build was removed');
                    return artifactService.content(file);
                  }
                  const run = db.repos.runs.get(runId);
                  if (!run || run.node_id !== nodeId) throw HttpError.notFound('run not found on this node');
                  const a = db.repos.artifacts.get(artifactId);
                  const ofRun = a?.run_id === run.id;
                  const ofTask = a && a.run_id === null && a.task_ids.some((t) => run.task_ids.includes(t));
                  if (!a || (!ofRun && !ofTask)) throw HttpError.notFound('attachment not found for this run');
                  return artifactService.content(a);
                },
              }
            : {}),
          ...(secretVault
            ? {
                // Node env vars backed by an external secret ref (VM-1221) must name an existing secrets integration.
                secretRefProblem: (ref: string) => secretVault.refProblem(ref),
                sessionSecrets: (() => {
                  // SSH remotes (VM-963): the deploy key and pinned host keys stay on the master. The node gets its own
                  // proxy token (node-only, never in the container) and fetches/pushes the session's SSH repos through
                  // the master's git proxy (post-run push, push on demand, salvage, terminal pushes); merges run on
                  // the master (`masterSshMerge`).
                  const sshSource = (run: { id: string; project_id: string }): Record<string, string> => {
                    const project = db.repos.projects.get(run.project_id);
                    if (!project || !gitReadProxy) return {};
                    const sshRepos = deployKeys
                      ? db.repos.repos.list(project.id).filter((r) => sshRemote(r.remote))
                      : [];
                    // The provider's credential expires within a session (a GitHub App, VM-1355): its https repos go
                    // through the proxy too, which reads the credential per request.
                    let viaProxy: string[];
                    try {
                      viaProxy = db.repos.repos
                        .list(project.id)
                        .flatMap((r) => nodeProxyRepos([r], repoGit(projectGit, r)));
                    } catch {
                      viaProxy = [];
                    }
                    if (sshRepos.length === 0 && viaProxy.length === 0) return {};
                    // Repos with their own vault key (VM-833) need no deploy key.
                    if (deployKeys && sshRepos.some((r) => !r.credential)) deployKeys.ensure(project);
                    const own = db.repos.runs.get(run.id);
                    // The branch the node may push: the run's own, a workspace terminal's (task 481); scripts read only.
                    const branch = own
                      ? runBranch(
                          own,
                          db.repos.repos.list(project.id).find((r) => r.role === 'workspace'),
                        )
                      : terminalService?.sessionTarget(run.id)
                        ? `vibem/term-${run.id.toLowerCase()}`
                        : undefined;
                    const { token } = gitReadProxy.issueNode(
                      run.id,
                      project.id,
                      branch && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch) ? { branch } : undefined,
                    );
                    return {
                      [NODE_PROXY_TOKEN_ENV]: token,
                      [NODE_PROXY_ENV]: READ_PROXY_PREFIX,
                      ...(viaProxy.length ? { [NODE_PROXY_REPOS_ENV]: viaProxy.join(',') } : {}),
                    };
                  };
                  // Credentials of generic remotes (node-only, task 332).
                  const remoteSource = (run: { id: string; project_id: string }): Record<string, string> =>
                    remoteCredentialsEnv(db.repos.repos.list(run.project_id), secretVault, (repo, message) =>
                      app.log.warn({ run_id: run.id, repo }, `repo credential unavailable: ${message}`),
                    );
                  const sessions = new SessionSecrets({
                    // A lost run its restarted node salvages (task VM-155): git credentials only.
                    salvage: () => runSalvage,
                    salvageSources: [(run) => runSalvage?.sessionEnv(run.id) ?? {}, sshSource, remoteSource],
                    repos: db.repos,
                    vault: secretVault,
                    scripts: () => ({
                      sessionTarget: (id: string) =>
                        nodeScripts?.sessionTarget(id) ?? terminalService?.sessionTarget(id) ?? null,
                    }),
                    ...(bus ? { events: bus } : {}),
                    allowInsecure: env.nodeSecretsInsecure === true,
                    // Test devices (VM-3120): their credentials go to the run holding the device only.
                    ...(testDevices ? { withheld: () => testDevices.credentialNames() } : {}),
                    // Vault secrets referenced by the run's MCP servers (`{{secret:NAME}}`, task 136).
                    sources: [
                      (run: { id: string }): Record<string, string> => testDevices?.sessionEnv(run.id) ?? {},
                      // Node env vars backed by vault secrets (task VM-135): only secrets scoped to the run's project.
                      (run: { id: string; project_id: string; node_id: string }): Record<string, string> => {
                        const r = db.repos.runs.get(run.id);
                        const node = r ? db.repos.nodes.get(run.node_id) : undefined;
                        if (!r || !node?.env?.some((e) => e.secret)) return {};
                        const project = db.repos.projects.get(r.project_id);
                        const out: Record<string, string> = {};
                        const { secret_env } = runNodeMounts(node, {
                          projectId: r.project_id,
                          projectSlug: project?.slug,
                          mode: configModeOf(r.mode),
                        });
                        for (const e of secret_env) {
                          try {
                            out[e.name] = secretVault.reveal(e.secret, { projectId: r.project_id });
                          } catch (err) {
                            app.log.warn(
                              { run_id: r.id, env: e.name, secret: e.secret, err: (err as Error).message },
                              'node env secret not delivered',
                            );
                          }
                        }
                        return out;
                      },
                      ...(mcpService
                        ? [
                            (run: { id: string }) => {
                              const r = db.repos.runs.get(run.id);
                              return r ? mcpService.sessionSecrets(r) : {};
                            },
                          ]
                        : []),
                      // Run token and identity (task 268); `runDispatcher` exists by the time a node asks.
                      // An automation script (no run row, task 356) gets only its git credentials, no run token.
                      (run: {
                        id: string;
                        project_id: string;
                        node_id: string;
                        adopt?: boolean;
                      }): Record<string, string> =>
                        !db.repos.runs.get(run.id)
                          ? { ...nodeScripts?.sessionEnv(run.id), ...terminalService?.sessionEnv(run.id) }
                          : runDispatcher
                            ? runDispatcher.sessionEnv(run)
                            : {},
                      sshSource,
                      remoteSource,
                      // The master's run image (task VM-298) and the project's run image (VM-302) through the
                      // registry: Docker runs on protocol-31 nodes get the project's registry access node-only, so a
                      // node pulls what it lacks and shares the project images it builds.
                      (run: { id: string; project_id: string; node_id: string }): Record<string, string> => {
                        const r = db.repos.runs.get(run.id);
                        const project = r && r.runtime !== 'host' ? db.repos.projects.get(r.project_id) : undefined;
                        if (!project || !registryServiceRef) return {};
                        if ((nodeService?.protocolOf(run.node_id) ?? 0) < REGISTRY_IMAGES_PROTOCOL) return {};
                        const { access } = registryServiceRef.imageAccess(project);
                        return access ? { [REGISTRY_AUTH_ENV]: JSON.stringify(access) } : {};
                      },
                      // Provider auth of the run's account (vault-backed accounts, task 41).
                      ...(accountService
                        ? [
                            (run: { id: string; adopt?: boolean }) => {
                              const r = db.repos.runs.get(run.id);
                              return r ? accountService.sessionEnv(r, { adopt: run.adopt === true }) : {};
                            },
                          ]
                        : []),
                    ],
                  });
                  return (nodeId: string, runId: string, channel: NodeChannelInfo, opts?: { adopt?: boolean }) => {
                    // A restarted node re-adopts a running run (VM-1661): the env without a new run token or MCP
                    // tokens (the session keeps its own), after the same checks as a start.
                    if (opts?.adopt) return sessions.forRun(nodeId, runId, channel, { adopt: true });
                    // A limits refresh of an account (task 541): only that account's credential.
                    if (accountProbes?.has(runId)) return accountProbes.sessionEnv(nodeId, runId, channel);
                    // A workspace terminal a restarted node salvages (task 498) gets fresh git tokens first.
                    // A lost run a restarted node salvages (task VM-155) gets fresh git tokens first too.
                    const salvage = !db.repos.runs.get(runId)
                      ? !terminalService?.sessionTarget(runId)
                        ? terminalService?.adopt(runId, nodeId)
                        : undefined
                      : runSalvage?.adopt(runId, nodeId);
                    // Per-run MCP tokens (VM-1205) are minted after the checks of `forRun` passed.
                    const withTokens = async (env: Record<string, string>) =>
                      mcpRunTokens && db.repos.runs.get(runId)
                        ? { ...env, ...(await mcpRunTokens.forRun(runId)) }
                        : env;
                    // External secret refs of the run's MCP servers (VM-1217) and of the node's env vars (VM-1221)
                    // are read first (async, the run's project scope), so the sync sources of `forRun` find them;
                    // one that fails is left out (logged), never served stale.
                    const row = db.repos.runs.get(runId);
                    if (!salvage && row && row.node_id === nodeId) {
                      const node = db.repos.nodes.get(nodeId);
                      // Only the env vars this run gets (their scope), as the node env source below delivers them.
                      const envRefs = node?.env?.some((e) => e.secret)
                        ? runNodeMounts(node, {
                            projectId: row.project_id,
                            projectSlug: db.repos.projects.get(row.project_id)?.slug,
                            mode: configModeOf(row.mode),
                          })
                            .secret_env.map((e) => e.secret)
                            .filter((ref) => parseExternalSecretRef(ref) !== null)
                        : [];
                      return Promise.all([
                        mcpService ? mcpService.warmSessionSecrets(row) : [],
                        Promise.all(
                          [...new Set(envRefs)].map((ref) =>
                            secretVault.resolve(ref, { projectId: row.project_id }).then(
                              () => [],
                              (err: unknown) => [{ ref, error: err instanceof Error ? err.message : String(err) }],
                            ),
                          ),
                        ).then((l) => l.flat()),
                      ]).then(([mcpFailed, envFailed]) => {
                        for (const f of [...mcpFailed, ...envFailed]) {
                          app.log.warn({ run_id: runId, ref: f.ref, err: f.error }, 'secret ref not delivered');
                        }
                        return withTokens(sessions.forRun(nodeId, runId, channel));
                      });
                    }
                    return salvage
                      ? salvage.then(() => sessions.forRun(nodeId, runId, channel))
                      : withTokens(sessions.forRun(nodeId, runId, channel));
                  };
                })(),
              }
            : {}),
          onError: (err) => app.log.error({ err }, 'node channel error'),
          onRejected: (entry) => app.log.warn(entry, 'rejected node message'),
        })
      : undefined;
  // stdio MCP servers of integrations run in node sidecars (VM-1058); integration writes stop the ones switched off.
  if (integrationMcp && nodeService) {
    integrationMcp.attachSidecars({
      nodes: () => nodeService.mcpSidecarNodes(env.nodeSecretsInsecure === true),
      send: (nodeId, spec, message, timeoutMs) => nodeService.mcpSidecar(nodeId, spec, message, timeoutMs),
      stop: (nodeId, key) => nodeService.mcpSidecarStop(nodeId, key),
    });
    if (bus) {
      const off = bus.subscribe((event) => {
        // Integration events travel as `activity` envelopes carrying the stored row.
        const type = event.type === 'activity' ? (event.data as { type?: unknown }).type : event.type;
        if (type === 'integration.updated' || type === 'integration.deleted') {
          void integrationMcp.syncSidecars().catch(() => undefined);
        }
      });
      app.addHook('onClose', async () => void off());
    }
  }
  // The login checks (VM-2208) answer the owner's "Check login" (VM-2209) on every master; the periodic pass only with
  // `accountLoginCheck`.
  let accountLoginChecks: AccountLoginChecks | undefined;
  if (accountService && nodeService) {
    accountLoginChecks = new AccountLoginChecks({
      accounts: accountService,
      nodes: {
        canCheckAccountAuth: (id) => nodeService.canCheckAccountAuth(id),
        accountAuthCheck: (id, account) => nodeService.accountAuthCheck(id, account),
        name: (id) => db?.repos.nodes.get(id)?.name,
      },
      ...(providerFetch ? { fetch: providerFetch } : {}),
      now,
      log: (msg, data) => app.log.warn(data ?? {}, msg),
    });
  }
  if (accountLoginChecks && accountLoginCheck) {
    const loginChecks = accountLoginChecks;
    let loginTimer: NodeJS.Timeout | undefined;
    const loginTick = () =>
      void loginChecks.pass().catch((err: unknown) => app.log.warn({ err }, 'account login check failed'));
    app.addHook('onReady', async () => {
      loginTimer = setTimeout(() => {
        loginTick();
        loginTimer = setInterval(loginTick, LOGIN_CHECK_INTERVAL_MS);
        loginTimer.unref();
      }, LOGIN_CHECK_FIRST_MS);
      loginTimer.unref();
    });
    app.addHook('onClose', async () => clearInterval(loginTimer));
  }
  // The provider's Claude models for the pickers (VM-2218), read daily with an API-key account.
  const providerModels = accountService
    ? new ProviderModels({
        accounts: accountService,
        ...(modelListFile ? { store: fileModelListStore(modelListFile) } : {}),
        ...(providerFetch ? { fetch: providerFetch } : {}),
        now,
        log: (msg, data) => app.log.warn(data ?? {}, msg),
      })
    : undefined;
  if (providerModels && modelListCheck) {
    let modelTimer: NodeJS.Timeout | undefined;
    const modelTick = () =>
      void providerModels.refresh().catch((err: unknown) => app.log.warn({ err }, 'provider model list failed'));
    app.addHook('onReady', async () => {
      modelTimer = setTimeout(() => {
        modelTick();
        modelTimer = setInterval(modelTick, MODEL_LIST_TICK_MS);
        modelTimer.unref();
      }, MODEL_LIST_FIRST_MS);
      modelTimer.unref();
    });
    app.addHook('onClose', async () => clearInterval(modelTimer));
  }
  if (accountService && nodeService) {
    accountProbes = new AccountProbes({
      accounts: accountService,
      nodes: nodeService,
      ...(bus ? { events: bus } : {}),
      allowInsecure: env.nodeSecretsInsecure === true,
    });
    setupTokens = new SetupTokens({
      accounts: accountService,
      nodes: nodeService,
      ...(bus ? { events: bus } : {}),
      allowInsecure: env.nodeSecretsInsecure === true,
    });
  }
  const orphans =
    db && nodeService
      ? new OrphanTracker({
          repos: db.repos,
          nodes: nodeService,
          ...(bus ? { events: bus } : {}),
          now,
          log: (msg, data) => app.log.warn(data ?? {}, msg),
        })
      : undefined;
  if (nodeService) nodeService.orphans = orphans;
  // Parallel lanes (SPEC §17.35, tasks 474/475): one service for the API, runs, next-task scopes and the scheduler.
  const laneService: LaneService | undefined = db
    ? new LaneService({
        db,
        now,
        ...(bus ? { events: bus } : {}),
        config: (project) =>
          resolveConfig({
            global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides,
            project: (project.config_overrides ?? {}) as ConfigOverrides,
          }).config,
        // Why a lane run would find nothing (VM-505): the same selection its `vibem next` uses.
        idleReason: (lane): string | null => {
          const next: { task: unknown; reason?: string } = new TaskService({ db, laneScope, ...pacingOpt }).next(
            lane.project_id,
            'dev',
            {
              lane: lane.id,
              explain: true,
            },
          );
          return next.task ? null : (next.reason ?? 'no actionable dev task in this lane');
        },
      })
    : undefined;
  const laneScope = (projectId: string, lane: string | null): ReturnType<LaneService['scope']> =>
    laneService?.scope(projectId, lane);
  const pausedLanes = (projectId: string): string | null => laneService?.pausedSummary(projectId) ?? null;
  // Run summaries and handoffs after every run (task 54).
  let runbooksRef: RunbookService | undefined;
  const runSummaries = db
    ? new RunSummaries({
        repos: db.repos,
        // A runbook's run gets `runbook`, `runbook:<name>` on its summary (task 456; the service exists further down).
        extraTags: (run) => runbooksRef?.tagsFor(run) ?? [],
        memory: new MemoryService({
          db,
          git: gitProvider,
          gitFor: projectGit,
          identity: (projectId) => projectConfigOf(db.repos, projectId).git.identity,
          ...(bus ? { events: bus } : {}),
        }),
        tasks: new TaskService({ db, ...(bus ? { events: bus } : {}) }),
        ...(transcriptService ? { transcriptTail: (id: string, n: number) => transcriptService.tail(id, n) } : {}),
        ...(bus ? { events: bus } : {}),
        // The node's changed paths of the run (task VM-170; the dispatcher exists further down).
        changedPaths: (id: string) => runDispatcher?.takeChangedPaths(id),
      })
    : undefined;
  // Usage-limit policy (task 50): wait past max_hours / ask / owner-chosen fallback.
  const limitPolicy = db
    ? new LimitPolicy({
        repos: db.repos,
        ...(bus ? { events: bus } : {}),
        ...(accountService
          ? {
              servesMode: (account: Account, mode: Run['mode']) =>
                accountService.servesMode(account, configModeOf(mode)),
            }
          : {}),
        now,
      })
    : undefined;
  // Progress and stall detection after every run (task 49); the inbox item is created once the inbox exists.
  const stallMonitor = db
    ? new StallMonitor({
        repos: db.repos,
        ...(bus ? { events: bus } : {}),
        createItem: (input) => {
          if (!inboxService) throw new Error('inbox not ready');
          return inboxService.create(input, null, { kind: 'controller', actor: 'system' });
        },
        now,
      })
    : undefined;
  // The runs' system logs (task VM-54): lifecycle steps of the master and the nodes, redacted.
  const runLog = db
    ? new RunLogService({
        repos: db.repos,
        ...(bus ? { events: bus } : {}),
        redact: (text) => redactor.redactString(text),
        now,
      })
    : undefined;
  // A change of a run limit while runs go (task VM-171): a line in their system log, their deadline unchanged.
  if (db && runLog && bus) {
    const drift = new LimitDrift({ repos: db.repos, runLog, now });
    const off = bus.subscribe((event) => drift.onEvent(event));
    app.addHook('onClose', async () => void off());
  }
  // Retrospectives (task VM-15): every `retrospective.every_tasks` done tasks a research task looks back at failures.
  if (db && bus) {
    const retrospectives = new RetrospectiveService({
      repos: db.repos,
      tasks: new TaskService({ db, events: bus }),
      log: (msg, data) => app.log.warn(data ?? {}, msg),
    });
    const off = bus.subscribe((event) => retrospectives.onEvent(event));
    app.addHook('onClose', async () => void off());
  }
  // Runs wait while an outside service they need does not answer (task VM-3123).
  if (db && bus && serviceProbe) {
    const outages = new ServiceOutages({
      repos: db.repos,
      events: bus,
      probe: serviceProbe,
      ownOrigin: remoteOrigin(env.gitBaseUrl),
      now,
      log: (msg, data) => app.log.warn(data ?? {}, msg),
    });
    serviceOutages = outages;
    app.addHook('onReady', async () => outages.start());
    app.addHook('onClose', async () => outages.stop());
  }
  // Missing secrets or git provider hold a project's runs (task VM-1517) with one inbox item, until they exist.
  const secretNeeds =
    db && secretVault
      ? new ProjectSecretNeeds({
          repos: db.repos,
          secrets: secretVault,
          ...(gitProviders ? { gitProviders } : {}),
          createItem: (input) => {
            if (!inboxService) throw new Error('inbox not ready');
            return inboxService.create(input, null, { kind: 'controller', actor: 'system' });
          },
          resolveItem: (item) => inboxService?.resolve(item, { kind: 'controller', actor: 'system' }),
        })
      : undefined;
  if (secretNeeds && bus) {
    const off = bus.subscribe((event) => {
      // Stored rows of types without a WS payload travel as `activity` with the row as data.
      const type = event.type === 'activity' ? (event.data as { type?: string } | undefined)?.type : event.type;
      if (!type || !/^(secret|repo|mcp|automation|project|config|git_provider|integration)\./.test(type)) return;
      const project = event.project_id ? db?.repos.projects.get(event.project_id) : undefined;
      if (project) secretNeeds.reconcile(project);
      else if (!event.project_id) secretNeeds.reconcileAll();
    });
    app.addHook('onClose', async () => void off());
    app.addHook('onReady', async () => secretNeeds.reconcileAll());
  }
  // Repeated identical setup failures hold the project's loop (task VM-49).
  const setupHold = db
    ? new SetupHoldMonitor({
        repos: db.repos,
        ...(bus ? { events: bus } : {}),
        createItem: (input) => {
          if (!inboxService) throw new Error('inbox not ready');
          return inboxService.create(input, null, { kind: 'controller', actor: 'system' });
        },
      })
    : undefined;
  // Project files (VM-3075): kept on the master, fetched by the nodes, pruned there when they change.
  const projectFiles = db
    ? new ProjectFileService({
        db,
        store: new ProjectFileStore(join(env.dataDir, 'project_files')),
        config: (projectId) =>
          resolveConfig({
            global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides,
            project: (db.repos.projects.get(projectId)?.config_overrides ?? {}) as ConfigOverrides,
          }).config,
        ...(bus ? { events: bus } : {}),
        now,
        onChanged: (projectId, rev, nodeIds) => {
          for (const id of nodeIds)
            void nodeService?.pruneProjectFiles(id, projectId, rev).catch((err: unknown) => {
              app.log.warn({ err, node_id: id, project_id: projectId }, 'pruning project files on a node failed');
            });
        },
      })
    : undefined;
  if (projectFiles) {
    if (nodeService) nodeService.projectFileCopies = (nodeId, msg) => projectFiles.copies(nodeId, msg);
    const sweep = () =>
      void projectFiles.sweep().catch((err: unknown) => app.log.warn({ err }, 'project files sweep failed'));
    let timer: NodeJS.Timeout | undefined;
    app.addHook('onReady', async () => {
      timer = setInterval(sweep, WORKSHOP_SWEEP_MS);
      timer.unref();
    });
    app.addHook('onClose', async () => {
      clearInterval(timer);
      projectFiles.close();
    });
  }
  // Manual runs (task 267); the node dispatcher arrives with task 268.
  const runService = db
    ? new RunService({
        db,
        repos: db.repos,
        now,
        ...(testDevices ? { testDevices } : {}),
        ...(runLog ? { runLog } : {}),
        // Idle controller/chat sessions hold only a small baseline in placement (VM-973).
        ...(transcriptService
          ? { turnEnded: (runId: string) => transcriptService.activity(runId).turn_ended === true }
          : {}),
        ...(laneService
          ? {
              lanes: {
                load: (p: Project, ref: string) => laneService.load(p, ref),
                ofTask: (t: Task) => laneService.laneOfTask(t),
              },
            }
          : {}),
        ...(accountService ? { accounts: accountService } : {}),
        ...(bus ? { events: bus } : {}),
        ...(nodeService ? { connectedNodes: () => nodeService.connectedNodes() } : {}),
        ...(nodeService ? { nodeProtocol: (nodeId: string) => nodeService.protocolOf(nodeId) } : {}),
        ...(projectFiles ? { hasProjectFiles: (id: string) => projectFiles.forRun(id) !== null } : {}),
        // Run stamps name builds, not bare versions (task VM-533): `0.4.0+3ecb144f`.
        buildStamps: (node: Node) => {
          const live = nodeService?.liveBuild(node.id);
          return {
            vibem_version: buildIdent(masterBuildInfo),
            node_version: node.vibem_version
              ? live
                ? buildIdent({ version: node.vibem_version, commit: live.commit })
                : node.vibem_version
              : null,
          };
        },
        // Message attachments (task 537): stored as artifacts of the run, text files redacted like logs.
        redact: (text: string) => redactor.redactString(text),
        ...(artifactService ? { attachmentStore: attachmentArtifacts(artifactService), attachmentSources } : {}),
        ...(skillService
          ? { skillStamps: (project: Project, mode: Run['mode']) => skillService.forRun(project, mode).stamps }
          : {}),
        ...(mcpService
          ? {
              mcpStamps: (project: Project, mode: Run['mode'], provider: Provider) =>
                mcpService
                  .forProject(project, mode, provider)
                  .servers.filter((e) => usableWithGit(e, projectGit.forProject(project.id).name))
                  .map(mcpStamp),
            }
          : {}),
        // Mode choice of SPEC §6.2 (task 47) over the project's actionable tasks and run history.
        ...(runSummaries
          ? {
              afterEnd: (run: Run) => {
                // Progress first (only the run's own actions count), then the summaries, then the stall check
                // (its diagnosis quotes the summaries).
                stallMonitor?.recordProgress(run);
                runSummaries.afterRun(run);
                // One inbox item per cause: a setup hold (task VM-49) makes a stall item for the same runs redundant.
                if (!setupHold?.check(run).held) stallMonitor?.check(run);
                accountService?.countRun(run);
                limitPolicy?.afterRun(run);
              },
            }
          : {}),
        ...(runSummaries
          ? { controllerRefreshSummary: (run: Run, reason: string) => void runSummaries.refresh(run, reason) }
          : {}),
        // A lost controller/chat session's replacement starts from its context (task VM-1771).
        ...(db
          ? {
              resumeBlock: (run: Run, cause: string, pending: string) =>
                resumeBlock(
                  {
                    repos: db.repos,
                    ...(transcriptService
                      ? { transcriptTail: (id: string, n: number) => transcriptService.tail(id, n) }
                      : {}),
                  },
                  run,
                  cause,
                  pending,
                ),
            }
          : {}),
        log: (msg: string, data?: Record<string, unknown>) => app.log.warn(data ?? {}, msg),
        // Model policy input (task 175): the project's spend over the last 24 h against budget.daily_usd.
        ...(usageService
          ? {
              budgetPct: (project: Project, config: { budget: { daily_usd: number | null } }) =>
                config.budget.daily_usd
                  ? Math.min(
                      100,
                      (usageService.report({ project: project.id, since: '24h' }).totals.cost_usd /
                        config.budget.daily_usd) *
                        100,
                    )
                  : null,
            }
          : {}),
        selectMode: (project, config) =>
          selectMode(
            { repos: db.repos, tasks: new TaskService({ db, ...pacingOpt }) },
            project.id,
            config,
            null,
            now(),
          ),
        ...(pacingHold ? { pacing: (project: Project) => pacingHold(project.id) } : {}),
        ...(limitPolicy
          ? {
              limitFallback: (project: Project, provider: Provider) => limitPolicy.fallbackAllowed(project, provider),
              // A run kept on its limit does not end (VM-2328): the owner is asked now.
              onLimitKept: (run: Run) =>
                void limitPolicy.afterRun({ ...run, status: 'limited', reason: keptLimitText(run.reason ?? '') }),
            }
          : {}),
        ...(budgetMonitor ? { budgetHold: (project: Project) => budgetMonitor.holdMessage(project) } : {}),
        ...(secretNeeds ? { secretsHold: (project: Project) => secretNeeds.holdMessage(project) } : {}),
        ...(serviceOutages ? { outages: serviceOutages } : {}),
      })
    : undefined;
  // Requests from runs are cards of the controller's chat with their own queue (VM-3159).
  const controllerEvents =
    db && runService
      ? new ControllerEvents({
          repos: db.repos,
          ...(bus ? { events: bus } : {}),
          send: (project, text, meta) => runService.sendEvent(project, text, meta),
          current: (project) => runService.controllerOf(project),
          last: (project) => runService.lastController(project),
          handBack: (item, why) => void inboxService?.handBack(item, 'system', why),
          noteItem: (item, text) => void inboxService?.message(item, text, 'system'),
          closeItem: (item, actor) => void inboxService?.resolve(item, { kind: 'owner', actor }),
          askOwner: (event, note, actor) => {
            const project = db.repos.projects.get(event.project_id);
            return inboxService!.create(
              {
                type: 'question',
                ...(project && !project.internal ? { project_id: project.id } : {}),
                title: event.title,
                context: `${note}\n\nFrom ${event.source}. Its card with the whole story is in the Controller's chat.`,
                options: [
                  { key: 'done', label: 'Yes, go ahead' },
                  { key: 'declined', label: 'No' },
                ],
                auto_resolve_after: null,
              },
              null,
              {
                kind: 'controller',
                actor:
                  actor === 'system'
                    ? project?.internal
                      ? 'controller:global'
                      : `controller:${event.project_id}`
                    : actor,
              },
              { dedup_key: `${EVENT_ITEM_PREFIX}${event.id}`, asIs: true },
            );
          },
          now,
          log: (msg, data) => app.log.warn(data, msg),
        })
      : undefined;
  if (controllerEvents && runService) {
    runService.setControllerEvents(controllerEvents);
    app.addHook('onReady', async () => controllerEvents.start());
    app.addHook('onClose', async () => controllerEvents.stop());
  }
  // A run guard's trip is a soft stop (VM-1656): 2 minutes to commit and hand off, then the node stops it.
  if (guardService && runService)
    guardService.setStopper((run, why) => runService.softStop(run, 'guard', 'system', why));
  // A guard hit pauses the run and asks its controller (VM-1763); the session hears of it and of the decision.
  if (guardService && runService && db) {
    const repos = db.repos;
    guardService.setHoldHooks({
      ask: async (run, text, itemId) => {
        const project = repos.projects.get(run.project_id);
        if (!project) throw new Error('project not found');
        // The run is paused until the controller decides: urgent (VM-3159).
        const sent = await controllerEvents!.open(project as Project, {
          kind: 'guard_hold',
          source: runShort(run),
          source_run_id: run.id,
          title: `${run.mode} run paused at a guard: raise the limit or end it`,
          text,
          urgent: true,
          inbox_item_id: itemId,
        });
        if (!sent.run && !sent.queued) throw new Error('no Controller session could take it');
      },
      tell: (run, text) => runService.steer(run, text, 'system'),
    });
    if (bus) {
      const guards = guardService;
      const offHolds = bus.subscribe((event) => {
        if (event.type !== 'inbox.answered') return;
        guards.ownerAnswered(event.data as Parameters<typeof guards.ownerAnswered>[0]);
      });
      app.addHook('onClose', async () => void offHolds());
    }
  }
  // Runs a previous master process left `queued` (VM-1277): it died between creating the run and sending it to its
  // node, so it runs nowhere, yet it held its project's stream, a max_parallel_runs slot and its tasks for ever. Every
  // queued run in the database now is such a run (this process has created none yet): it ends `lost` (tasks released
  // with the reason) before anything — the scheduler, a node's hello — looks at active runs.
  if (db && runService) {
    for (const run of db.repos.runs.list({ status: 'queued' })) {
      // A run waiting for its setup retry (VM-1744) is queued on purpose: the wake-up tick dispatches it when due.
      if (run.stamps?.setup_retry?.next_at) continue;
      try {
        runService.end(run, 'lost', 'the master restarted before the run was sent to its node', 'system');
        app.log.info({ run: run.id }, 'ended a run left queued by a master restart');
      } catch (err) {
        app.log.warn({ err, run: run.id }, 'ending a run left queued by the previous master failed');
      }
    }
  }
  // Turn tracking of interactive sessions (task VM-172): their run events say when a turn runs and ends.
  if (runService && bus) {
    const off = bus.subscribe((event) => {
      if (event.type !== 'run.event') return;
      const data = event.data as { run_id?: string; entries?: { events?: { kind: string }[] }[] };
      if (data.run_id)
        runService.onRunEvents(
          data.run_id,
          (data.entries ?? []).flatMap((e) => e.events ?? []),
        );
    });
    app.addHook('onClose', async () => void off());
  }
  // The credential of a generic remote for a node-side merge (task 333): like session secrets, only over TLS/loopback.
  const mergeCredentials = (repo: Repo, nodeId: string): { username: string; password: string } | null => {
    if (!repo.credential || !secretVault) return null;
    // Without a connection nothing is known about the channel: the node is away, not insecure (VM-2265).
    if (nodeService && !nodeService.connected(nodeId)) {
      throw HttpError.conflict('the node is not connected', { reason: 'node_unavailable' });
    }
    if (nodeService && !nodeService.channelSecure(nodeId) && env.nodeSecretsInsecure !== true) {
      throw new HttpError(
        403,
        'forbidden',
        'repo credentials are only sent to nodes over TLS or loopback (or set VIBEM_NODE_SECRETS_INSECURE=1)',
      );
    }
    return parseCredential(secretVault.reveal(repo.credential));
  };
  // Merges of SSH remotes run on the master (task VM-963): the deploy key and pinned host keys never leave it.
  const sshMerger =
    db && deployKeys && knownHosts
      ? new SshMerger({
          dir: join(env.dataDir, 'ssh-merge'),
          onHostKeyFailure: (remote) => sshHostKeyFailure(remote),
        })
      : undefined;
  // An SSH repo as the master reaches it (merges VM-963, the remote poller VM-964): the repo's own key from the vault
  // (VM-833), else the project's deploy key, and the pinned host keys.
  const sshUpstreamOf = (repo: Repo): SshUpstream => {
    const project = db?.repos.projects.get(repo.project_id);
    if (!project || !deployKeys || !knownHosts) {
      throw new HttpError(503, 'unavailable', 'SSH remotes need the secrets vault (the deploy key) on the master');
    }
    let key: string;
    if (repo.credential) {
      if (!secretVault) throw new HttpError(503, 'unavailable', 'no secret vault on this master');
      key = secretVault.reveal(repo.credential);
    } else {
      deployKeys.ensure(project);
      key = deployKeys.privateKey(project.id) ?? '';
    }
    return { remote: repo.remote, key, knownHosts: knownHosts.lines([repo.remote]) };
  };
  const sshHostKeyFailure = (remote: string) => {
    if (!db || !knownHosts) return;
    const repo = db.repos.projects
      .list()
      .flatMap((p) => db.repos.repos.list(p.id).map((r) => ({ project: p.id, remote: r.remote })))
      .find((r) => r.remote === remote);
    void knownHosts.recheck(remote, repo?.project ?? null);
  };
  const masterSshMerge = (repo: Repo, input: SshMergeInput): Promise<MergeBranchResult> => {
    if (!sshMerger) {
      throw new HttpError(503, 'unavailable', 'SSH remotes need the secrets vault (the deploy key) on the master');
    }
    return sshMerger.merge(sshUpstreamOf(repo), input);
  };
  // Runs on nodes (task 268): run.start/run.stop, run.status/run.exit reports, run token in the session env.
  // The post-run merge queue (task 52); the scheduler asks it whether merges are in flight (VM-183).
  let runMerges: MergeService | undefined;
  // Closes document-only tasks at review without a test run (VM-2736); set with the task service below.
  let documentReviews: DocumentReviews | undefined;
  // Secret scan before every platform merge (task VM-1133, `security.secret_scan`).
  const mergeScan = db
    ? new MergeSecretScan({
        repos: db.repos,
        git: gitProvider,
        gitFor: projectGit,
        ...(secretVault ? { vault: secretVault } : {}),
        cacheDir: join(env.dataDir, 'merge-scan-cache'),
        // SSH remotes (VM-2314): fetched with the key and pinned host keys their merges use.
        ...(deployKeys && knownHosts
          ? {
              sshSource: (repo: Repo) => sshUpstreamOf(repo),
              ssh: { dir: join(env.dataDir, 'ssh-merge'), onHostKeyFailure: sshHostKeyFailure },
            }
          : {}),
        // An owner-only item with the actions; created after the merge's own events.
        block: ({ project_id, title, context }, raised) =>
          queueMicrotask(() => {
            try {
              inboxService?.raiseInternalApproval(
                {
                  projectId: project_id,
                  title,
                  context,
                  actor: 'system',
                  gate: MERGE_SCAN_GATE,
                  options: MERGE_SCAN_OPTIONS,
                  urgency: 'urgent',
                },
                (item) => raised(item.id),
              );
            } catch (err) {
              app.log.warn({ err }, 'merge scan item could not be created');
            }
          }),
        warn: ({ project_id, key, title, context }) =>
          new HealthItems({ repos: db.repos, events: bus, now }).raise({ key, project_id, title, context }),
        allowFindings: (projectId, fingerprints) => {
          const project = db.repos.projects.get(projectId);
          if (!project || !configService) return;
          const current = securityConfig(db.repos, projectId).secret_scan_allow;
          const next = [...new Set([...current, ...fingerprints])];
          configService.patchProject(project, { security: { secret_scan_allow: next } }, 'owner');
        },
        mergeAgain: (runId, repo, allow) =>
          void runMerges
            ?.mergeAgain(runId, repo, allow)
            .catch((err: unknown) => app.log.warn({ err, run_id: runId }, 'merge after the secret scan failed')),
        ...(bus ? { events: bus } : {}),
        log: (msg) => app.log.warn(msg),
      })
    : undefined;
  if (mergeScan && bus) {
    const offScan = bus.subscribe((event) => {
      if (event.type === 'inbox.answered') mergeScan.afterAnswer(event.data as Partial<InboxItem>);
    });
    app.addHook('onClose', async () => void offScan());
  }
  if (bus) {
    // Run merges that waited for a git server that did not answer (VM-3135).
    const offRecovered = bus.subscribe((event) => {
      if (isServiceRecovered(event)) runMerges?.serviceRecovered();
    });
    app.addHook('onClose', async () => void offRecovered());
    // The owner's answer on a held merge (VM-856): merge the held branches or send the run's tasks back.
    const offHold = bus.subscribe((event) => {
      if (event.type !== 'inbox.answered') return;
      void runMerges
        ?.afterHoldAnswer(event.data as Partial<InboxItem>)
        .catch((err: unknown) => app.log.warn({ err }, 'held merge answer failed'));
    });
    app.addHook('onClose', async () => void offHold());
  }
  const runDispatcher: NodeRunDispatcher | undefined =
    db && nodeService && runService && tokenService
      ? new NodeRunDispatcher({
          repos: db.repos,
          // A test master may keep limited sessions sooner (VM-1677, cluster IT).
          ...(limitKeepTesting(process.env).afterS !== undefined
            ? { limitKeepAfterS: limitKeepTesting(process.env).afterS }
            : {}),
          // The danger session's repo credentials (task VM-548).
          ...(secretVault ? { vault: secretVault } : {}),
          ...(deviceService ? { devices: deviceService } : {}),
          // The run's task in its prompt, as `vibem next` would answer the run (task 46).
          nextTask: (projectId, mode, runId) =>
            new TaskService({ db, laneScope, pausedLanes, ...pacingOpt }).next(projectId, mode, { runId }),
          // A merge run's task (VM-195) and a dev run's first one while the cycle has room (VM-1606) are started when the run
          // is dispatched, held by the run.
          startTask: (task, run) =>
            new TaskService({ db, laneScope, ...(bus ? { events: bus } : {}) }).act(
              task,
              'start',
              { kind: 'run', actor: `run:${run.id}`, runId: run.id, mode: run.mode },
              `started by the master when the ${run.mode} run was dispatched`,
              { atDispatch: true },
            ),
          nodes: nodeService,
          runs: runService,
          tokens: tokenService,
          ...(env.runImage ? { masterRunImage: env.runImage } : {}),
          redactor,
          now,
          git: gitProvider,
          gitFor: projectGit,
          ...(runLog ? { runLog } : {}),
          ...(skillService ? { skills: skillService } : {}),
          // "MCP for agents" (VM-821): integration servers through the master's proxy.
          ...(integrationMcp ? { integrationMcp } : {}),
          ...(projectFiles ? { projectFiles } : {}),
          // The task's files into the run's workspace and prompt (task VM-150).
          ...(artifactService
            ? {
                taskFiles: taskFilesLoader(
                  {
                    list: (task) =>
                      db.repos.artifacts
                        .list({ project_id: task.project_id })
                        .filter((a) => a.run_id === null && a.task_ids.includes(task.id)),
                    read: async (a) => readArtifact(await artifactService.content(artifactService.load(a.id))),
                  },
                  (projectId) =>
                    resolveConfig({
                      global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides,
                      project: (db.repos.projects.get(projectId)?.config_overrides ?? {}) as ConfigOverrides,
                    }).config.attachments,
                ),
              }
            : {}),
          // A resumed interactive session continues its transcript (task 360).
          ...(transcriptService ? { transcriptSeq: (runId: string) => transcriptService.lastSeq(runId) } : {}),
          log: (msg, data) => app.log.warn(data ?? {}, msg),
          ...(bus ? { events: bus } : {}),
          ...(knownHosts ? { knownHosts } : {}),
          ...(gitReadProxy ? { readProxy: gitReadProxy } : {}),
          // Post-run merge into merge_to on the git provider (task 52) or, for generic remotes, on the run's node
          // (task 333).
          merges: (runMerges = new MergeService({
            repos: db.repos,
            now,
            ...(runLog ? { runLog } : {}),
            git: gitProvider,
            gitFor: projectGit,
            tasks: new TaskService({ db, ...(bus ? { events: bus } : {}) }),
            // Links in pull request bodies (integration pull_request, task VM-21).
            uiUrl: () => {
              try {
                return (
                  resolveConfig({ global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides }).config.notifications
                    .ui_url ?? null
                );
              } catch {
                return null;
              }
            },
            prompts: new PromptService({ db, ...(bus ? { events: bus } : {}) }),
            ...(mergeScan
              ? {
                  secretScan: (run: Run, repo: Repo, branch: string, allow: readonly string[]) =>
                    mergeScan.check(run, repo, branch, allow),
                  // The held merge's card (VM-856) shows the diff stat from the scan's branch cache.
                  diffStat: (repo: Repo, branch: string) => mergeScan.diffStat(repo, branch),
                  // The paths a per-task merge changes (VM-1603), from the same cache.
                  changedPaths: (repo: Repo, branch: string, sha: string) => mergeScan.changedPaths(repo, branch, sha),
                  // The pre-merge gate of a run-end merge (VM-1702): the paths of the whole branch.
                  branchPaths: (repo: Repo, branch: string) => mergeScan.branchPaths(repo, branch),
                }
              : {}),
            // Document-only tasks close once their work is merged (VM-2736).
            onSettled: (runId: string) => documentReviews?.afterRun(runId),
            // The project's pre-merge gate (VM-1696/VM-1702), read per merge.
            preGate: (projectId: string) => projectConfigOf(db.repos, projectId).merge.pre_gate,
            // A run that worked on untrusted input waits for the owner (VM-856): an owner-only card.
            hold: ({ project_id, title, context, task_ids }) =>
              queueMicrotask(() => {
                try {
                  inboxService?.raiseInternalApproval({
                    projectId: project_id,
                    title,
                    context,
                    actor: 'system',
                    gate: MERGE_HOLD_GATE,
                    options: MERGE_HOLD_OPTIONS,
                    urgency: 'urgent',
                    taskIds: task_ids,
                  });
                } catch (err) {
                  app.log.warn({ err }, 'held merge item could not be created');
                }
              }),
            log: (msg, data) => app.log.warn(data ?? {}, msg),
            ...(laneService
              ? {
                  onConflict: (run: Run, task: string, files: readonly string[]) =>
                    void laneService.pauseForConflict(run, task, files),
                  onMerged: (run: Run, bases: readonly string[]) => void laneService.resumeMerged(run, bases),
                }
              : {}),
            ...(bus ? { events: bus } : {}),
            // A git server that does not answer (VM-3123): the merge waits for it (VM-3135).
            serviceDown: async (repo: Repo) => (await serviceOutages?.gitDown(repo)) ?? null,
            // SSH remotes merge on the master (VM-963); generic remotes with a vault credential on the run's node.
            nodeMerge: (run, repo, input) =>
              sshRemote(repo.remote)
                ? masterSshMerge(repo, input)
                : nodeService.gitMerge(run.node_id ?? '', {
                    project_slug: db.repos.projects.get(run.project_id)?.slug ?? '',
                    repo: runStartRepo(repo),
                    head: input.head,
                    base: input.base,
                    title: input.title,
                    delete_head: input.deleteHead === true,
                    ...(input.sha !== undefined ? { sha: input.sha } : {}),
                    credentials: mergeCredentials(repo, run.node_id ?? ''),
                    ...(input.identity ? { git_identity: input.identity } : {}),
                  }),
            nodeConnected: (nodeId) => nodeService.connected(nodeId),
            identity: (projectId) => projectConfigOf(db.repos, projectId).git.identity,
          })),
        })
      : undefined;
  if (runDispatcher && runService && nodeService) {
    runService.setDispatcher(runDispatcher);
    // Messages held for controllers at their usage limit (task VM-645) go out after the reset, after a restart too.
    runService.startPendingDelivery();
    app.addHook('onClose', async () => runService.stopPendingDelivery());
    runSalvage = new RunSalvage({
      repos: db!.repos,
      git: {
        issue: (projectId, slug, repos, tokenName) => runDispatcher.terminalGitEnv(projectId, slug, repos, tokenName),
        revoke: (slug, tokenName) => runDispatcher.revokeTerminalGit(slug, tokenName),
      },
      // A salvaged branch becomes a merge task (VM-528).
      tasks: new TaskService({ db: db!, ...(bus ? { events: bus } : {}) }),
      // Work whose push only came late is merged as at the run's end (VM-3143).
      merge: (run, repos) =>
        void runMerges?.afterLatePush(run, repos).catch((err: unknown) => {
          app.log.warn({ err, run_id: run.id }, 'run merge after a late push failed');
        }),
      ...(bus ? { events: bus } : {}),
      now,
      log: (msg, data) => app.log.warn(data ?? {}, msg),
    });
    nodeService.runReports = {
      status: (nodeId, msg) => runDispatcher.onStatus(nodeId, msg),
      exit: (nodeId, msg) => runDispatcher.onExit(nodeId, msg),
      step: (nodeId, msg) => runDispatcher.onStep(nodeId, msg),
      lost: (nodeId, active, previousExit) => runDispatcher.onNodeSessions(nodeId, active, previousExit),
      salvaged: (nodeId, msg) => {
        // The salvage pushed through the proxy with the node token (VM-963): it ends with the salvage.
        gitReadProxy?.revokeNode(msg.run_id);
        runSalvage?.onSalvaged(nodeId, msg);
      },
      unreachable: (node, minutes) => runDispatcher.onNodeUnreachable(node, minutes),
      removed: (node) => runDispatcher.onNodeRemoved(node),
    };
    // Runs an earlier master left behind when their node was removed (VM-2330).
    app.addHook('onReady', async () => runDispatcher.endRunsWithoutNode());
  }
  // Scheduler (SPEC §7, task 48): only when enabled (server.ts, VIBEM_SCHEDULER) — test masters never start runs alone.
  let scheduler: Scheduler | undefined;
  // Built below; the scheduler's pass gives its kept runs their turn for a slot (VM-2357).
  let limitedSessions: LimitedSessions | undefined;
  let schedulerStatus: (() => SchedulerStatus) | undefined;
  const notRunning = { enabled: false, reason: 'this master runs without a scheduler (a test or tooling instance)' };
  // Built whenever runs can start so `GET /scheduler` can explain why runs start or not (task 530); it only ticks when
  // enabled (server.ts) — test masters never start runs alone.
  if (db && runService && runDispatcher) {
    const sched = new Scheduler({
      lockedBy: env.schedulerLocked ? 'VIBEM_SCHEDULER_LOCK' : null,
      repos: db.repos,
      runs: runService,
      ...(laneService
        ? {
            lanes: {
              open: (projectId: string) => laneService.openLanes(projectId),
              hasDevWork: (projectId: string, lane: string | null) =>
                new TaskService({ db, laneScope, ...pacingOpt }).next(projectId, 'dev', { lane }).task !== null,
              whyIdle: (projectId: string, lane: string | null) =>
                new TaskService({ db, laneScope, ...pacingOpt }).next(projectId, 'dev', { lane, explain: true })
                  .reason ?? null,
            },
          }
        : {}),
      selectMode: (project, config) =>
        selectMode({ repos: db.repos, tasks: new TaskService({ db, ...pacingOpt }) }, project.id, config, null, now()),
      // Run profiles (VM-1912): a ready task whose profile no active run has gets a dev run of its own.
      profileTask: (project: Project, lane: string | null, except: ReadonlySet<string>) => {
        const task = new TaskService({ db, laneScope, ...pacingOpt }).next(project.id, 'dev', {
          lane,
          profile: { except },
        }).task;
        if (!task) return null;
        const own = lane ? (db.repos.lanes.get(lane) ?? null) : null;
        const profile = runProfileKey(effectiveRunProfile(task, own));
        return profile ? { task: task.key, profile } : null;
      },
      // `vibem next`'s work cycle gate (VM-1873): no dev run starts that would get `cycle_full` and end empty.
      cycleFull: (project) => cycleFullReason(db.repos, project, now()),
      kept: {
        due: () => limitedSessions?.due() ?? [],
        resume: (run) => limitedSessions?.resume(run) ?? Promise.resolve(false),
      },
      // Device tasks (VM-2) and GPU tasks (VM-435) get a run of their own on a node with their devices / GPUs.
      deviceTask: (project, lane, mode) =>
        deviceTaskFor(new TaskService({ db, laneScope, ...pacingOpt }), project.id, lane, mode),
      // A test session beside dev (VM-183) waits for in-flight merges of ended runs.
      merging: (projectId: string) => runMerges?.busy(projectId) ?? false,
      // Parallel test sessions (VM-333) start while enough unclaimed review tasks wait — ones a test run can take
      // (VM-1540: not those behind a held merge or a pending dependency).
      testBacklog: (projectId: string) =>
        Math.min(
          unclaimedReview(db.repos, projectId),
          new TaskService({ db, laneScope, ...pacingOpt }).testableCount(projectId),
        ),
      // Dev runs working on a design variant (VM-504, VM-1839): the variant slot's `task_types.design.concurrency`.
      variantRuns: (project) =>
        (['queued', 'starting', 'running', 'idle'] as const)
          .flatMap((status) => db.repos.runs.list({ project_id: project.id, status, mode: 'dev' }))
          .filter((r) => r.task_ids.some((id) => [db.repos.tasks.get(id)].some((t) => t && isVariant(t)))).length,
      // Design variants (VM-504): splits designs into variant subtasks and lists those to start, one run each.
      designVariants: (project, preview) =>
        new TaskService({ db, ...(bus ? { events: bus } : {}) })
          .variantWork(project.id, preview)
          .map(({ task, variant }) => ({
            task: task.key,
            variant,
          })),
      now,
      log: (msg, data) => app.log.info(data ?? {}, msg),
      // Stall cooldown (task 49) and budget hold (task 55): the later end wins.
      ...(stallMonitor || budgetMonitor
        ? {
            cooldownUntil: (project: Project) => {
              const ends = [stallMonitor?.cooldownUntil(project) ?? null, budgetMonitor?.holdUntil(project) ?? null];
              const set = ends.filter((e): e is number => e !== null);
              return set.length > 0 ? Math.max(...set) : null;
            },
          }
        : {}),
      limitedUntil: (run) => {
        const account = run.account_id ? db.repos.accounts.get(run.account_id) : undefined;
        return account ? accountLimitedUntil(account, now()) : null;
      },
      ...(setupHold ? { setupHold: (project: Project) => setupHold.heldBy(project)?.reason ?? null } : {}),
      ...(secretNeeds ? { secretsHold: (project: Project) => secretNeeds.holdMessage(project) } : {}),
      serviceHold: (project: Project) => serviceOutages?.hold(project) ?? null,
      ...(accountService ? { pacing: (project: Project) => accountService.pacing(project.id)?.reason ?? null } : {}),
      pauseState: (project: Project) => pauseState(db.repos, project, (id) => runMerges?.busy(id) ?? false, now()),
      ...(nodeService ? { hasNodes: () => nodeService.connectedNodes().length > 0 } : {}),
      // Runs that cannot start for a reason the owner must fix (task VM-117): one `health` item per episode (VM-125).
      stuck: {
        raise: (project, reason, since) => {
          new HealthItems({ repos: db.repos, events: bus, now }).raise({
            key: `placement:${project.id}`,
            project_id: project.id,
            title: `Runs cannot start in ${project.name}`,
            context: [
              `Since ${new Date(since).toISOString()} runs of ${project.name} that are due cannot start (others may go on):`,
              '',
              `> ${reason.slice(0, 2000)}`,
              '',
              /per-run max/.test(reason)
                ? "Fix: lower the project's run limits (Settings → Resources: `resources.limits.*`) to fit a node's per-run max, or raise the node's resources."
                : /required mount/.test(reason)
                  ? 'Fix: create the missing path on the node (the nodes above name it), or make the mount optional / remove it (node page → Mounts & env). The node reports the path with its next heartbeat; runs then start.'
                  : /runs not allowed/.test(reason)
                    ? `Fix: allow ${/(\w+) runs not allowed/.exec(reason)?.[1] ?? 'these'} runs on a node (node page → Placement → Allowed modes), or change the task's type.`
                    : /account/.test(reason)
                      ? 'Fix: log an account in again or wait for its limit to reset (Accounts).'
                      : "Fix: give a node the required labels/runtime (node page → Placement), or change the project's placement settings.",
              '',
              'This item resolves itself when a run of the project starts and none is refused for such a reason.',
            ].join('\n'),
            urgency: 'urgent',
          });
        },
        resolve: (project) => {
          new HealthItems({ repos: db.repos, events: bus, now }).resolve(`placement:${project.id}`, 'a run started');
        },
      },
      // Side modes that cannot start (task VM-770): one `health` item per project and mode and episode.
      sideStuck: {
        raise: (project, mode, reason, since) => {
          const tasks = new TaskService({ db, laneScope, ...pacingOpt });
          // Research and design tasks have their own type rules (VM-1840): the mode names the type.
          const types: readonly string[] = [mode];
          const waiting = db.repos.tasks
            .list(project.id, { status: 'ready' })
            .filter((t) => types.includes(t.type))
            .map((t) => t.key);
          const parents = tasks
            .blockedParents(project.id)
            .filter((b) => b.subtasks.some((c) => c.mode === mode))
            .map(
              (b) =>
                `${b.parent.key} (waits for ${b.subtasks
                  .filter((c) => c.mode === mode)
                  .map((c) => c.task.key)
                  .join(', ')})`,
            );
          new HealthItems({ repos: db.repos, events: bus, now }).raise({
            ...sideStuckItem({ project, mode, reason, since, waiting, parents }),
            project_id: project.id,
            urgency: 'urgent',
          });
        },
        resolve: (project, mode, why) => {
          new HealthItems({ repos: db.repos, events: bus, now }).resolve(sideStuckKey(project.id, mode), why);
        },
      },
      // Ready work no node takes for `cluster.placement_wait_minutes` (task VM-948): one item per mode/lane.
      placementWait: {
        raise: (project, stream, reason, since, forceNode) => {
          const nodes = db.repos.nodes.list();
          const types: readonly string[] | null = isSideMode(stream.mode) ? [stream.mode] : null;
          const waiting = types
            ? db.repos.tasks
                .list(project.id, { status: 'ready' })
                .filter((t) => types.includes(t.type))
                .map((t) => t.key)
            : [];
          const item = placementWaitItem({
            project,
            stream,
            reason,
            since,
            nodeIds: new Map(nodes.map((n) => [n.name, n.id])),
            forceNode,
            waiting,
            usage: (name) => {
              const ram = nodes.find((n) => n.name === name)?.last_heartbeat?.ram;
              return ram ? `free RAM now ${gb(ram.free_mb)} of ${gb(ram.total_mb)}` : null;
            },
          });
          new HealthItems({ repos: db.repos, events: bus, now }).raise({
            ...item,
            project_id: project.id,
            urgency: 'urgent',
          });
        },
        resolve: (project, stream, why) => {
          new HealthItems({ repos: db.repos, events: bus, now }).resolve(placementWaitKey(project.id, stream), why);
        },
        sweep: (live) => {
          const health = new HealthItems({ repos: db.repos, events: bus, now });
          for (const item of health.episodesWith(PLACEMENT_WAIT_PREFIX)) {
            if (!live.has(item.dedup_key!)) health.resolve(item.dedup_key!, 'the work no longer waits for a node');
          }
        },
      },
      // Work held back by a subtask whose mode cannot run is not "no work" (task VM-770).
      blockedParents: (project, lane) =>
        new TaskService({ db, laneScope, ...pacingOpt })
          .blockedParents(project.id, lane)
          .map((b) => ({ parent: b.parent.key, subtasks: b.subtasks.map((c) => ({ key: c.task.key, mode: c.mode })) })),
      modeNowhere: (mode) => {
        const nodes = db.repos.nodes.list();
        if (!nodes.length) return null;
        return nodes.some((n) => (nodeSetting(n.settings, 'runtime.allowed_modes') as readonly string[]).includes(mode))
          ? null
          : `no node allows ${mode} runs`;
      },
    });
    if (schedulerEnabled) {
      scheduler = sched;
      if (bus) {
        const off = bus.subscribe((event) => sched.onEvent(event));
        app.addHook('onClose', async () => void off());
      }
      app.addHook('onReady', async () => sched.start());
      app.addHook('preClose', async () => sched.stop());
    }
    schedulerStatus = () => ({ ...sched.status(), ...(schedulerEnabled ? {} : notRunning) });
    // The one-click fixes of stuck-placement items (task VM-948): allow the mode on a node, start now on a node.
    if (bus && nodeService) {
      const fixes = new PlacementWaitFixes({
        repos: db.repos,
        events: bus,
        allowMode: (node, mode) => {
          const allowed = nodeSetting(node.settings, 'runtime.allowed_modes') as readonly string[];
          if (allowed.includes(mode)) return;
          nodeService.patch(node.id, { settings: { 'runtime.allowed_modes': [...allowed, mode] } });
        },
        start: (project, body, variant) => runService.start(project, body, 'owner', variant ? { variant } : {}),
        // A design variant's item starts the variant that waits now (VM-2041), as the scheduler's side pass would.
        sideWork: (project, mode) =>
          mode === 'design'
            ? (new TaskService({ db, ...(bus ? { events: bus } : {}) })
                .variantWork(project.id)
                .map(({ task, variant }) => ({ task: task.key, variant }))[0] ?? null)
            : null,
        note: (item, text) => {
          const current = db.repos.inbox.get(item.id) ?? item;
          db.repos.inbox.update(item.id, {
            thread: [...current.thread, { by: 'system', text, at: new Date(now()).toISOString() }],
          });
        },
        forget: (key) => sched.forgetWait(key),
      });
      const off = bus.subscribe((event) => {
        if (event.type !== 'inbox.answered') return;
        void fixes
          .onAnswered(event.data as unknown as InboxItem)
          .catch((err: unknown) => app.log.warn({ err }, 'placement fix failed'));
      });
      app.addHook('onClose', async () => void off());
    }
  }
  // Self-test (SPEC §17.37, task VM-121): on demand, daily and after an upgrade (with the scheduler).
  const doctor = db
    ? new DoctorService({
        deps: {
          now,
          version: VERSION,
          dataDir: env.dataDir,
          ...(backups
            ? {
                backupsDir: () => backups.dir(),
                // Without the scheduler no backup comes by itself: the warning stays (VM-1854).
                backupSchedule: () => ({
                  interval_hours: schedulerEnabled ? backups.config().interval_hours : null,
                  setup_at: db.repos.owner.firstRun()?.setup_at ?? null,
                }),
              }
            : {}),
          dbPath: env.dbPath === ':memory:' ? null : env.dbPath,
          fs: nodeFs,
          uid: process.getuid?.() ?? null,
          db: liveSqliteFacts(db.sqlite),
          nodes: () => db.repos.nodes.list(),
          clockSkew: (n) => n.last_heartbeat?.clock_skew_ms ?? null,
          ...(tlsMaterial ? { certs: () => tlsCerts(nodeTls?.ensure() ?? tlsMaterial) } : {}),
          accounts: () => db.repos.accounts.list(),
          ...(secretVault ? { secretExists: (name: string) => secretVault.get(name) !== undefined } : {}),
          outboxLag: () => app.outbox?.lag() ?? {},
          automationFailures: () =>
            automationFailures(db.repos.automations.list(), (id) => db.repos.automations.executions(id, 20)),
          jobQueue: () =>
            jobQueueFacts(
              [...db.repos.jobs.list({ status: 'queued' }), ...db.repos.jobs.list({ status: 'running' })],
              now(),
            ),
          // The preview host is built further down (with the database, like this service): looked up when it runs.
          previewDns: () =>
            previewHost
              ? previewDnsFacts(previewHost)
              : Promise.resolve({ off: true, ok: true, host: null, message: 'no preview host' }),
          toolPreinstall: (n) => lastToolPreinstall(db.repos.jobs.list({ kind: TOOL_PREINSTALL_JOB }), n.id),
          ...(gitProviders
            ? {
                gitProviders: () => {
                  // The default provider and every provider a project uses; `none` has nothing to reach.
                  const used = new Set(db.repos.projects.list().map((p) => p.git_provider));
                  const names = gitProviders
                    .list()
                    .filter((r) => r.name !== 'none' && r.kind !== 'none' && (r.is_default || used.has(r.name)))
                    .map((r) => r.name);
                  return Promise.all(names.map((name) => checkGitProvider(gitProviders, name)));
                },
              }
            : {}),
        },
        repos: db.repos,
        ...(bus ? { events: bus } : {}),
        intervalMs: () => {
          try {
            const global = db.repos.config.get()?.data as ConfigOverrides | undefined;
            return resolveConfig(global ? { global } : {}).config.doctor.interval_hours * 3_600_000;
          } catch {
            return 86_400_000;
          }
        },
        ...(env.doctorStartDelayMs !== undefined ? { startDelayMs: env.doctorStartDelayMs } : {}),
        onError: (err) => app.log.warn({ err }, 'self-test'),
      })
    : undefined;
  if (doctor && schedulerEnabled) {
    app.addHook('onReady', async () => doctor.start());
    app.addHook('preClose', async () => doctor.stop());
  }
  // Event-driven health items (task VM-165): a node going offline opens its item at once, coming back resolves it.
  if (db && bus) {
    const healthEvents = new HealthEvents({ repos: db.repos, events: bus, now });
    const off = bus.subscribe((event) => {
      try {
        healthEvents.onEvent(event);
      } catch (err) {
        app.log.warn({ err }, 'health event item failed');
      }
    });
    app.addHook('onClose', async () => void off());
  }
  // Health watch (task VM-142): the cheap checks every few minutes, health items with flap damping (with the scheduler).
  if (doctor && db && schedulerEnabled) {
    const watch = new HealthWatch({
      deps: doctor.deps,
      repos: db.repos,
      ...(bus ? { events: bus } : {}),
      config: () => {
        const global = db.repos.config.get()?.data as ConfigOverrides | undefined;
        return resolveConfig(global ? { global } : {}).config.doctor.watch;
      },
      onError: (err) => app.log.warn({ err }, 'health watch'),
      onTick: (checks, started) => doctor.recordWatch(checks, started),
    });
    app.addHook('onReady', async () => watch.start());
    app.addHook('preClose', async () => watch.stop());
  }
  // Stored config layers with retired settings are rewritten once, with a notice per layer (VM-1601): at start, before
  // the scheduler reads them.
  if (db) {
    app.addHook('onReady', async () => {
      try {
        const swept = sweepConfigLayers({
          repos: db.repos,
          events: bus,
          transaction: db.transaction,
          now,
        });
        if (swept.length) {
          app.log.info(
            {
              layers: swept.map((l) => ({
                layer: l.layer,
                project_id: l.project_id,
                keys: l.changes.map((c) => c.key),
              })),
            },
            'config layers migrated',
          );
        }
      } catch (err) {
        app.log.warn({ err }, 'config migration sweep failed');
      }
    });
  }
  // Stored idempotent responses that hold a token (written before task VM-325 kept secrets out) go at start.
  if (db) {
    app.addHook('onReady', async () => {
      const purged = db.repos.idempotency.purgeSecrets();
      if (purged) app.log.info({ purged }, 'removed stored idempotent responses holding a token');
    });
  }
  // In-progress tasks no active run holds go back to ready (task VM-128): at startup and every 10 minutes, with the
  // scheduler (the release when a run ends does not depend on this). The stuck-in-review watchdog (VM-138) shares it.
  if (db && schedulerEnabled) {
    const reviewWatchdog = new ReviewWatchdog({ repos: db.repos, ...(bus ? { events: bus } : {}), now });
    const reconcile = () => {
      try {
        const released = reconcileOrphanTasks({ repos: db.repos, ...(bus ? { events: bus } : {}), now });
        if (released.length) app.log.info({ tasks: released.map((t) => t.key) }, 'released orphaned in-progress tasks');
      } catch (err) {
        app.log.warn({ err }, 'releasing orphaned tasks failed');
      }
      // Tasks stuck in review reach the inbox (task VM-138), by code on the same tick.
      try {
        const { raised } = reviewWatchdog.sweep();
        if (raised.length) app.log.info({ items: raised.map((i) => i.title) }, 'tasks stuck in review');
      } catch (err) {
        app.log.warn({ err }, 'review watchdog failed');
      }
    };
    let timer: NodeJS.Timeout | undefined;
    app.addHook('onReady', async () => {
      reconcile();
      timer = setInterval(reconcile, 10 * 60_000);
      timer.unref();
    });
    app.addHook('preClose', async () => clearInterval(timer));
  }
  app.decorate('scheduler', scheduler);
  app.decorate('runs', runService);
  app.decorate('runMerges', runMerges);
  // Run merges a previous master process queued but never ran (VM-2012): queued again once the app is ready.
  if (runMerges) {
    const merges = runMerges;
    app.addHook('onReady', async () => {
      const queued = merges.recoverPending();
      if (queued) app.log.info({ queued }, 'queued run merges left by the previous master process');
    });
  }
  if (nodeService && mcpService) {
    mcpService.nodes = nodeService;
    // The daily MCP re-check (VM-2193): servers runs get, on connected nodes whose last check is a day old. Hourly
    // ticks (a node that was offline is caught up within the hour), the first 20 min after the start.
    const mcp = mcpService;
    let recheckTimer: NodeJS.Timeout | undefined;
    let rechecking = false;
    const recheckTick = () => {
      if (rechecking) return;
      rechecking = true;
      void mcp
        .recheckDue((msg, err) => app.log.warn({ err }, msg))
        .then((ran) => {
          if (ran.length) app.log.info({ checks: ran.length }, 'MCP servers re-checked');
        })
        .catch((err: unknown) => app.log.warn({ err }, 'MCP re-check failed'))
        .finally(() => (rechecking = false));
    };
    app.addHook('onReady', async () => {
      recheckTimer = setTimeout(() => {
        recheckTick();
        recheckTimer = setInterval(recheckTick, 3_600_000);
        recheckTimer.unref();
      }, 20 * 60_000);
      recheckTimer.unref();
    });
    app.addHook('onClose', async () => clearTimeout(recheckTimer));
  }
  // MCP installs on nodes run as jobs (task 257).
  if (jobs && mcpService) jobs.register(MCP_INSTALL_JOB, mcpInstallRunner(mcpService));
  // Device logins on nodes (task 281): completion updates the account's node login state.
  if (nodeService && accountService) nodeService.loginReports = (nodeId, msg) => accountService.loginDone(nodeId, msg);
  // Logins a master restart cut off end as failed instead of hanging at "started" (task 290).
  if (accountService) app.addHook('onReady', async () => void accountService.failInterruptedLogins());
  if (nodeService && db && jobs) {
    // `docker.prune` (task 247): removals go through the same authorised, audited path as manual actions.
    jobs.register('docker.prune', pruneRunner(nodeService, new DockerActionService(nodeService, bus), db.repos));
    // Scheduled prunes (node setting `maintenance.prune_window`, task VM-134): checked every 5 minutes.
    const pruned = new Map<string, number>();
    const pruneTick = () => {
      try {
        const global = (db.repos.config.get()?.data ?? {}) as ConfigOverrides;
        const tz = ownerTimeZone(resolveConfig({ global }).config.schedule.timezone);
        const now = Date.now();
        for (const nodeId of prunesDue(db.repos.nodes.list(), now, tz, pruned)) {
          pruned.set(nodeId, now);
          jobs.enqueue({
            kind: 'docker.prune',
            scope: 'node',
            project_id: null,
            node_id: nodeId,
            params: scheduledPruneParams(nodeId) as unknown as JsonObject,
            max_attempts: 1,
            created_by: 'system',
          });
        }
      } catch (err) {
        app.log.warn({ err }, 'scheduled prune failed');
      }
    };
    let pruneTimer: NodeJS.Timeout | undefined;
    app.addHook('onReady', async () => {
      pruneTimer = setInterval(pruneTick, 5 * 60_000);
      pruneTimer.unref();
    });
    app.addHook('onClose', async () => clearInterval(pruneTimer));
    // Node scripts (task 356): `script.run` on a node, the transport of the pipeline node-based step targets.
    nodeScripts = new NodeScripts({
      repos: db.repos,
      nodes: nodeService,
      // Pipeline runs start before the server listens: no node can be connected yet (VM-2261).
      nodeReturnMs: NODE_RETURN_MS,
      // Tokens of the project's machine account through the run dispatcher's per-principal queue.
      git: {
        issue: (projectId, slug, repos, tokenName) =>
          runDispatcher ? runDispatcher.scriptGitEnv(projectId, slug, repos, tokenName) : Promise.resolve(null),
        revoke: (slug, tokenName) => runDispatcher?.revokeScriptGit(slug, tokenName) ?? Promise.resolve(),
      },
      ...(gitReadProxy ? { readProxy: gitReadProxy } : {}),
      log: (msg, data) => app.log.warn(data ?? {}, msg),
      // Steps on a deploy target push and pull the project's images through its registry (task VM-208).
      registryAccess: (project) => registryServiceRef?.imageAccess(project) ?? null,
    });
    // Scheduled tool updates on nodes (task 279): policy auto|notify|manual per tool, `tools.check_interval_hours`.
    jobs.register(
      TOOL_UPDATE_JOB,
      toolUpdateRunner({
        nodes: nodeService,
        registry: toolRegistry ?? npmRegistry(process.env.VIBEM_NPM_REGISTRY?.trim() || undefined),
        repos: db.repos,
        ...(bus ? { events: bus } : {}),
        ...(updateDigest ? { digest: updateDigest } : {}),
      }),
    );
    // Master-level preinstall list (task 266): node connect and changes of `tools.preinstall|exclude` queue jobs.
    // Nodes whose pass waits for a run image (VM-666): their next ended run queues it again.
    const preinstallDeferred = new Set<string>();
    jobs.register(
      TOOL_PREINSTALL_JOB,
      toolPreinstallRunner({
        nodes: nodeService,
        repos: db.repos,
        deferred: preinstallDeferred,
        ...(bus ? { events: bus } : {}),
        // `mcp` catalog entries (task 296): the MCP catalog's install spec, installed like a run's first use.
        mcpInstall: async (nodeId, name) => {
          const entry = db.repos.mcpCatalog.get(name);
          if (!entry?.install) throw new Error(`MCP server ${name} has no node install`);
          return nodeService.mcpInstall(nodeId, { name: entry.name, command: entry.command, install: entry.install });
        },
      }),
    );
    const preinstall = new ToolPreinstallTrigger({
      jobs,
      nodes: nodeService,
      repos: db.repos,
      deferred: preinstallDeferred,
    });
    // Nix packages (task 298): node connect and changes of `packages.*` queue package_sync jobs.
    jobs.register(
      PACKAGE_SYNC_JOB,
      packageSyncRunner({ nodes: nodeService, repos: db.repos, ...(bus ? { events: bus } : {}) }),
    );
    jobs.register(PACKAGE_GC_JOB, packageGcRunner({ nodes: nodeService }));
    // Update packages on a node (task VM-489): the tool update with apply, then the Nix sync, one summary.
    jobs.register(
      PACKAGES_UPDATE_JOB,
      packagesUpdateRunner({
        nodes: nodeService,
        tools: toolUpdateRunner({
          nodes: nodeService,
          registry: toolRegistry ?? npmRegistry(process.env.VIBEM_NPM_REGISTRY?.trim() || undefined),
          repos: db.repos,
          ...(bus ? { events: bus } : {}),
        }),
        nix: packageSyncRunner({ nodes: nodeService, repos: db.repos, ...(bus ? { events: bus } : {}) }),
        ...(updateDigest ? { digest: updateDigest } : {}),
        ...(bus ? { events: bus } : {}),
      }),
    );
    jobs.register(NIXPKGS_INDEX_JOB, nixpkgsIndexRunner(nixpkgsIndex));
    jobs.register(NIXPKGS_PREVIEW_JOB, nixpkgsPreviewRunner({ repos: db.repos, index: nixpkgsIndex, source: nixpkgs }));
    const packageSync = new PackageSyncTrigger({ jobs, nodes: nodeService, repos: db.repos });
    nodeService.onConnected = (nodeId) => {
      preinstall.onConnected(nodeId);
      packageSync.onConnected(nodeId);
      // Messages held for a controller asleep on this node, or with no node to start on (VM-2226).
      runService?.nodeConnected();
      // Run merges that wait for this node (VM-2265).
      runMerges?.nodeConnected(nodeId);
    };
    if (bus) {
      const off = bus.subscribe((event) => {
        preinstall.onEvent(event);
        packageSync.onEvent(event);
      });
      app.addHook('onClose', async () => void off());
    }
    const toolUpdates = new ToolUpdateScheduler({ jobs, nodes: nodeService, repos: db.repos, now });
    app.decorate('toolUpdates', toolUpdates);
    // Task VM-488: the per-version "Tool update failed" health items of earlier versions are retired once; one item
    // per node replaces them (the offers are folded into the updates digest, VM-486; Update all is POST /updates/apply).
    retireToolItems(db.repos, bus);
    app.addHook('onReady', async () => toolUpdates.start());
    app.addHook('onClose', async () => toolUpdates.stop());
  }
  if (db && secretVault) {
    // Generic remotes have no webhooks: poll them for external pushes (task 334, `git.poll_minutes`).
    const poller = new RemotePoller({
      repos: db.repos,
      vault: secretVault,
      ...(bus ? { events: bus } : {}),
      ...(lsRemote ? { lsRemote } : {}),
      // SSH remotes too (VM-964): git ls-remote over SSH with the repo's key on the master (not with an injected
      // http lister: tests reach no SSH host).
      ...(deployKeys && knownHosts && !lsRemote
        ? {
            sshUpstream: (repo: Repo) => {
              try {
                return sshUpstreamOf(repo);
              } catch {
                return null;
              }
            },
            ssh: { dir: join(env.dataDir, 'ssh-poll'), onHostKeyFailure: sshHostKeyFailure },
          }
        : {}),
      now,
      log: (msg, data) => app.log.warn(data ?? {}, msg),
    });
    app.addHook('onReady', async () => poller.start());
    app.addHook('onClose', async () => poller.stop());
  }
  if (nodeService && db) {
    // Disk quotas and automatic node GC (task 132).
    nodeService.disk = new NodeDiskMonitor({
      repos: db.repos,
      transaction: db.transaction,
      ...(bus ? { events: bus } : {}),
      now,
      gc: nodeService.autoDiskGc,
      stopOnNode: (nodeId, runId, reason) => nodeService.stopRun(nodeId, runId, reason),
      onError: (err) => app.log.warn({ err }, 'disk monitor'),
    });
    nodeService.history = nodeHistory;
    // The node agent's own memory against its container limit (task VM-551).
    nodeService.agentMemory = new NodeAgentMemoryMonitor({ repos: db.repos, ...(bus ? { events: bus } : {}), now });
    // GPU VRAM per run (task VM-191): a run above its GPU request's vram_mb is warned or stopped (gpu.enforce_vram).
    nodeService.vram = new NodeVramMonitor({
      repos: db.repos,
      transaction: db.transaction,
      ...(bus ? { events: bus } : {}),
      ...(runLog ? { runLog } : {}),
      now,
      enforce: (projectId) => {
        const project = db.repos.projects.get(projectId);
        return resolveConfig({
          global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides,
          ...(project ? { project: (project.config_overrides ?? {}) as ConfigOverrides } : {}),
        }).config.gpu.enforce_vram;
      },
      stopOnNode: (nodeId, runId, reason) => nodeService.stopRun(nodeId, runId, reason),
      onError: (err) => app.log.warn({ err }, 'vram monitor'),
    });
    // Node re-check (task VM-37): pending OS updates, a needed reboot, an old agent → one health item per node.
    if (updateDigest) nodeService.updates = new NodeUpdateMonitor({ digest: updateDigest });
    // Thermal policy (task VM-3): a hot node's running runs get less CPU until it cools down.
    if (runService) {
      nodeService.thermal = new NodeThermalMonitor({
        repos: db.repos,
        ...(bus ? { events: bus } : {}),
        control: (run, action, actor) => runService.control(run, action, actor),
        onError: (err) => app.log.warn({ err }, 'thermal policy'),
      });
    }
  }
  app.addHook('onReady', async () => orphans?.start());
  app.addHook('preClose', async () => orphans?.stop());
  app.decorate('orphans', orphans);
  app.addHook('onReady', async () => nodeService?.start());
  // Before the node sockets close (VM-2258): an interrupted step still gets its `script.stop`, and its run ends as
  // interrupted instead of taking the lost connection for a failed step (a retry or rollback beside the running deploy).
  app.addHook('preClose', async () => pipelineJobs?.stop());
  // Also before them (VM-2265): a run merge its node is cut off from keeps its mark for the next master process.
  app.addHook('preClose', async () => runMerges?.close());
  app.addHook('preClose', async () => nodeService?.stop());
  app.decorate('nodes', nodeService);
  // Per-run preview origins (tasks 253, 271): routes on the root instance for `<run>-<port>.<suffix>`; the suffix is
  // config preview.host, VIBEM_PREVIEW_HOST or `<master ip>.sslip.io`, read per request.
  const masterIp = detectMasterIp({
    publicHosts: env.publicHosts,
    runMasterUrl: process.env.VIBEM_RUN_MASTER_URL?.trim() || undefined,
  });
  const previewHost = db
    ? new PreviewHost({
        repos: db.repos,
        envHost: env.previewHost,
        masterIp: () => masterIp,
        ...(previewResolver ? { resolver: previewResolver } : {}),
      })
    : undefined;
  const previewSessions = logins ? new PreviewSessions(logins, now) : undefined;
  if (db && nodeService && previewHost && logins && previewSessions) {
    const deps = { repos: db.repos, logins };
    await registerPreviewHosts(app, deps, nodeService, () => previewHost.suffix(), previewSessions);
  }
  // Project templates (SPEC §17.14, task VM-777): built-ins + custom; entities applied once their services exist.
  const templateService = db
    ? new TemplateService({
        db,
        ...(bus ? { events: bus } : {}),
        now: () => new Date(now()).toISOString(),
        gitFor: (projectId) => projectGit.forProject(projectId),
        ...(secretVault ? { redactor: secretVault.redactor } : {}),
      })
    : undefined;
  // The git integration a repo is created on or imported with (VM-3117), or a project moves to (VM-3178).
  const repoHost =
    integrationService && gitProviders
      ? {
          host: async (ref: string, projectId: string) => {
            const name = await integrationService.gitHost(ref, projectId);
            const git = gitProviders.hostNamed(name);
            if (!git) throw HttpError.badRequest(`the git integration ${name} is not available`, { field: 'host' });
            return { name, git };
          },
        }
      : {};
  const projectService = db
    ? new ProjectService({
        db,
        git: gitProvider,
        gitFor: projectGit,
        ...repoHost,
        identity: (projectId) => projectConfigOf(db.repos, projectId).git.identity,
        ...(bus ? { events: bus } : {}),
        ...(secretVault ? { secrets: secretVault } : {}),
        ...(templateService ? { templates: templateService } : {}),
      })
    : undefined;
  // Delete project with a trash (decision 65, task 452): owner routes, the purge job and an hourly retention sweep.
  const projectTrash = db
    ? new ProjectTrash({
        db,
        git: gitProvider,
        gitFor: projectGit,
        ...(bus ? { events: bus } : {}),
        ...(jobs ? { jobs } : {}),
        dataDir: env.dataDir,
        ...(artifactService ? { artifacts: artifactService } : {}),
        ...(transcripts ? { transcripts } : {}),
        ...(projectFiles ? { projectFiles } : {}),
        ...(nodeService ? { nodePurge: (project) => nodeService.purgeProject(project) } : {}),
        tasksPurged: (project) => new TaskService({ db, ...(bus ? { events: bus } : {}) }).projectPurged(project),
        now,
      })
    : undefined;
  if (projectTrash && jobs) {
    jobs.register(PROJECT_PURGE_JOB, projectTrash.runner());
    let trashTimer: NodeJS.Timeout | undefined;
    const trashSweep = () => {
      try {
        projectTrash.sweep();
      } catch (err) {
        app.log.warn({ err }, 'trash sweep failed');
      }
    };
    app.addHook('onReady', async () => {
      trashSweep();
      trashTimer = setInterval(trashSweep, WORKSHOP_SWEEP_MS);
      trashTimer.unref();
    });
    app.addHook('onClose', async () => clearInterval(trashTimer));
  }
  // Workshop sleep (task 441): hourly sweep — idle workshops go dormant, long-dormant ones are archived.
  if (db && runService && projectService) {
    const sleep = new WorkshopSleep({
      repos: db.repos,
      stopRun: (run, actor, why) => runService.softStop(run, 'system', actor, why),
      archive: (project, actor) => projectService.act(project, 'archive', actor),
      ...(bus ? { events: bus } : {}),
      now,
      log: (msg, data) => app.log.warn(data ?? {}, msg),
    });
    let sleepTimer: NodeJS.Timeout | undefined;
    const sweep = () =>
      void sleep.sweep().catch((err: unknown) => app.log.warn({ err }, 'workshop sleep sweep failed'));
    app.addHook('onReady', async () => {
      sleepTimer = setInterval(sweep, WORKSHOP_SWEEP_MS);
      sleepTimer.unref();
    });
    app.addHook('onClose', async () => clearInterval(sleepTimer));
  }
  // Sleeping sessions wake on their scheduled wake-ups (VM-958): resumed with a short message at that time.
  const sessionWakeups =
    db && runService && transcriptService
      ? new SessionWakeups({
          sleeping: () => db.repos.runs.list({ status: 'idle' }) as Run[],
          wakeOf: (id) => transcriptService.activity(id).wake,
          resume: async (run, message) => {
            const project = db.repos.projects.get(run.project_id) as Project | undefined;
            if (!project) return;
            // A project controller's message goes through its delivery (held on a usage limit, VM-645); only to its
            // current session — an older one stays asleep. Chats and the global controller take the input directly.
            if (run.mode === 'controller' && !project.internal) {
              if (runService.controllerOf(project)?.id !== run.id) return;
              await runService.controllerSend(project, message, 'system');
              return;
            }
            await runService.input(run, message, 'system');
          },
          now,
          log: (msg, data) => app.log.warn(data, msg),
        })
      : undefined;
  app.decorate('sessionWakeups', sessionWakeups);
  if (sessionWakeups) {
    const wakeups = sessionWakeups;
    let wakeTimer: NodeJS.Timeout | undefined;
    app.addHook('onReady', async () => {
      wakeTimer = setInterval(() => {
        void wakeups.tick().catch((err: unknown) => app.log.warn({ err }, 'session wake-ups failed'));
        // Sessions asleep for longer than kept sessions live end with a summary (VM-959).
        void runService
          ?.expireSleeping()
          .catch((err: unknown) => app.log.warn({ err }, 'expiring sleeping sessions failed'));
        // Guard holds nobody decided in time end cleanly (VM-1763).
        try {
          app.guards?.expireHolds();
        } catch (err) {
          app.log.warn({ err }, 'expiring guard holds failed');
        }
        // Soft stops whose 2 minutes are over end hard (VM-1656).
        void runService
          ?.finishSoftStops()
          .catch((err: unknown) => app.log.warn({ err }, 'finishing soft stops failed'));
        // Sessions whose wake-up failed and whose messages still wait (VM-2477).
        void runService?.retryWakes().catch((err: unknown) => app.log.warn({ err }, 'waking sessions again failed'));
        // Runs waiting for their automatic setup retry (VM-1744) whose backoff is over go to their node again.
        void runService
          ?.dispatchSetupRetries()
          .catch((err: unknown) => app.log.warn({ err }, 'dispatching setup retries failed'));
      }, WAKEUP_TICK_MS);
      wakeTimer.unref();
    });
    app.addHook('onClose', async () => clearInterval(wakeTimer));
  }
  // Context thresholds of work runs (VM-1679): checked when the transcript reports the session's context.
  if (runService && bus) {
    const runs = runService;
    const checking = new Set<string>();
    const off = bus.subscribe((event) => {
      if (event.type !== 'run.event') return;
      // An ephemeral event: the run is in its data, not on the envelope.
      const data = event.data as { run_id?: string; entries?: { events?: { kind?: string }[] }[] } | undefined;
      const runId = data?.run_id;
      if (!runId || checking.has(runId)) return;
      if (!data.entries?.some((e) => e.events?.some((ev) => ev.kind === 'context'))) return;
      const run = db?.repos.runs.get(runId) as Run | undefined;
      if (!run) return;
      checking.add(runId);
      void runs
        .checkContext(run)
        .catch((err: unknown) => app.log.warn({ err, run_id: runId }, 'checking the context thresholds failed'))
        .finally(() => checking.delete(runId));
    });
    app.addHook('onClose', async () => void off());
  }
  // Work runs kept on a usage limit resume after the reset or on another account of the provider (VM-1677).
  if (db && runService && accountService && nodeService) {
    const runs = runService;
    const accounts = accountService;
    const nodes = nodeService;
    const query = (run: Run) => ({
      provider: run.provider,
      projectId: run.project_id,
      nodeId: run.node_id ?? '',
      mode: run.mode as AccountMode,
    });
    const limited = (limitedSessions = new LimitedSessions({
      idle: () => db.repos.runs.list({ status: 'idle' }) as Run[],
      account: (id) => db.repos.accounts.get(id),
      usable: (account, run) => accounts.usable(account, query(run)),
      another: (run, current) => {
        // A design variant's session moves only among the accounts the variant names (VM-2302).
        const variant = runs.variantOf(run);
        const next = accounts.select({
          ...query(run),
          login: current && current.secret !== null ? 'vault' : 'node',
          ...(variant ? { names: variant.accounts } : {}),
        });
        // Run profiles do not apply to a variant, as at its start.
        if (!next || variant) return next ?? null;
        // A strict pin of its tasks' run profiles keeps the session waiting for the pinned account (VM-2029).
        const lane = run.lane_id ? (db.repos.lanes.get(run.lane_id) ?? null) : null;
        const profiles = db.repos.tasks.getMany(claimIds(run)).map((t) => effectiveRunProfile(t, lane));
        return keptMoveAllowed(run, next, profiles, db.repos.accounts) ? next : null;
      },
      held: (run) => runs.resumeHold(run),
      sync: (run) => runs.syncLimitAside(run),
      connected: (nodeId) => nodes.connected(nodeId),
      resume: async (run, message, moveTo) => {
        await runs.resumeLimited(run, message, 'system', moveTo);
      },
      expire: async (run, reason) => {
        await runs.endLimitKept(run, reason, 'system');
      },
      now,
      log: (msg, data) => app.log.warn(data, msg),
    }));
    let limitTimer: NodeJS.Timeout | undefined;
    app.addHook('onReady', async () => {
      limitTimer = setInterval(
        () => void limited.tick().catch((err: unknown) => app.log.warn({ err }, 'resuming limited sessions failed')),
        limitKeepTesting(process.env).tickMs ?? LIMIT_RESUME_TICK_MS,
      );
      limitTimer.unref();
    });
    app.addHook('onClose', async () => clearInterval(limitTimer));
  }
  // The global controller (task 77): one pinned session in the master's internal project.
  const globalController =
    db && runService && projectService
      ? new GlobalController({
          repos: db.repos,
          projects: projectService,
          runs: runService,
          // Its own git on the master (task VM-178): a broken default provider never takes it down. It stays on
          // `builtin`/`none` once there; without any provider configured (`none` default) it needs none either.
          ...(gitProviders
            ? {
                gitProvider: (current?: string | null) =>
                  current === 'builtin' || current === 'none'
                    ? current
                    : gitProviders.defaultName() !== 'none' && gitProviders.get('builtin')
                      ? 'builtin'
                      : 'none',
              }
            : {}),
          log: (msg) => app.log.warn(msg),
        })
      : undefined;
  // Danger mode started or ended (task VM-473): the global controller's session with the wrong rights ends at once
  // (an elevated one mid-turn too); the next message starts one on the right runtime.
  if (bus && globalController && runService) {
    const off = bus.subscribe((event) => {
      const row = event.type === 'activity' ? (event.data as ActivityEvent) : null;
      if (row?.type !== 'danger.started' && row?.type !== 'danger.ended') return;
      const project = globalController.project();
      if (!project) return;
      runService.dangerChanged(project).catch((err: unknown) => {
        app.log.warn({ err }, 'ending the global controller session after a danger mode change failed');
      });
    });
    app.addHook('onClose', async () => void off());
  }
  // Branch protection of hosted project repos (task 287): reconciled once per start, in the background.
  if (db) {
    app.addHook('onReady', async () => {
      // Provider access only where the provider hosts the remote (VM-1369, rows bound before VM-1364).
      void repairProviderAccess({
        db,
        gitFor: (repo) => repoGit(projectGit, repo),
        ...(bus ? { events: bus } : {}),
        log: (msg) => app.log.warn(msg),
      }).then(
        (r) =>
          r.cleared.length &&
          app.log.warn(`provider access removed from ${r.cleared.join(', ')}: the git provider does not host them`),
        (err: unknown) => app.log.warn({ err }, 'provider access repair failed'),
      );
      // Per provider: the repos of the projects it hosts (task 411).
      const byProvider = new Map<GitProvider, Repo[]>();
      for (const p of db.repos.projects.list().filter((p) => p.status !== 'archived')) {
        // Only repos the project may reach on their provider (task 414).
        for (const row of db.repos.repos.list(p.id).filter((r) => r.provider_access)) {
          const provider = repoGit(projectGit, row);
          if (!provider.capabilities.branchProtection) continue;
          byProvider.set(provider, [...(byProvider.get(provider) ?? []), row]);
        }
      }
      for (const [provider, rows] of byProvider) {
        void reconcileBranchProtection(provider, rows, (msg) => app.log.warn(msg)).then(
          (r) => r.protected.length && app.log.info(`branch protection reconciled for ${r.protected.length} repo(s)`),
          () => undefined,
        );
      }
    });
  }

  await app.register(
    async (api) => {
      // The pipeline executor, late-bound: a deleted pipeline's active runs are cancelled (VM-2100), and so is the run
      // of a cancelled `pipeline_run` job (VM-2240).
      const pipelineRunRef: { current?: PipelineRunService } = {};
      // Registered vault values never reach stored text (tasks, memory, inbox, summaries…): an agent that read a secret
      // from its env and wrote it into a task must not publish it to every token of the project (task 246). Exact
      // values only; the secrets and auth routes take values/passwords by design.
      api.addHook('preValidation', async (request) => {
        if (request.body === undefined || request.body === null || typeof request.body !== 'object') return;
        const route = request.routeOptions.url ?? '';
        if (route.startsWith('/api/v1/secrets') || route.startsWith('/api/v1/auth/')) return;
        // Credentials in the body (the provisioning command's join token, task 510; the join and probe tokens,
        // task VM-296) go to the route that checks them, not into stored text: they must arrive intact.
        if (CREDENTIAL_BODY_ROUTES.includes(route)) return;
        // Fields that take a pasted secret (`{"value"}`, task VM-65) are the one exemption: they go to the vault.
        const secretInputs = SECRET_INPUT_FIELDS[route];
        // A pasted snippet of the owner: its secrets go to the vault, the route cleans the rest (VM-2870).
        const snippet = request.principal?.grant.kind === 'owner' ? OWNER_SNIPPET_FIELDS[route] : undefined;
        const pasted = snippet ? (request.body as Record<string, unknown>)[snippet] : undefined;
        request.body = secretInputs
          ? redactExceptSecretInputs(request.body, secretInputs, (b) => redactor.redactValues(b))
          : redactor.redactValues(request.body);
        if (snippet && typeof pasted === 'string') request.body = { ...(request.body as object), [snippet]: pasted };
      });
      if (authService) {
        const browser = new BrowserGuard({ publicHosts: env.publicHosts, allowedOrigins: env.allowedOrigins });
        // Owner setup also chooses the tools every node preinstalls (task 266).
        const setupTools = db
          ? {
              resolve: (choice: string | readonly string[] | undefined) =>
                preinstallList(choice ?? env.setupTools ?? 'recommended'),
              apply: (list: string[]) => configService!.patchGlobal({ tools: { preinstall: list } }, 'owner'),
              // First-run defaults (VM-1658): the browser's time zone, the address it opened, the scheduler switch.
              defaults: (d: { timezone?: string; ui_url?: string; scheduler?: 'on' | 'off' }) =>
                configService!.patchGlobal(
                  {
                    ...(d.timezone ? { schedule: { timezone: d.timezone } } : {}),
                    ...(d.ui_url ? { notifications: { ui_url: d.ui_url } } : {}),
                    ...(d.scheduler ? { cluster: { scheduler: d.scheduler } } : {}),
                  },
                  'owner',
                ),
              info: () => ({
                tools: toolCatalog(db.repos).tools,
                install_kind: env.installKind,
                default_tools: preinstallList(env.setupTools ?? 'recommended'),
                scheduler: resolveConfig({ global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides }).config
                  .cluster.scheduler,
                git: {
                  provider: (gitProviders?.default() ?? gitProvider).name,
                  choices: gitProviders?.setupChoices() ?? [],
                },
              }),
              // The wizard's git provider choice (task VM-44); a master with a fixed provider offers none.
              ...(gitProviders
                ? {
                    git: {
                      validate: (choice: SetupGitChoice) => gitProviders.validateSetup(choice),
                      test: async (choice: SetupGitChoice) => ({
                        ...(await gitProviders.probeSetup(choice)),
                        poll_minutes: setupPollMinutes(db.repos),
                      }),
                      apply: (choice: SetupGitChoice) => void gitProviders.applySetup(choice, 'owner'),
                    },
                  }
                : {}),
            }
          : undefined;
        await registerAuth(api, authService, tokenService, browser, setupTools);
      }
      if (db && tokenService) registerTokenRoutes(api, { repos: db.repos }, tokenService, bus, logins);
      if (db) registerActivityRoutes(api, { repos: db.repos });
      if (db && projectService)
        registerProjectRoutes(api, { repos: db.repos }, projectService, projectTrash, inlineSecrets, secretNeeds);
      if (db && integrationService && configService) {
        // Master settings export / import for a new install (SPEC §17.16.1, task VM-1543).
        registerSettingsArchiveRoutes(
          api,
          { repos: db.repos },
          new SettingsArchiver({
            db,
            integrations: integrationService,
            config: configService,
            prompts: new PromptService({ db, ...(bus ? { events: bus } : {}) }),
            newId,
            ...(secretVault ? { secrets: secretVault } : {}),
            ...(bus ? { events: bus } : {}),
          }),
        );
      }
      if (db && projectService) {
        // Project export / import (SPEC §17.16, task VM-23); repo history as git bundles (task VM-774).
        await registerFolderImportRoute(
          api,
          { repos: db.repos },
          new FolderImporter({
            projects: projectService,
            memory: new MemoryService({ db, now, ...(bus ? { events: bus } : {}) }),
            identity: (projectId) => projectConfigOf(db.repos, projectId).git.identity,
            dir: join(env.dataDir, 'folder-imports'),
            log: (msg) => app.log.warn(msg),
          }),
        );
        const repoHistory =
          repoHistoryOption ?? new RepoHistory({ gitFor: projectGit, ...(secretVault ? { vault: secretVault } : {}) });
        registerProjectArchiveRoutes(
          api,
          { repos: db.repos },
          new ProjectExporter({
            db,
            transcripts: transcriptStore,
            history: repoHistory,
            providerKind: (projectId) => projectGit.forProject(projectId).name,
            ...(secretVault ? { redactor: secretVault.redactor } : {}),
            ...(bus ? { events: bus } : {}),
          }),
          new ProjectImporter({
            db,
            projects: projectService,
            ...(configService ? { config: configService } : {}),
            transcripts: transcriptStore,
            history: repoHistory,
            newId,
            gitFor: projectGit,
            ...(integrationService ? { tracker: integrationService } : {}),
            ...repoHost,
            // The global controller's workspace goes into the internal project (VM-1542).
            ...(globalController
              ? { internal: { current: () => globalController.project(), ensure: () => globalController.ensure() } }
              : {}),
            ...(gitProviders ? { gitProviders } : {}),
            ...(secretVault ? { secrets: secretVault } : {}),
            ...(bus ? { events: bus } : {}),
          }),
        );
      }
      if (db) {
        // Host keys and ssh ls-remote of the access tests (VM-2176 repos, VM-2185 remotes before their project).
        const accessBase = {
          hosts: db.repos.knownHosts,
          ...(pipelineSsh?.keyscan ? { keyscan: pipelineSsh.keyscan } : {}),
          lsRemoteSsh: (up: SshUpstream) =>
            (lsRemoteSsh ?? ((u: SshUpstream) => sshLsRemote({ dir: join(env.dataDir, 'ssh-access') }, u)))(up),
          recheck: (remote: string, projectId: string | null) =>
            knownHosts?.recheck(remote, projectId) ?? Promise.resolve(),
          // Push rights over ssh (VM-2184): receive-pack's ref advertisement, nothing pushed.
          ...(pushProbeSsh || !lsRemoteSsh
            ? {
                pushProbeSsh: (up: SshUpstream) =>
                  (
                    pushProbeSsh ??
                    ((u: SshUpstream) => sshReceivePackProbe({ dir: join(env.dataDir, 'ssh-access') }, u))
                  )(up),
              }
            : {}),
          ...(bus ? { events: bus } : {}),
        };
        const repoService = new RepoService({
          db,
          // A remote change drops the old repository's links; tasks waiting for its pull requests go back (VM-2312).
          tasks: new TaskService({ db, ...(bus ? { events: bus } : {}) }),
          ...(integrationService
            ? {
                trackerFor: (projectId: string) => integrationService.trackerFor(projectId),
                hasTracker: (projectId: string) => integrationService.hasTracker(projectId),
              }
            : {}),
          git: gitProvider,
          gitFor: projectGit,
          ...repoHost,
          ...(serviceProbe ? { probe: serviceProbe } : {}),
          identity: (projectId) => projectConfigOf(db.repos, projectId).git.identity,
          log: (msg) => app.log.warn(msg),
          ...(bus ? { events: bus } : {}),
          ...(secretVault ? { secrets: secretVault } : {}),
          // Default branch and warnings from the remote (task VM-69): http(s) only, the repo's own credential, or the
          // provider's for remotes given as a provider ref.
          inspectRemote: async ({ projectId, remote, credential, provider, host }) => {
            if (!/^https?:\/\//i.test(remote)) return null;
            const cred =
              credential && secretVault?.get(credential)
                ? parseCredential(secretVault.reveal(credential))
                : provider
                  ? ((await repoGit(projectGit, { project_id: projectId, host }).gitCredential?.()) ?? null)
                  : null;
            return (remoteInfo ?? gitRemoteInfo)(remote, cred ?? { username: '', password: '' });
          },
        });
        // The credential an http(s) repo's access test uses (VM-2176): its own, else the provider's for hosted repos.
        const accessCredential = async (repo: Repo) => {
          const cred = await repoCredential(repo, {
            reveal: (name) => (secretVault?.get(name) ? secretVault.reveal(name) : null),
            provider: () => repoGit(projectGit, repo).gitCredential?.(),
          });
          return cred ?? { username: '', password: '' };
        };
        // No `cause`: the original message holds the credential this one masks.
        const masked = (err: unknown, c: { password: string }) => {
          const msg = err instanceof Error ? err.message : String(err);
          return new Error(c.password ? msg.split(c.password).join('***') : msg);
        };
        registerRepoRoutes(
          api,
          { repos: db.repos },
          repoService,
          jobs,
          {
            repos: db.repos,
            ...(deployKeys ? { deployKeys } : {}),
            ...(knownHosts ? { knownHosts } : {}),
            // "Test access" (VM-2176): ls-remote from the master with what runs use.
            access: {
              ...accessBase,
              sshKey: (repo) => {
                const up = sshUpstreamOf(repo);
                return { key: up.key, secret: repo.credential };
              },
              lsRemoteHttp: async (repo) => {
                const c = await accessCredential(repo);
                try {
                  return { heads: await (lsRemote ?? gitLsRemote)(repo.remote, c) };
                } catch (err) {
                  throw masked(err, c);
                }
              },
              ...(pushProbeHttp || !lsRemote
                ? {
                    pushProbeHttp: async (repo: Repo) => {
                      const c = await accessCredential(repo);
                      try {
                        return await (pushProbeHttp ?? httpReceivePackProbe)(repo.remote, c);
                      } catch (err) {
                        throw masked(err, c);
                      }
                    },
                  }
                : {}),
              // Branch protection of merge_to through the linked integration (VM-2184): repos the provider hosts for
              // the project, as its merges see them.
              branchAccess: async (repo: Repo, branch: string) => {
                const name = repo.provider_access ? remoteName(repo) : null;
                if (!name) return null;
                const git = repoGit(projectGit, repo);
                if (!git.branchPushAccess) return null;
                return { provider: git.name, access: await git.branchPushAccess(name, branch) };
              },
            },
          },
          inlineSecrets,
          bus,
          secretVault,
        );
        registerGitAccountRoutes(
          api,
          { repos: db.repos },
          new GitAccountService({
            repos: db.repos,
            gitFor: projectGit,
            ...(gitProviders ? { defaultProvider: () => gitProviders.defaultName() } : {}),
            ...(runDispatcher ? { queue: (principal, fn) => runDispatcher.queueGitCall(principal, fn) } : {}),
          }),
        );
        registerGitLinkRoutes(
          api,
          { repos: db.repos },
          {
            repos: db.repos,
            ...(providerSync ? { sync: providerSync } : {}),
            ...(secretVault
              ? {
                  webhooks: {
                    vault: secretVault,
                    gitFor: projectGit,
                    baseUrl: env.gitBaseUrl,
                    ...(integrationPoller ? { deliveries: integrationPoller } : {}),
                  },
                }
              : {}),
          },
        );
        // Git server webhooks (Gitea, GitHub, GitLab; tasks VM-14, VM-781): public, authenticated by the delivery.
        if (secretVault) {
          new GitWebhooks({
            repos: db.repos,
            vault: secretVault,
            ...(providerSync ? { sync: providerSync } : {}),
            gitFor: projectGit,
            ...(ciRuns ? { ciRuns } : {}),
            tasks: new TaskService({ db, ...(bus ? { events: bus } : {}) }),
            ...(integrationPoller
              ? {
                  delivered: (id: string, repoId?: string) => integrationPoller.noteWebhook(id, repoId),
                  rejected: (id: string) => integrationPoller.noteRejected(id),
                }
              : {}),
            ...(bus ? { events: bus } : {}),
            log: (msg, data) => app.log.warn(data ?? {}, msg),
          }).register(api);
        }
        registerGitRoutes(
          api,
          { repos: db.repos },
          {
            git: gitProvider,
            ...(gitProviders ? { providers: gitProviders } : {}),
            repos: db.repos,
            ...(secretVault ? { vault: secretVault } : {}),
            ...(lsRemote ? { lsRemote } : {}),
            remoteAccess: accessBase,
            ...(pushProbeHttp || !lsRemote ? { pushProbeHttp: pushProbeHttp ?? httpReceivePackProbe } : {}),
          },
        );
        if (integrationService) {
          registerIntegrationRoutes(
            api,
            { repos: db.repos },
            integrationService,
            liveSmoke,
            integrationOps && integrationMcp ? { ops: integrationOps, mcp: integrationMcp } : undefined,
          );
        }
        if (configService) registerConfigRoutes(api, { repos: db.repos }, configService);
        registerPermissionRoutes(api, { repos: db.repos, now });
        registerPreferencesRoutes(
          api,
          { repos: db.repos },
          new PreferencesService({ repos: db.repos, ...(bus ? { events: bus } : {}) }),
        );
      }
      if (db) {
        const milestones = new MilestoneService({ db, now, ...(bus ? { events: bus } : {}) });
        const lanes = laneService!;
        const taskService = new TaskService({
          db,
          ...(bus ? { events: bus } : {}),
          milestoneTouched: (id, actor) => milestones.refresh(id, actor),
          taskSettled: (projectId, actor) => {
            lanes.refresh(projectId, actor);
            // Decisions whose tasks are all finished go stale (VM-1595); lane closes sweep on their own.
            sweepStaleMemory({ repos: db.repos, now, ...(bus ? { events: bus } : {}) }, projectId, actor);
          },
          laneScope,
          pausedLanes,
          ...pacingOpt,
          // A status set by the owner or a controller steers the running run holding the task (task VM-344); after
          // the transaction, never failing the change.
          ...(runService
            ? {
                steerRun: (runId: string, text: string) =>
                  setImmediate(() => {
                    const run = db.repos.runs.get(runId);
                    if (!run) return;
                    runService
                      .steer(run, text, 'system')
                      .catch((err: unknown) => app.log.warn({ err, run: runId }, 'status change not steered to run'));
                  }),
              }
            : {}),
          // Effective per project (task 51): off lets a dev run's review complete the task without a test run.
          requireTestVerification: (projectId) => {
            const project = db.repos.projects.get(projectId);
            return resolveConfig({
              global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides,
              project: (project?.config_overrides ?? {}) as ConfigOverrides,
            }).config.require_test_verification;
          },
          // Parent tasks complete with their subtasks (task VM-108).
          completeParentOn: (projectId) => {
            const project = db.repos.projects.get(projectId);
            return resolveConfig({
              global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides,
              project: (project?.config_overrides ?? {}) as ConfigOverrides,
            }).config.review.complete_parent_on;
          },
        });
        mirrorTaskService = taskService;
        const documents = (documentReviews = new DocumentReviews({ repos: db.repos, tasks: taskService }));
        if (bus) {
          const off = bus.subscribe((event) => {
            try {
              documents.onEvent(event);
            } catch (err) {
              app.log.error({ err }, 'closing a document-only task failed');
            }
          });
          app.addHook('onClose', async () => off());
        }
        registerMilestoneRoutes(api, { repos: db.repos }, milestones);
        // Pause points (task VM-95): checked on task/milestone events, pause the project and ask to resume.
        if (projectService) {
          const pausePoints = new PausePointService({
            repos: db.repos,
            ...(bus ? { events: bus } : {}),
            act: (p, action, actor) => projectService.act(p, action, actor),
            // Pause after cycle (VM-945): a drain waits for in-flight merges of ended runs.
            merging: (projectId) => runMerges?.busy(projectId) ?? false,
            now,
          });
          registerPausePointRoutes(api, { repos: db.repos }, pausePoints);
          // Resuming a project cancels its drain: an active, draining one (VM-945) or one paused meanwhile (VM-3195).
          projectService.onResume = (p, actor) => pausePoints.cancelDrain(p, actor);
          // A merge may end without a task event: draining projects are checked every 30 s too.
          const drainTimer = setInterval(() => {
            try {
              pausePoints.checkDraining();
            } catch (err) {
              app.log.error({ err }, 'pause after cycle check failed');
            }
          }, 30_000);
          drainTimer.unref();
          app.addHook('onClose', async () => clearInterval(drainTimer));
          if (bus) {
            const off = bus.subscribe((event) => {
              try {
                const actor = event.type === 'activity' ? (event.data as { actor?: string }).actor : undefined;
                pausePoints.onEvent({ ...eventOf(event), ...(actor ? { actor } : {}) });
              } catch (err) {
                app.log.error({ err }, 'pause point check failed');
              }
            });
            app.addHook('onClose', async () => off());
          }
        }
        registerLaneRoutes(api, { repos: db.repos }, lanes);
        const inbox = new InboxService({
          db,
          tasks: taskService,
          now,
          ...(bus ? { events: bus } : {}),
          onError: (err) => app.log.error({ err }, 'inbox auto-resolve sweep failed'),
          // "Discuss" hands the item to its controller (task 79).
          ...(runService && globalController
            ? {
                discussWith: async (item: InboxItem, message: string, actor: string) => {
                  const project = item.project_id ? db.repos.projects.get(item.project_id) : undefined;
                  // A check the master routes waits for a session that is just starting instead of going back to the
                  // owner (VM-2355); the owner's own Discuss gets the 409 and is sent again.
                  const hold = actor === 'owner' ? {} : { hold_if_unavailable: 'starting' as const };
                  // A project in the trash has no controller (task VM-677): the global controller discusses it.
                  if ((!project || project.status === 'deleted') && actor === 'system') {
                    const internal = await globalController.ensure();
                    const sent = await controllerEvents!.open(internal, ownerCheckEvent(item, message));
                    return { run_id: sent.run?.id ?? null };
                  }
                  if (!project || project.status === 'deleted')
                    return { run_id: (await globalController.say(message, actor, [], hold)).id };
                  // An owner check the master routes to the controller is a card (VM-3159), the owner's Discuss a message.
                  if (actor === 'system') {
                    const sent = await controllerEvents!.open(project as Project, ownerCheckEvent(item, message));
                    return { run_id: sent.run?.id ?? null };
                  }
                  // Held for the controller's usage limit (task VM-645): the item gets the note, no session yet.
                  const sent = await runService.controllerSend(project as Project, message, actor, [], {
                    item_id: item.id,
                    ...hold,
                  });
                  return { run_id: sent.run?.id ?? null };
                },
                // "Take this check" (task VM-460): owner checks go to the global controller (its danger session).
                takeWith: async (_item: InboxItem, message: string, actor: string) => {
                  const run = await globalController.say(message, actor);
                  return { run_id: run.id };
                },
                // A turn a Telegram message started (task VM-842): the global controller approves nothing in it.
                approvalHold: (_item: InboxItem, who: TaskActor) =>
                  who.actor === GLOBAL_CONTROLLER_ACTOR && telegramRef?.chatTurnOpen()
                    ? 'the global controller answers no approval during a turn started from Telegram: the owner ' +
                      'approves it in VibeMachine'
                    : null,
              }
            : {}),
        });
        inboxService = inbox;
        // Archiving or trashing a project closes its open items (task VM-677).
        if (bus) {
          const off = bus.subscribe((event) => {
            // Project events reach live listeners as `activity` envelopes carrying the stored row.
            const type = event.type === 'activity' ? (event.data as { type?: string } | null)?.type : event.type;
            if ((type !== 'project.deleted' && type !== 'project.archived') || !event.project_id) return;
            const project = db.repos.projects.get(event.project_id);
            try {
              inbox.closeForProject(
                { id: event.project_id, name: project?.name ?? event.project_id },
                type === 'project.deleted' ? 'deleted' : 'archived',
              );
            } catch (err) {
              app.log.error({ err }, 'closing the inbox items of a removed project failed');
            }
          });
          app.addHook('onClose', async () => void off());
        }
        // Notes of the controller queue (task VM-645) on the items of held messages.
        runService?.setItemNotes((itemId, text) => {
          const current = db.repos.inbox.get(itemId);
          if (current && current.status === 'open') inbox.message(current, text, 'system');
        });
        // Live answers (task VM-141): the owner's answer reaches running work runs on the task and the asking controller.
        if (bus && runService) {
          const live = new LiveAnswers({
            repos: db.repos,
            steer: (run, text) => runService.steer(run, text, 'system'),
            // Nobody sends an answer again: a session that is still starting gets it once it runs (VM-2353).
            // The answer to what a card asked goes into the card's thread (VM-3159).
            input: async (run, text, itemId) =>
              controllerEvents?.ownerAnswered(itemId, text) ||
              runService.controllerInput(run, text, 'system', [], { item_id: itemId, hold_if_unavailable: true }),
            ...(globalController ? { globalProject: () => globalController.project() } : {}),
            onError: (err, run) => app.log.warn({ err, run: run.id }, 'live answer not delivered'),
          });
          const off = bus.subscribe((event) => {
            if (event.type !== 'inbox.answered') return;
            void live
              .onAnswered(event.data as unknown as InboxItem)
              .catch((err: unknown) => app.log.warn({ err }, 'live answers failed'));
          });
          app.addHook('onClose', async () => void off());
        }
        // Owner checks the controller does (task VM-1761): a new check marked `handled_by` goes to its controller.
        if (bus) {
          const off = bus.subscribe((event) => {
            if (event.type !== 'inbox.created') return;
            const item = event.data as unknown as InboxItem;
            if (item?.type !== 'owner_task' || !item.handled_by) return;
            void inbox
              .sendToController(item)
              .catch((err: unknown) => app.log.warn({ err }, 'owner check routing failed'));
          });
          app.addHook('onClose', async () => void off());
        }
        // Controller design review (VM-218): with `task_types.design.approval: controller` a new design review item goes to
        // the project controller.
        if (bus && runService) {
          const designReviews = new DesignReviewRouter({
            repos: db.repos,
            send: (project, text, item) =>
              controllerEvents!.open(project, {
                kind: 'design_review',
                source: 'Design review',
                source_run_id: item.run_id ?? null,
                title: item.title,
                text,
                inbox_item_id: item.id,
              }),
            note: (item, text) => {
              const current = db.repos.inbox.get(item.id);
              if (current) inbox.handBack(inbox.message(current, text, 'system'), 'system', 'it could not take it');
            },
          });
          const off = bus.subscribe((event) => {
            if (event.type !== 'inbox.created') return;
            void designReviews
              .onCreated(event.data as unknown as InboxItem)
              .catch((err: unknown) => app.log.warn({ err }, 'design review routing failed'));
          });
          app.addHook('onClose', async () => void off());
        }
        const confirmations = new ConfirmationService({
          repos: db.repos,
          inbox,
          now,
          // A session's card stands in its chat (VM-3111): how long is the owner's setting, per project.
          sessionTtlMs: (run) => {
            try {
              return (
                resolveConfig({
                  global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides,
                  project: (db.repos.projects.get(run.project_id)?.config_overrides ?? {}) as ConfigOverrides,
                }).config.inbox.confirmation_minutes * 60_000
              );
            } catch {
              return DEFAULT_CONFIG.inbox.confirmation_minutes * 60_000; // invalid config: the default
            }
          },
          // A SQL write's confirmation shows its dry run (task VM-461).
          preview: (op, raw) =>
            op === 'runDbSql' && typeof (raw.body as { statement?: unknown } | null)?.statement === 'string'
              ? dbMaintenance?.preview((raw.body as { statement: string }).statement)
              : null,
        });
        // Approved calls are executed by the master itself as the caller (task VM-1035): an in-process replay of the
        // stored request with a one-time nonce and the confirmation attached.
        confirmations.executor = async (request, replay) => {
          const res = await app.inject({
            method: request.method as 'POST',
            url: request.url,
            headers: {
              [REPLAY_HEADER]: replay.nonce,
              [CONFIRM_HEADER]: replay.confirm,
              ...(request.if_match ? { 'if-match': request.if_match } : {}),
              ...(request.call_context ? { [CALL_CONTEXT_HEADER]: request.call_context } : {}),
              ...(request.body !== null && request.body !== undefined ? { 'content-type': 'application/json' } : {}),
            },
            ...(request.body !== null && request.body !== undefined ? { payload: JSON.stringify(request.body) } : {}),
          });
          let body: unknown;
          try {
            body = res.body ? JSON.parse(res.body) : null;
          } catch {
            body = { text: res.body.slice(0, 2000) };
          }
          return { status: res.statusCode, body };
        };
        app.decorate('confirmations', confirmations);
        // A stop gives running calls a moment to end, then answers the waiting reads (VM-2415); what it still cuts off is settled at the next start (VM-2297).
        app.addHook('preClose', () => confirmations.close(CONFIRMATION_DRAIN_MS));
        app.addHook('onReady', async () => {
          const interrupted = confirmations.settleInterrupted();
          if (interrupted) app.log.warn({ interrupted }, 'approved calls interrupted by the last stop ended as failed');
        });
        if (bus) {
          const off = bus.subscribe((event) => {
            if (event.type === 'inbox.answered') {
              const item = event.data as unknown as InboxItem;
              // After the answering transaction: the execution is a request of its own; not after close (VM-1186).
              setImmediate(() => !closed && confirmations.onAnswered(item));
            } else if (event.type === 'inbox.resolved') {
              // A card closed without an answer ends its confirmation as rejected (VM-1270).
              const item = event.data as unknown as InboxItem;
              setImmediate(() => !closed && confirmations.onResolved(item));
            } else if (event.type === 'job.finished') {
              const job = (event.data as { job?: Job }).job;
              // Not after close: a job a shutdown ended must not reach a closed database.
              if (job) setImmediate(() => !closed && confirmations.onJobFinished(job));
            }
          });
          let closed = false;
          // Requests nobody answered expire on time, not only when asked again (VM-1270).
          let expiry: ReturnType<typeof setInterval> | undefined;
          app.addHook('onReady', async () => {
            expiry = setInterval(() => {
              try {
                confirmations.expireDue();
                void confirmations.tellDue().catch((err: unknown) => app.log.warn({ err }, 'outcomes not sent'));
              } catch (err) {
                app.log.warn({ err }, 'confirmation expiry sweep failed');
              }
            }, 60_000);
            expiry.unref();
          });
          app.addHook('onClose', async () => {
            closed = true;
            if (expiry) clearInterval(expiry);
            off();
          });
        }
        // An owner's message that comes before the outcome's own (VM-3111) carries it as context (VM-1035).
        runService?.setControllerNotes((actor, chat) => confirmations.takeNotes(actor, chat));
        // The 'Needs me' queue (VM-1752): open owner actions of every project, chat requests included.
        registerNeedsMeRoutes(api, { repos: db.repos }, () =>
          needsMe({
            repos: db.repos,
            openInbox: () => inbox.list({ status: 'open' }, null, 'owner'),
            pendingRequests: () => chatRequestsRef?.pendingForOwner() ?? [],
            now,
          }),
        );
        const memoryService = new MemoryService({
          db,
          git: gitProvider,
          gitFor: projectGit,
          identity: (projectId) => projectConfigOf(db.repos, projectId).git.identity,
          now,
          ...(bus ? { events: bus } : {}),
        });
        const controllerRequests = runService
          ? new ControllerRequests({
              inbox,
              reload: (id) => db.repos.inbox.get(id),
              send: (project, request) => controllerEvents!.open(project, { kind: 'run_request', ...request }),
              // VM-1046: a request to place tasks in the lane they are in already is refused up front.
              ...(laneService
                ? {
                    laneOf: (project: Project, ref: string) => {
                      const task = db.repos.tasks.resolve(ref);
                      if (!task || task.project_id !== project.id) return null;
                      const lane = laneService.placement(task);
                      return lane ? { task_key: task.key, lane } : null;
                    },
                  }
                : {}),
            })
          : undefined;
        registerInboxRoutes(
          api,
          { repos: db.repos },
          inbox,
          taskService,
          confirmations,
          controllerRequests,
          bus && permissionService
            ? new NarrowRights({
                repos: db.repos,
                permissions: permissionService,
                events: bus,
                memory: memoryService,
                inbox,
                tasks: taskService,
                ...(integrationOps ? { ops: integrationOps } : {}),
                ...(controllerRequests ? { requests: controllerRequests } : {}),
              })
            : undefined,
        );
        const promptService = new PromptService({ db, ...(bus ? { events: bus } : {}) });
        promptService.seedHarness();
        registerPromptRoutes(api, { repos: db.repos }, promptService, taskService, db.repos);
        registerSearchRoutes(api, { repos: db.repos });
        registerMemoryRoutes(api, { repos: db.repos }, memoryService, taskService);
        // Owner checks from a running run push its branch and say how to get the build (task VM-276).
        const ownerCheckBuilds = runService
          ? new OwnerCheckBuilds({
              repos: db.repos,
              push: (run) => runService.push(run, 'system'),
              steer: (run, text) => runService.steer(run, text, 'system'),
              ...(bus ? { events: bus } : {}),
              now,
            })
          : undefined;
        if (ownerCheckBuilds && bus) {
          const offMerged = bus.subscribe((event) => {
            // Not a WebSocket type: it arrives as an `activity` envelope carrying the stored row.
            const row = event.type === 'activity' ? (event.data as ActivityEvent) : null;
            if (row?.type === 'run.merged') ownerCheckBuilds.onMerged(row);
          });
          app.addHook('onClose', async () => void offMerged());
        }
        // Deferred follow-ups (task VM-887): a backlog task that fires when its trigger holds.
        const followups = new FollowupService({
          db,
          tasks: taskService,
          ...(bus ? { events: bus } : {}),
          masterBuiltAt: () => masterBuildInfo.built_at,
          // VM-1954: `deployed:<KEY>` waits for a master build whose history has the task's merge commit.
          masterCommit: () => masterBuildInfo.commit,
          ...(mergeScan
            ? {
                buildProbe: (repo: Repo, commit: string, sha: string | null) => mergeScan.probeBuild(repo, commit, sha),
              }
            : {}),
          ...(runService
            ? {
                // VM-2018: nobody sends it again, so a controller that cannot take it now gets it once a session runs.
                sendController: (project: Project, text: string, task: Task) =>
                  controllerEvents!.open(
                    project,
                    { kind: 'follow_up', source: 'Follow-up', title: `${task.key} ${task.title}`, text },
                    true,
                  ),
              }
            : {}),
          onError: (err) => app.log.warn({ err }, 'follow-up check failed'),
        });
        app.addHook('onReady', async () => followups.start());
        app.addHook('onClose', async () => followups.stop());
        app.decorate('followups', followups);
        registerTaskRoutes(
          api,
          {
            repos: db.repos,
            now,
            ...(laneService ? { lanes: laneService } : {}),
            testRunReason: (task) => documentReviews?.blocker(task) ?? null,
            // Per-task merge on review (VM-1603).
            ...(runMerges ? { merges: runMerges } : {}),
            // Checks by touched path (VM-1745): the run's shell commands from its transcript.
            ...(transcriptService
              ? {
                  transcripts: (runId: string, opts: Parameters<TranscriptService['read']>[1]) =>
                    transcriptService.read(runId, opts),
                }
              : {}),
          },
          taskService,
          inbox,
          ownerCheckBuilds,
          followups,
        );
        // Automatic failure diagnosis (task VM-1022): failed runs and merge problems go to the controller.
        const diagnoses = new DiagnosisService({
          repos: db.repos,
          ...(bus ? { events: bus } : {}),
          notice: (projectId, text, taskIds) =>
            inbox.notice(projectId, { text, tasks: taskIds }, { kind: 'controller', actor: 'system' }),
          closeNotice: (item, actor) => void inbox.resolve(item, { kind: 'owner', actor }),
          // Nobody sends a diagnosis again: a controller that cannot take it now (queued, starting, no node) gets it
          // held in its queue (VM-2045, like follow-ups VM-2018).
          ...(runService
            ? {
                sendProject: (project: Project, text: string, d: Diagnosis) =>
                  controllerEvents!.open(project, diagnosisEvent(d, text), true),
              }
            : {}),
          ...(globalController
            ? {
                sendGlobal: async (text: string, d: Diagnosis) =>
                  controllerEvents!.open(await globalController.ensure(), diagnosisEvent(d, text), true),
              }
            : {}),
          now,
          onError: (err) => app.log.warn({ err }, 'failure diagnosis failed'),
        });
        app.addHook('onReady', async () => diagnoses.start());
        app.addHook('onClose', async () => diagnoses.stop());
        app.decorate('diagnoses', diagnoses);
        registerDiagnosisRoutes(api, { repos: db.repos }, diagnoses);
        // The flaky-test registry (VM-1669); open flaky-labelled tasks are linked once at start.
        const flakyTests = new FlakyTestService({ repos: db.repos, tasks: taskService });
        app.addHook('onReady', async () => {
          try {
            const linked = flakyTests.linkExisting();
            if (linked) app.log.info({ linked }, 'flaky tasks linked to the flaky-test registry');
          } catch (err) {
            app.log.warn({ err }, 'linking flaky tasks failed');
          }
        });
        registerFlakyTestRoutes(api, { repos: db.repos }, flakyTests);
        // Automations (SPEC §17.11, task 159): an outbox consumer acting through the same services as the API.
        const automationActions: AutomationActions = {
          createTask: (projectId, input, actor) => taskService.create(projectId, input, { kind: 'owner', actor }),
          createInbox: (projectId, input, actor) =>
            inbox.create({ type: 'blocked', ...(projectId ? { project_id: projectId } : {}), ...input }, null, {
              kind: 'owner',
              actor,
            }),
          // One open failure item per rule, updated by later failures, resolved by the next success (task 362).
          // Failures are health items keyed by the rule (task VM-166), updated by later failures and resolved by the
          // next success (task 362).
          reportFailure: (projectId, input, actor) => {
            const health = new HealthItems({ repos: db.repos, events: bus, now });
            const open = automationFailureItems(db.repos, actor)[0];
            if (!open) {
              const { item } = health.raise({
                key: failureKey(actor),
                ...(projectId ? { project_id: projectId } : {}),
                title: `${input.label ?? 'Automation'} ${input.name} failed`,
                context: input.context,
                by: actor,
              });
              return { id: item.id, count: 1 };
            }
            const count = failureCount(open.title) + 1;
            db.repos.inbox.update(open.id, {
              title: `${input.label ?? 'Automation'} ${input.name} failed (${count} times)`,
              // The episode (how often it came back, since when) stays with the item (VM-2401).
              context: open.dedup_key ? withHealthEpisode(input.context, healthEpisode(open)) : input.context,
            });
            const fresh = db.repos.inbox.get(open.id) ?? open;
            inbox.message(fresh, `Failed again (${count} times):\n\n${input.context}`, actor);
            return { id: open.id, count };
          },
          resolveFailure: (actor) => {
            const health = new HealthItems({ repos: db.repos, events: bus, now });
            // Without an open item it ends the quiet time after "Got it" (VM-2372).
            let n = health.resolve(failureKey(actor), 'it succeeded again') ? 1 : 0;
            for (const item of automationFailureItems(db.repos, actor)) {
              inbox.resolve(item, { kind: 'owner', actor }); // items from before VM-166
              n++;
            }
            return n;
          },
          startRun: async (projectId, input, actor) => {
            const project = db.repos.projects.get(projectId);
            if (!project) throw new Error('the project no longer exists');
            if (!runService) throw new Error('runs are not available on this master');
            return runService.start(project, input, actor);
          },
        };
        const automations = new AutomationService({
          repos: db.repos,
          now,
          ...(bus ? { events: bus } : {}),
          ...(secretVault ? { vault: secretVault } : {}),
          ...(inlineSecrets ? { inline: inlineSecrets } : {}),
          actions: automationActions,
          health: new HealthItems({ repos: db.repos, events: bus, now }),
        });
        // Runbooks (task 456): run as a chat with the runbook prompt; the run's end is recorded on the runbook.
        const runbooks = new RunbookService({
          repos: db.repos,
          now,
          ...(bus ? { events: bus } : {}),
          // Triggered runbooks ask first like scheduled ones (task VM-31): a non-blocking question Run / Skip.
          ask: (projectId, input, actor) =>
            inbox.create(
              {
                type: 'question',
                project_id: projectId,
                title: input.title,
                context: input.context,
                options: input.options,
                blocking: false,
                urgency: 'normal',
              },
              null,
              { kind: 'owner', actor },
            ),
          note: (itemId, text, actor) => {
            const item = db.repos.inbox.get(itemId);
            if (item) inbox.message(item, text, actor);
          },
          ...(runService
            ? {
                startChat: (project, body, actor, opts) => runService.startChat(project, body, actor, opts),
              }
            : {}),
        });
        runbooksRef = runbooks;
        registerRunbookRoutes(api, { repos: db.repos }, runbooks);
        // Runbook trigger "device came online" (task VM-31) and the answers to its questions.
        if (bus) {
          const off = bus.subscribe((event) => {
            // device.* are activity rows on the bus (no WS type of their own): the row is the envelope's data.
            const row = event.type === 'activity' ? (event.data as unknown as ActivityEvent) : null;
            const deviceId = (row?.data as { device_id?: unknown } | undefined)?.device_id;
            if (row?.type === 'device.connected' && typeof deviceId === 'string') {
              void runbooks.onDeviceConnected(deviceId).catch((err: unknown) => {
                app.log.warn({ err }, 'runbook device trigger failed');
              });
            } else if (row?.type === 'device.disconnected' && typeof deviceId === 'string') {
              runbooks.onDeviceDisconnected(deviceId);
            } else if (event.type === 'inbox.answered') {
              void runbooks.onInboxAnswered(event.data as unknown as InboxItem).catch((err: unknown) => {
                app.log.warn({ err }, 'runbook answer failed');
              });
            }
          });
          app.addHook('onClose', async () => void off());
        }
        // Schedules (task 104): cron-like recurring actions through the same services, ticked every 30 s.
        const schedules = new ScheduleService({
          repos: db.repos,
          actions: automationActions,
          ...(liveSmoke ? { smoke: liveSmoke } : {}),
          // Scheduled runbooks ask first (task 457): a non-blocking question Run / Skip / Snooze.
          runbooks: {
            get: (id) => db.repos.runbooks.get(id),
            run: (id, inputs, actor) => runbooks.run(id, { inputs }, actor),
            ask: (projectId, input, actor) =>
              inbox.create(
                {
                  type: 'question',
                  project_id: projectId,
                  title: input.title,
                  context: input.context,
                  options: input.options,
                  blocking: false,
                  urgency: 'normal',
                },
                null,
                { kind: 'owner', actor },
              ),
            note: (itemId, text, actor) => {
              const item = db.repos.inbox.get(itemId);
              if (item) inbox.message(item, text, actor);
            },
          },
          now,
          ...(bus ? { events: bus } : {}),
        });
        registerScheduleRoutes(api, { repos: db.repos }, schedules);
        // Pipelines (SPEC §17.45, task VM-987): definitions, validation and the dry-run; the executor is VM-988.
        // Step targets (VM-848): node (script.run on a node), ssh and http from the master; tests pass fakes.
        let stepTargets: PipelineTargets = {};
        const pipelineVault = secretVault && renamedSecret ? vaultByFormerNames(secretVault, renamedSecret) : undefined;
        const pipelineBuilds = new PipelineBuilds({ service: buildService!, repos: db.repos });
        const pipelines = new PipelineService({
          repos: db.repos,
          builds: pipelineBuilds,
          targets: () => stepTargets,
          runs: () => pipelineRunRef.current,
          now,
          timeZone: () =>
            ownerTimeZone(
              resolveConfig({ global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides }).config.schedule
                .timezone,
            ),
          ...(pipelineVault ? { secrets: pipelineVault } : {}),
          ...(bus ? { events: bus } : {}),
          ...(nodeService
            ? {
                nodes: () =>
                  db.repos.nodes.list().map((n) => ({
                    name: n.name,
                    connected: nodeService.connected(n.id),
                    deploy_targets: nodeService.deployTargetsOf(n.id),
                  })),
              }
            : {}),
        });
        const hostKeyPins = {
          get: (id: string, host: string, port: number) => pipelines.hostKeyPin(id, host, port),
          pin: (id: string, host: string, port: number, fingerprint: string, key: string) =>
            pipelines.pinHostKey(id, host, port, fingerprint, key),
        };
        // One scan cache for ssh and ssh:// docker steps: a host is scanned once, never in parallel (VM-1203).
        const hostKeys = new HostKeys({
          pins: hostKeyPins,
          ...(pipelineSsh?.keyscan ? { keyscan: pipelineSsh.keyscan } : {}),
          ...(pipelineSsh?.retryDelaysMs ? { retryDelaysMs: pipelineSsh.retryDelaysMs } : {}),
        });
        // node, docker, portainer and kubernetes steps run on nodes (script.run) through the node target (VM-849/850/851).
        const nodeTargets = (scripts: NodeScripts): PipelineTargets => {
          const node = new NodeTarget({
            scripts,
            // A run's shared step checkouts go at its end (VM-1152).
            ...(nodeService
              ? { release: (nodeId: string, key: string) => nodeService.releaseScriptWorkspace(nodeId, key) }
              : {}),
            log: (msg, data) => app.log.warn(data ?? {}, msg),
          });
          return {
            node,
            docker: new DockerTarget({
              node,
              pins: hostKeyPins,
              hostKeys,
              // The dry-run's login to ssh:// engines (VM-2192) uses the ssh target's binary.
              ...(pipelineSsh?.sshBin ? { sshBin: pipelineSsh.sshBin } : {}),
              // Docker-host integrations (VM-1157).
              ...(integrationService
                ? { integration: (ref: string, projectId: string | null) => integrationService.forStep(ref, projectId) }
                : {}),
            }),
            ...(integrationService
              ? {
                  portainer: new PortainerTarget({
                    node,
                    integration: (ref, projectId) => integrationService.forStep(ref, projectId),
                  }),
                  kubernetes: new KubernetesTarget({
                    node,
                    integration: (ref, projectId) => integrationService.forStep(ref, projectId),
                  }),
                }
              : {}),
          };
        };
        // Agent steps (VM-1190): a run of the project with the step's instruction; its verdict is the result. Tests'
        // fake targets keep the real one unless they pass their own.
        const agentTarget = runService
          ? {
              agent: new AgentTarget({
                start: (projectId, mode, step) => {
                  const project = db.repos.projects.get(projectId);
                  if (!project) throw new Error("the pipeline's project no longer exists");
                  return runService.start(project, { mode }, 'pipeline', { pipelineStep: step });
                },
                get: (id) => db.repos.runs.get(id),
                active: () =>
                  RUN_STATUSES.filter((status) => !ENDED_RUN_STATUSES.has(status))
                    .flatMap((status) => db.repos.runs.list({ status }))
                    // A stop on its way (a shutdown while the node was away, VM-2014) keeps its reason.
                    .filter((r) => r.pipeline_step && !r.stamps?.stop_pending),
                stop: async (id, why) => {
                  const run = db.repos.runs.get(id);
                  if (run) await runService.softStop(run, 'system', 'pipeline', why);
                },
                summary: (run) => runSummaries?.find(run)?.body ?? null,
                maxTokenCap: (projectId) =>
                  resolveConfig({
                    global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides,
                    project: (db.repos.projects.get(projectId)?.config_overrides ?? {}) as ConfigOverrides,
                  }).config.pipelines.agent.max_token_cap,
                // A dry start (VM-1191): the model and account the run would get, and that account's headroom.
                preview: async (projectId, mode) => {
                  const project = db.repos.projects.get(projectId);
                  if (!project) throw new Error("the pipeline's project no longer exists");
                  let preview: RunPreview | undefined;
                  await runService.start(project, { mode }, 'pipeline', {
                    dryRun: true,
                    onDryRun: (p) => (preview = p),
                  });
                  if (!preview) throw new Error('the run preview gave no answer');
                  const account = preview.account ? db.repos.accounts.get(preview.account.id) : undefined;
                  return {
                    model: preview.model,
                    account: preview.account?.name ?? null,
                    headroom: account ? accountHeadroom(account, now()) : null,
                  };
                },
                ...(pipelineTiming?.agentPollMs !== undefined ? { pollMs: pipelineTiming.agentPollMs } : {}),
              }),
            }
          : {};
        // Git steps (VM-1359): merge, tag and CI checks on the master through the project's repo host integration.
        const gitTarget = integrationOps
          ? {
              git: new GitTarget({
                resolve: (projectId, o) => integrationOps.gitTarget(projectId, o),
                identity: (projectId) => projectConfigOf(db.repos, projectId).git.identity,
                // Auto mirrors get what a pipeline merged or tagged (VM-1389), like a run merge.
                onRefWritten: (projectId, repo, ref) => mirrorTriggersRef?.afterPipelineRef(projectId, repo, ref),
              }),
            }
          : {};
        // Publish steps (VM-3119): the export runs through the node target, commit, scan and push on the master.
        const publishTarget = (node?: Pick<NodeTarget, 'runOnNode'>): PipelineTargets =>
          artifactService
            ? {
                publish: new PublishTarget({
                  ...(node ? { node } : {}),
                  repos: db.repos,
                  cacheDir: join(env.dataDir, 'publish-cache'),
                  scan: (projectId) => mirrorScanConfig(db.repos, projectId),
                  now,
                  files: {
                    read: (id) => artifactService.content(artifactService.load(id)),
                    remove: (id) => artifactService.delete(id, 'system'),
                    keep: async ({ project_id, run_id, name, text, actor }) =>
                      (
                        await artifactService.storeStepFile({
                          projectId: project_id,
                          pipelineRunId: run_id,
                          name,
                          mime: 'text/plain',
                          data: Readable.from([Buffer.from(text)]),
                          actor,
                        })
                      ).id,
                  },
                  access: async (repo, fn) => {
                    if (sshRemote(repo.remote) !== null) {
                      if (!deployKeys || !knownHosts) throw new Error('this master has no deploy key for SSH remotes');
                      const ssh = { dir: join(env.dataDir, 'ssh-merge'), onHostKeyFailure: sshHostKeyFailure };
                      return withSshGit(ssh, sshUpstreamOf(repo), (s) => fn(s.transport, s.env));
                    }
                    const creds = credentialArgs(
                      await repoCredential(repo, {
                        reveal: (name) => {
                          if (!secretVault) throw new Error('the secrets vault is not available');
                          return secretVault.reveal(name);
                        },
                        provider: () => (projectGit ? repoGit(projectGit, repo) : gitProvider).gitCredential?.(),
                      }),
                    );
                    return fn(creds.args, creds.env);
                  },
                }),
              }
            : {};
        stepTargets = {
          ...agentTarget,
          ...gitTarget,
          ...publishTarget(pipelineTargets?.node as NodeTarget | undefined),
          ...(pipelineTargets ??
            (() => {
              const onNodes = nodeScripts ? nodeTargets(nodeScripts) : {};
              // ssh and http steps `via_node` (VM-1151) connect from a container on that node.
              const node = onNodes.node as NodeTarget | undefined;
              return {
                ssh: new SshTarget({
                  ...pipelineSsh,
                  pins: hostKeyPins,
                  hostKeys,
                  ...(node ? { node } : {}),
                }),
                http: new HttpTarget(node ? { node } : {}),
                ...publishTarget(node),
                ...onNodes,
              };
            })()),
        };
        /** The open approval card of a pipeline run. */
        const pipelineCard = (runId: string): InboxItem | undefined =>
          db.repos.inbox
            .list({ status: 'open', type: 'approval' })
            .find((i) => i.dedup_key === `${PIPELINE_APPROVAL_KEY}${runId}`);
        const pipelineRuns = pipelineJobs
          ? new PipelineRunService({
              repos: db.repos,
              pipelines,
              jobs: pipelineJobs,
              targets: stepTargets,
              builds: pipelineBuilds,
              ...(pipelineVault ? { secrets: pipelineVault } : {}),
              ...(integrationService
                ? {
                    integrationCredentials: (ref: string, projectId: string | null) => {
                      const row = integrationService.forStep(ref, projectId);
                      return row ? [...(row.secret ? [row.secret] : []), ...Object.values(row.extra)] : [];
                    },
                  }
                : {}),
              redact: (text, own) => redactor.redactString(text, own),
              ...(bus ? { events: bus } : {}),
              now,
              ...(pipelineTiming ?? {}),
              timeZone: () =>
                ownerTimeZone(
                  resolveConfig({ global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides }).config.schedule
                    .timezone,
                ),
              // Approval cards (VM-989): owner-only, linked to the run by their dedup key.
              approvals: {
                open: (run, plan, hold) => {
                  inboxService?.raiseInternalApproval(
                    {
                      projectId: run.project_id,
                      title: hold?.title ?? `Run pipeline ${run.pipeline_name}?`,
                      context: hold?.context ?? plan,
                      actor: `pipeline:${run.pipeline_id}`,
                      gate: PIPELINE_GATE,
                      options: [
                        { key: 'approve', label: hold?.approve ?? 'Approve (run it)' },
                        { key: 'reject', label: 'Reject' },
                      ],
                    },
                    (item) => db.repos.inbox.update(item.id, { dedup_key: `${PIPELINE_APPROVAL_KEY}${run.id}` }),
                  );
                },
                close: (run, note) => {
                  const item = pipelineCard(run.id);
                  if (!item) return;
                  const closed = db.repos.inbox.update(item.id, {
                    status: 'resolved',
                    context: `${item.context}\n\nNo longer needed: ${note}.`.slice(0, 65_536),
                  });
                  bus?.publish({
                    type: 'inbox.resolved',
                    actor: `pipeline:${run.pipeline_id}`,
                    ...(item.project_id ? { project_id: item.project_id } : {}),
                    summary: `${item.title} (no longer needed)`,
                    data: (closed ?? item) as unknown as JsonObject,
                  });
                },
                cardId: (runId) => pipelineCard(runId)?.id ?? null,
              },
            })
          : undefined;
        if (pipelineRuns) pipelineRunRef.current = pipelineRuns;
        // Triggers and rules (VM-989): the `pipelines` outbox consumer, the schedule/window tick, webhooks.
        const pipelineTriggers = pipelineRuns
          ? new PipelineTriggers({
              repos: db.repos,
              runs: pipelineRuns,
              ...(pipelineVault ? { secrets: pipelineVault } : {}),
              ...(bus ? { events: bus } : {}),
              now,
              timeZone: () =>
                ownerTimeZone(
                  resolveConfig({ global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides }).config.schedule
                    .timezone,
                ),
            })
          : undefined;
        if (pipelineRuns && pipelineJobs && pipelineTriggers) {
          app.addHook('onReady', async () => {
            pipelineJobs.start();
            await pipelineRuns.recover();
            pipelineTriggers.start();
          });
          app.addHook('onClose', async () => pipelineTriggers.stop());
          outbox?.register(pipelineTriggers.consumer());
          bus?.subscribe((event) => {
            if (event.type !== 'inbox.answered' && event.type !== 'inbox.resolved') return;
            const item = event.data as Partial<InboxItem> | undefined;
            if (item?.type !== 'approval' || item.gate !== PIPELINE_GATE) return;
            const runId = item.dedup_key?.startsWith(PIPELINE_APPROVAL_KEY)
              ? item.dedup_key.slice(PIPELINE_APPROVAL_KEY.length)
              : undefined;
            if (!runId) return;
            if (event.type === 'inbox.resolved') {
              // Closed without an answer (Resolve, Dismiss, bulk, VM-2017): SPEC §17.45.4 anything but approved →
              // `rejected`. A card the executor closed itself belongs to a run that already left waiting_approval
              // (decide() then does nothing); an answered card was decided by its `inbox.answered`.
              if (item.answer) return;
              setImmediate(() => pipelineRuns.decide(runId, false, 'anyone (card resolved without an answer)'));
              return;
            }
            if (!item.answer) return;
            const ok = item.answer.option === 'approve' && item.answer.by === 'owner';
            setImmediate(() => pipelineRuns.decide(runId, ok, item.answer!.by));
          });
          registerPipelineHooks(api, pipelineTriggers);
        }
        registerPipelineRoutes(api, { repos: db.repos }, pipelines, pipelineRuns);
        // Web Push (task 86): subscriptions, test sends and the notifier on the event bus.
        const push = new PushService({
          repos: db.repos,
          now,
          ...(secretVault ? { vault: secretVault } : {}),
          ...(pushTransport ? { transport: pushTransport } : {}),
          onError: (err: unknown) => app.log.warn({ err }, 'notification failed'),
          // A send's result is the channel's health (VM-2188): failures raise "Integration X is failing".
          ...(integrationService
            ? { onDelivery: (channel, outcome) => integrationService.noteDelivery(channel, outcome) }
            : {}),
        });
        // Telegram (task 88): same routing; button presses and replies answer inbox items as the owner.
        const telegram = new TelegramChannel({
          repos: db.repos,
          ...(secretVault ? { vault: secretVault } : {}),
          ...(telegramApi ? { api: telegramApi } : {}),
          // Sends through the telegram integration adapter's notify facet (VM-838).
          ...(registry.get('adapter', 'telegram') ? { adapter: registry.get('adapter', 'telegram')! } : {}),
          answer: (item, input) => inbox.answer(item, input, { kind: 'owner', actor: 'owner' }, 'telegram'),
          // Two-way chat with the global controller (task VM-842).
          ...(globalController
            ? {
                controller: {
                  say: (text: string) => globalController.say(text, 'owner', [], { meta: { via: 'telegram' } }),
                  actor: () => GLOBAL_CONTROLLER_ACTOR,
                },
              }
            : {}),
          ...(bus
            ? {
                events: bus,
                audit: (summary: string, data: JsonObject) =>
                  bus.publish({ type: 'telegram.ignored', actor: 'system', summary, data }),
              }
            : {}),
        });
        telegramRef = telegram;
        app.addHook('onClose', async () => telegram.close());
        push.telegram = telegram;
        // Signed one-time answer links (tasks 289, 488): ntfy buttons and web push actions.
        const links = new AnswerLinks({
          repos: db.repos,
          now,
          ...(secretVault ? { vault: secretVault } : {}),
          answer: (item, input, channel) =>
            inbox.answer(item, input, { kind: 'owner', actor: 'owner' }, channel === 'webpush' ? 'web push' : channel),
        });
        push.links = links;
        // ntfy (task 289): signed answer links instead of a bot.
        push.ntfy = new NtfyChannel({
          repos: db.repos,
          now,
          links,
          ...(secretVault ? { vault: secretVault } : {}),
          ...(ntfyTransport ? { transport: ntfyTransport } : {}),
          // Publishes through the ntfy integration adapter's notify facet (VM-838).
          ...(registry.get('adapter', 'ntfy') ? { adapter: registry.get('adapter', 'ntfy')! } : {}),
          answer: (item, input) => inbox.answer(item, input, { kind: 'owner', actor: 'owner' }, 'ntfy'),
        });
        // Notify integrations the owner added, routed by name (VM-1352): each through its own adapter and config.
        if (integrationService) {
          push.integrations = new IntegrationChannel({ repos: db.repos, integrations: integrationService, links });
        }
        // Discord (task VM-839): posts through the discord integration adapter's notify facet.
        push.discord = new DiscordChannel({
          repos: db.repos,
          ...(secretVault ? { vault: secretVault } : {}),
          ...(discordFetch
            ? { adapter: new DiscordIntegrationAdapter({ fetch: discordFetch }) }
            : registry.get('adapter', 'discord')
              ? { adapter: registry.get('adapter', 'discord')! }
              : {}),
        });
        // Slack (task VM-840): posts through the slack adapter's notify facet; with the app token, answer buttons
        // arrive over Socket Mode and answer as the owner.
        const slack = new SlackChannel({
          repos: db.repos,
          ...(secretVault ? { vault: secretVault } : {}),
          ...(slackFetch
            ? { fetch: slackFetch, adapter: new SlackIntegrationAdapter({ fetch: slackFetch }) }
            : registry.get('adapter', 'slack')
              ? { adapter: registry.get('adapter', 'slack')! }
              : {}),
          ...(slackConnect ? { connect: slackConnect } : {}),
          answer: (item, input) => inbox.answer(item, input, { kind: 'owner', actor: 'owner' }, 'slack'),
        });
        push.slack = slack;
        // Matrix (task VM-840): posts into one room through the matrix adapter's notify facet.
        push.matrix = new MatrixChannel({
          repos: db.repos,
          ...(secretVault ? { vault: secretVault } : {}),
          ...(matrixFetch
            ? { adapter: new MatrixIntegrationAdapter({ fetch: matrixFetch }) }
            : registry.get('adapter', 'matrix')
              ? { adapter: registry.get('adapter', 'matrix')! }
              : {}),
        });
        // Email and the signed webhook (task VM-841): deliver-only channels over their adapters' notify facets.
        const adapterOf = (name: string, injected: IntegrationAdapter | null) =>
          injected ?? registry.get('adapter', name) ?? null;
        const smtpAdapter = adapterOf(
          'smtp',
          smtpTransport ? new SmtpIntegrationAdapter({ transport: smtpTransport }) : null,
        );
        const webhookAdapter = adapterOf(
          'webhook',
          webhookFetch ? new WebhookIntegrationAdapter({ fetch: webhookFetch, sleep: () => Promise.resolve() }) : null,
        );
        const channelDeps = { repos: db.repos, ...(secretVault ? { vault: secretVault } : {}) };
        if (smtpAdapter) push.smtp = new DeliverChannel({ ...channelDeps, adapter: smtpAdapter }, SMTP_CHANNEL);
        if (webhookAdapter)
          push.webhook = new DeliverChannel({ ...channelDeps, adapter: webhookAdapter }, WEBHOOK_CHANNEL);
        // The webpush integration adapter's notify facet sends through this push service (VM-838).
        webpushDeps = {
          sendAll: (payload) => push.send(db.repos.pushSubscriptions.list(), payload),
          subscriptions: () => db.repos.pushSubscriptions.list().length,
          vapid: () => {
            try {
              push.vapid();
              return { ok: true };
            } catch (err) {
              return { ok: false, error: (err as Error).message };
            }
          },
        };
        registerPushRoutes(api, { repos: db.repos }, push);
        if (nodeService) {
          // Master-down watchdog (task VM-144): nodes keep the push channels and alert on their own; their queued
          // outages become the `master-down` health item when the master is back.
          const masterDown = new MasterDownItems({ repos: db.repos, events: bus, now });
          const nodes = nodeService;
          const ntfySource = push.ntfy && watchdogChannel(push.ntfy, () => nodes.refreshWatchdog());
          const telegramSource = watchdogChannel(telegram, () => nodes.refreshWatchdog());
          const addedTargets =
            integrationService && watchdogTargets(db.repos, integrationService, () => nodes.refreshWatchdog());
          nodes.watchdog = {
            config: (_nodeId, channel) =>
              watchdogConfig(
                {
                  repos: db.repos,
                  ntfy: () => ntfySource?.() ?? null,
                  telegram: telegramSource,
                  webpush: () => {
                    const subs = db.repos.pushSubscriptions.list();
                    if (subs.length === 0) return null;
                    return {
                      vapid: push.vapid(),
                      subject: VAPID_SUBJECT,
                      subscriptions: subs.slice(0, 100).map((s) => ({ endpoint: s.endpoint, ...s.keys })),
                    };
                  },
                  // Added notify integrations by name (VM-1354): ntfy and Telegram, with their own credentials.
                  ...(addedTargets ? { integration: addedTargets } : {}),
                  allowInsecure: env.nodeSecretsInsecure === true,
                },
                channel,
              ),
            events: (nodeId, events) => void masterDown.record(nodeId, events),
          };
          // Settings reach the nodes when they change (config, devices) and every 10 min (rotated vault secrets).
          push.onSubscriptionsChanged = () => nodes.refreshWatchdog();
          let watchdogTimer: NodeJS.Timeout | undefined;
          app.addHook('onReady', async () => {
            watchdogTimer = setInterval(() => nodes.refreshWatchdog(), 10 * 60_000);
            watchdogTimer.unref();
          });
          app.addHook('onClose', async () => clearInterval(watchdogTimer));
          if (bus) {
            const off = bus.subscribe((event) => {
              if (event.type === 'config.changed') nodes.refreshWatchdog();
            });
            app.addHook('onClose', async () => void off());
          }
        }
        {
          // The morning digest of notifications held during quiet hours (task 87). With `notifications.digest_inbox`
          // (task VM-200) the digest is first an inbox item, whose push carries the held notifications.
          const morning = new MorningDigest({
            repos: db.repos,
            events: bus,
            now,
            announce: (item) => push.announceDigest(item),
          });
          // The weekly report per project (task VM-1778): one `report` item per active project at
          // `notifications.weekly_report`, pushed on the digest route.
          const weekly = new WeeklyReport({
            repos: db.repos,
            events: bus,
            now,
            announce: (item) => push.announceReport(item),
            // `summary: controller` (task VM-1939): the report into the project controller's chat; skipped, not held,
            // while the controller is at its usage limit.
            tellController: (project, text, item) =>
              runService?.controllerSend(project, text, 'system', [], { item_id: item.id, skip_if_limited: true }),
          });
          let digestTimer: NodeJS.Timeout | undefined;
          const telegramLoop = new AbortController();
          app.addHook('onReady', async () => {
            telegram.run(telegramLoop.signal, (err) => app.log.warn({ err }, 'telegram poll failed'));
            slack.run(telegramLoop.signal, (err) => app.log.warn({ err }, 'slack socket failed'));
            digestTimer = setInterval(() => {
              morning.tick();
              weekly.tick();
              void push.tick().catch((err: unknown) => app.log.warn({ err }, 'push digest failed'));
            }, 60_000);
            digestTimer.unref();
          });
          app.addHook('onClose', async () => {
            clearInterval(digestTimer);
            telegramLoop.abort();
          });
        }
        if (bus) {
          const off = bus.subscribe((event) => {
            void push.onEvent(event).catch((err: unknown) => app.log.warn({ err }, 'web push failed'));
          });
          app.addHook('onClose', async () => void off());
        }
        if (bus) {
          const off = bus.subscribe((event) => {
            if (event.type !== 'run.ended' && event.type !== 'run.started') return;
            const run = (event.data as { run?: Run } | undefined)?.run;
            // Test passes start and end their work cycle (VM-1607).
            try {
              cycleRunEvent(db.repos, event.type, run, Date.now());
            } catch (err) {
              app.log.warn({ err }, 'cycle bookkeeping failed');
            }
            if (run && event.type === 'run.ended') runbooks.onRunEnded(run);
          });
          app.addHook('onClose', async () => void off());
        }
        {
          let scheduleTimer: NodeJS.Timeout | undefined;
          const scheduleTick = () => {
            void schedules.tick().catch((err: unknown) => app.log.warn({ err }, 'schedule tick failed'));
            try {
              automations.settleLimits();
            } catch (err) {
              app.log.warn({ err }, 'settling automation limits failed');
            }
          };
          app.addHook('onReady', async () => {
            schedules.recompute();
            scheduleTick();
            scheduleTimer = setInterval(scheduleTick, SCHEDULE_TICK_MS);
            scheduleTimer.unref();
          });
          app.addHook('onClose', async () => clearInterval(scheduleTimer));
          // The owner's timezone drives every expression: a config change recomputes the next fires. Imported schedules
          // arrive without a next fire and get it here (VM-2414).
          if (bus) {
            const off = bus.subscribe((event) => {
              // Types that are not WebSocket types travel as `activity`.
              const type = event.type === 'activity' ? (event.data as { type?: string }).type : event.type;
              if (type === 'config.changed' || type === 'project.imported' || type === 'settings.imported') {
                schedules.recompute();
              }
              if (event.type === 'inbox.answered') {
                void schedules.onInboxAnswered(event.data as InboxItem).catch(() => undefined);
              }
            });
            app.addHook('onClose', async () => void off());
          }
        }
        registerAutomationRoutes(api, { repos: db.repos }, automations);
        if (configService) {
          // Config as code (SPEC §17.25, task VM-24): opt-in two-way sync with .vibemachine/project.yaml.
          const configSync = new ConfigSync({
            db,
            ...(bus ? { events: bus } : {}),
            config: configService,
            automations,
            milestones,
            gitFor: (projectId) => projectGit.forProject(projectId),
            openItem: (item) =>
              inbox.create(
                {
                  project_id: item.project_id,
                  type: 'decision',
                  title: item.title.slice(0, 200),
                  context: item.context,
                  options: item.options,
                  urgency: 'normal',
                  auto_resolve_after: null,
                },
                null,
                { kind: 'controller', actor: 'system' },
              ).id,
            closeItem: (itemId, note) => {
              const item = db.repos.inbox.get(itemId);
              if (!item || item.status !== 'open') return;
              inbox.message(item, note, 'system');
              inbox.resolve(db.repos.inbox.get(itemId) ?? item, { kind: 'controller', actor: 'system' });
            },
            ...(secretVault ? { redactor: secretVault.redactor } : {}),
            now: () => new Date(now()).toISOString(),
            log: (msg) => app.log.warn(msg),
          });
          registerConfigSyncRoutes(api, { repos: db.repos }, configSync);
          if (templateService) {
            templateService.useAppliers({
              config: configService,
              milestones,
              automations,
              ...(skillService ? { skills: skillService } : {}),
              prompts: promptService,
              tasks: taskService,
            });
            registerTemplateRoutes(api, { repos: db.repos }, templateService);
          }
          if (bus) {
            const off = bus.subscribe((event) => configSync.onEvent(event));
            app.addHook('onClose', async () => void off());
          }
          const history = new HistoryService({
            db,
            tasks: taskService,
            milestones,
            config: configService,
            skills: skillService!,
            writer: (grant, projectId) => configWriter(api, grant ?? undefined, projectId),
            ...(permissionService ? { permissions: permissionService } : {}),
            ...(bus ? { events: bus } : {}),
          });
          registerHistoryRoutes(api, { repos: db.repos }, history, taskService);
          configSync.start();
          app.addHook('onClose', async () => configSync.stop());
        }
        if (skillService) registerSkillRoutes(api, { repos: db.repos }, skillService);
        outbox?.register(automations.consumer());
        if (doctor) registerDoctorRoutes(api, { repos: db.repos }, doctor);
      }
      if (db && secretVault) registerSecretRoutes(api, { repos: db.repos }, secretVault, bus, inlineSecrets);
      if (db && accountService) {
        registerAccountRoutes(
          api,
          { repos: db.repos },
          accountService,
          nodeService,
          bus,
          accountProbes,
          setupTokens,
          accountLoginChecks,
          providerModels,
        );
      }
      if (db) {
        // Container registry test through a node (task VM-206).
        const registryService = new RegistryService({
          repos: db.repos,
          gitProviders: gitProviders ?? { list: () => [] },
          ...(secretVault ? { vault: secretVault } : {}),
          ...(nodeService ? { nodes: nodeService } : {}),
          allowInsecure: env.nodeSecretsInsecure === true,
          now,
          ...(builtinRegistry
            ? {
                builtin: {
                  tokens: builtinRegistry.tokens,
                  host: () => builtinRegistryHost(env, process.env),
                  catalog: httpRegistryCatalog({ fetch: registryFetch }),
                },
              }
            : {}),
          // Every registry operation goes through the registry integration adapters (VM-834).
          adapters: registry,
          ...(registryCatalog ? { catalog: registryCatalog } : {}),
        });
        registryServiceRef = registryService;
        registerRoute(api, routes.testRegistry, { repos: db.repos }, ({ body }) => registryService.test(body));
        // Registry cleanup and usage (task VM-317): project images beyond current + previous, daily at 03:30.
        const registryCleanup = new RegistryCleanup({
          repos: db.repos,
          registry: registryService,
          ...(secretVault ? { vault: secretVault } : {}),
          now,
          ...(builtinRegistry ? { builtinStore: builtinRegistry.store } : {}),
          // The node image of the master's commit and the previous build per arch are kept (VM-533).
          build: () => masterBuildInfo,
        });
        registerRoute(api, routes.getRegistryUsage, { repos: db.repos }, ({ query }) =>
          registryCleanup.usage(query.refresh === true),
        );
        registerRoute(api, routes.cleanupRegistry, { repos: db.repos }, ({ body, principal }) => {
          if (!jobs) throw new HttpError(503, 'unavailable', 'jobs are not available on this master');
          return registryCleanup.request(jobs, body, actorOf(principal));
        });
        if (jobs) {
          jobs.register(REGISTRY_CLEANUP_JOB, registryCleanup.runner());
          const cleanupTick = () => {
            try {
              const global = (db.repos.config.get()?.data ?? {}) as ConfigOverrides;
              const tz = ownerTimeZone(resolveConfig({ global }).config.schedule.timezone);
              const last =
                db.repos.jobs.list({ kind: REGISTRY_CLEANUP_JOB }).find((j) => j.created_by === 'system')?.created_at ??
                null;
              if (!cleanupDue(now(), tz, last) || !registryCleanup.anyConfigured()) return;
              registryCleanup.enqueue(
                jobs,
                { keep: REGISTRY_KEEP_DEFAULT, dry_run: false, project_id: null },
                'system',
              );
            } catch (err) {
              app.log.warn({ err }, 'scheduled registry cleanup failed');
            }
          };
          let cleanupTimer: NodeJS.Timeout | undefined;
          app.addHook('onReady', async () => {
            cleanupTimer = setInterval(cleanupTick, 5 * 60_000);
            cleanupTimer.unref();
          });
          app.addHook('onClose', async () => clearInterval(cleanupTimer));
        }
      }
      if (db && nodeService) {
        const masterBuild = masterBuildInfo;
        // Node auto-update (task VM-440): idle nodes in their window move to the channel's target build.
        const autoUpdater = new NodeAutoUpdater({
          repos: db.repos,
          nodes: nodeService,
          build: () => masterBuild,
          ...(bus ? { events: bus } : {}),
          ...(updateDigest ? { digest: updateDigest } : {}),
          // follow_master (VM-1593): the node.update job (drain, swap, smoke, rollback); the service exists below.
          ...(jobs
            ? {
                updateJobs: {
                  latestJob: (nodeId: string) => nodeUpdates.latestJob(nodeId),
                  enqueueAuto: (nodeId: string, target: { version: string; commit: string }) =>
                    nodeUpdates.enqueueAuto(jobs, nodeId, target),
                },
              }
            : {}),
        });
        // Manual node update (task VM-448): the master's published images (VM-1581), self-replace, verify.
        const allowInsecure = env.nodeSecretsInsecure === true;
        const nodeUpdates = new NodeUpdates({
          repos: db.repos,
          nodes: nodeService,
          build: () => ({ ...masterBuild, version: masterBuild.version ?? VERSION }),
          ...(env.runImage ? { runImage: env.runImage } : {}),
          // A master on a published release image (VM-1333): the node moves to the same published images; a local
          // build has nothing to update to (VM-1581).
          refs: () => publishedNodeRefs(masterBuildInfo.image, env.runImage),
          ...(bus ? { events: bus } : {}),
          ...(updateDigest ? { digest: updateDigest } : {}),
          allowInsecure,
          now,
          // Update with --finish (VM-1713): the running task runs finish their current task first.
          ...(runService
            ? { finishRun: (run: Run, actor: string, why: string) => runService.requestFinish(run, actor, why) }
            : {}),
        });
        // Runs in the node update queue (VM-1130); `jobs` hands the registration and the enqueues to it.
        if (jobs) jobs.register(NODE_UPDATE_JOB, nodeUpdates.runner());
        let autoUpdateTimer: NodeJS.Timeout | undefined;
        const autoUpdateTick = () => {
          nodeUpdates.releaseOrphanedCordons();
          const global = (db.repos.config.get()?.data ?? {}) as ConfigOverrides;
          const tz = ownerTimeZone(resolveConfig({ global }).config.schedule.timezone);
          autoUpdater.tick(tz).catch((err: unknown) => api.log.warn({ err }, 'node auto-update failed'));
        };
        api.addHook('onReady', async () => {
          // After the update queue's own onReady above: jobs a crash interrupted have failed by now (VM-2260).
          nodeUpdates.releaseOrphanedCordons(true);
          autoUpdateTimer = setInterval(autoUpdateTick, autoUpdateTickMs(process.env));
          autoUpdateTimer.unref();
        });
        api.addHook('onClose', async () => clearInterval(autoUpdateTimer));
        registerNodeRoutes(
          api,
          { repos: db.repos },
          nodeService,
          bus,
          jobs,
          nodeTls ? () => nodeTls.ca() : undefined,
          () => masterBuild,
          (nodeId) => autoUpdater.pendingOf(nodeId),
          nodeUpdates,
          // Commands on nodes (task VM-347): jobs that start at once, audited, output redacted.
          jobs
            ? new NodeExecs({
                nodes: nodeService,
                jobs,
                ...(bus ? { events: bus } : {}),
                redact: (text) => redactor.redactString(text),
              })
            : undefined,
          // The join command's address (task VM-408): like the bootstrap line, never a loopback one when another is known.
          {
            runMasterUrl: process.env.VIBEM_RUN_MASTER_URL?.trim() || undefined,
            publicHosts: env.publicHosts,
            listenPort: env.port,
            certHosts: () => (nodeTls && tlsMaterial ? nodeTls.addressNames() : []),
          },
          nodeLogService,
          () => inboxService,
          runService ? (node, active) => runService.nodeMemoryAccount(node, active) : undefined,
          // Drain with "Finish and stop" (VM-1713).
          runService
            ? (run, actor) => runService.requestFinish(run, actor, `requested by ${stopActorText(actor)} (node drain)`)
            : undefined,
          logins,
        );
        // Test machines for runs (task VM-534): node-managed privileged machines, removed at run end, TTL and by
        // orphan reaping when a node connects and every few minutes.
        const testMachines = new TestMachines({
          repos: db.repos,
          nodes: nodeService,
          ...(jobs ? { jobs } : {}),
          ...(bus ? { events: bus } : {}),
          redact: (text) => redactor.redactString(text),
          log: (msg) => api.log.warn(msg),
          // Run-driven provisioning of its own test machine (task VM-535).
          ...(provision
            ? {
                bootstrap: (tm: { run_id: string; id: string }, actor: string, from: RequestAddress) =>
                  provision.create({ name: `test machine ${tm.id}` }, actor, from, tm),
              }
            : {}),
          // The newest probe registered from the machine's bootstrap line (task VM-554; list() is newest first).
          probeOf: (tm: { run_id: string; id: string }) =>
            db.repos.probes.list().find((p) => p.test_run_id === tm.run_id && p.test_machine_id === tm.id)?.id ?? null,
          // Records bound to test machines, swept when their run has ended (task VM-555).
          bound: () => [
            ...db.repos.probes
              .list()
              .flatMap((p) =>
                p.test_run_id && p.test_machine_id ? [{ run_id: p.test_run_id, id: p.test_machine_id }] : [],
              ),
            ...db.repos.provisionSessions.list().flatMap((s) => {
              const runId = s.run_id ?? (s.probe_id ? db.repos.probes.get(s.probe_id)?.test_run_id : null);
              return s.test_machine_id && runId ? [{ run_id: runId, id: s.test_machine_id }] : [];
            }),
            ...db.repos.nodes.list().flatMap((n) => {
              const id = n.labels[TEST_NODE_LABEL];
              const runId = n.labels[TEST_NODE_RUN_LABEL];
              return id && runId ? [{ run_id: runId, id }] : [];
            }),
          ],
          onRemoved: async (tm: { run_id: string; id: string }, actor: string) => {
            const joined = (await provisionSessions?.removeTestMachine(tm.id, actor)) ?? [];
            const labelled = db.repos.nodes
              .list()
              .filter((n) => n.labels[TEST_NODE_LABEL] === tm.id)
              .map((n) => n.id);
            for (const id of new Set([...joined, ...labelled])) {
              const node = db.repos.nodes.get(id);
              if (node?.labels[TEST_NODE_LABEL] !== tm.id) continue; // only the machine's own test node
              await nodeService
                .remove(id, actor)
                .catch((err: unknown) => api.log.warn({ err }, 'test node not removed'));
            }
          },
        });
        registerTestMachineRoutes(api, { repos: db.repos }, testMachines);
        // A node that joins from a run's test machine is labelled and tainted (task VM-535).
        nodeService.joinDecorator = (tokenId) => {
          const session = db.repos.provisionSessions
            .list()
            .find((x) => x.join_token_id === tokenId && x.test_machine_id);
          if (!session?.test_machine_id) return null;
          const runId = session.run_id ?? db.repos.probes.get(session.probe_id)?.test_run_id ?? '';
          return {
            labels: { [TEST_NODE_LABEL]: session.test_machine_id, ...(runId ? { [TEST_NODE_RUN_LABEL]: runId } : {}) },
            taints: [TEST_NODE_TAINT],
          };
        };
        {
          const previous = nodeService.onConnected;
          nodeService.onConnected = (nodeId) => {
            previous?.(nodeId);
            void testMachines.reapNode(nodeId);
          };
          const off = bus?.subscribe((event) => {
            if (event.type !== 'run.ended') return;
            const run = (event.data as { run?: Run }).run;
            if (run) void testMachines.onRunEnded(run);
          });
          api.addHook('onReady', async () => testMachines.start());
          api.addHook('onClose', async () => {
            off?.();
            testMachines.stop();
          });
        }
        // "Update all" of the updates digest (task VM-486): install the offered tool versions on every node.
        registerRoute(api, routes.getHeldToolUpdates, { repos: db.repos }, () => ({
          items: updateDigest ? heldToolUpdates(updateDigest.offers()) : [],
        }));
        registerRoute(api, routes.applyUpdates, { repos: db.repos }, ({ principal }) => {
          if (!jobs || !updateDigest) throw new HttpError(503, 'unavailable', 'jobs are not available on this master');
          const nodeIds = [...new Set(updateDigest.offers().map((o) => o.node_id))];
          if (nodeIds.length === 0) throw new HttpError(409, 'conflict', 'no tool updates are offered');
          const queued = [];
          for (const id of nodeIds) {
            try {
              nodeService.connectionCheck(id, TOOLS_PROTOCOL, 'tool updates');
            } catch {
              continue; // offline or too old: its offers stay in the digest
            }
            queued.push(jobs.enqueue(toolUpdateJob(id, actorOf(principal), { apply: true })).job);
          }
          if (queued.length === 0) {
            throw new HttpError(409, 'conflict', 'none of the nodes with offered updates is connected');
          }
          return { jobs: queued };
        });
        if (deviceService) registerDeviceRoutes(api, { repos: db.repos }, deviceService);
        if (testDevices) registerTestDeviceRoutes(api, { repos: db.repos }, testDevices);
        if (nodeHistory) registerNodeHistoryRoute(api, { repos: db.repos }, nodeService, nodeHistory);
        if (gitProxyLimiter)
          registerRoute(api, routes.getGitProxyStats, { repos: db.repos }, () => gitProxyLimiter.stats());
        if (masterHistory)
          registerRoute(api, routes.getMasterHistory, { repos: db.repos }, ({ query }) => masterHistory.list(query));
        // The master's own log (VM-892): the recent lines, or a live follow.
        const masterLog = logRing ?? new MasterLogRing({ redact: (text) => redactor.redactString(text) });
        // Open follows end with the app, so closing it does not wait for their clients.
        app.addHook('preClose', async () => masterLog.close());
        registerRoute(api, routes.getSystemLogs, { repos: db.repos }, ({ query, reply }) => {
          const tail = query.tail ?? MASTER_LOG_DEFAULT_TAIL;
          if (query.follow !== 'true') return { lines: masterLog.tail(tail, query.level), keep: MASTER_LOG_KEEP_LINES };
          const body = masterLog.follow(tail, query.level);
          reply.raw.once('close', () => body.destroy());
          reply
            .type('application/x-ndjson; charset=utf-8')
            .header('cache-control', 'no-store')
            .header('x-content-type-options', 'nosniff');
          return reply.send(body) as never;
        });
        // The server settings from the environment for Settings › About (VM-2847), secrets already left out.
        registerRoute(
          api,
          routes.getServerEnvironment,
          { repos: db.repos },
          () => env.serverEnvironment ?? serverEnvironment({}, env),
        );
        // The data dir and its size for Settings › About (task VM-26), owner only.
        const storage = new StorageMeter({ dataDir: env.dataDir });
        registerRoute(api, routes.getMasterStorage, { repos: db.repos }, () => storage.read());
        // What each Storage and retention setting governs now (VM-1737), owner only.
        const storageUse = new StorageUseService({
          sqlite: db.sqlite,
          ...(env.dbPath === ':memory:' ? {} : { transcriptsDir: join(env.dataDir, 'transcripts') }),
          ...(backups ? { backups: () => backups.list() } : {}),
          now,
        });
        registerRoute(api, routes.getStorageUse, { repos: db.repos }, () => storageUse.read());
        if (whatsNew)
          registerRoute(api, routes.getMasterUpdates, { repos: db.repos }, () => ({ items: whatsNew.list() }));
        // The master update check and the command that installs a release (task VM-1334, VM-1582).
        if (releaseCheck) {
          const status = () =>
            masterUpdateStatus({
              config: updatesConfig(),
              build: masterBuildInfo,
              check: releaseCheck,
              install: env.install ?? null,
            });
          registerRoute(api, routes.getMasterUpdate, { repos: db.repos }, () => status());
          registerRoute(api, routes.checkMasterUpdate, { repos: db.repos }, async () => {
            await releaseCheck.check();
            return status();
          });
        }
        if (dbStats) {
          registerRoute(api, routes.getDbStats, { repos: db.repos }, ({ query }) => dbStats.get(query.range));
          registerRoute(api, routes.resetDbQueries, { repos: db.repos }, () => {
            const since = dbStats.resetQueries();
            if (!since) throw HttpError.conflict('database query timing is off (VIBEM_DB_TIMING=0)');
            return { since };
          });
        }
      }
      if (provision && db) {
        registerProvisionApi(api, { repos: db.repos }, provision, bus, () => inboxService);
        registerProbeRoutes(
          api,
          { repos: db.repos },
          (probeService ??= new ProbeService({ repos: db.repos, provision, ...(bus ? { events: bus } : {}), now })),
        );
        const runRepos = db.repos.runs;
        provisionSessions = new ProvisionSessionService({
          repos: db.repos,
          probes: probeService,
          ...(bus ? { events: bus } : {}),
          now,
          ...(inboxService ? { inbox: inboxService } : {}),
          // The provisioning agent (task 510): a chat of the global controller's internal project, its first message
          // names the session and carries the node-provision skill.
          ...(runService && globalController
            ? {
                startAgent: async (session, probe, node, force) => {
                  const project = await globalController.ensure();
                  const run = await runService.startChat(
                    project,
                    {
                      text: provisionAgentMessage(session, probe),
                      ...(node ? { node } : {}),
                      ...(force ? { force: true } : {}),
                    },
                    'owner',
                    // A light session (task VM-179): small requests so it starts next to busy runs.
                    { requests: PROVISION_AGENT_REQUESTS },
                  );
                  return run.id;
                },
                agentRunning: (runId) => {
                  const run = runRepos.get(runId);
                  return !!run && !ENDED_RUN_STATUSES.has(run.status);
                },
                agentState: (runId) => {
                  const run = runRepos.get(runId);
                  if (!run) return null;
                  return {
                    state: provisionAgentState(run.status, () => transcriptService?.activity(runId)),
                    run_status: run.status,
                  };
                },
                // The owner's approval or rejection reaches the agent's session (task VM-180).
                messageAgent: async (runId, text) => {
                  const run = runRepos.get(runId);
                  if (run) await runService.input(run, text, 'owner');
                },
              }
            : {}),
          ...(nodeService
            ? {
                joinTokens: {
                  create: (name) => {
                    const t = nodeService.createJoinToken({ name }, 'system');
                    return { id: t.token.id, secret: t.secret, expires_at: t.token.expires_at };
                  },
                  caFingerprint: () => (nodeTls ? nodeTls.ca().fingerprint : null),
                },
              }
            : {}),
          nodeImage: nodeImageName,
          // The node recipe (task 511): a runbook of the global controller's project, replaced on re-provisioning.
          ...(runbooksRef && globalController
            ? {
                saveRecipe: async ({ name, prompt, actor }) => {
                  const project = await globalController.ensure();
                  const old = db.repos.runbooks.getByName(project.id, name);
                  if (old) runbooksRef!.delete(old.id, actor);
                  return runbooksRef!.create(
                    project.id,
                    {
                      name,
                      prompt,
                      inputs: [{ name: 'session', description: 'provisioning session on the target machine' }],
                      requires: { tools: [], devices: [] },
                      expected_result: 'the machine is a node again, smoke test passed',
                      policy: 'ask',
                    },
                    actor,
                  ).id;
                },
              }
            : {}),
          redact: (secret) => redactor.addSecret(secret),
          redactText: (text) => redactor.redactString(text),
          ...(nodeService ? { nodeConnected: (id: string) => nodeService.connected(id) } : {}),
          log: (msg, data) => app.log.warn(data ?? {}, msg),
        });
        // Probe sessions live in memory: the active provisioning sessions get theirs back.
        provisionSessions.restore();
        if (bus) {
          const sessions = provisionSessions;
          const off = bus.subscribe((event) => sessions.onEvent(event));
          app.addHook('onClose', async () => off());
        }
        registerProvisionSessionRoutes(api, { repos: db.repos }, provisionSessions);
      }
      if (db && nodeService) {
        const packageConfig = new ConfigService({ db, ...(bus ? { events: bus } : {}) });
        const packageService = new PackageService({
          repos: db.repos,
          config: packageConfig,
          nodes: nodeService,
          ...(jobs ? { jobs } : {}),
          ...(bus ? { events: bus } : {}),
          index: nixpkgsIndex,
        });
        registerPackageRoutes(api, { repos: db.repos }, packageService, packageConfig);
        // The tool drawer's newest version and Check now (task VM-1268).
        registerToolLatestRoutes(
          api,
          { repos: db.repos },
          new ToolLatestService({
            repos: db.repos,
            registry: toolRegistry ?? npmRegistry(process.env.VIBEM_NPM_REGISTRY?.trim() || undefined),
          }),
        );
        // Approved package requests of agents become list entries (task 305).
        if (bus) {
          const off = bus.subscribe((event) => packageService.onEvent(event));
          app.addHook('onClose', async () => void off());
        }
      }
      if (db && nodeService && logins) {
        await registerPreviewRoutes(api, { repos: db.repos, logins }, nodeService, {
          ...(previewHost ? { hostSuffix: () => previewHost.suffix() } : {}),
          ...(previewSessions ? { sessions: previewSessions } : {}),
        });
        // Built-in browser sessions on nodes (task 165).
        await registerBrowserRoutes(
          api,
          { repos: db.repos },
          new BrowserService({ repos: db.repos, nodes: nodeService, newId }),
          nodeService,
          logins,
        );
        // Terminals on nodes (task 480).
        await registerTerminalRoutes(
          api,
          { repos: db.repos },
          (terminalService = new TerminalService({
            repos: db.repos,
            nodes: nodeService,
            newId,
            ...(accountService
              ? { devProvider: (projectId: string) => accountService.providerFor(projectId, 'dev') }
              : {}),
            ...(bus ? { events: bus } : {}),
            git: {
              issue: (projectId, slug, repos, tokenName) =>
                runDispatcher ? runDispatcher.terminalGitEnv(projectId, slug, repos, tokenName) : Promise.resolve(null),
              revoke: (slug, tokenName) => runDispatcher?.revokeTerminalGit(slug, tokenName) ?? Promise.resolve(),
            },
            merge: (t) => runDispatcher?.mergeTerminal(t),
            ...(gitReadProxy ? { readProxy: gitReadProxy } : {}),
            // Node env vars backed by vault secrets (task VM-222): only secrets scoped to the terminal's project.
            ...(secretVault
              ? {
                  nodeSecretEnv: (vars: { name: string; secret: string }[], projectId: string) => {
                    const out: Record<string, string> = {};
                    for (const e of vars) {
                      try {
                        out[e.name] = secretVault.reveal(e.secret, { projectId });
                      } catch (err) {
                        app.log.warn(
                          { env: e.name, secret: e.secret, err: (err as Error).message },
                          'node env secret not delivered to a terminal',
                        );
                      }
                    }
                    return out;
                  },
                }
              : {}),
            ...(accountService
              ? {
                  accountEnv: (accountId, projectId) =>
                    accountService.sessionEnv({ account_id: accountId, project_id: projectId }),
                }
              : {}),
            log: (msg, data) => app.log.warn(data ?? {}, msg),
          })),
          logins,
        );
        // Ended workspace terminals are reported by their node with the next list (task 498).
        terminalService.startSweeper();
        {
          const terminals = terminalService;
          app.addHook('onClose', async () => terminals.stopSweeper());
        }
        // A run's terminals end with the run (task 490: a session shell must not outlive the run's worktree).
        if (bus) {
          const terminals = terminalService;
          const off = bus.subscribe((event) => {
            const run = event.type === 'run.ended' ? (event.data as { run?: Run } | undefined)?.run : undefined;
            if (run) void terminals.closeRun(run.id).catch(() => undefined);
          });
          app.addHook('onClose', async () => void off());
        }
      }
      if (db && previewHost) registerPreviewSettingsRoutes(api, { repos: db.repos }, previewHost);
      // Chat requests (task VM-994): answers reach the session through the normal input path (waking a sleeping one); a
      // refreshed controller's go to the project's current controller session.
      if (db && runService) {
        const runs = runService;
        const global = globalController;
        /** A message to a session, or to its chat's current one when it ended; wakes it. */
        const deliverToSession: ChatRequestDeps['deliver'] = async (
          run,
          project,
          text,
          actor,
          attachments = [],
          link,
          messageId,
        ) => {
          // The owner's answer (VM-3158): alone, into the working turn too; it waits in its request, not in a queue.
          if (link && messageId) {
            const chat = project.internal && global ? global.chatOf(run.chat_id, { orMain: true }) : null;
            return runs.sendAnswer(run, project, text, actor, attachments, { ...link, message_id: messageId }, chat);
          }
          // The request the message answers rides on its `run.input` event (VM-1150).
          const opts = link ? { meta: { ...link } } : {};
          // The master's own deliveries (a fired follow-up, VM-2018) are sent once: a controller that cannot take
          // them now (starting, asleep on a node that is away, no node) gets them once a session runs; the owner's
          // get the 409 and send again.
          const held = actor === 'system' ? { ...opts, hold_if_unavailable: true } : opts;
          if (sessionOpen(run)) return runs.controllerInput(run, text, actor, attachments, held);
          if (run.mode === 'controller') {
            // Back to the chat that made the request (VM-2120); a chat closed meanwhile: the main chat.
            return project.internal && global
              ? global.say(text, actor, attachments, { ...held, chat: run.chat_id ?? null, orMain: true })
              : runs.controllerSay(project, text, actor, attachments, held);
          }
          throw HttpError.conflict(`the chat ${run.id} ended; its requests can no longer be answered`, {
            reason: 'session_ended',
          });
        };
        // The session that asked for a confirmation is told the outcome (VM-3111).
        if (app.confirmations) {
          app.confirmations.tell = async (run, text) => {
            const project = db.repos.projects.get(run.project_id);
            if (project) await deliverToSession(run, project, text, 'system');
          };
        }
        const chatRequests = new ChatRequests({
          repos: db.repos,
          // Progress cards (VM-1001): a job or run of the session's project, answered when it ends.
          progress: new ChatProgress({ repos: db.repos, ...(runLog ? { runLog } : {}) }),
          // Follow-ups (VM-1002): a time or an event of the session's project; the instruction wakes the session.
          followUps: new ChatFollowUps({
            repos: db.repos,
            ...(ciRuns
              ? {
                  ciProblem: (projectId: string) => ciRuns.problem(projectId),
                  ciRerun: (repoId: string, runId: string) => ciRuns.rerun(repoId, runId),
                }
              : {}),
          }),
          // Tables and charts (VM-1003): datasets read from usage, accounts, node history and run stats when shown.
          data: new ChatData({
            accounts: db.repos.accounts,
            projects: db.repos.projects,
            runStats: (query, restrictTo) => runs.stats(query, restrictTo),
            ...(usageService ? { usage: usageService } : {}),
            ...(nodeHistory ? { nodeHistory } : {}),
            ...(nodeService ? { loadNode: (ref: string) => nodeService.load(ref) } : {}),
            now,
          }),
          ...(bus ? { events: bus } : {}),
          ...(secretVault
            ? {
                secrets: new ChatSecrets({
                  vault: secretVault,
                  repos: db.repos,
                  ...(bus ? { events: bus } : {}),
                }),
              }
            : {}),
          forms: new ChatForms({ repos: db.repos, ...(secretVault ? { vault: secretVault } : {}) }),
          ownerActions: new ChatOwnerActions(),
          // Login cards (VM-1005): the owner's Start runs a device login or a setup-token on a node.
          ...(accountService
            ? {
                logins: new ChatLogins({
                  accounts: accountService,
                  ...(nodeService ? { nodes: nodeService } : {}),
                  ...(setupTokens ? { setupTokens } : {}),
                  ...(bus ? { events: bus } : {}),
                  now,
                }),
              }
            : {}),
          log: (msg, data) => app.log.warn(data, msg),
          deliver: deliverToSession,
        });
        registerChatRequestRoutes(api, { repos: db.repos }, chatRequests);
        if (controllerEvents) registerControllerEventRoutes(api, { repos: db.repos }, controllerEvents);
        chatRequestsRef = chatRequests;
        runs.setAnswers(chatRequests.answers);
        app.addHook('onReady', async () => chatRequests.startAnswers());
        app.addHook('onClose', async () => chatRequests.stopAnswers());
        app.decorate('ownerOnlyCards', new OwnerOnlyCards({ repos: db.repos, requests: chatRequests }));
        // Files for the owner (VM-1414): validated like message attachments, stored as the session's artifacts.
        if (artifactService) {
          registerChatFileRoutes(
            api,
            { repos: db.repos },
            new ChatFiles({
              requests: chatRequests,
              artifacts: artifactService,
              limits: (projectId) =>
                resolveConfig({
                  global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides,
                  project: (db.repos.projects.get(projectId)?.config_overrides ?? {}) as ConfigOverrides,
                }).config.attachments,
              redact: (text) => redactor.redactString(text),
              now,
              sources: attachmentSources,
            }),
          );
        }
        // A device login that ends answers its login cards (VM-1005), after the account's own bookkeeping.
        if (nodeService) {
          const before = nodeService.loginReports;
          nodeService.loginReports = (nodeId, msg) => {
            before?.(nodeId, msg);
            void chatRequests.loginDone(nodeId, msg);
          };
        }
        // Login cards whose sign-in a restart cut off show it with Start again.
        app.addHook('onReady', async () => chatRequests.sweepLogins());
        if (bus) {
          const off = bus.subscribe((event) => chatRequests.onEvent(event));
          app.addHook('onClose', async () => void off());
          // Cards whose job or run ended while the master was down.
          app.addHook('onReady', async () => void chatRequests.sweepProgress());
        }
        // Follow-ups: checked at start (what happened while the master was down), then every 30 s (times, expiry).
        app.addHook('onReady', async () => chatRequests.startFollowUps());
        app.addHook('onClose', async () => chatRequests.stopFollowUps());
      }
      if (db && transcriptService)
        registerRunRoutes(
          api,
          { repos: db.repos },
          transcriptService,
          nodeService,
          runService,
          previewHost ? () => previewHost.suffix() : undefined,
          runSummaries,
          globalController,
          runLog,
        );
      // Diagnose with controller (SPEC §17.37, task VM-30): briefs for the global controller, probe inspection and fixes.
      if (db && doctor) {
        const probes = probeService;
        const redact = (text: string) => redactor.redactString(text);
        const machineJobs = jobs ? { machineJobs: new MachineJobs({ jobs, redact }) } : {};
        registerDiagnosticsRoutes(
          api,
          { repos: db.repos },
          new DiagnosticsService({
            doctor,
            nodes: db.repos.nodes,
            runs: db.repos.runs,
            jobs: { get: (id) => db.repos.jobs.get(id), logs: (id) => db.repos.jobs.logs(id) },
            events: db.repos.events,
            ...(runLog ? { runLog: (id: string) => runLogText(runLog.list(id)) } : {}),
            ...(probes ? { probes } : {}),
            // Without a probe the machine is read through its node (read-only container, task VM-136).
            ...(nodeService
              ? {
                  nodeInspect: (...args: Parameters<typeof nodeService.inspectHost>) =>
                    nodeService.inspectHost(...args),
                }
              : {}),
            redact,
            ...machineJobs,
            ...(globalController ? { say: (text: string, actor: string) => globalController.say(text, actor) } : {}),
          }),
        );
        // Node updates on the owner's approval (task VM-196): root only through a probe, removed afterwards.
        if (probes) {
          registerNodeUpdateRoute(
            api,
            { repos: db.repos },
            new NodeUpdatePlans({
              probes,
              nodes: db.repos.nodes,
              // As NodeService.activeRuns: a sleeping session or a run kept on a limit has no container there (VM-2358).
              activeRuns: (nodeId) =>
                (['queued', 'starting', 'running'] as const).flatMap((status) =>
                  db.repos.runs.list({ node_id: nodeId, status }),
                ),
              ...(bus ? { publish: (event) => bus.publish(event) } : {}),
              redact,
              ...machineJobs,
              now,
            }),
          );
        }
      }
      if (db) {
        // Task 530: the Settings switch's effective state and why each project runs or waits.
        registerRoute(api, routes.getSchedulerStatus, { repos: db.repos }, ({ principal }) => {
          const status = schedulerStatus?.() ?? {
            ...notRunning,
            setting: 'off' as const,
            locked_by: null,
            projects: [],
          };
          // A project token sees its own project's state only (VM-1283).
          const own = principal ? projectRestriction(principal.grant) : null;
          return own === null ? status : { ...status, projects: status.projects.filter((p) => p.project_id === own) };
        });
      }
      if (db && usageService)
        registerUsageRoutes(api, { repos: db.repos }, usageService, accountHistory, now, taskCosts);
      if (db && nodeService) {
        registerFileRoutes(api, { repos: db.repos }, nodeService, {
          ...(lsRemote ? { lsRemote } : {}),
          gitFor: projectGit,
          ...(secretVault ? { vault: secretVault } : {}),
        });
      }
      if (db && mcpService) registerMcpRoutes(api, { repos: db.repos }, mcpService, jobs);
      if (db && jobs)
        registerJobRoutes(
          api,
          { repos: db.repos },
          jobs,
          backups,
          (e) => bus?.publish(e),
          () => pipelineRunRef.current,
        );
      // Waits (task VM-809): the MCP wait_for tool and API clients without their own polling loop.
      if (db) registerWaitRoutes(api, { repos: db.repos });
      if (db && dbMaintenance) registerDbMaintenanceRoutes(api, { repos: db.repos }, dbMaintenance);
      if (db && artifactService) {
        const attachmentLimits = (projectId: string | null) =>
          resolveConfig({
            global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides,
            ...(projectId
              ? { project: (db.repos.projects.get(projectId)?.config_overrides ?? {}) as ConfigOverrides }
              : {}),
          }).config.attachments;
        await registerArtifactRoutes(
          api,
          { repos: db.repos },
          artifactService,
          {
            // Task attachments (task VM-147) are validated like message attachments: the project's config.
            limits: attachmentLimits,
            redact: (text) => redactor.redactString(text),
            now,
            sources: attachmentSources,
          },
          uploadStore ? { store: uploadStore, limits: attachmentLimits } : undefined,
          () => nodeScripts,
        );
      }
      if (db) {
        registerBuildRoutes(api, { repos: db.repos }, buildService!);
      }
      if (db && projectFiles) await registerProjectFileRoutes(api, { repos: db.repos }, projectFiles);
      if (db && logins && bus)
        registerEventsWs(api, {
          bus,
          repos: db.repos,
          permissions: permissionService,
          logins,
        });
      if (db) {
        registerNativeBundleRoutes(
          api,
          { repos: db.repos },
          {
            dir: env.nativeBundleDir ?? join(env.dataDir, 'bundles'),
            build: buildIdent(masterBuildInfo),
          },
        );
      }
      if (db && authService) await registerVibemMcp(api, { ...(env.mcpTools ? { tools: env.mcpTools } : {}) });
      const webBuild = webBuildReader(webRoot);
      api.get('/health', async (_request, reply): Promise<Health> => {
        // Pages poll it for the UI's build id (task VM-343): never from a cache.
        reply.header('cache-control', 'no-store');
        return {
          status: 'ok',
          role: env.role,
          uptime_s: Math.floor((now() - startedAt) / 1000),
          web_build: webBuild(),
        };
      });
      const build = masterBuildInfo;
      api.get('/version', async (): Promise<VersionInfo> => ({
        version: build.version,
        build: buildIdent(build),
        protocol: PROTOCOL_VERSION,
        api: API_VERSION,
        commit: build.commit,
        dirty: build.dirty,
        built_at: build.built_at,
        image: build.image,
        uptime_s: Math.floor((now() - startedAt) / 1000),
      }));
      // Prometheus scrape target (SPEC §17.9): owner (incl. trusted network) or a global controller token.
      api.get('/metrics', async (request, reply) => {
        const grant = request.principal?.grant;
        if (!grant) throw new HttpError(401, 'unauthorized', 'authentication required');
        if (!(grant.kind === 'owner' || (grant.kind === 'controller' && grant.project === null))) {
          throw new HttpError(403, 'forbidden', 'metrics need the owner or a global controller token');
        }
        reply.type('text/plain; version=0.0.4; charset=utf-8');
        return metrics.registry.render();
      });
      // Public: the document only describes the API (API.md header), it holds no data.
      api.get('/openapi.json', async () => (openApi ??= buildOpenApi()));
    },
    { prefix: API_PREFIX },
  );
  app.decorate('inbox', inboxService);
  app.decorate('probes', probeService);
  app.decorate('provisions', provisionSessions);
  if (webRoot) registerWebUi(app, webRoot, API_PREFIX);

  return app;
}

/** Request as logged: the query string has its secret parameters redacted. */
function safeReq(request: FastifyRequest): Record<string, unknown> {
  return { method: request.method, url: redactUrl(request.url), remoteAddress: request.ip };
}

/** Fastify's request log lines, but every logged URL passes through `redactUrl` (task 116). */
class RedactingLogController extends LogController {
  override incomingRequest(request: FastifyRequest): void {
    if (this.isLogDisabled(request)) return;
    request.log.info({ req: safeReq(request) }, 'incoming request');
  }

  override defaultErrorLog(error: Error, request: FastifyRequest, reply: FastifyReply): void {
    if (this.isLogDisabled(request)) return;
    if (reply.statusCode >= 500) reply.log.error({ req: safeReq(request), res: reply, err: error }, error.message);
    else reply.log.info({ res: reply, err: error }, error.message);
  }

  override routeNotFound(request: FastifyRequest): void {
    if (this.isLogDisabled(request)) return;
    request.log.info(`Route ${request.method}:${redactUrl(request.url)} not found`);
  }

  override writeHeadError(error: Error, request: FastifyRequest, reply: FastifyReply): void {
    if (this.isLogDisabled(request)) return;
    reply.log.warn({ req: safeReq(request), res: reply, err: error }, error.message);
  }
}

/** The poll interval of generic remotes (global config `git.poll_minutes`), for the setup wizard's git test. */
function setupPollMinutes(repos: Pick<Repositories, 'config'>): number {
  const global = repos.config.get()?.data as ConfigOverrides | undefined;
  try {
    return resolveConfig(global ? { global } : {}).config.git.poll_minutes;
  } catch {
    return 5;
  }
}

/** `2.1 GB` (stuck-placement items, VM-948). */
const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`;

/**
 * Test knobs of kept limited sessions (VM-1677, cluster IT), only on a test master (`VIBEM_TESTING=1`):
 * `VIBEM_TEST_LIMIT_KEEP_AFTER_S` (how long a run works before a limit keeps it) and `VIBEM_TEST_LIMIT_RESUME_TICK_MS`
 * (≥ 1000; how often the master looks for kept sessions to resume).
 */
export function limitKeepTesting(processEnv: NodeJS.ProcessEnv): { afterS?: number; tickMs?: number } {
  if (processEnv.VIBEM_TESTING !== '1') return {};
  const after = Number(processEnv.VIBEM_TEST_LIMIT_KEEP_AFTER_S);
  const tick = Number(processEnv.VIBEM_TEST_LIMIT_RESUME_TICK_MS);
  return {
    ...(processEnv.VIBEM_TEST_LIMIT_KEEP_AFTER_S && Number.isInteger(after) && after >= 0 ? { afterS: after } : {}),
    ...(Number.isFinite(tick) && tick >= 1000 ? { tickMs: tick } : {}),
  };
}

/**
 * The node auto-update tick: every minute; a test master (`VIBEM_TESTING=1`) may shorten it with
 * `VIBEM_TEST_AUTO_UPDATE_TICK_MS` (≥ 1000; cluster IT of VM-1593).
 */
export function autoUpdateTickMs(processEnv: NodeJS.ProcessEnv): number {
  const ms = Number(processEnv.VIBEM_TEST_AUTO_UPDATE_TICK_MS);
  return processEnv.VIBEM_TESTING === '1' && Number.isFinite(ms) && ms >= 1000 ? ms : 60_000;
}
