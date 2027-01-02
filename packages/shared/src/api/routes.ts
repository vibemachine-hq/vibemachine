import { integrationAlias } from '../deprecation.js';
import { z } from 'zod';
import {
  ATTACHMENT_BODY_LIMIT,
  AttachmentUpload,
  AttachmentUploadQuery,
  TaskAttachmentsRequest,
} from '../schemas/attachment.js';
import {
  ProjectFileContentParams,
  ProjectFileContentQuery,
  ProjectFiles,
  ProjectFilesAdd,
  ProjectFilesAdded,
  ProjectFilesManifest,
  ProjectFilesQuery,
  ProjectFilesRemoved,
  ProjectFilesRemoveQuery,
  ProjectFileUploadParams,
  ProjectFileUploadQuery,
  ProjectFileUploadResult,
} from '../schemas/project-files.js';
import { MasterUpdateList } from '../schemas/master-update.js';
import { MasterUpdateStatus } from '../schemas/master-release.js';
import { DbQueriesReset, DbStats, DbStatsQuery } from '../schemas/db-stats.js';
import {
  INTEGRATION_SOURCES,
  Integration,
  IntegrationCreate,
  CiArtifactParams,
  CiArtifactQuery,
  IntegrationOp,
  IntegrationOpCall,
  IntegrationOpParams,
  IntegrationOpResult,
  IntegrationParams,
  IntegrationPatch,
  IntegrationProviderInfo,
  IntegrationTestResult,
  LiveSmokeReport,
  LiveSmokeRequest,
  ProjectIntegrations,
} from '../schemas/integration.js';
import {
  Account,
  AccountCreate,
  AccountLoginPrompt,
  AccountLoginRequest,
  AccountPatch,
  AccountRefreshRequest,
  AccountRefreshResult,
  AccountLoginCheckResult,
  ProviderModelList,
  AccountUsageQuery,
  AccountUsageReport,
  SetupTokenFinish,
  SetupTokenPrompt,
  SetupTokenStart,
} from '../schemas/account.js';
import { NodeUsageQuery, NodeUsageReport } from '../schemas/node-usage.js';
import {
  AuthChangePasswordBody,
  AuthMe,
  AuthPasswordBody,
  AuthPasswordChanged,
  AuthSessionList,
  AuthSessionsSignedOut,
  AuthSetupBody,
  AuthSetupGitTest,
  AuthSetupInfo,
} from '../schemas/auth.js';
import { listOf, NonEmptyString, OkResponse, QueryFlag, Timestamp, Ulid } from '../schemas/common.js';
import {
  ChatRequest,
  ChatRequestAnswerBody,
  ChatRequestCancelBody,
  ChatLoginStart,
  ChatRequestResultsBody,
  ChatProgressStatus,
  ChatData,
  ChatFilesRequest,
  ChatRequestCreate,
  ChatRequestListQuery,
  FollowUpListItem,
  FollowUpListQuery,
} from '../schemas/chat-request.js';
import {
  ControllerEvent,
  ControllerEventList,
  ControllerEventSay,
  ControllerEventUpdate,
} from '../schemas/controller-event.js';
import { NodeExecRequest } from '../schemas/node-exec.js';
import { Confirmation, ConfirmationCard, ConfirmationQuery } from '../schemas/confirmation.js';
import {
  PROJECT_ARCHIVE_MAX_BYTES,
  ProjectArchive,
  ProjectExportQuery,
  ProjectImport,
  ProjectImportResult,
} from '../schemas/project-archive.js';
import { ConfigSyncStatus } from '../schemas/config-sync.js';
import {
  SETTINGS_ARCHIVE_MAX_BYTES,
  SettingsArchive,
  SettingsImport,
  SettingsImportResult,
} from '../schemas/settings-archive.js';
import {
  ProjectTemplate,
  ProjectTemplateCreate,
  ProjectTemplatePatch,
  ProjectTemplateSave,
  TemplateParams,
} from '../schemas/project-template.js';
import { ProvisionTokenCreated } from '../schemas/token.js';
import {
  TestMachine,
  TestMachineCreate,
  TestMachineExecLog,
  TestMachineExecLogQuery,
  TestMachineExecParams,
  TestMachineExecRequest,
  TestMachineCopyQuery,
  TestMachineCopyResult,
  TestMachineList,
  TestMachineParams,
  TestMachineRemoved,
} from '../schemas/test-machines.js';
import {
  Artifact,
  ArtifactListQuery,
  ArtifactUploadQuery,
  GalleryItem,
  GalleryQuery,
  TaskAttachmentListQuery,
} from '../schemas/artifact.js';
import { Build, BuildCreate, BuildInstallCreate, BuildListQuery, BuildPatch } from '../schemas/build.js';
import { FilesDiff, FilesQuery, FilesRead, FilesSearch, FilesTree } from '../schemas/files.js';
import { described } from '../schemas/registry.js';
import { PermissionsQuery, PermissionsView } from '../permissions.js';
import {
  PackageChangeRequest,
  PackageChangeResult,
  PackageJobRequest,
  PackageJobsAccepted,
  PackagePinRequest,
  PackagePins,
  PackagesOverview,
  NodeNixProfiles,
  PackagesQuery,
  PackageSearchQuery,
  PackageSearchResult,
  PackageRequest,
  PackageRequestResult,
  PackageRequestState,
  PackageRequestStateQuery,
  NixpkgsPreviewAccepted,
  NixpkgsPreviewRequest,
  NixpkgsRevisionChanged,
  NixpkgsRevisionRequest,
  ToolList,
  ToolListChange,
  ToolListQuery,
  ToolMigration,
  ToolMigrationRequest,
} from '../schemas/packages.js';
import { ActivityEntry, ActivityListQuery } from '../schemas/event.js';
import { BrowserOpenRequest, BrowserSession } from '../schemas/browser.js';
import { Terminal, TerminalOpenRequest } from '../schemas/terminal.js';
import { Automation, AutomationCreate, AutomationExecution, AutomationPatch } from '../schemas/automation.js';
import { ProjectSkill, Skill, SkillCreate, SkillPatch } from '../schemas/skill.js';
import { Runbook, RunbookCreate, RunbookPatch, RunbookRunRequest } from '../schemas/runbook.js';
import {
  PushKey,
  PushSendResult,
  PushSubscribeRequest,
  PushSubscription,
  PushTestRequest,
  TelegramTestResult,
  AnswerByLinkResult,
} from '../schemas/push.js';
import { OwnerPreferences, OwnerPreferencesPatch } from '../schemas/preferences.js';
import {
  HistoryActors,
  HistoryActorsQuery,
  HistoryDiff,
  HistoryDiffQuery,
  HistoryEntry,
  TaskRevertPreview,
  HistoryQuery,
  HistoryRevert,
  HistoryUndo,
  HistoryUndoResult,
} from '../schemas/history.js';
import {
  DiagnoseRequest,
  DiagnoseResult,
  DiagnosticsInspectRequest,
  DiagnosticsInspectResult,
  DoctorRunBody,
  DoctorState,
  FixPlanRequest,
  FixPlanResult,
  NodeUpdatePlanRequest,
  NodeUpdatePlanResult,
} from '../schemas/doctor.js';
import {
  DbBackup,
  DbBackupList,
  DbBackupRequest,
  DbIntegrity,
  DbMaintenanceLast,
  DbMigrations,
  DbNodeStatusRequest,
  DbRepairResult,
  DbSecretScan,
  DbSqlRequest,
  DbSqlResult,
} from '../schemas/dbmaint.js';
import {
  InboxWithdraw,
  OwnMemoryEdit,
  OwnMemoryResult,
  RunCiStart,
  RunCiStarted,
  RunOwnerTaskCreate,
  TaskRaise,
  TaskUnblock,
} from '../schemas/run-rights.js';
import { NeedsMeList } from '../schemas/needs-me.js';
import { InboxAnswerRequest, InboxBulkRequest, InboxBulkResult, InboxCreate, NoticeCreate } from '../schemas/inbox.js';
import { FollowupCreate, FollowupCreated, FollowupListQuery, FollowupView } from '../schemas/followup.js';
import { DIAGNOSIS_KINDS, DIAGNOSIS_STATUSES, Diagnosis, DiagnosisOutcomeRequest } from '../schemas/diagnosis.js';
import { DIAGNOSIS_OUTCOMES } from '../constants.js';
import {
  ControllerRequestCreate,
  ControllerRequestResult,
  InboxDiscussResult,
  InboxTakeResult,
  InboxItem,
  InboxSecret,
  InboxListQuery,
  InboxMessageCreate,
  InboxMuteRequest,
  InboxSuggestRequest,
  InboxAcknowledgeRequest,
  InboxClearStaleRequest,
  InboxAcknowledged,
} from '../schemas/inbox.js';
import {
  Memory,
  MemoryCreate,
  MemoryCreated,
  MemoryExportResult,
  MemoryListQuery,
  MemoryPatch,
  MemoryPruneRequest,
  MemoryPruneResult,
  MemorySimilarList,
  MemorySimilarQuery,
  MemorySupersede,
  MemorySupersedeResult,
  ProjectState,
  ProjectStatePut,
} from '../schemas/memory.js';
import {
  ConfigCheck,
  ConfigDocument,
  ConfigGetQuery,
  ConfigPatchQuery,
  ConfigPatch,
  DangerState,
  DangerSwitchRequest,
} from '../schemas/config-doc.js';
import {
  GcRequest,
  BackupRequest,
  BackupList,
  BackupEstimate,
  BackupNameParams,
  Job,
  JobAccepted,
  JobListQuery,
  JobLogLine,
  JobLogQuery,
  JobStats,
  JobStatsQuery,
  PackagesUpdateRequest,
  PruneRequest,
  UpdatesApplied,
  HeldToolUpdates,
} from '../schemas/job.js';
import {
  MILESTONE_STATUSES,
  MilestoneCheck,
  MilestoneCreate,
  MilestonePatch,
  MilestoneView,
} from '../schemas/milestone.js';
import { PausePoint, PausePointCreate } from '../schemas/pause-point.js';
import { NodeUpdateRequest } from '../schemas/node.js';
import {
  RegistryCleanupRequest,
  RegistryTestRequest,
  RegistryTestResult,
  RegistryUsage,
} from '../schemas/container-registry.js';
import { LANE_STATUSES, LaneClose, LaneCreate, LanePatch, LaneView } from '../schemas/lane.js';
import {
  Node,
  NodeDiskGcRequest,
  NodeDiskGcResult,
  NodeDockerLeftoversRequest,
  NodeDockerLeftoversResult,
  NodeEnvInput,
  NodeMountInput,
  NodePatch,
  NodeToolChange,
  NodeToolChangeRequest,
  NodeTools,
  ToolCatalog,
  ToolCatalogCustom,
  ToolCatalogNameParams,
  ToolLatest,
} from '../schemas/node.js';
import { Device, DevicePatch } from '../schemas/device.js';
import {
  TestDeviceAccess,
  TestDeviceAuthorize,
  TestDeviceCreate,
  TestDeviceFacts,
  TestDevicePatch,
  TestDeviceProposal,
  TestDeviceUse,
  TestDeviceView,
} from '../schemas/test-device.js';
import { NodeJoined, NodeJoinRequest, NodeJoinTokenCreate, NodeRemoveResult } from '../schemas/node-protocol.js';
import {
  ContainerLogsQuery,
  DockerActionResult,
  NodeAccountsWiped,
  DockerRemoveQuery,
  NodeInventoryView,
  ProjectContainers,
} from '../schemas/inventory.js';
import { MasterLogs, MasterLogsQuery, NodeLogs, NodeLogsQuery } from '../schemas/node-log.js';
import { MasterHistory, NodeHistory, NodeHistoryQuery } from '../schemas/node-resource-history.js';
import {
  DeletionPlan,
  PROJECT_KINDS,
  PROJECT_STATUSES,
  Project,
  ProjectSecretNeeds,
  FolderImportQuery,
  FolderImportResult,
  ProjectCreate,
  ProjectDelete,
  ProjectPatch,
  ProjectGitProviderMove,
  ProjectGitProviderMoveResult,
} from '../schemas/project.js';
import {
  DeployKey,
  GitAccount,
  GitAccountReissue,
  GitProviderInfo,
  GitProviderCreate,
  GitProviderEntry,
  GitProviderPatch,
  GitRemoteTest,
  GitRemoteTestResult,
  RepoAccessResult,
  RepoAccessTest,
  RemoteAccessTest,
  SshKeyGenerate,
  SshKeyGenerated,
  GitLink,
  GitSyncReport,
  GitWebhookInstall,
  GitWebhookInstallResult,
  KnownHost,
  KnownHostAccept,
  Repo,
  RepoCreate,
  RepoPatch,
  RepoPushToken,
  RepoPushTokenDelete,
} from '../schemas/repo.js';
import { RepoSettingsChange, RepoSettingsResult, RepoSettingsView } from '../schemas/repo-settings.js';
import { CycleStats, ModelScorecard, ProjectCycles } from '../schemas/cycle.js';
import { FlakyTest, FlakyTestPatch, FlakyTestReport, FlakyTestReportResult } from '../schemas/flaky.js';
import {
  Run,
  RunListQuery,
  ProjectMemoryStats,
  RunStats,
  RunStatsQuery,
  RunControlAction,
  RunPushResult,
  RunGitStatus,
  GuardDecideBody,
  GuardDecideResult,
  GuardRaiseBody,
  GuardRaiseResult,
  RunActivityView,
  RunMonitor,
  RunCompactRequest,
  ControllerPendingList,
  ControllerChat,
  ControllerChatCreate,
  ControllerChatList,
  ControllerChatPatch,
  ControllerChatQuery,
  RunInputList,
  RunInputPatch,
  RunInputRecord,
  RunInputRequest,
  ChatStart,
  RunSteerRequest,
  RunStopRequest,
  NextModeView,
  RunPreview,
  RunPreviewRefused,
  RunStart,
  RunSummary,
  RunSummaryResult,
  RunVerdictRequest,
  RunTranscript,
  RunLog,
  RunLogQuery,
  RunTranscriptQuery,
  UsageBreakdown,
  UsageBreakdownQuery,
  UsageEfficiency,
  UsageEfficiencyQuery,
  UsageQuery,
  UsageReport,
} from '../schemas/run.js';
import {
  McpCheckList,
  McpCheckRequest,
  McpImportRequest,
  McpImportResult,
  McpServer,
  McpServerCreate,
  McpServerPatch,
  ProjectMcp,
  ProjectMcpQuery,
  Schedule,
  ScheduleCreate,
  SchedulePatch,
  Secret,
  SecretCleanup,
  SecretsExportRequest,
  SecretsExportResult,
  SecretsImportRequest,
  SecretsImportResult,
  SecretName,
  SecretPatch,
  SecretPut,
  UnusedSecrets,
} from '../schemas/misc.js';
import {
  Pipeline,
  PipelineCreate,
  PipelinePatch,
  PipelinePlan,
  PipelineRerunRequest,
  PipelineRun,
  PipelineRunDetail,
  PipelineRunRequest,
  PipelineTestRequest,
} from '../schemas/pipeline.js';
import {
  Health,
  NativeBundle,
  PreviewDnsCheck,
  PreviewSettings,
  VersionInfo,
  MasterStorage,
  StorageUse,
  GitProxyStats,
  SchedulerStatus,
} from '../schemas/system.js';
import { ServerEnvironment } from '../schemas/server-env.js';
import {
  CrossProjectRequest,
  CrossProjectRequestResult,
  Task,
  TaskActionBody,
  TaskCancelBody,
  TaskVerifyBody,
  TaskPreGateBody,
  TaskPreGateAnswer,
  TaskReviewBody,
  TaskReviewAnswer,
  TaskBoard,
  TaskBoardQuery,
  TaskBulkRequest,
  TaskLinked,
  TaskSearchQuery,
  TaskSearchResult,
  TaskLookupQuery,
  TaskLookupResult,
  TaskBulkResult,
  TaskCreateBody,
  TaskCosts,
  TaskListQuery,
  TaskNext,
  TaskNextQuery,
  TaskTakeBody,
  TaskPatch,
  TextBody,
  AssumptionBody,
  TaskNote,
  TaskNoteList,
  WaitOwnerBody,
} from '../schemas/task.js';
import {
  ApiToken,
  ApiTokenCreate,
  ApiTokenCreated,
  ApiTokenPatch,
  NodeCa,
  NodeJoinTokenResult,
  ProvisionTokenCreate,
  ProvisionTokenResult,
} from '../schemas/token.js';
import { Probe, ProbeRegistered, ProbeRegisterRequest } from '../schemas/probe.js';
import {
  ProvisionAgentStart,
  ProvisionJoinToken,
  ProvisionJoinTokenRequest,
  ProvisionApprove,
  ProvisionExec,
  ProvisionExecResult,
  ProvisionJoin,
  ProvisionJoinResult,
  ProvisionFinish,
  ProvisionPlanPropose,
  ProvisionReject,
  ProvisionSession,
  ProvisionSessionCreate,
  ProvisionSessionDetail,
  ProvisionStepUpdate,
  ProbeRemoved,
  ProvisionsCleared,
} from '../schemas/provision-session.js';
import { SearchQuery, SearchResult } from '../schemas/search.js';
import {
  HarnessDraft,
  HarnessQuery,
  Prompt,
  PromptGetQuery,
  PromptListQuery,
  PromptDeleted,
  PromptName,
  PromptPreview,
  PromptPut,
  PromptRevert,
} from '../schemas/prompt.js';
import { WaitRequest, WaitResponse } from '../schemas/wait.js';
import { listQuery } from './list.js';
import { defineRoutes, type RouteDef } from './route.js';

// Path parameter schemas. Projects are addressed by ULID or slug, tasks by ULID or key.
const ProjectParams = z.object({ id: described(NonEmptyString, 'Project ULID or slug') });
const RepoParams = z.object({ id: described(NonEmptyString, 'Project ULID or slug'), repo: NonEmptyString });
const LaneParams = z.object({
  id: described(NonEmptyString, 'Project ULID or slug'),
  lane: described(NonEmptyString, 'Lane ULID or key (A, B, …)'),
});
const MilestoneParams = z.object({
  id: described(NonEmptyString, 'Project ULID or slug'),
  mid: described(NonEmptyString, 'Milestone ULID or key'),
});
const TaskParams = z.object({ id: described(NonEmptyString, 'Task ULID or key') });
/** `/projects/:id/flaky-tests/:fid` (task VM-1669). */
const FlakyTestParams = z.object({ id: described(NonEmptyString, 'Project ULID or slug'), fid: Ulid });
const IdParams = z.object({ id: Ulid });
/** `/runs/:id/inputs/:input_id` (task VM-172). */
const RunInputParams = z.object({ id: Ulid, input_id: Ulid });
const GitProviderParams = z.object({ name: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'expected a provider name') });
/** A custom skill's ULID or `builtin:<name>`. */
const SkillIdParams = z.object({
  id: z.string().regex(/^(builtin:[a-z0-9-]{1,64}|[0-9A-HJKMNP-TV-Z]{26})$/, 'expected a skill id'),
});
const ProjectPromptParams = z.object({ id: described(NonEmptyString, 'Project ULID or slug'), name: PromptName });
const PromptParams = z.object({ name: PromptName });
const SecretParams = z.object({ name: SecretName });
const AccountParams = z.object({ id: described(NonEmptyString, 'Account ULID or name') });
const SetupTokenParams = z.object({ login_id: Ulid });
const NodeParams = z.object({ id: described(NonEmptyString, 'Node ULID or name') });
const TestDeviceParams = z.object({
  dev: described(z.string().min(1).max(100), 'Test device ULID or name (case-insensitive)'),
});
const NodeToolParams = NodeParams.extend({ name: described(NonEmptyString.max(64), 'Tool name (claude, codex)') });
const ContainerParams = NodeParams.extend({
  container: described(NonEmptyString.max(256), 'Container id, unique id prefix or name'),
});
const ImageParams = NodeParams.extend({
  image: described(NonEmptyString.max(512), 'Image id or reference (URL-encoded)'),
});
const VolumeParams = NodeParams.extend({ volume: described(NonEmptyString.max(256), 'Volume name') });

const O = 'owner';
const C = 'controller';
const CG = 'global_controller';
const R = 'run';
const N = 'node';
const PUBLIC = 'public';

/**
 * The REST endpoint registry. Keys are operation ids. The master registers its Fastify routes from it, the OpenAPI
 * document and the typed client are derived from it. Not yet listed (added with their tasks): chats/controllers, run takeover/input, node admin, devices,
 * global config, MCP writes/check, schedules, import, push.
 */
const coreRoutes = defineRoutes({
  // ── System ────────────────────────────────────────────────────────────────
  getHealth: {
    method: 'GET',
    path: '/health',
    summary: 'Liveness check',
    tags: ['system'],
    scopes: [PUBLIC],
    response: Health,
  },
  getVersion: {
    method: 'GET',
    path: '/version',
    summary: 'Product, API and protocol versions',
    tags: ['system'],
    scopes: [PUBLIC],
    response: VersionInfo,
  },
  listNativeBundles: {
    method: 'GET',
    path: '/native-bundles',
    summary:
      'Native release bundles this master serves for `vibem self-update` (SPEC §3.4): the files ' +
      '`vibemachine-<version>-linux-<arch>.tar.gz` with a valid `.sha256` beside them in `VIBEM_NATIVE_BUNDLE_DIR`, ' +
      'newest first; `master_build` marks the master’s own build',
    tags: ['system'],
    scopes: [O, CG, N],
    query: listQuery({ version: 'string', arch: 'string', master_build: 'boolean', modified_at: 'time' }),
    response: listOf(NativeBundle),
  },
  getNativeBundle: {
    method: 'GET',
    path: '/native-bundles/:file',
    summary: 'Download a native release bundle listed by `GET /native-bundles`',
    tags: ['system'],
    scopes: [O, CG, N],
    params: z.object({ file: z.string().min(1).max(200).describe('Bundle file name') }),
    response: z.string().describe('binary content (application/gzip)'),
  },

  // ── Auth (SPEC §12) ───────────────────────────────────────────────────────
  // Public: they establish or report the caller's identity. Setup and login set the HttpOnly session cookie.
  getAuthMe: {
    method: 'GET',
    path: '/auth/me',
    summary: 'Current caller and whether first-run setup is pending',
    tags: ['auth'],
    scopes: [PUBLIC],
    response: AuthMe,
  },
  getAuthSetup: {
    method: 'GET',
    path: '/auth/setup',
    summary:
      'First-run setup wizard data: tool catalog, default preinstall list and git provider — public, only while no owner password is set (409 afterwards)',
    tags: ['auth'],
    scopes: [PUBLIC],
    response: AuthSetupInfo,
  },
  authSetup: {
    method: 'POST',
    path: '/auth/setup',
    summary:
      'First-run setup: set the owner password and log in; needs the one-time setup code from the master log (403 without it, 409 once a password exists)',
    tags: ['auth'],
    scopes: [PUBLIC],
    body: AuthSetupBody,
    response: AuthMe,
    status: 201,
  },
  authSetupGitTest: {
    method: 'POST',
    path: '/auth/setup/git-test',
    summary:
      'First-run setup: check a Gitea instance before choosing it — public, only while no owner password is set, needs the setup code (403 without it, 409 afterwards)',
    tags: ['auth'],
    scopes: [PUBLIC],
    body: AuthSetupGitTest,
    response: GitProviderInfo,
  },
  authLogin: {
    method: 'POST',
    path: '/auth/login',
    summary: 'Owner login with the password; sets the session cookie (rate limited)',
    tags: ['auth'],
    scopes: [PUBLIC],
    body: AuthPasswordBody,
    response: AuthMe,
  },
  authLogout: {
    method: 'POST',
    path: '/auth/logout',
    summary: 'End the current owner session and clear the cookie',
    tags: ['auth'],
    scopes: [PUBLIC],
    response: OkResponse,
  },

  // Owner only (task 370): password change and the owner's browser sessions. Not offered to agents (auth tag).
  authChangePassword: {
    method: 'POST',
    path: '/auth/password',
    summary:
      'Change the owner password (current password required, rate limited like logins); signs out every other session',
    tags: ['auth'],
    scopes: [O],
    body: AuthChangePasswordBody,
    response: AuthPasswordChanged,
  },
  getAuthSessions: {
    method: 'GET',
    path: '/auth/sessions',
    summary: 'Owner browser sessions (device, IP, last activity, expiry); `current` marks this one',
    tags: ['auth'],
    scopes: [O],
    response: AuthSessionList,
  },
  deleteAuthSession: {
    method: 'DELETE',
    path: '/auth/sessions/:id',
    summary: 'Sign out one owner browser session',
    tags: ['auth'],
    scopes: [O],
    params: IdParams,
    response: OkResponse,
  },
  signOutOtherSessions: {
    method: 'POST',
    path: '/auth/sessions/sign-out-others',
    summary: 'Sign out every owner browser session except the current one',
    tags: ['auth'],
    scopes: [O],
    response: AuthSessionsSignedOut,
  },

  // ── Projects ──────────────────────────────────────────────────────────────
  listProjects: {
    method: 'GET',
    path: '/projects',
    summary: 'List projects',
    tags: ['projects'],
    scopes: [O, C],
    query: listQuery(
      {
        /** `filter[id]=` (VM-616): the project of an id without a 404. */
        id: 'string',
        slug: 'string',
        name: 'string',
        status: PROJECT_STATUSES,
        kind: PROJECT_KINDS,
        priority: 'number',
        created_at: 'time',
      },
      // `internal=true` also lists the master's internal project (global controller; task 419: id → name maps).
      { internal: z.enum(['true', 'false']).optional() },
    ),
    response: listOf(Project),
  },
  createProject: {
    method: 'POST',
    path: '/projects',
    summary: 'Create a project by name',
    tags: ['projects'],
    scopes: [O, CG],
    body: ProjectCreate,
    response: Project,
    status: 201,
  },
  getProject: {
    method: 'GET',
    path: '/projects/:id',
    summary: 'Show a project',
    tags: ['projects'],
    scopes: [O, C, R],
    params: ProjectParams,
    response: Project,
  },
  getProjectSecretNeeds: {
    method: 'GET',
    path: '/projects/:id/secret-needs',
    summary:
      'Secrets and the git provider the project uses that this master lacks, with where each is used: ' +
      'while any is missing, the scheduler starts none of its runs and manual starts answer 409 `needs_secrets`',
    tags: ['projects'],
    scopes: [O, C, R],
    params: ProjectParams,
    response: ProjectSecretNeeds,
  },
  updateProject: {
    method: 'PATCH',
    path: '/projects/:id',
    summary: 'Update name, description, priority or definition of done',
    tags: ['projects'],
    scopes: [O, C],
    params: ProjectParams,
    body: ProjectPatch,
    ifMatch: true,
    response: Project,
  },
  moveProjectGitProvider: {
    method: 'POST',
    path: '/projects/:id/git-provider',
    summary:
      "Switch a project to another git integration after its repos were moved there by hand: every repo the old one served must be hosted by the new one; repos get the new one's access, the old one's PR/issue links are dropped. A dry run only reports",
    tags: ['projects'],
    scopes: [O],
    dryRunScopes: [O, C],
    destructive: ({ body }) => (body as { dry_run?: boolean } | undefined)?.dry_run !== true,
    params: ProjectParams,
    body: ProjectGitProviderMove,
    ifMatch: true,
    response: ProjectGitProviderMoveResult,
  },
  pauseProject: {
    method: 'POST',
    path: '/projects/:id/pause',
    summary: 'Pause a project',
    tags: ['projects'],
    scopes: [O, C],
    params: ProjectParams,
    ifMatch: true,
    response: Project,
  },
  resumeProject: {
    method: 'POST',
    path: '/projects/:id/resume',
    summary: 'Resume a paused project',
    tags: ['projects'],
    scopes: [O, C],
    params: ProjectParams,
    ifMatch: true,
    response: Project,
  },
  archiveProject: {
    method: 'POST',
    path: '/projects/:id/archive',
    summary: 'Archive a project',
    tags: ['projects'],
    scopes: [O, C],
    destructive: true,
    params: ProjectParams,
    ifMatch: true,
    response: Project,
  },
  getDeletionPlan: {
    method: 'GET',
    path: '/projects/:id/deletion-plan',
    summary:
      'What deleting the project removes (decision 65): repos VibeMachine created (deleted unless kept) vs external remotes (unlinked), DB rows, secrets, node data',
    tags: ['projects'],
    scopes: [O, CG],
    params: ProjectParams,
    query: z.object({ keep_repos: z.string().max(2000).optional() }),
    response: DeletionPlan,
  },
  deleteProject: {
    method: 'DELETE',
    path: '/projects/:id',
    summary:
      "Move a project to the trash (`confirm` = its slug or name): hidden and frozen, restorable for trash.retention_days, then purged. The owner; the global controller only a workshop (or archived project) it created itself, with the owner's confirmation",
    tags: ['projects'],
    scopes: [O, CG],
    destructive: true,
    params: ProjectParams,
    body: ProjectDelete,
    ifMatch: true,
    response: Project,
  },
  restoreProject: {
    method: 'POST',
    path: '/projects/:id/restore',
    summary: 'Restore a project from the trash to its status before the deletion',
    tags: ['projects'],
    scopes: [O],
    params: ProjectParams,
    ifMatch: true,
    response: Project,
  },
  purgeProject: {
    method: 'POST',
    path: '/projects/:id/purge',
    summary: 'Purge a project in the trash now (job `project_purge`; no restore afterwards)',
    tags: ['projects'],
    scopes: [O],
    params: ProjectParams,
    response: JobAccepted,
    status: 202,
  },
  exportProject: {
    method: 'GET',
    path: '/projects/:id/export',
    summary:
      'Export a project as an archive (SPEC §17.16): JSON rows per entity type with versions, memory, prompts, config, MCP/skills, automations; artifact manifest and transcripts optional; secret names only, never values',
    tags: ['projects'],
    scopes: [O],
    params: ProjectParams,
    query: ProjectExportQuery,
    response: ProjectArchive,
  },
  importProject: {
    method: 'POST',
    path: '/projects/import',
    summary:
      "Import a project archive as a new project (SPEC §17.16): fresh ids, repos re-linked to this master's git provider; `dry_run` only reports the plan",
    tags: ['projects'],
    scopes: [O],
    body: ProjectImport,
    response: ProjectImportResult,
    status: 201,
    bodyLimit: PROJECT_ARCHIVE_MAX_BYTES,
  },
  importProjectFolder: {
    method: 'POST',
    path: '/projects/import-folder',
    summary:
      'Import a folder as a new workshop (SPEC §17.34): the raw body is a .zip or .tar.gz of it (at most ' +
      '256 MB, 1 GB unpacked); `.gitignore` applies, secret-looking and too large files are left out with the reason; ' +
      '`dry_run=true` only reports',
    tags: ['projects'],
    scopes: [O],
    query: FolderImportQuery,
    response: FolderImportResult,
    status: 201,
  },
  exportSettings: {
    method: 'GET',
    path: '/settings/export',
    summary:
      "Export the master's settings for a new install (SPEC §17.16.1): global config, integrations, global prompts, skills, MCP servers, automations, schedules, pipelines, node settings; secret names only",
    tags: ['config'],
    scopes: [O],
    response: SettingsArchive,
  },
  importSettings: {
    method: 'POST',
    path: '/settings/import',
    summary:
      'Import a settings archive (SPEC §17.16.1): creates what is missing, keeps what exists; `dry_run` only reports',
    tags: ['config'],
    scopes: [O],
    body: SettingsImport,
    response: SettingsImportResult,
    status: 201,
    bodyLimit: SETTINGS_ARCHIVE_MAX_BYTES,
  },
  listTemplates: {
    method: 'GET',
    path: '/templates',
    summary:
      'Project templates (SPEC §17.14): the built-ins (generic, node-ts, python-uv, rust, android, docs-only) and the custom ones saved by the owner',
    tags: ['projects'],
    scopes: [O, C, CG],
    query: listQuery({ name: 'string', builtin: 'boolean' }),
    response: listOf(ProjectTemplate),
  },
  getTemplate: {
    method: 'GET',
    path: '/templates/:name',
    summary: 'One project template with its bundle',
    tags: ['projects'],
    scopes: [O, C, CG],
    params: TemplateParams,
    response: ProjectTemplate,
  },
  createTemplate: {
    method: 'POST',
    path: '/templates',
    summary:
      'Add a custom project template from a bundle (files, repos, config, automations, milestones, skills, prompts); `replace` overwrites a custom one',
    tags: ['projects'],
    scopes: [O],
    body: ProjectTemplateCreate,
    response: ProjectTemplate,
    status: 201,
  },
  updateTemplate: {
    method: 'PATCH',
    path: '/templates/:name',
    summary: 'Change a custom project template: title, description or its whole bundle (built-ins: 409)',
    tags: ['projects'],
    scopes: [O],
    params: TemplateParams,
    body: ProjectTemplatePatch,
    ifMatch: true,
    response: ProjectTemplate,
  },
  deleteTemplate: {
    method: 'DELETE',
    path: '/templates/:name',
    summary: 'Remove a custom project template (built-ins: 409)',
    tags: ['projects'],
    scopes: [O],
    params: TemplateParams,
    response: OkResponse,
  },
  saveProjectTemplate: {
    method: 'POST',
    path: '/projects/:id/template',
    summary:
      'Save a project as a custom template: its config, milestones, automations, skills and prompts, workspace files from the body or the workspace repo',
    tags: ['projects'],
    scopes: [O],
    params: ProjectParams,
    body: ProjectTemplateSave,
    response: ProjectTemplate,
    status: 201,
  },
  getConfigSync: {
    method: 'GET',
    path: '/projects/:id/config-sync',
    summary:
      'Config as code status (SPEC §17.25): whether the project syncs .vibemachine/project.yaml, where, the last sync and an open conflict/approval item',
    tags: ['projects'],
    scopes: [O, C],
    params: ProjectParams,
    response: ConfigSyncStatus,
  },
  runConfigSync: {
    method: 'POST',
    path: '/projects/:id/config-sync',
    summary:
      'Sync .vibemachine/project.yaml now (SPEC §17.25): a git edit is applied as a new version, a DB change is committed, edits on both sides open an inbox conflict',
    tags: ['projects'],
    scopes: [O, C],
    params: ProjectParams,
    response: ConfigSyncStatus,
  },
  promoteProject: {
    method: 'POST',
    path: '/projects/:id/promote',
    summary: 'Promote a workshop to a product (SPEC §17.34): the scheduler starts runs for it from now on',
    tags: ['projects'],
    scopes: [O, CG],
    params: ProjectParams,
    ifMatch: true,
    response: Project,
  },
  completeProject: {
    method: 'POST',
    path: '/projects/:id/done',
    summary: 'Mark a project done',
    tags: ['projects'],
    scopes: [O, C],
    params: ProjectParams,
    ifMatch: true,
    response: Project,
  },

  getProjectConfig: {
    method: 'GET',
    path: '/projects/:id/config',
    summary: 'Project config overrides (?effective=1 merged, ?explain=1 with provenance)',
    tags: ['config'],
    scopes: [O, C, R],
    params: ProjectParams,
    query: ConfigGetQuery,
    response: ConfigDocument,
  },
  patchProjectConfig: {
    method: 'PATCH',
    path: '/projects/:id/config',
    summary: 'Change project config overrides (JSON Merge Patch; null removes a key, {"$null": true} stores null)',
    tags: ['config'],
    scopes: [O, C],
    params: ProjectParams,
    query: ConfigPatchQuery,
    body: ConfigPatch,
    ifMatch: true,
    response: ConfigDocument,
  },

  // ── Repos ─────────────────────────────────────────────────────────────────
  listRepos: {
    method: 'GET',
    path: '/projects/:id/repos',
    summary: 'List repos of a project',
    tags: ['repos'],
    scopes: [O, C],
    params: ProjectParams,
    query: listQuery({ name: 'string', role: 'enum', readonly: 'boolean' }),
    response: listOf(Repo),
  },
  createRepo: {
    method: 'POST',
    path: '/projects/:id/repos',
    summary: 'Add a repo to a project',
    tags: ['repos'],
    scopes: [O, C],
    params: ProjectParams,
    // Publishing is the owner's decision (VM-3117); a private repo needs `repos.edit` only.
    destructive: ({ body }) => (body as { visibility?: string } | undefined)?.visibility === 'public',
    body: RepoCreate,
    response: Repo,
    status: 201,
  },
  getRepo: {
    method: 'GET',
    path: '/projects/:id/repos/:repo',
    summary: 'Show a repo',
    tags: ['repos'],
    scopes: [O, C],
    params: RepoParams,
    response: Repo,
  },
  updateRepo: {
    method: 'PATCH',
    path: '/projects/:id/repos/:repo',
    summary: 'Update a repo',
    tags: ['repos'],
    scopes: [O, C],
    params: RepoParams,
    body: RepoPatch,
    ifMatch: true,
    response: Repo,
  },
  deleteRepo: {
    method: 'DELETE',
    path: '/projects/:id/repos/:repo',
    summary: 'Remove a repo from a project',
    tags: ['repos'],
    scopes: [O, C],
    destructive: true,
    params: RepoParams,
    query: z.object({ delete_secret: QueryFlag.optional() }),
    ifMatch: true,
    response: OkResponse.extend(UnusedSecrets.shape),
  },
  getRepoSettings: {
    method: 'GET',
    path: '/projects/:id/repos/:repo/settings',
    summary:
      "The repo's settings at its git host: description, topics, visibility, features, merge methods, CI permissions, variables, secret names, rulesets",
    tags: ['repos'],
    scopes: [O, C],
    params: RepoParams,
    response: RepoSettingsView,
  },
  changeRepoSettings: {
    method: 'PATCH',
    path: '/projects/:id/repos/:repo/settings',
    summary: "Change the repo's settings at its git host (dry_run only compares); each setting reports its outcome",
    tags: ['repos'],
    scopes: [O, C],
    params: RepoParams,
    // Publishing is the owner's decision, as for a new public repo (VM-3117). So is handing a vault secret to the host:
    // whoever can push a workflow there can read it (VM-3189).
    destructive: ({ body }) => {
      const b = body as
        { dry_run?: boolean; settings?: { visibility?: string; secrets?: Record<string, unknown> | null } } | undefined;
      const secrets = b?.settings?.secrets;
      const sends = !!secrets && typeof secrets === 'object' && Object.values(secrets).some((v) => v !== null);
      return (b?.settings?.visibility === 'public' || sends) && b?.dry_run !== true;
    },
    body: RepoSettingsChange,
    response: RepoSettingsResult,
  },
  testRepoAccess: {
    method: 'POST',
    path: '/projects/:id/repos/:repo/test-access',
    summary:
      "Test a repo's remote from the master: git ls-remote with the repo's key or credential (ssh: else the project deploy key) and the pinned host keys; an unknown or changed SSH host key comes back with its fingerprints to accept",
    tags: ['repos'],
    scopes: [O],
    params: RepoParams,
    body: RepoAccessTest,
    response: RepoAccessResult,
  },

  listGitLinks: {
    method: 'GET',
    path: '/projects/:id/git-links',
    summary:
      'Pull requests VibeMachine opened (integration pull_request) and issues it synced into tasks (SPEC §17.13), newest first',
    tags: ['repos'],
    scopes: [O, C, R],
    params: ProjectParams,
    query: listQuery({ kind: 'enum', state: 'enum', repo_id: 'string', run_id: 'string', task_ids: 'array' }),
    response: listOf(GitLink),
  },
  syncGitLinks: {
    method: 'POST',
    path: '/projects/:id/git/sync',
    summary:
      'Sync pull requests and issues with the git provider now (comments → task notes, merged → tasks done, new issues → tasks)',
    tags: ['repos'],
    scopes: [O, C],
    params: ProjectParams,
    response: GitSyncReport,
  },

  installGitWebhooks: {
    method: 'POST',
    path: '/projects/:id/git/webhooks',
    summary:
      "Install (or update) the project's webhooks on its git provider repos: issue/PR events trigger a sync at once, CI failures become tasks",
    tags: ['repos'],
    scopes: [O],
    params: ProjectParams,
    body: GitWebhookInstall,
    response: GitWebhookInstallResult,
  },

  pushRepoMirror: {
    method: 'POST',
    path: '/projects/:id/repos/:repo/mirrors/:mirror/push',
    summary:
      'Push a branch (default merge_to) of a repo to one of its mirrors, as a job; `reset_from` overwrites a diverged mirror branch (owner only)',
    tags: ['repos'],
    scopes: [O],
    params: RepoParams.extend({ mirror: z.string().min(1).max(63) }),
    body: z.object({
      branch: z.string().min(1).max(255).optional(),
      /**
       * Reset a diverged mirror branch (task VM-1561): the mirror head the owner saw (the failed push lists it with
       * the commits it drops). The push overwrites the mirror's branch only while it is still at this commit.
       */
      reset_from: z
        .string()
        .regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, 'expected a full commit hash')
        .optional(),
    }),
    response: JobAccepted,
    status: 202,
  },

  createRepoPushToken: {
    method: 'POST',
    returnsSecret: true,
    path: '/projects/:id/repos/:repo/push-token',
    summary:
      "A short-lived write token for a repo on the project's git provider, for the owner's own push (folder import); revoke it with DELETE",
    tags: ['repos'],
    scopes: [O],
    params: RepoParams,
    response: RepoPushToken,
    status: 201,
  },
  deleteRepoPushToken: {
    method: 'DELETE',
    path: '/projects/:id/repos/:repo/push-token',
    summary:
      'Revoke the owner push token; `?merge=vibem/import-…` first merges that branch into merge_to and deletes it',
    tags: ['repos'],
    scopes: [O],
    params: RepoParams,
    query: z.strictObject({
      merge: z
        .string()
        .regex(/^vibem\/import-[\w.-]{1,80}$/)
        .optional(),
    }),
    response: RepoPushTokenDelete,
  },

  getDeployKey: {
    method: 'GET',
    path: '/projects/:id/deploy-key',
    summary: "The project's SSH deploy key (public part; generated on first use)",
    tags: ['repos'],
    scopes: [O, C],
    params: ProjectParams,
    response: DeployKey,
  },
  rotateDeployKey: {
    method: 'POST',
    path: '/projects/:id/deploy-key/rotate',
    summary: "Replace the project's SSH deploy key (add the new public key on every SSH remote)",
    tags: ['repos'],
    scopes: [O],
    params: ProjectParams,
    response: DeployKey,
  },
  getGitAccount: {
    method: 'GET',
    path: '/projects/:id/git-account',
    summary:
      "The project's machine account on its git provider and its per-run token state; read-only, never touches the account",
    tags: ['repos'],
    scopes: [O, C],
    params: ProjectParams,
    response: GitAccount,
  },
  reissueGitAccount: {
    method: 'POST',
    path: '/projects/:id/git-account/reissue',
    summary:
      "Revoke every token of the project's machine account after a suspected leak (deletes the account; the next run creates it again with fresh tokens). 409 while runs of the project are live or without a machine account",
    tags: ['repos'],
    scopes: [O],
    params: ProjectParams,
    response: GitAccountReissue,
  },
  listKnownHosts: {
    method: 'GET',
    path: '/known-hosts',
    summary: 'Pinned SSH host keys of git remotes, with pending changes',
    tags: ['repos'],
    scopes: [O],
    query: listQuery({ host: 'string' }),
    response: listOf(KnownHost),
  },
  acceptKnownHost: {
    method: 'POST',
    path: '/known-hosts/:host/accept',
    summary: 'Pin the pending (changed) host key of an SSH host; 409 when nothing or another fingerprint is pending',
    tags: ['repos'],
    scopes: [O],
    params: z.object({ host: described(NonEmptyString, 'known_hosts pattern: host or [host]:port (URL-encoded)') }),
    body: KnownHostAccept,
    response: KnownHost,
  },
  deleteKnownHost: {
    method: 'DELETE',
    path: '/known-hosts/:host',
    summary: 'Forget a pinned SSH host (the next connect pins it again)',
    tags: ['repos'],
    scopes: [O],
    params: z.object({ host: described(NonEmptyString, 'known_hosts pattern: host or [host]:port (URL-encoded)') }),
    response: OkResponse,
  },

  getGitProvider: {
    method: 'GET',
    path: '/git/provider',
    deprecated: integrationAlias('GET /projects/:id/integrations', '/integrations?kind=git'),
    summary:
      "The master's default git provider (new projects are hosted there): kind, reachability and capability flags " +
      '(all providers: GET /git/providers)',
    tags: ['repos'],
    scopes: [O, C],
    response: GitProviderInfo,
  },
  listGitProviders: {
    method: 'GET',
    path: '/git/providers',
    deprecated: integrationAlias('GET /integrations?kind=git', '/integrations?kind=git'),
    summary: 'Configured git providers (decision 59): builtin, none, env-seeded and added Gitea instances',
    tags: ['repos'],
    scopes: [O, C],
    query: listQuery({ name: 'string', kind: 'enum', is_default: 'boolean' }),
    response: listOf(GitProviderEntry),
  },
  addGitProvider: {
    method: 'POST',
    path: '/git/providers',
    deprecated: integrationAlias('POST /integrations', '/integrations'),
    summary: 'Add a Gitea instance as a git provider (owner only); 409 `exists`',
    tags: ['repos'],
    scopes: [O],
    body: GitProviderCreate,
    response: GitProviderEntry,
    status: 201,
  },
  patchGitProvider: {
    method: 'PATCH',
    path: '/git/providers/:name',
    deprecated: integrationAlias('PATCH /integrations/:ref', '/integrations/:ref'),
    summary: 'Change an added provider (If-Match); env-seeded ones change through their env vars (409)',
    tags: ['repos'],
    scopes: [O, CG],
    params: GitProviderParams,
    body: GitProviderPatch,
    ifMatch: true,
    response: GitProviderEntry,
  },
  deleteGitProvider: {
    method: 'DELETE',
    path: '/git/providers/:name',
    deprecated: integrationAlias('DELETE /integrations/:ref', '/integrations/:ref'),
    summary:
      'Remove an added provider; 409 while it is the default or projects use it. Reports the auto-created token ' +
      'secret it leaves unused; `delete_secret=true` deletes it',
    tags: ['repos'],
    scopes: [O, CG],
    destructive: true,
    params: GitProviderParams,
    query: z.object({ delete_secret: QueryFlag.optional() }),
    ifMatch: true,
    response: OkResponse.extend(UnusedSecrets.shape),
  },
  testGitProvider: {
    method: 'POST',
    path: '/git/providers/:name/test',
    summary: 'Check a provider now: reachability, version and capabilities',
    tags: ['repos'],
    scopes: [O, CG],
    params: GitProviderParams,
    response: GitProviderInfo,
  },
  setDefaultGitProvider: {
    method: 'POST',
    path: '/git/providers/:name/default',
    deprecated: integrationAlias('PATCH /config integrations.roles.repo_host', '/config'),
    summary: 'Make a provider the default for new projects (existing projects keep theirs)',
    tags: ['repos'],
    scopes: [O, CG],
    params: GitProviderParams,
    response: GitProviderEntry,
  },
  testGitRemote: {
    method: 'POST',
    path: '/git/test',
    summary: 'Test an http(s) remote from the master: git ls-remote with an optional vault credential',
    tags: ['repos'],
    scopes: [O],
    body: GitRemoteTest,
    response: GitRemoteTestResult,
  },

  testRemoteAccess: {
    method: 'POST',
    path: '/git/remote-access',
    summary:
      'Test a remote before it is saved (New project): git ls-remote from the master with the given vault ' +
      'secret or pasted credential / ssh key (never stored) and the pinned host keys; an unknown or changed SSH host ' +
      'key comes back with its fingerprints to accept; an ssh remote without a key gets only its host key checked',
    tags: ['repos'],
    scopes: [O],
    body: RemoteAccessTest,
    response: RepoAccessResult,
  },

  // ── Integrations (SPEC §17.44, task VM-817) ─────────────────────────────
  listIntegrations: {
    method: 'GET',
    path: '/integrations',
    summary:
      'Integrations (git hosts, registries, notification services, AI, trackers, deploy, secrets, MCP): provider, ' +
      'kinds, secret refs, allowed projects, capabilities and health. Project controllers see the ones their project may use',
    tags: ['integrations'],
    scopes: [O, C],
    query: listQuery({
      name: 'string',
      provider: 'string',
      kinds: 'array',
      enabled: 'boolean',
      source: INTEGRATION_SOURCES,
    }),
    response: listOf(Integration),
  },
  getIntegration: {
    method: 'GET',
    path: '/integrations/:ref',
    summary: 'One integration by id or name (a former name resolves after a rename)',
    tags: ['integrations'],
    scopes: [O, C],
    params: IntegrationParams,
    response: Integration,
  },
  createIntegration: {
    method: 'POST',
    path: '/integrations',
    summary:
      'Add an integration (owner): credentials as vault secret names or pasted values (stored in the vault, never ' +
      'echoed); settings are checked by the adapter and refused when they hold a secret; 409 `exists`',
    tags: ['integrations'],
    scopes: [O],
    body: IntegrationCreate,
    response: Integration,
    status: 201,
  },
  patchIntegration: {
    method: 'PATCH',
    path: '/integrations/:ref',
    summary:
      'Change or rename an integration (If-Match); built-in and env-seeded ones are refused (409). A new credential ' +
      'is re-tested at once',
    tags: ['integrations'],
    scopes: [O, CG],
    params: IntegrationParams,
    body: IntegrationPatch,
    ifMatch: true,
    response: Integration,
  },
  deleteIntegration: {
    method: 'DELETE',
    path: '/integrations/:ref',
    summary:
      'Remove an integration (not built-in or env-seeded ones). Reports the auto-created secrets it leaves unused; ' +
      '`delete_secret=true` deletes them',
    tags: ['integrations'],
    scopes: [O, CG],
    destructive: true,
    params: IntegrationParams,
    query: z.object({ delete_secret: QueryFlag.optional() }),
    ifMatch: true,
    response: OkResponse.extend(UnusedSecrets.shape),
  },
  testIntegration: {
    method: 'POST',
    path: '/integrations/:ref/test',
    summary:
      'Test connection now: reachability, version, identity, capabilities and missing token scopes (stored as the ' +
      "integration's capabilities; never returns a credential)",
    tags: ['integrations'],
    scopes: [O, CG],
    params: IntegrationParams,
    response: IntegrationTestResult,
  },
  testIntegrationDraft: {
    method: 'POST',
    path: '/integrations/test',
    summary: 'Test an integration before adding it (dry run): nothing is stored, a pasted credential is not kept',
    tags: ['integrations'],
    scopes: [O],
    body: IntegrationCreate,
    response: IntegrationTestResult,
  },
  testIntegrationNotify: {
    method: 'POST',
    path: '/integrations/:ref/notify-test',
    summary:
      'Send one real test message through a notify integration the owner added: `{ok, error}`; its ' +
      "result is the integration's last delivery too",
    tags: ['push'],
    scopes: [O],
    params: IntegrationParams,
    response: TelegramTestResult,
  },

  getIntegrationProviders: {
    method: 'GET',
    path: '/integration-providers',
    summary:
      'Providers an integration can be added for: the spec table plus registered adapters, with kinds, ' +
      'whether this master has an adapter, its auth methods and presets',
    tags: ['integrations'],
    scopes: [O, C],
    response: z.object({ items: z.array(IntegrationProviderInfo) }),
  },

  runIntegrationSmoke: {
    method: 'POST',
    path: '/integrations/smoke',
    summary:
      'Live smoke tests of cloud providers: one read-only call each with the test-account tokens under ' +
      'the fixed SMOKE_* vault secrets; missing tokens skip with one owner-check item, main-account tokens are refused',
    tags: ['integrations'],
    scopes: [O, CG],
    body: LiveSmokeRequest,
    response: LiveSmokeReport,
  },
  getIntegrationSmoke: {
    method: 'GET',
    path: '/integrations/smoke/last',
    summary: 'The newest live smoke report since the master started (null before the first run)',
    tags: ['integrations'],
    scopes: [O, C],
    response: LiveSmokeReport.nullable(),
  },

  getIntegrationOps: {
    method: 'GET',
    path: '/integrations/:ref/ops',
    summary:
      'Ops agents can run on an integration through the master (SPEC §17.44.6): name, kind, read/write, ' +
      'args and whether the caller may run it now. Runs see the integrations their project may use',
    tags: ['integrations'],
    scopes: [O, C, R],
    params: IntegrationParams,
    query: z.object({ project: z.string().min(1).max(100).optional() }),
    response: z.object({ items: z.array(IntegrationOp) }),
  },
  callIntegrationOp: {
    method: 'POST',
    path: '/integrations/:ref/ops/:op',
    summary:
      "Run an op on the master with the integration's credential (no provider token reaches the caller): only on the " +
      "project's own resources, as the caller's permissions allow (integrations.ops_read / ops_write), rate-limited " +
      'per run and audited (`integration.called`, no bodies). Text from outside is marked untrusted',
    tags: ['integrations'],
    scopes: [O, C, R],
    params: IntegrationOpParams,
    body: IntegrationOpCall,
    response: IntegrationOpResult,
  },
  getCiArtifactZip: {
    method: 'GET',
    path: '/integrations/:ref/ci-runs/:run/artifacts/:artifact/zip',
    summary:
      'The zip of a CI artifact the op ci.artifacts lists for the run, streamed through the master (no provider token ' +
      'or address reaches the caller): scope, right (integrations.ops_read), rate limit and audit are those of the op. ' +
      'The content comes from outside: unpack it as untrusted data',
    tags: ['integrations'],
    scopes: [O, C, R],
    params: CiArtifactParams,
    query: CiArtifactQuery,
    response: z.string().describe('binary content'),
  },
  integrationMcp: {
    method: 'POST',
    path: '/integrations/:ref/mcp',
    summary:
      '"MCP for agents" proxy (Streamable HTTP, JSON answers): forwards JSON-RPC to the integration\'s MCP ' +
      "server with the credential added by the master, filters tools by the allowlist and the caller's permissions " +
      "and audits each tool call. Runs of the allowed projects in the toggle's modes only",
    tags: ['integrations'],
    scopes: [O, C, R],
    params: IntegrationParams,
    body: z.unknown(),
    response: z.unknown(),
  },

  getProjectIntegrations: {
    method: 'GET',
    path: '/projects/:id/integrations',
    summary:
      'Integration roles of a project (repo_host, registry, issue_sources, notify, ai, deploy): configured value, its ' +
      'layer and the integrations it resolves to, with warnings. Set them with config integrations.roles.*',
    tags: ['integrations'],
    scopes: [O, C],
    params: ProjectParams,
    response: ProjectIntegrations,
  },
});

/** Tasks, pause points, milestones and lanes: their answers repeat the whole task. */
const taskRoutes = defineRoutes({
  // ── Tasks ─────────────────────────────────────────────────────────────────
  listTasks: {
    method: 'GET',
    path: '/projects/:id/tasks',
    summary: 'List tasks',
    tags: ['tasks'],
    scopes: [O, C, R],
    params: ProjectParams,
    query: TaskListQuery,
    response: listOf(Task),
  },
  getTaskBoard: {
    method: 'GET',
    path: '/projects/:id/task-board',
    summary:
      'The tasks as the board loads them, without long texts: open ones and the newest closed ones (`closed=all`: ' +
      'every one), with the counts over all tasks; with `since` (the `as_of` of the last answer) only what changed',
    tags: ['tasks'],
    scopes: [O, C, R],
    params: ProjectParams,
    query: TaskBoardQuery,
    response: TaskBoard,
  },
  searchTasks: {
    method: 'GET',
    path: '/projects/:id/task-search',
    summary: 'Ids of the tasks with a text in their key, title or description, closed ones too (any letter case)',
    tags: ['tasks'],
    scopes: [O, C, R],
    params: ProjectParams,
    query: TaskSearchQuery,
    response: TaskSearchResult,
  },
  getLinkedTasks: {
    method: 'GET',
    path: '/tasks/:id/linked',
    summary:
      'The tasks of the same project linked to a task, without long texts: dependencies and dependents, parent and ' +
      'subtasks, the task it answers and those filed for it, duplicates, the holder of its pre-merge gate',
    tags: ['tasks'],
    scopes: [O, C, R],
    params: TaskParams,
    response: TaskLinked,
  },
  getTaskCosts: {
    method: 'GET',
    path: '/projects/:id/task-costs',
    summary:
      "Cost, work runs and attempts of the project's tasks (each run's cost split equally among its tasks), the median " +
      'cost of done tasks per size and which tasks cost more than `budget.task_cost_outlier` × that median',
    tags: ['tasks'],
    scopes: [O, C, R],
    params: ProjectParams,
    response: TaskCosts,
  },
  getNextTask: {
    method: 'GET',
    path: '/projects/:id/tasks/next',
    summary: 'Next actionable task for a mode, with answered inbox items',
    tags: ['tasks'],
    scopes: [R, C],
    params: ProjectParams,
    query: TaskNextQuery,
    response: TaskNext,
  },
  takeNextTask: {
    method: 'POST',
    path: '/projects/:id/tasks/next',
    summary: "A run's atomic take (vibem next --start): its next task, started in the same call",
    tags: ['tasks'],
    scopes: [R],
    params: ProjectParams,
    body: TaskTakeBody,
    response: TaskNext,
  },
  createTask: {
    method: 'POST',
    path: '/projects/:id/tasks',
    summary: 'Create a task',
    tags: ['tasks'],
    scopes: [O, C, R],
    params: ProjectParams,
    body: TaskCreateBody,
    response: Task,
    status: 201,
  },
  getTask: {
    method: 'GET',
    path: '/tasks/:id',
    summary: 'Show a task',
    tags: ['tasks'],
    scopes: [O, C, R],
    params: TaskParams,
    response: Task,
  },
  updateTask: {
    method: 'PATCH',
    path: '/tasks/:id',
    summary: 'Update task fields; owner/controller also status (with reason), source and attempts',
    tags: ['tasks'],
    scopes: [O, C, R],
    params: TaskParams,
    body: TaskPatch,
    ifMatch: true,
    response: Task,
  },
  deleteTask: {
    method: 'DELETE',
    path: '/tasks/:id',
    summary: 'Delete a task',
    tags: ['tasks'],
    scopes: [O, C],
    params: TaskParams,
    ifMatch: true,
    response: OkResponse,
  },
  startTask: {
    method: 'POST',
    path: '/tasks/:id/start',
    summary: 'ready → in_progress (dev runs)',
    tags: ['tasks'],
    scopes: [O, C, R],
    params: TaskParams,
    body: TaskActionBody,
    ifMatch: true,
    response: Task,
  },
  reviewTask: {
    method: 'POST',
    path: '/tasks/:id/review',
    summary: 'in_progress → review: dev claims done (dev runs); `integrate` merges the named commits first',
    tags: ['tasks'],
    scopes: [O, C, R],
    params: TaskParams,
    body: TaskReviewBody,
    ifMatch: true,
    response: TaskReviewAnswer,
  },
  verifyTask: {
    method: 'POST',
    path: '/tasks/:id/verify',
    summary: 'review → verified: test passed, owner review pending (test runs)',
    tags: ['tasks'],
    scopes: [O, C, R],
    params: TaskParams,
    body: TaskVerifyBody,
    ifMatch: true,
    response: Task,
  },
  reportPreGate: {
    method: 'POST',
    path: '/tasks/:id/pre-gate',
    summary:
      'Result of the pre-merge gate on a gate hold task: passed merges the held branches, failed sends the ' +
      "run's review tasks back (owner or a test run)",
    tags: ['tasks'],
    scopes: [O, R],
    params: TaskParams,
    body: TaskPreGateBody,
    response: TaskPreGateAnswer,
  },
  completeTask: {
    method: 'POST',
    path: '/tasks/:id/done',
    summary: 'Mark done (test runs, owner, controller)',
    tags: ['tasks'],
    scopes: [O, C, R],
    params: TaskParams,
    body: TaskActionBody,
    ifMatch: true,
    response: Task,
  },
  rejectTask: {
    method: 'POST',
    path: '/tasks/:id/reject',
    summary: 'Back to ready with a rejection note, attempts+1 (test runs)',
    tags: ['tasks'],
    scopes: [O, C, R],
    params: TaskParams,
    body: TaskActionBody,
    ifMatch: true,
    response: Task,
  },
  blockTask: {
    method: 'POST',
    path: '/tasks/:id/block',
    summary: 'Block a task (needs the owner)',
    tags: ['tasks'],
    scopes: [O, C, R],
    params: TaskParams,
    body: TaskActionBody,
    ifMatch: true,
    response: Task,
  },
  reopenTask: {
    method: 'POST',
    path: '/tasks/:id/reopen',
    summary: 'Reopen a task (back to ready)',
    tags: ['tasks'],
    scopes: [O, C],
    params: TaskParams,
    body: TaskActionBody,
    ifMatch: true,
    response: Task,
  },
  unreadyTask: {
    method: 'POST',
    path: '/tasks/:id/unready',
    summary: 'Move a ready task back to the backlog (not picked until it is ready again)',
    tags: ['tasks'],
    scopes: [O, C],
    params: TaskParams,
    body: TaskActionBody,
    ifMatch: true,
    response: Task,
  },
  cancelTask: {
    method: 'POST',
    path: '/tasks/:id/cancel',
    summary:
      'Cancel a task (runs: only a backlog/ready duplicate not held by another run, with note and duplicate_of; the owner gets a notice with reopen)',
    tags: ['tasks'],
    scopes: [O, C, R],
    params: TaskParams,
    body: TaskCancelBody,
    ifMatch: true,
    response: Task,
  },
  releaseTask: {
    method: 'POST',
    path: '/tasks/:id/release',
    summary:
      'Give a task back: in_progress → ready with a required note; a run releases only a task it holds, which leaves its task_ids',
    tags: ['tasks'],
    scopes: [O, C, R],
    params: TaskParams,
    body: TaskActionBody,
    ifMatch: true,
    response: Task,
  },
  unblockTask: {
    method: 'POST',
    path: '/tasks/:id/unblock',
    summary:
      'From a run: move a backlog task of its project that blocks its own task to ready and make its own task ' +
      'depend on it; refused for a task the owner or a controller put on hold (409 `conflict`, reason `on_hold`)',
    tags: ['tasks'],
    scopes: [R],
    params: TaskParams,
    body: TaskUnblock,
    response: Task,
  },
  raiseTask: {
    method: 'POST',
    path: '/tasks/:id/raise',
    summary:
      'From a run: raise the priority of an open task of its project that keeps the integration branch red; ' +
      '`check` must be failing on its head commit now (409 `conflict`, reason `check_not_failing`)',
    tags: ['tasks'],
    scopes: [R],
    params: TaskParams,
    body: TaskRaise,
    response: Task,
  },
  waitOwner: {
    method: 'POST',
    path: '/tasks/:id/wait-owner',
    summary:
      'Split an owner check: a test run does its run steps, the owner gets those that need a person (owner_task item)',
    tags: ['tasks'],
    scopes: [O, R, C],
    params: TaskParams,
    body: WaitOwnerBody,
    ifMatch: true,
    response: Task,
  },
  writeHandoff: {
    method: 'POST',
    path: '/tasks/:id/handoff',
    summary: 'Replace the latest handoff note',
    tags: ['tasks'],
    scopes: [R, C],
    params: TaskParams,
    body: TextBody,
    ifMatch: true,
    response: Task,
  },
  revertTask: {
    method: 'POST',
    path: '/tasks/:id/revert',
    summary:
      "Undo the caller's own last write on a task (restores the version before it; refused when someone wrote since)",
    tags: ['tasks'],
    scopes: [O, R, C],
    params: TaskParams,
    ifMatch: true,
    response: HistoryEntry,
  },
  previewTaskRevert: {
    method: 'GET',
    path: '/tasks/:id/revert',
    summary: "What undoing the caller's own last write on a task would change; refused like the undo itself",
    tags: ['tasks'],
    scopes: [O, R, C],
    params: TaskParams,
    response: TaskRevertPreview,
  },
  addTaskNote: {
    method: 'POST',
    path: '/tasks/:id/notes',
    summary: 'Append a signed note to a task (evidence, a remark; never edited or deleted)',
    tags: ['tasks'],
    scopes: [O, R, C],
    params: TaskParams,
    body: TextBody,
    response: TaskNote,
  },
  getTaskNotes: {
    method: 'GET',
    path: '/tasks/:id/notes',
    summary: 'Notes of a task, newest first',
    tags: ['tasks'],
    scopes: [O, R, C],
    params: TaskParams,
    response: TaskNoteList,
  },
  addAssumption: {
    method: 'POST',
    path: '/tasks/:id/assumptions',
    summary: 'Record an assumption (an inbox card with a risk, or per inbox.assumption_cards)',
    tags: ['tasks'],
    scopes: [R],
    params: TaskParams,
    body: AssumptionBody,
    ifMatch: true,
    response: Task,
  },
  lookupTasks: {
    method: 'GET',
    path: '/tasks/lookup',
    summary: 'Previews of tasks by key, for task-key links in the UI (unknown keys left out)',
    tags: ['tasks'],
    scopes: [O],
    query: TaskLookupQuery,
    response: TaskLookupResult,
  },
  bulkTasks: {
    method: 'POST',
    path: '/tasks/bulk',
    summary: 'Apply many task operations',
    tags: ['tasks'],
    // Run tokens: create ops only (VM-880), each checked like a single create.
    scopes: [O, C, R],
    body: TaskBulkRequest,
    response: TaskBulkResult,
  },
  createRequest: {
    method: 'POST',
    path: '/projects/:id/requests',
    summary: 'Create a cross-project request task',
    tags: ['tasks'],
    scopes: [R, C, O],
    params: ProjectParams,
    body: CrossProjectRequest,
    response: CrossProjectRequestResult,
    status: 201,
  },

  // ── Pause points (task VM-95) ─────────────────────────────────────────────
  listPausePoints: {
    method: 'GET',
    path: '/projects/:id/pause-points',
    summary: "The project's pause points, pending first",
    tags: ['projects'],
    scopes: [O, C],
    params: ProjectParams,
    query: listQuery({}),
    response: listOf(PausePoint),
  },
  createPausePoint: {
    method: 'POST',
    path: '/projects/:id/pause-points',
    summary:
      'Pause the project after given tasks reach review/done or after a milestone (one-shot unless recurring; ' +
      "`focus` gives out only those tasks while pending). Controllers set it on the owner's word",
    tags: ['projects'],
    scopes: [O, C],
    params: ProjectParams,
    body: PausePointCreate,
    response: PausePoint,
    status: 201,
  },
  deletePausePoint: {
    method: 'DELETE',
    path: '/projects/:id/pause-points/:pid',
    summary: 'Remove a pause point',
    tags: ['projects'],
    scopes: [O, C],
    params: ProjectParams.extend({ pid: Ulid }),
    response: OkResponse,
  },

  // ── Milestones ────────────────────────────────────────────────────────────
  listMilestones: {
    method: 'GET',
    path: '/projects/:id/milestones',
    summary: 'List milestones',
    tags: ['milestones'],
    scopes: [O, C, R],
    params: ProjectParams,
    query: listQuery({ key: 'string', title: 'string', status: MILESTONE_STATUSES, order: 'number' }),
    response: listOf(MilestoneView),
  },
  createMilestone: {
    method: 'POST',
    path: '/projects/:id/milestones',
    summary: 'Create a milestone',
    tags: ['milestones'],
    scopes: [O, C],
    params: ProjectParams,
    body: MilestoneCreate,
    response: MilestoneView,
    status: 201,
  },
  getMilestone: {
    method: 'GET',
    path: '/projects/:id/milestones/:mid',
    summary: 'Show a milestone',
    tags: ['milestones'],
    scopes: [O, C, R],
    params: MilestoneParams,
    response: MilestoneView,
  },
  updateMilestone: {
    method: 'PATCH',
    path: '/projects/:id/milestones/:mid',
    summary: 'Update a milestone',
    tags: ['milestones'],
    scopes: [O, C],
    params: MilestoneParams,
    body: MilestonePatch,
    ifMatch: true,
    response: MilestoneView,
  },
  checkMilestone: {
    method: 'POST',
    path: '/projects/:id/milestones/:mid/check',
    summary: 'Record the acceptance check of a milestone (test runs, owner, controllers)',
    tags: ['milestones'],
    scopes: [O, C, R],
    params: MilestoneParams,
    body: MilestoneCheck,
    ifMatch: true,
    response: MilestoneView,
  },
  deleteMilestone: {
    method: 'DELETE',
    path: '/projects/:id/milestones/:mid',
    summary: 'Delete a milestone',
    tags: ['milestones'],
    scopes: [O, C],
    params: MilestoneParams,
    ifMatch: true,
    response: OkResponse,
  },

  // ── Lanes (SPEC §17.35) ───────────────────────────────────────────────────
  listLanes: {
    method: 'GET',
    path: '/projects/:id/lanes',
    summary: 'List lanes',
    tags: ['lanes'],
    scopes: [O, C, R],
    params: ProjectParams,
    query: listQuery({ key: 'string', name: 'string', status: LANE_STATUSES }),
    response: listOf(LaneView),
  },
  openLane: {
    method: 'POST',
    path: '/projects/:id/lanes',
    summary: 'Open a parallel lane (needs workflow.max_dev_runs > 1; disjoint tasks and paths)',
    tags: ['lanes'],
    scopes: [O, C],
    params: ProjectParams,
    body: LaneCreate,
    response: LaneView,
    status: 201,
  },
  getLane: {
    method: 'GET',
    path: '/projects/:id/lanes/:lane',
    summary: 'Show a lane',
    tags: ['lanes'],
    scopes: [O, C, R],
    params: LaneParams,
    response: LaneView,
  },
  updateLane: {
    method: 'PATCH',
    path: '/projects/:id/lanes/:lane',
    summary: 'Change an open lane',
    tags: ['lanes'],
    scopes: [O, C],
    params: LaneParams,
    body: LanePatch,
    ifMatch: true,
    response: LaneView,
  },
  closeLane: {
    method: 'POST',
    path: '/projects/:id/lanes/:lane/close',
    summary: 'Close a lane',
    tags: ['lanes'],
    scopes: [O, C],
    params: LaneParams,
    body: LaneClose,
    ifMatch: true,
    response: LaneView,
  },
});

const restRoutes = defineRoutes({
  // ── Inbox and activity ────────────────────────────────────────────────────
  listInbox: {
    method: 'GET',
    path: '/inbox',
    summary: "List inbox items (runs see their own items and those linked to their project's tasks)",
    tags: ['inbox'],
    scopes: [O, C, R],
    query: InboxListQuery,
    response: listOf(InboxItem),
  },
  getNeedsMe: {
    method: 'GET',
    path: '/needs-me',
    summary:
      "The 'Needs me' queue: every open owner action across projects — inbox items that wait for the " +
      'owner (questions, decisions, approvals, assumptions, owner checks, proposals, blocked, health, limits, nodes; ' +
      'not stale, not muted) and pending chat requests the owner answers (plans, diffs, owner actions, sign-ins, ' +
      'secrets, forms) — most blocking first, then most urgent, then newest, each with what it blocks, the ' +
      'recommended answer and whether accept-all takes it (never approvals, owner checks or chat requests: they are ' +
      'answered one by one; accept-all = POST /inbox/bulk accept_recommended with the accepted ids)',
    tags: ['inbox'],
    scopes: [O],
    response: NeedsMeList,
  },
  createInboxItem: {
    method: 'POST',
    path: '/inbox',
    summary:
      'Ask a question (one question per item with its own options; related ones share a `group`), propose, or ' +
      'request an approval',
    tags: ['inbox'],
    scopes: [O, C, R],
    body: InboxCreate,
    response: InboxItem,
    status: 201,
  },
  listFollowups: {
    method: 'GET',
    path: '/projects/:id/followups',
    summary: "The project's deferred follow-ups, oldest first, with the task or inbox item each waits for",
    tags: ['tasks'],
    scopes: [O, C, R],
    params: ProjectParams,
    query: FollowupListQuery,
    response: listOf(FollowupView),
  },
  addFollowup: {
    method: 'POST',
    path: '/projects/:id/followups',
    summary:
      'File a deferred follow-up: a backlog task that becomes ready (or a message to the project controller) when a ' +
      'task merges, is deployed or an inbox item is answered',
    tags: ['tasks'],
    scopes: [O, C, R],
    params: ProjectParams,
    body: FollowupCreate,
    response: FollowupCreated,
    status: 201,
  },
  addNotice: {
    method: 'POST',
    path: '/projects/:id/notices',
    summary:
      'Post a notice: a heads-up or information nobody has to answer (no controller turn; --lane shows it to the ' +
      "lane's next dev runs, --task adds a task note)",
    tags: ['inbox'],
    scopes: [O, C, R],
    params: ProjectParams,
    body: NoticeCreate,
    response: InboxItem,
    status: 201,
  },
  listDiagnoses: {
    method: 'GET',
    path: '/projects/:id/diagnoses',
    summary:
      "The project's failure diagnoses, newest first: failed runs and merge problems sent to the controller, grouped " +
      'per cause, with the outcome',
    tags: ['runs'],
    scopes: [O, C, CG],
    params: ProjectParams,
    query: listQuery({
      kind: DIAGNOSIS_KINDS,
      status: DIAGNOSIS_STATUSES,
      outcome: DIAGNOSIS_OUTCOMES,
      target: ['project', 'global'],
      created_at: 'time',
      last_seen_at: 'time',
    }),
    response: listOf(Diagnosis),
  },
  reportDiagnosis: {
    method: 'POST',
    path: '/diagnoses/:id/outcome',
    summary:
      "Record a failure diagnosis' outcome (retry, reopen, fix, report, none, bug) with one line for the owner, who gets " +
      "it as a notice; the owner's own outcome closes the open notice instead",
    tags: ['runs'],
    scopes: [O, C, CG],
    params: IdParams,
    body: DiagnosisOutcomeRequest,
    response: Diagnosis,
  },
  sendDiagnosis: {
    method: 'POST',
    path: '/diagnoses/:id/send',
    summary:
      'Send a held failure diagnosis to its controller now: status `sent`, its open notice closes; ' +
      '409 `conflict` (reason `not_held`, `no_controller` or `controller_failed`)',
    tags: ['runs'],
    scopes: [O],
    params: IdParams,
    response: Diagnosis,
  },
  requestController: {
    method: 'POST',
    path: '/runs/:id/controller-request',
    summary:
      "Ask the project controller for an action this run cannot do (cancel, merge or reprioritise others' tasks, " +
      'settings): an inbox item linked to the run, sent to the controller, which does it if the rules allow or ' +
      'leaves it to the owner. Every "needs you" point of a run goes here; run tokens: their own run',
    tags: ['inbox'],
    scopes: [R],
    params: IdParams,
    body: ControllerRequestCreate,
    response: ControllerRequestResult,
    status: 201,
  },
  createRunOwnerTask: {
    method: 'POST',
    path: '/runs/:id/owner-task',
    summary:
      'From a run: create an owner task, something only a person can do; an open one like it is answered with ' +
      '409 `conflict` (reason `duplicate_owner_task`). Run tokens: their own run',
    tags: ['inbox'],
    scopes: [R],
    params: IdParams,
    body: RunOwnerTaskCreate,
    response: InboxItem,
    status: 201,
  },
  startRunCi: {
    method: 'POST',
    path: '/runs/:id/ci',
    summary:
      'From a run: start a CI workflow of `run_rights.ci_workflows` on its own branch or the integration ' +
      'branch; one already queued or running for the head commit is answered instead. Run tokens: their own run',
    tags: ['integrations'],
    scopes: [R],
    params: IdParams,
    body: RunCiStart,
    response: RunCiStarted,
  },
  withdrawInboxItem: {
    method: 'POST',
    path: '/inbox/:id/withdraw',
    summary:
      'From a run: close an open item it created itself, with a reason; never an answer or an approval. ' +
      'Items the platform acts on (task approvals, owner checks) are refused (409 `conflict`, reason `not_withdrawable`)',
    tags: ['inbox'],
    scopes: [R],
    params: IdParams,
    body: InboxWithdraw,
    response: InboxItem,
  },
  getInboxItem: {
    method: 'GET',
    path: '/inbox/:id',
    summary: 'Show an inbox item (runs: their own items)',
    tags: ['inbox'],
    scopes: [O, C, R],
    params: IdParams,
    response: InboxItem,
  },
  getConfirmation: {
    method: 'GET',
    path: '/confirmations/:id',
    summary:
      'The pending call of a confirmation item: its state (pending, running, done, failed, rejected, ' +
      'expired, invalid) and, once the owner approved and the master executed it as the caller, its result; ' +
      '`?wait=<s>` waits while it is pending or running. Controllers and runs: only their own',
    tags: ['inbox'],
    scopes: [O, C, R],
    params: IdParams,
    query: ConfirmationQuery,
    response: Confirmation,
  },
  askConfirmationAgain: {
    method: 'POST',
    path: '/confirmations/:id/ask-again',
    summary:
      'Ask the session whose call expired unanswered to make it again (once per card): the session gets a message, ' +
      'nothing runs. 409 not_expired, asked_again, session_ended',
    tags: ['inbox'],
    scopes: [O],
    params: IdParams,
    response: ConfirmationCard,
  },
  getInboxSecret: {
    method: 'GET',
    path: '/inbox/:id/secret',
    summary:
      'The owner-only value of an item (`has_owner_value`): the join token or bootstrap line a global ' +
      'controller created; 404 when the item has none or is closed (the value is dropped then)',
    tags: ['inbox'],
    scopes: [O],
    params: IdParams,
    response: InboxSecret,
  },
  addInboxMessage: {
    method: 'POST',
    path: '/inbox/:id/messages',
    summary: "Add a message to the item's thread",
    tags: ['inbox'],
    scopes: [O, C, R],
    params: IdParams,
    body: InboxMessageCreate,
    response: InboxItem,
  },
  answerInboxItem: {
    method: 'POST',
    path: '/inbox/:id/answer',
    summary: 'Answer with an option and/or text',
    tags: ['inbox'],
    scopes: [O, C],
    params: IdParams,
    body: InboxAnswerRequest,
    ifMatch: true,
    response: InboxItem,
  },
  resolveInboxItem: {
    method: 'POST',
    path: '/inbox/:id/resolve',
    summary: 'Resolve an item without answering',
    tags: ['inbox'],
    scopes: [O, C],
    params: IdParams,
    ifMatch: true,
    response: InboxItem,
  },
  acknowledgeInboxItem: {
    method: 'POST',
    path: '/inbox/:id/acknowledge',
    summary:
      '"Got it" on a health item: resolves it as acknowledged; its check stays quiet until the ' +
      'condition clears, at most 24 h (only health items: 400 otherwise; an item already resolved is returned as is)',
    tags: ['inbox'],
    scopes: [O, CG],
    params: IdParams,
    response: InboxItem,
  },
  acknowledgeInboxItems: {
    method: 'POST',
    path: '/inbox/acknowledge',
    summary: '"Got it" on several health items at once; ids that are not health items → 400, nothing changed',
    tags: ['inbox'],
    scopes: [O, CG],
    body: InboxAcknowledgeRequest,
    response: InboxAcknowledged,
  },
  bulkInboxItems: {
    method: 'POST',
    path: '/inbox/bulk',
    summary:
      'One action on many items: acknowledge, accept_recommended, resolve or discuss; per-item results ' +
      '(applied, skipped with why, failed with the error), each item audited on its own. Gated approvals and owner ' +
      'checks are never approved in bulk, only resolved with a reason',
    tags: ['inbox'],
    scopes: [O, C, CG],
    body: InboxBulkRequest,
    response: InboxBulkResult,
  },
  clearStaleInboxItems: {
    method: 'POST',
    path: '/inbox/stale/clear',
    summary:
      'Clear stale items: resolves every open item marked stale (its tasks done or cancelled, its run ' +
      'ended, answered elsewhere) — of one project or all — with a note',
    tags: ['inbox'],
    scopes: [O, C, CG],
    body: InboxClearStaleRequest,
    response: InboxAcknowledged,
  },
  muteInboxItem: {
    method: 'POST',
    path: '/inbox/:id/mute',
    summary:
      'Mute the check of a health item: resolves the item, and code raises no new item for its key ' +
      'until the mute ends (`minutes`: 0 lifts it)',
    tags: ['inbox'],
    scopes: [O],
    params: IdParams,
    body: InboxMuteRequest,
    ifMatch: true,
    response: InboxItem,
  },
  discussInboxItem: {
    method: 'POST',
    path: '/inbox/:id/discuss',
    summary:
      'Discuss an item: noted in its thread; from the owner it also goes to the project controller (global ' +
      'items: the global controller) as a message — `run_id` is that session',
    tags: ['inbox'],
    scopes: [O, C],
    params: IdParams,
    response: InboxDiscussResult,
  },
  suggestInboxAnswer: {
    method: 'POST',
    path: '/inbox/:id/suggestion',
    summary:
      'Suggest an answer: a controller proposes an option and/or a note for an open item after ' +
      'discussing it; the inbox shows it with Apply (the owner answers with it) and Ignore. Replaces an earlier one',
    tags: ['inbox'],
    scopes: [O, C, CG],
    params: IdParams,
    body: InboxSuggestRequest,
    response: InboxItem,
  },
  dismissInboxSuggestion: {
    method: 'DELETE',
    path: '/inbox/:id/suggestion',
    summary: "Ignore the controller's suggested answer: clears it, noted in the thread",
    tags: ['inbox'],
    scopes: [O, C, CG],
    params: IdParams,
    response: InboxItem,
  },
  takeInboxItem: {
    method: 'POST',
    path: '/inbox/:id/take',
    summary:
      'Take this check: hands an open owner check to the global controller while danger mode is on; ' +
      'it runs the steps on the host and answers Done/Failed with evidence — `run_id` is its session',
    tags: ['inbox'],
    scopes: [O],
    params: IdParams,
    response: InboxTakeResult,
  },
  listActivity: {
    method: 'GET',
    path: '/activity',
    summary: 'Activity / audit log',
    tags: ['activity'],
    scopes: [O, C, R],
    query: ActivityListQuery,
    response: listOf(ActivityEntry),
  },

  // ── History (SPEC §17.18) ─────────────────────────────────────────────────
  listHistory: {
    method: 'GET',
    path: '/history',
    summary: 'Versions of an entity, newest first',
    tags: ['history'],
    scopes: [O, C],
    query: HistoryQuery,
    response: listOf(HistoryEntry),
  },
  diffHistory: {
    method: 'GET',
    path: '/history/diff',
    summary: 'Field diff between two versions of an entity',
    tags: ['history'],
    scopes: [O, C],
    query: HistoryDiffQuery,
    response: HistoryDiff,
  },
  getHistoryActors: {
    method: 'GET',
    path: '/history/actors',
    summary: 'Everyone who changed something in a time range (the actors an undo takes)',
    tags: ['history'],
    scopes: [O, C],
    query: HistoryActorsQuery,
    response: HistoryActors,
  },
  revertHistory: {
    method: 'POST',
    path: '/history/revert',
    summary: 'Restore an entity to an earlier version (as a new version)',
    tags: ['history'],
    scopes: [O, C],
    body: HistoryRevert,
    ifMatch: true,
    response: HistoryEntry,
  },
  undoHistory: {
    method: 'POST',
    path: '/history/undo',
    summary: "Undo an actor's changes in a time range (preview by default)",
    tags: ['history'],
    scopes: [O, CG],
    body: HistoryUndo,
    response: HistoryUndoResult,
  },

  // ── Self-test ─────────────────────────────────────────────────────────────
  getDoctor: {
    method: 'GET',
    path: '/doctor',
    summary: 'The last self-test report (SPEC §17.37)',
    tags: ['doctor'],
    scopes: [O, CG],
    response: DoctorState,
  },
  runDoctor: {
    method: 'POST',
    path: '/doctor/run',
    summary: 'Run the self-test now and return its report',
    tags: ['doctor'],
    scopes: [O, CG],
    body: DoctorRunBody,
    response: DoctorState,
  },
  diagnose: {
    method: 'POST',
    path: '/diagnose',
    summary:
      'Diagnose with controller: send the global controller a brief about a failing check, node, run or job (SPEC §17.37)',
    tags: ['doctor'],
    scopes: [O],
    body: DiagnoseRequest,
    response: DiagnoseResult,
  },
  inspectMachine: {
    method: 'POST',
    path: '/diagnostics/inspect',
    summary:
      "Run a read-only command on a node's machine: as root through its probe, or without one read-only through the node (host / at /host, non-root, no network; journal, logs, configs; audited, inspection commands only); wait false answers with a job",
    tags: ['doctor'],
    scopes: [O, CG],
    body: DiagnosticsInspectRequest,
    response: z.union([DiagnosticsInspectResult, JobAccepted]),
  },
  applyFix: {
    method: 'POST',
    path: '/diagnostics/fix',
    summary:
      "Apply a fix plan as root on a node's machine through its probe, then re-run the self-test (a remote-access, disk or bootloader step must be a plan of its own); dry_run only checks the plan, wait false answers with a job",
    tags: ['doctor'],
    scopes: [O, CG],
    destructive: ({ body }) => (body as { dry_run?: boolean } | undefined)?.dry_run !== true,
    body: FixPlanRequest,
    response: z.union([FixPlanResult, JobAccepted]),
  },
  updateNode: {
    method: 'POST',
    path: '/nodes/:id/update',
    summary:
      "Apply an update plan as root on a node's machine through a probe there (cordoned meanwhile; the probe is removed afterwards); wait false answers with a job",
    tags: ['nodes'],
    scopes: [O, CG],
    destructive: true,
    params: NodeParams,
    body: NodeUpdatePlanRequest,
    response: z.union([NodeUpdatePlanResult, JobAccepted]),
  },

  // ── Memory ────────────────────────────────────────────────────────────────
  listMemory: {
    method: 'GET',
    path: '/projects/:id/memory',
    summary: 'Search project memory',
    tags: ['memory'],
    scopes: [O, C, R],
    params: ProjectParams,
    query: MemoryListQuery,
    response: listOf(Memory),
  },
  createMemory: {
    method: 'POST',
    path: '/projects/:id/memory',
    summary: 'Add a memory entry',
    tags: ['memory'],
    scopes: [O, C, R],
    params: ProjectParams,
    body: MemoryCreate,
    // VM-1765: a decision's answer lists the current decisions most like it (`similar`), to supersede.
    response: MemoryCreated,
    status: 201,
  },
  similarMemory: {
    method: 'GET',
    path: '/projects/:id/memory/similar',
    summary: 'Current decisions most like a draft decision, to supersede',
    tags: ['memory'],
    scopes: [O, C, R],
    params: ProjectParams,
    query: MemorySimilarQuery,
    response: MemorySimilarList,
  },
  getMemory: {
    method: 'GET',
    path: '/memory/:id',
    summary: 'Get a memory entry',
    tags: ['memory'],
    scopes: [O, C, R],
    params: IdParams,
    response: Memory,
  },
  updateMemory: {
    method: 'PATCH',
    path: '/memory/:id',
    summary: 'Update a memory entry',
    tags: ['memory'],
    scopes: [O, C],
    params: IdParams,
    body: MemoryPatch,
    ifMatch: true,
    response: Memory,
  },
  deleteMemory: {
    method: 'DELETE',
    path: '/memory/:id',
    summary: 'Delete a memory entry',
    tags: ['memory'],
    scopes: [O, C],
    params: IdParams,
    ifMatch: true,
    response: OkResponse,
  },
  editOwnMemory: {
    method: 'POST',
    path: '/memory/:id/own',
    summary: 'From a run: change (`patch`) or remove (`delete`) a memory entry the same run created',
    tags: ['memory'],
    scopes: [R],
    params: IdParams,
    body: OwnMemoryEdit,
    response: OwnMemoryResult,
  },
  supersedeMemory: {
    method: 'POST',
    path: '/memory/:id/supersede',
    summary:
      'Mark entries as replaced by this one after it was added (the similar decisions a new one was ' +
      'offered; the same right as `supersedes` on create, runs too); all or none',
    tags: ['memory'],
    scopes: [O, C, R],
    params: IdParams,
    body: MemorySupersede,
    response: MemorySupersedeResult,
  },
  confirmMemory: {
    method: 'POST',
    path: '/memory/:id/confirm',
    summary:
      'Confirm a memory entry is still true: restarts its review clock; a fact that went stale for want of ' +
      'review is current again',
    tags: ['memory'],
    scopes: [O, C, R],
    params: IdParams,
    response: Memory,
  },
  pruneMemory: {
    method: 'POST',
    path: '/projects/:id/memory/prune',
    summary:
      'Delete memory entries of one kind (older than N days, only retired ones); dry run by default, a real delete ' +
      'by a controller asks the owner',
    tags: ['memory'],
    scopes: [O, C],
    destructive: ({ body }) => (body as { dry_run?: boolean } | undefined)?.dry_run === false,
    params: ProjectParams,
    body: MemoryPruneRequest,
    response: MemoryPruneResult,
  },
  getProjectState: {
    method: 'GET',
    path: '/projects/:id/state',
    summary: 'Project state document',
    tags: ['memory'],
    scopes: [O, C, R],
    params: ProjectParams,
    response: ProjectState,
  },
  putProjectState: {
    method: 'PUT',
    path: '/projects/:id/state',
    summary: 'Replace the project state document',
    tags: ['memory'],
    scopes: [O, C],
    params: ProjectParams,
    body: ProjectStatePut,
    ifMatch: true,
    response: ProjectState,
  },
  exportMemory: {
    method: 'POST',
    path: '/projects/:id/memory/export',
    summary: 'Export memory into the workspace repo (docs/vibemachine/)',
    tags: ['memory'],
    scopes: [O, C],
    params: ProjectParams,
    response: MemoryExportResult,
  },

  // ── Search ────────────────────────────────────────────────────────────────
  search: {
    method: 'GET',
    path: '/search',
    summary: 'Full-text search over tasks, inbox items and memory (typed results, best first)',
    tags: ['search'],
    scopes: [O, C, R],
    query: SearchQuery,
    response: SearchResult,
  },

  // ── Prompts ───────────────────────────────────────────────────────────────
  listProjectPrompts: {
    method: 'GET',
    path: '/projects/:id/prompts',
    summary:
      'Prompts a project runs with: its own plus the global ones it does not override (scope shows which; by name)',
    tags: ['prompts'],
    scopes: [O, C, R],
    params: ProjectParams,
    query: PromptListQuery,
    response: listOf(Prompt),
  },
  getProjectPrompt: {
    method: 'GET',
    path: '/projects/:id/prompts/:name',
    summary: 'A project prompt (falls back to the global prompt of that name); ?version=, ?history=1',
    tags: ['prompts'],
    scopes: [O, C, R],
    params: ProjectPromptParams,
    query: PromptGetQuery,
    response: Prompt,
  },
  putPrompt: {
    method: 'PUT',
    path: '/projects/:id/prompts/:name',
    summary: 'Create a project prompt or add a version (runs: only agent-editable prompts)',
    tags: ['prompts'],
    scopes: [O, C, R],
    params: ProjectPromptParams,
    body: PromptPut,
    ifMatch: true,
    response: Prompt,
  },
  revertPrompt: {
    method: 'POST',
    path: '/projects/:id/prompts/:name/revert',
    summary: 'Revert a project prompt to an earlier version (as a new version)',
    tags: ['prompts'],
    scopes: [O, C],
    params: ProjectPromptParams,
    body: PromptRevert,
    ifMatch: true,
    response: Prompt,
  },
  deletePrompt: {
    method: 'DELETE',
    path: '/projects/:id/prompts/:name',
    summary:
      'Delete a project prompt so the project follows the global prompt of that name again (history archived in the event)',
    tags: ['prompts'],
    scopes: [O, C],
    params: ProjectPromptParams,
    ifMatch: true,
    response: PromptDeleted,
  },
  getProjectHarness: {
    method: 'GET',
    path: '/projects/:id/harness',
    summary: 'The assembled harness of a run mode for the project (prompt builder blocks, sources, tokens)',
    tags: ['prompts'],
    scopes: [O, C, R],
    params: ProjectParams,
    query: HarnessQuery,
    response: PromptPreview,
  },
  previewProjectHarness: {
    method: 'POST',
    path: '/projects/:id/harness/preview',
    summary: "The project's harness with a draft prompt_builder for the project layer (nothing is saved)",
    tags: ['prompts'],
    scopes: [O, C],
    params: ProjectParams,
    body: HarnessDraft,
    response: PromptPreview,
  },
  // ── File browser (SPEC §14.1, task 167): read-only, through the node holding the mirror or the run's worktree ──
  getFilesTree: {
    method: 'GET',
    path: '/projects/:id/files/tree',
    summary:
      'Files and directories of a project repo at a ref (`ref`, default its default branch) or in a live run worktree ' +
      '(`run`, uncommitted changes with their status); `path` narrows to a directory',
    tags: ['files'],
    scopes: [O, C],
    params: ProjectParams,
    query: FilesQuery,
    response: FilesTree,
  },
  getFilesRead: {
    method: 'GET',
    path: '/projects/:id/files/read',
    summary:
      'One file (`path`): text as utf8, images/PDF as base64, larger than 2 MB or other binaries only a hint (download them with `/files/raw`)',
    tags: ['files'],
    scopes: [O, C],
    params: ProjectParams,
    query: FilesQuery,
    response: FilesRead,
  },
  getFilesRaw: {
    method: 'GET',
    path: '/projects/:id/files/raw',
    summary:
      'Download one file (`path`) as is, as an attachment (any kind, up to 32 MB; 413 above, 409 when the node is ' +
      'too old for it)',
    tags: ['files'],
    scopes: [O, C],
    params: ProjectParams,
    query: FilesQuery,
    response: z.string().describe('binary content'),
  },
  getFilesSearch: {
    method: 'GET',
    path: '/projects/:id/files/search',
    summary: 'Find `q` in file names and contents (case-insensitive, literal) at a ref or in a live run worktree',
    tags: ['files'],
    scopes: [O, C],
    params: ProjectParams,
    query: FilesQuery,
    response: FilesSearch,
  },
  getFilesDiff: {
    method: 'GET',
    path: '/projects/:id/files/diff',
    summary:
      'Changes of a ref (or a live run worktree, uncommitted included) against `base` (default the repo merge_to; a ' +
      "run's worktree: the commit its session started from): files with counts and the patch",
    tags: ['files'],
    scopes: [O, C],
    params: ProjectParams,
    query: FilesQuery,
    response: FilesDiff,
  },
  getHarness: {
    method: 'GET',
    path: '/harness',
    summary: 'The assembled global harness of a run mode (prompt builder defaults + global layer)',
    tags: ['prompts'],
    scopes: [O, C],
    query: HarnessQuery,
    response: PromptPreview,
  },
  previewHarness: {
    method: 'POST',
    path: '/harness/preview',
    summary: 'The global harness with a draft prompt_builder for the global layer (nothing is saved)',
    tags: ['prompts'],
    scopes: [O, C],
    body: HarnessDraft,
    response: PromptPreview,
  },
  listGlobalPrompts: {
    method: 'GET',
    path: '/prompts',
    summary: 'Global prompts (harness prompts per mode, …)',
    tags: ['prompts'],
    scopes: [O, C],
    query: PromptListQuery,
    response: listOf(Prompt),
  },
  getGlobalPrompt: {
    method: 'GET',
    path: '/prompts/:name',
    summary: 'A global prompt; ?version=, ?history=1',
    tags: ['prompts'],
    scopes: [O, C],
    params: PromptParams,
    query: PromptGetQuery,
    response: Prompt,
  },
  putGlobalPrompt: {
    method: 'PUT',
    path: '/prompts/:name',
    summary: 'Create a global prompt or add a version',
    tags: ['prompts'],
    scopes: [O, CG],
    params: PromptParams,
    body: PromptPut,
    ifMatch: true,
    response: Prompt,
  },
  revertGlobalPrompt: {
    method: 'POST',
    path: '/prompts/:name/revert',
    summary: 'Revert a global prompt to an earlier version (as a new version)',
    tags: ['prompts'],
    scopes: [O, CG],
    params: PromptParams,
    body: PromptRevert,
    ifMatch: true,
    response: Prompt,
  },

  // ── Runs ──────────────────────────────────────────────────────────────────
  listRuns: {
    method: 'GET',
    path: '/runs',
    summary: 'List runs (run tokens: every run of their project)',
    tags: ['runs'],
    scopes: [O, C, R],
    query: RunListQuery,
    response: listOf(Run),
  },
  getRunStats: {
    method: 'GET',
    path: '/runs/stats',
    summary: 'Runs grouped by version stamps, model, node, … with counts and usage (SPEC §17.7)',
    tags: ['runs'],
    scopes: [O, C],
    query: RunStatsQuery,
    response: RunStats,
  },
  getProjectMemoryStats: {
    method: 'GET',
    path: '/projects/:id/memory-stats',
    summary: "Peak memory of the project's last runs per mode (p50/p95/max) and a suggested memory request/limit",
    tags: ['runs'],
    scopes: [O, C],
    params: ProjectParams,
    query: z.object({ last: z.coerce.number().int().min(1).max(500).default(50) }),
    response: ProjectMemoryStats,
  },
  getCycleStats: {
    method: 'GET',
    path: '/projects/:id/cycle/stats',
    summary:
      'Work cycle measures over the last `days` (default 7) up to `until` (default now): merge ' +
      'runs, run-end merges and conflicts by run group and dev run length, review → verified, ' +
      'tasks and context per dev run, gate-session failures, tasks released after failed runs; workflow v2 ' +
      'measures not recorded yet are null',
    tags: ['runs'],
    scopes: [O, C, R],
    params: ProjectParams,
    query: z.object({
      days: z.coerce.number().min(1).max(90).default(7),
      until: Timestamp.optional(),
    }),
    response: CycleStats,
  },
  getModelScorecard: {
    method: 'GET',
    path: '/projects/:id/cycle/models',
    summary:
      'Model scorecard over the last `days` (default 30) up to `until`: per mode × model × effort the ' +
      'ended runs, failed runs, median cost, median share of the 5 h window, rejection and reopen rates; findings name ' +
      'cheaper profiles judged like dearer ones over at least `min_verdicts` verdicts',
    tags: ['runs'],
    scopes: [O, C, R],
    params: ProjectParams,
    query: z.object({
      days: z.coerce.number().min(1).max(90).default(30),
      until: Timestamp.optional(),
    }),
    response: ModelScorecard,
  },
  getProjectCycle: {
    method: 'GET',
    path: '/projects/:id/cycle',
    summary:
      'The filling work cycle and the one a test pass verifies: seq, state, size, when it opened, ' +
      'filled, started testing and ended, and its tasks in progress, in review and verified',
    tags: ['runs'],
    scopes: [O, C, R],
    params: ProjectParams,
    response: ProjectCycles,
  },
  listFlakyTests: {
    method: 'GET',
    path: '/projects/:id/flaky-tests',
    summary:
      "The project's flaky-test registry: one record per test that failed and passed on the rerun, " +
      'with occurrences, runs, its task and quarantine; most recently seen first',
    tags: ['runs'],
    scopes: [O, C, R],
    params: ProjectParams,
    query: listQuery({
      quarantined: 'boolean',
      file: 'string',
      name: 'string',
      occurrences: 'number',
      last_seen_at: 'time',
    }),
    response: listOf(FlakyTest),
  },
  reportFlakyTest: {
    method: 'POST',
    path: '/projects/:id/flaky-tests',
    summary:
      'Report a test that failed and passed on the rerun (`vibem test flaky`): the second occurrence ' +
      'opens or updates the one task of the test (label flaky)',
    tags: ['runs'],
    scopes: [O, C, R],
    params: ProjectParams,
    body: FlakyTestReport,
    response: FlakyTestReportResult,
  },
  updateFlakyTest: {
    method: 'PATCH',
    path: '/projects/:id/flaky-tests/:fid',
    summary: "The owner's quarantine of a flaky test: the gate still runs and reports it but does not fail " + 'on it',
    tags: ['runs'],
    scopes: [O],
    params: FlakyTestParams,
    body: FlakyTestPatch,
    response: FlakyTest,
  },
  getRun: {
    method: 'GET',
    path: '/runs/:id',
    summary: 'Show a run (runs: only themselves)',
    tags: ['runs'],
    scopes: [O, C, R],
    params: IdParams,
    response: Run,
  },
  getRunGit: {
    method: 'GET',
    path: '/runs/:id/git',
    summary:
      "The run's own branch per writable repo: its local commits (count, newest sha) and the tip the " +
      'remote has (`Run.pushed`, recorded at each push through the git proxy and each push on demand). A running ' +
      "run's node reads the session (frozen briefly; at most every 20 s per run, else the last answer); ended runs " +
      'answer from their post-run git. A node that cannot answer gives the recorded state with `error`. Run tokens: ' +
      'their own run only',
    tags: ['runs'],
    scopes: [O, C, R],
    params: IdParams,
    response: RunGitStatus,
  },
  getRunTranscript: {
    method: 'GET',
    path: '/runs/:id/transcript',
    summary: 'Transcript of a run: normalised events or raw provider lines, paged by seq (live runs keep growing)',
    tags: ['runs'],
    scopes: [O, C, R],
    params: IdParams,
    query: RunTranscriptQuery,
    response: RunTranscript,
  },
  getRunLog: {
    method: 'GET',
    path: '/runs/:id/log',
    summary:
      'System log of a run: lifecycle steps of the master and the node (placement, workspace, image, container, push, ' +
      'merge, …) with times, durations, redacted output and a fix hint for a failed step; format=text ' +
      'adds the log as plain text',
    tags: ['runs'],
    scopes: [O, C, R],
    params: IdParams,
    query: RunLogQuery,
    response: RunLog,
  },
  getRunActivity: {
    method: 'GET',
    path: '/runs/:id/activity',
    summary:
      "What the run's session is doing from its transcript alone: last tool call, subagent calls, " +
      'background tasks (Claude `run_in_background` Bash/Agent, Monitor; status, exit code, output file), the wake-up it ' +
      'scheduled (`ScheduleWakeup`, cleared when the next turn starts) and whether it waits between turns. Any run; ' +
      'run tokens: their own run',
    tags: ['runs'],
    scopes: [O, C, R],
    params: IdParams,
    response: RunActivityView,
  },
  getRunMonitor: {
    method: 'GET',
    path: '/runs/:id/monitor',
    summary:
      'What an active run is doing right now: processes, background jobs, listening ports (with preview links), ' +
      'child containers, container memory, and the last tool call from the transcript (SPEC §17.29)',
    tags: ['runs'],
    scopes: [O, C],
    params: IdParams,
    response: RunMonitor,
  },
  startRun: {
    method: 'POST',
    path: '/projects/:id/runs',
    summary: 'Start a run now (optionally forcing a mode)',
    tags: ['runs'],
    scopes: [O, C],
    params: ProjectParams,
    body: RunStart,
    response: Run,
    status: 201,
  },
  previewRun: {
    method: 'POST',
    path: '/projects/:id/runs/preview',
    summary:
      'What a start with this body would do now: mode and why, provider/model/effort, node, lane (nothing is created); a refusal the start answers with 409 is 200 `{refused: {code, message, details}}`',
    tags: ['runs'],
    scopes: [O, C],
    params: ProjectParams,
    body: RunStart,
    response: z.union([RunPreview, RunPreviewRefused]),
  },
  getNextMode: {
    method: 'GET',
    path: '/projects/:id/next-mode',
    summary: 'The mode a run started now without a mode would get, with the inputs of the choice (SPEC §6.2)',
    tags: ['runs'],
    scopes: [O, C],
    params: ProjectParams,
    response: NextModeView,
  },
  getSchedulerStatus: {
    method: 'GET',
    path: '/scheduler',
    summary:
      'Whether the scheduler starts runs (Settings switch, env lock) and, per project, why a run is active, starts next or waits',
    tags: ['runs'],
    scopes: [O, C],
    response: SchedulerStatus,
  },
  getProjectContainers: {
    method: 'GET',
    path: '/projects/:id/containers',
    summary: "The project's managed containers, images and volumes across nodes (from the nodes' inventory reports)",
    tags: ['nodes'],
    scopes: [O, C],
    params: ProjectParams,
    response: ProjectContainers,
  },
  pruneNode: {
    method: 'POST',
    path: '/nodes/:id/prune',
    summary:
      'Remove unused managed containers/images/volumes on a node as a job; dry run (preview in the job log) by ' +
      'default (SPEC §17.28)',
    tags: ['nodes'],
    scopes: [O, CG],
    destructive: ({ body }) => (body as { dry_run?: boolean } | undefined)?.dry_run === false,
    params: NodeParams,
    body: PruneRequest,
    response: JobAccepted,
    status: 202,
  },
  pruneProject: {
    method: 'POST',
    path: '/projects/:id/prune',
    summary: "Prune the project's unused managed containers/images/volumes on a node as a job (dry run by default)",
    tags: ['nodes'],
    scopes: [O, C],
    destructive: ({ body }) => (body as { dry_run?: boolean } | undefined)?.dry_run === false,
    params: ProjectParams,
    body: PruneRequest,
    response: JobAccepted,
    status: 202,
  },
  stopRun: {
    method: 'POST',
    path: '/runs/:id/stop',
    summary:
      'Stop a run: interrupt + grace period, or at once with `kill`; `finish` = "Finish and stop": ' +
      'the run finishes its current task, takes no new one and ends; `cancel_finish` lifts it',
    tags: ['runs'],
    scopes: [O, C],
    params: IdParams,
    body: RunStopRequest,
    response: Run,
  },
  takeoverRun: {
    method: 'POST',
    path: '/runs/:id/takeover',
    summary:
      'Take over a running dev/test/merge run (SPEC §6.6): the agent is interrupted, the session kept (idle) ' +
      'and the project loop paused; your messages (`POST /runs/:id/input`) resume the same provider session',
    tags: ['runs'],
    scopes: [O],
    params: IdParams,
    response: Run,
  },
  releaseRun: {
    method: 'POST',
    path: '/runs/:id/release',
    summary: 'Release a taken-over run: the session ends, what it committed merges like a run, the loop resumes',
    tags: ['runs'],
    scopes: [O],
    params: IdParams,
    response: Run,
  },
  steerRun: {
    method: 'POST',
    path: '/runs/:id/steer',
    summary:
      'Send a message into a running session without takeover (SPEC §17.29): the agent sees it at its next ' +
      'turn; Claude sessions only (Codex exec takes no live input → 409); audited (`run.steer`)',
    tags: ['runs'],
    scopes: [O, C],
    params: IdParams,
    body: RunSteerRequest,
    response: Run,
    bodyLimit: ATTACHMENT_BODY_LIMIT,
  },
  getProjectController: {
    method: 'GET',
    path: '/projects/:id/controller',
    summary: "The project's pinned controller session: its current controller run (404 when there is none)",
    tags: ['runs'],
    scopes: [O],
    params: ProjectParams,
    response: Run,
  },
  getProjectControllerPending: {
    method: 'GET',
    path: '/projects/:id/controller/pending',
    summary:
      'Messages held for the project controller while it is at its usage limit, oldest first, and until when it is limited',
    tags: ['runs'],
    scopes: [O],
    params: ProjectParams,
    response: ControllerPendingList,
  },
  sayProjectController: {
    method: 'POST',
    path: '/projects/:id/controller',
    summary:
      'A message to the project controller: delivered to its session, resuming an idle one, or starting ' +
      'a new interactive controller run (scope `controller:<project>`) with it',
    tags: ['runs'],
    scopes: [O],
    params: ProjectParams,
    body: RunInputRequest,
    response: Run,
    bodyLimit: ATTACHMENT_BODY_LIMIT,
  },
  getGlobalController: {
    method: 'GET',
    path: '/controller',
    summary:
      "The global controller's session: its current controller run (404 when there is none). " +
      'Without `?chat=` (or `chat=main`) the main chat; `?chat=<id>` one of its other chats',
    tags: ['runs'],
    scopes: [O],
    query: ControllerChatQuery,
    response: Run,
  },
  getGlobalControllerPending: {
    method: 'GET',
    path: '/controller/pending',
    summary:
      'Messages held for the global controller while it is at its usage limit, oldest first. ' +
      'Without `?chat=` (or `chat=main`) the main chat; `?chat=<id>` one of its other chats',
    tags: ['runs'],
    scopes: [O],
    query: ControllerChatQuery,
    response: ControllerPendingList,
  },
  sayGlobalController: {
    method: 'POST',
    path: '/controller',
    summary:
      'A message to the global controller: delivered to its session, resuming an idle one, or starting a new ' +
      'interactive controller run (scope `controller:global`) in the internal project. Without `?chat=` (or `chat=main`) the main chat; `?chat=<id>` one of its other chats; a ' +
      'closed or unknown chat → 404',
    tags: ['runs'],
    scopes: [O],
    query: ControllerChatQuery,
    body: RunInputRequest,
    response: Run,
    bodyLimit: ATTACHMENT_BODY_LIMIT,
  },
  getControllerChats: {
    method: 'GET',
    path: '/controller/chats',
    summary:
      "The global controller's open chats, the main chat first: each its own provider session and " +
      'history; memory, inbox and the workspace repo are shared',
    tags: ['runs'],
    scopes: [O, CG],
    response: ControllerChatList,
  },
  createControllerChat: {
    method: 'POST',
    path: '/controller/chats',
    summary:
      'A new chat with the global controller, started with `text` when given; at most `sessions.global_controller_chats` (10) open chats (the ' +
      'main one included): another → 409 `chat_limit`',
    tags: ['runs'],
    scopes: [O],
    body: ControllerChatCreate,
    response: ControllerChat,
  },
  patchControllerChat: {
    method: 'PATCH',
    path: '/controller/chats/:chat',
    summary:
      'Rename a chat with the global controller (`main` for the main chat), or make it the main chat ' +
      '(`main: true`): its sessions become the main chat (id `main`, where events nobody addressed land) and the ' +
      "former main chat's take its id; a closed or unknown chat → 404",
    tags: ['runs'],
    scopes: [O],
    params: z.object({ chat: z.string().min(1).max(40) }),
    body: ControllerChatPatch,
    response: ControllerChat,
  },
  closeControllerChat: {
    method: 'DELETE',
    path: '/controller/chats/:chat',
    summary:
      'Close a chat with the global controller: its session ends (refresh summary, its branch merged) and ' +
      'the chat leaves the list; the main chat → 409 `main_chat`, an unknown one → 404',
    tags: ['runs'],
    scopes: [O],
    params: z.object({ chat: z.string().min(1).max(40) }),
    response: ControllerChat,
  },
  startChat: {
    method: 'POST',
    path: '/projects/:id/chats',
    summary:
      'Start a manual chat: a free interactive session in the project (claude or codex) on its own ' +
      '`vibem/chat-<id>` branch, opened with the first message; list chats with `GET /runs?mode=chat`. The global ' +
      'controller may open chats in workshops only (quick create, SPEC §17.34)',
    tags: ['runs'],
    scopes: [O, CG],
    params: ProjectParams,
    body: ChatStart,
    response: Run,
    status: 201,
    bodyLimit: ATTACHMENT_BODY_LIMIT,
  },
  refreshProjectController: {
    method: 'POST',
    path: '/projects/:id/controller/refresh',
    summary:
      'Refresh the project controller: end its session after writing a summary (open items, recent ' +
      'decisions, last messages); the next message starts a fresh session with it',
    tags: ['runs'],
    scopes: [O],
    params: ProjectParams,
    response: Run,
  },
  refreshGlobalController: {
    method: 'POST',
    path: '/controller/refresh',
    summary:
      'Refresh the global controller: end its session after writing a summary; the next message starts ' +
      'a fresh session with it. Without `?chat=` (or `chat=main`) the main chat; `?chat=<id>` one of its other chats',
    tags: ['runs'],
    scopes: [O],
    query: ControllerChatQuery,
    response: Run,
  },
  compactRun: {
    method: 'POST',
    path: '/runs/:id/compact',
    summary:
      "Compact a controller/chat session's context in place: the provider's /compact goes in like a " +
      'message (a running turn finishes first; an idle session is resumed with it), the session and its run stay. ' +
      '409 not_supported for providers without compaction (Codex)',
    tags: ['runs'],
    scopes: [O],
    params: IdParams,
    body: RunCompactRequest,
    response: Run,
  },
  compactProjectController: {
    method: 'POST',
    path: '/projects/:id/controller/compact',
    summary:
      "Compact the project's controller session in place (unlike refresh, the same session goes on). " +
      'A controller may compact its own session',
    tags: ['runs'],
    scopes: [O, C],
    params: ProjectParams,
    body: RunCompactRequest,
    response: Run,
  },
  compactGlobalController: {
    method: 'POST',
    path: '/controller/compact',
    summary:
      'Compact the global controller session in place; the global controller may compact its own session. ' +
      'Without `?chat=` (or `chat=main`) the main chat; `?chat=<id>` one of its other chats',
    tags: ['runs'],
    scopes: [O, CG],
    query: ControllerChatQuery,
    body: RunCompactRequest,
    response: Run,
  },
  inputRun: {
    method: 'POST',
    path: '/runs/:id/input',
    summary:
      'A user message to a controller/chat session: delivered to a running session, or resumes an idle ' +
      'one on its node with the provider session id (same run, branch and worktree; transcript continues). 409 for ' +
      'other modes or states',
    tags: ['runs'],
    scopes: [O],
    params: IdParams,
    body: RunInputRequest,
    response: Run,
    bodyLimit: ATTACHMENT_BODY_LIMIT,
  },
  // Chat requests (task VM-994): a session asks the owner through an inline window in its chat.
  createChatRequest: {
    method: 'POST',
    path: '/runs/:id/chat-requests',
    summary:
      'Send a structured request into your chat (kind text: a prompt with a free answer and quick picks; kind ' +
      'secret: the owner creates, generates or picks a vault secret and you get only its name, scope, type and a ' +
      "generated key's public key, never the value; kind questions: several questions with options, a recommended " +
      'option and an Other answer, submitted at once; kind form: typed fields with node/project/repo/integration/' +
      'secret pickers and file uploads that arrive as attachments; kind owner_action: an owner-only API call ' +
      '{title, method, path, body?, what, why?, risk?, diff?} the owner applies with their own rights or rejects, you ' +
      'get the result or the reason, never the right to make the call; kind plan: several items with checkboxes and ' +
      'editable fields, you get the approved ones and report results; kind diff: a before/after preview with ' +
      "Apply/Reject, an owner-only change carries its call as apply; kind login: {flow: device|setup_token, account? (device: the Codex node account; setup_token: re-login of a Claude subscription account), create?: {name, priority?, allowed_projects?} (setup_token: a new account), node?, title?, what?}, an account sign-in the owner starts and completes in the chat (URL, code, live status), you get the account and node, never a credential; kind progress: {ref: {type: job|run, id}, title?, what?}, a live card of a job or run of your project with Stop/Retry/Open, answered by the master with the outcome when it ends; kind follow_up: {when: {on: time, at} | {on: cron, cron, tz?} | {on: run_pushed|run_ended, run} | {on: task_review|task_merged|task_verified|task_done, task} | {on: inbox_answered, item} | {on: job_finished, job} | {on: deployed, pipeline?}, instruction, title?}, answered by the master when the condition holds (or can no longer hold) — the instruction arrives as a message and wakes you; report what you did with POST /chat-requests/:id/results item result; kinds table and chart: {title, text?, rows: [{col: value}] | dataset: {name: account_usage, range?: 24h|7d|30d, metric?: cost|tokens} | {name: account_limits} | {name: node_history, node, range?: 1h|24h|7d|30d, metrics?} | {name: run_stats, group_by?, range?}, columns?: [{key, label?, format?: text|number|percent|usd|tokens|mb|duration_ms|time}]}, a table also sort?: {key, dir}, a chart also type?: line|bar|stacked, x?, series?; shown inline as a sortable table or a chart with tooltips, answered at once, nothing comes back); the owner's answer arrives as a message with a one-line summary and the answer as JSON, waking a sleeping " +
      'session. Controller and chat sessions only; run tokens: their own run',
    tags: ['runs'],
    scopes: [O, C, R],
    params: IdParams,
    body: ChatRequestCreate,
    response: ChatRequest,
    status: 201,
  },
  sendChatFiles: {
    method: 'POST',
    path: '/runs/:id/chat-files',
    summary:
      'Hand files to the owner in your chat (agents: `{path}` of a local file): a ruleset JSON to import, a ' +
      'script, an exported report, a binary — instead of pasting more than ~30 lines. Validated like message ' +
      'attachments (config `attachments`: count, sizes, types), stored as artifacts of the session and shown as one ' +
      'card (name, size, type, Download, a preview of text, JSON and images); answered at once, nothing comes back. ' +
      'A text file with a secret in it is refused: 400 secret_found names it, nothing is stored. Controller and chat ' +
      'sessions only; run tokens: their own run',
    tags: ['runs', 'artifacts'],
    scopes: [O, C, R],
    params: IdParams,
    body: ChatFilesRequest,
    response: ChatRequest,
    status: 201,
    bodyLimit: ATTACHMENT_BODY_LIMIT,
  },
  getRunChatRequests: {
    method: 'GET',
    path: '/runs/:id/chat-requests',
    summary:
      "List a session's chat requests, oldest first (run tokens: their own run); a controller session's list also " +
      "has the waiting follow-ups of its project's other controller sessions (they fire into it) and the pending " +
      'requests of its ended ones (their answers go into the current session)',
    tags: ['runs'],
    scopes: [O, C, R],
    params: IdParams,
    query: ChatRequestListQuery,
    response: z.object({ items: z.array(ChatRequest) }),
  },
  getRunControllerEvents: {
    method: 'GET',
    path: '/runs/:id/controller-events',
    summary:
      "The requests from runs in a controller session's chat, as cards, oldest first: those this session worked on; " +
      "the chat's newest session also has the ones that wait and those of earlier sessions that need the owner",
    tags: ['runs'],
    scopes: [O, C],
    params: IdParams,
    response: ControllerEventList,
  },
  getControllerEvent: {
    method: 'GET',
    path: '/controller-events/:id',
    summary: 'Show a request from a run to a controller with its state and thread',
    tags: ['runs'],
    scopes: [O, C],
    params: IdParams,
    response: ControllerEvent,
  },
  updateControllerEvent: {
    method: 'POST',
    path: '/controller-events/:id/state',
    summary:
      'Say what became of a request from a run: in_work (it goes on after this turn), done, declined, or needs_you ' +
      "(note required: what the owner has to decide or do; it shows in the owner's conversation and pushes). " +
      "tell_owner shows the note of a done one in the owner's conversation. 409 item_open: done/declined while its " +
      'inbox item is open (answer the item)',
    tags: ['runs'],
    scopes: [O, C],
    params: IdParams,
    body: ControllerEventUpdate,
    response: ControllerEvent,
  },
  sayControllerEvent: {
    method: 'POST',
    path: '/controller-events/:id/messages',
    summary:
      "Write in the thread of a request from a run. The owner's message goes to the controller, before the waiting " +
      'requests, and its reply comes back into the thread',
    tags: ['runs'],
    scopes: [O, C],
    params: IdParams,
    body: ControllerEventSay,
    response: ControllerEvent,
  },
  getRunConfirmations: {
    method: 'GET',
    path: '/runs/:id/confirmations',
    summary:
      "The calls of a session that needed the owner's confirmation, as the cards of its chat, oldest first: the call, " +
      "its state and result. A controller session's list also has the open ones of its chat's ended sessions",
    tags: ['runs'],
    scopes: [O],
    params: IdParams,
    response: z.object({ items: z.array(ConfirmationCard) }),
  },
  getRunFollowUps: {
    method: 'GET',
    path: '/runs/:id/follow-ups',
    summary:
      "List the pending follow-ups of a session's chat with the condition in words, title, instruction head, " +
      "created and expiry (a controller's also has its project's other controller sessions'); all: every " +
      'controller session the caller may see (the owner and the global controller: every project). Withdraw one ' +
      'with POST /chat-requests/:id/cancel {reason}',
    tags: ['runs'],
    scopes: [O, C, R],
    params: IdParams,
    query: FollowUpListQuery,
    response: z.object({ items: z.array(FollowUpListItem) }),
  },
  getChatRequest: {
    method: 'GET',
    path: '/chat-requests/:id',
    summary: 'Show a chat request with its state and answer (run tokens: their own requests)',
    tags: ['runs'],
    scopes: [O, C, R],
    params: IdParams,
    response: ChatRequest,
  },
  answerChatRequest: {
    method: 'POST',
    path: '/chat-requests/:id/answer',
    summary:
      "Answer a pending chat request: the answer goes to the session as a message (a refreshed controller's to its " +
      "current session). `note` (text, questions, form, owner_action, plan, diff): the owner's note with the answer, " +
      'stored in it as `note` and delivered with it. ' +
      'A secret answer `{source: value, name, secret: {value}}` | `{source: generate, name}` | ' +
      '`{source: existing, name}` stores the value in the vault; the session and the request get only the name. ' +
      'A started setup-token login card is answered with `{code}`: the token goes into the vault, the code is not ' +
      'stored. ' +
      'A questions answer is `{answers: {<id>: {selected: [..], other?}}}`; a form answer `{values: {<id>: ..}, ' +
      'files?: {<id>: {name, mime, data}}}` (files become attachments of the answer message). An owner_action ' +
      "answer `{decision: apply}` makes the call through the API with the answering owner's own credentials (its " +
      'events carry request id chat-request.<id>) and answers with `{decision: applied|failed, status, result?, ' +
      'error?}`; `{decision: reject, reason}` sends the reason. ' +
      '409 not_pending, secret_exists, secret_out_of_scope',
    tags: ['runs'],
    scopes: [O],
    params: IdParams,
    body: ChatRequestAnswerBody,
    response: ChatRequest,
    bodyLimit: ATTACHMENT_BODY_LIMIT,
  },
  cancelChatRequest: {
    method: 'POST',
    path: '/chat-requests/:id/cancel',
    summary:
      'Cancel a pending chat request: by the session that sent it, or dismissed by the owner (the session is told)',
    tags: ['runs'],
    scopes: [O, C, R],
    params: IdParams,
    body: ChatRequestCancelBody,
    response: ChatRequest,
  },
  reportChatRequestResults: {
    method: 'POST',
    path: '/chat-requests/:id/results',
    summary:
      'Report what became of the approved items of an answered plan request, of an approved diff ' +
      '(item change) or of a follow-up that fired (item result): `{results: [{item, ' +
      'status applied|failed|skipped, ref?, note?}]}`, merged by item (the newest wins) and shown in the plan window. ' +
      'The session that sent it (run tokens: their own) or the owner; 409 not_answered, not_a_plan; 400 for an item ' +
      'that was not approved',
    tags: ['runs'],
    scopes: [O, C, R],
    params: IdParams,
    body: ChatRequestResultsBody,
    response: ChatRequest,
  },
  getChatRequestProgress: {
    method: 'GET',
    path: '/chat-requests/:id/progress',
    summary:
      'What a progress card shows now: the job or run it follows with status, progress, times, the ' +
      'last log lines and whether Stop and Retry apply. The session that sent it (run tokens: their own) or the owner',
    tags: ['runs'],
    scopes: [O, C, R],
    params: IdParams,
    response: ChatProgressStatus,
  },
  getChatRequestData: {
    method: 'GET',
    path: '/chat-requests/:id/data',
    summary:
      'What a table or chart in a chat shows: its inline rows, or its dataset (account usage, account ' +
      'limit windows, node history, run stats) read now, with columns, formats, the x axis and series. The session ' +
      'that sent it (run tokens: their own; account limits of a project session: the owner only; node history: with ' +
      '`nodes.read`) or ' +
      'the owner. 409 not_data',
    tags: ['runs'],
    scopes: [O, C, R],
    params: IdParams,
    response: ChatData,
  },
  retryChatRequest: {
    method: 'POST',
    path: '/chat-requests/:id/retry',
    summary:
      'Retry the job or run of a finished progress card that ended without success, with the ' +
      "owner's own rights: the job again (POST /jobs/:id/retry), or a new run with the same mode, task and lane " +
      '(POST /projects/:id/runs). The card goes back to pending and follows it; the session gets the next outcome. ' +
      '409 not_progress, not_retryable',
    tags: ['runs'],
    scopes: [O],
    params: IdParams,
    response: ChatRequest,
  },
  startChatRequestLogin: {
    method: 'POST',
    path: '/chat-requests/:id/login',
    summary:
      "Start (or start again) the sign-in of a login card with the owner's rights: a Codex device " +
      "login of its node account on a node (`{node?}`, default the card's), or a Claude setup-token on a node; the " +
      'card then shows the sign-in URL, the device code, the node and the expiry. A setup-token finishes with the ' +
      'code through POST /chat-requests/:id/answer `{answer: {code}}`; a device login when the node reports it. ' +
      '409 not_login, not_pending, busy, node_unavailable; 400 node_required',
    tags: ['runs'],
    scopes: [O],
    params: IdParams,
    body: ChatLoginStart,
    response: ChatRequest,
  },
  getRunInputs: {
    method: 'GET',
    path: '/runs/:id/inputs',
    summary:
      'Messages to an interactive session and their delivery: queued (held while a turn runs), ' +
      'delivered or dropped; `busy` = a turn is running as far as the master knows',
    tags: ['runs'],
    scopes: [O, C],
    params: IdParams,
    response: RunInputList,
  },
  editRunInput: {
    method: 'PATCH',
    path: '/runs/:id/inputs/:input_id',
    summary:
      'New text of a message that is still queued: its sender or the owner; 409 not_queued once ' +
      'delivered or dropped',
    tags: ['runs'],
    scopes: [O, C],
    params: RunInputParams,
    body: RunInputPatch,
    response: RunInputRecord,
  },
  removeRunInput: {
    method: 'DELETE',
    path: '/runs/:id/inputs/:input_id',
    summary:
      'Remove a queued message before it reaches the session: dropped as cancelled; its sender or the ' +
      'owner; 409 not_queued once delivered or dropped',
    tags: ['runs'],
    scopes: [O, C],
    params: RunInputParams,
    response: RunInputRecord,
  },
  stopRunTurn: {
    method: 'POST',
    path: '/runs/:id/turn/stop',
    summary:
      'Stop the reply in progress of a controller or chat session: its node interrupts the agent and ' +
      'keeps the session (idle, resumable); what it wrote stays, marked stopped (`run.turn_stopped`); the next ' +
      'message resumes it. 409 not_busy when no turn runs',
    tags: ['runs'],
    scopes: [O, C],
    params: IdParams,
    response: Run,
  },
  rerunRunInput: {
    method: 'POST',
    path: '/runs/:id/inputs/:input_id/rerun',
    summary:
      "Edit the owner's last message already sent: a running turn is stopped first, then the edited " +
      'text goes in as a new message that replaces it; the answer to the old one is superseded ' +
      '(`run.input.superseded`). Its sender or the owner; 409 not_last when a later message exists',
    tags: ['runs'],
    scopes: [O, C],
    params: RunInputParams,
    body: RunInputPatch,
    response: RunInputRecord,
  },
  controlRun: {
    method: 'POST',
    path: '/runs/:id/control',
    summary:
      'Manual control of a running run (SPEC §17.29): pause/resume, kill a process (group), stop a child ' +
      'container, live CPU/memory limits within the node per-run max, time limit; audited (`run.control`)',
    tags: ['runs'],
    scopes: [O, C],
    params: IdParams,
    body: RunControlAction,
    response: Run,
  },
  raiseRunGuard: {
    method: 'POST',
    path: '/runs/:id/guards/raise',
    summary:
      'A run raises its own `tasks_created` guard once: to `to` (above its current limit, at most ' +
      '`guards.run.<mode>.self_raise_max`; research only by default), with a reason; afterwards its limit is exactly ' +
      '`to`. Stamped on the run (`stamps.guard_raise`), a `run.guard_raised` event and a low-urgency info item. Run ' +
      'tokens of that run only (403 otherwise); a second raise, a too large or too small `to`, or a mode without ' +
      'self-raise → 409',
    tags: ['runs'],
    scopes: [R],
    params: IdParams,
    body: GuardRaiseBody,
    response: GuardRaiseResult,
  },
  decideRunGuard: {
    method: 'POST',
    path: '/runs/:id/guards/decide',
    summary:
      'Decide a run paused at a guard (SPEC §17.19): `raise` its limit once to `to` (above the limit, at most ' +
      '`stamps.guard_hold.max`, bounded by `guards.level`) or `end` it cleanly (a soft stop: it commits, hands off and ' +
      'pushes). The project controller or the owner; an owner-only hold (a controller session, `guards.level: strict`) ' +
      'only the owner (403). No pending hold, or `to` out of range → 409',
    tags: ['runs'],
    scopes: [O, C],
    params: IdParams,
    body: GuardDecideBody,
    response: GuardDecideResult,
  },
  pushRun: {
    method: 'POST',
    path: '/runs/:id/push',
    summary:
      "Push on demand: the run's node pushes the run's own branch (`vibem/run-<id>`) of every writable " +
      'code repo of the session to its remote now — committed work only, never force, never another branch — with ' +
      'the push credentials only the node holds; per-repo results. Running runs only (409), at most once a minute ' +
      'per run (429 with `retry_after_s`); run tokens: their own run. Post-run git still pushes and merges at the end',
    tags: ['runs'],
    scopes: [O, C, R],
    params: IdParams,
    response: RunPushResult,
  },
  writeRunSummary: {
    method: 'POST',
    path: '/runs/:id/summary',
    summary: 'Write the run summary (the run itself)',
    tags: ['runs'],
    scopes: [R],
    params: IdParams,
    body: RunSummary,
    response: RunSummaryResult,
  },
  writeRunVerdict: {
    method: 'POST',
    path: '/runs/:id/verdict',
    summary:
      "A pipeline agent step's verdict (`vibem verdict pass|fail -m <why>`): the run itself, only a run " +
      'of an `agent` step (409 otherwise); a later verdict replaces the earlier one. The step passes on `pass` once ' +
      'the run ended',
    tags: ['runs'],
    scopes: [R],
    params: IdParams,
    body: RunVerdictRequest,
    response: Run,
  },

  // ── Usage (SPEC §17.8) ────────────────────────────────────────────────────
  getUsage: {
    method: 'GET',
    path: '/usage',
    summary: 'Normalised token usage and cost as a time series (minute/hour/day) with totals',
    tags: ['usage'],
    scopes: [O, C],
    query: UsageQuery,
    response: UsageReport,
  },
  getUsageBreakdown: {
    method: 'GET',
    path: '/usage/breakdown',
    summary:
      'Usage of a period grouped by project, mode, lane, milestone, task, account, model or run, most expensive first; work and controller/chat sessions apart',
    tags: ['usage'],
    scopes: [O, C],
    query: UsageBreakdownQuery,
    response: UsageBreakdown,
  },
  getUsageEfficiency: {
    method: 'GET',
    path: '/usage/efficiency',
    summary: 'Wasted spend, cost per finished task (by type), cache savings and daily throughput of a period',
    tags: ['usage'],
    scopes: [O, C],
    query: UsageEfficiencyQuery,
    response: UsageEfficiency,
  },

  getAccountUsage: {
    method: 'GET',
    path: '/usage/accounts',
    summary:
      'Per account: 5 h and weekly use with resets, plan, capacity and a forecast of running out, and the history of use and limit time over 24 h / 7 d / 30 d',
    tags: ['usage'],
    scopes: [O, C],
    query: AccountUsageQuery,
    response: AccountUsageReport,
  },
  getNodeUsage: {
    method: 'GET',
    path: '/usage/nodes',
    summary:
      'Per node: CPU, memory used vs reserved by runs, disk and run counts over 24 h / 7 d / 30 d, with the runs placed in the range',
    tags: ['usage'],
    scopes: [O, CG],
    query: NodeUsageQuery,
    response: NodeUsageReport,
  },

  // ── Artifacts (SPEC §17.5) ──────────────────────────────────────────────
  uploadAttachment: {
    method: 'POST',
    path: '/uploads',
    summary:
      'Upload a file for a message or task attachment: the raw body is the content, Content-Type its ' +
      'mime type; streamed to disk within config `attachments.file_max_mb` (413 past it). Attach it with ' +
      '`{name, upload_id}` in `attachments` within 6 hours (only the caller who uploaded it)',
    tags: ['artifacts'],
    scopes: [O, C, R],
    query: AttachmentUploadQuery,
    response: AttachmentUpload,
    status: 201,
  },
  uploadArtifact: {
    method: 'POST',
    path: '/runs/:id/artifacts',
    summary:
      'Upload an artifact of a run: the raw body is the content, Content-Type its mime type (run tokens: own run; nodes: runs placed on them)',
    tags: ['artifacts'],
    scopes: [O, C, R, N],
    params: IdParams,
    query: ArtifactUploadQuery,
    response: Artifact,
    status: 201,
  },
  listArtifacts: {
    method: 'GET',
    path: '/artifacts',
    summary: 'List artifacts (filter by project, run, task, kind)',
    tags: ['artifacts'],
    scopes: [O, C, R],
    query: ArtifactListQuery,
    response: listOf(Artifact),
  },
  listGallery: {
    method: 'GET',
    path: '/gallery',
    summary:
      'Pictures, videos, sounds and PDFs of tasks, runs and chats with their source, newest first ' +
      '(filter by project, media, source, task, run, name and time)',
    tags: ['artifacts'],
    scopes: [O, C, R],
    query: GalleryQuery,
    response: listOf(GalleryItem),
  },
  getArtifact: {
    method: 'GET',
    path: '/artifacts/:id',
    summary: 'Artifact metadata',
    tags: ['artifacts'],
    scopes: [O, C, R],
    params: IdParams,
    response: Artifact,
  },
  getArtifactContent: {
    method: 'GET',
    path: '/artifacts/:id/content',
    summary:
      'Artifact content (its mime type; HTML/SVG are sent as attachments, sandboxed); one byte `Range` answers 206',
    tags: ['artifacts'],
    scopes: [O, C, R],
    params: IdParams,
    response: z.string().describe('binary content'),
  },
  addTaskAttachments: {
    method: 'POST',
    path: '/tasks/:id/attachments',
    summary:
      'Attach screenshots/files to a task (agents: `{path}` of a local file): validated like message attachments (config `attachments`), ' +
      'stored as artifacts linked to the task without a run (images `screenshot`, other files `attachment`), kept ' +
      'while the task is open. Run tokens: tasks of their run',
    tags: ['tasks', 'artifacts'],
    scopes: [O, C, R],
    params: TaskParams,
    body: TaskAttachmentsRequest,
    response: listOf(Artifact),
    status: 201,
    bodyLimit: ATTACHMENT_BODY_LIMIT,
  },
  listTaskAttachments: {
    method: 'GET',
    path: '/tasks/:id/attachments',
    summary:
      "A task's attachments and the artifacts runs linked to it (newest first); remove one with DELETE /artifacts/:id",
    tags: ['artifacts'],
    scopes: [O, C, R],
    params: TaskParams,
    query: TaskAttachmentListQuery,
    response: listOf(Artifact),
  },
  deleteArtifact: {
    method: 'DELETE',
    path: '/artifacts/:id',
    summary: 'Remove an artifact (controllers: of their project)',
    tags: ['artifacts'],
    scopes: [O, C],
    params: IdParams,
    ifMatch: true,
    response: OkResponse,
  },

  // ── MCP (SPEC §13) ────────────────────────────────────────────────────────
  listMcp: {
    method: 'GET',
    path: '/mcp',
    summary: 'MCP catalog (built-in servers of the run image and owner-defined ones)',
    tags: ['mcp'],
    scopes: [O, CG],
    query: listQuery({
      name: 'string',
      transport: 'enum',
      builtin: 'boolean',
      providers: 'array',
      scope: 'enum',
      project_id: 'string',
      enabled: 'boolean',
    }),
    response: listOf(McpServer),
  },
  getMcp: {
    method: 'GET',
    path: '/mcp/:name',
    summary: 'One MCP catalog entry',
    tags: ['mcp'],
    scopes: [O, CG],
    params: z.object({ name: NonEmptyString }),
    response: McpServer,
  },
  createMcp: {
    method: 'POST',
    path: '/mcp',
    summary: 'Add an owner-defined MCP server (global, or project-only with `project`)',
    tags: ['mcp'],
    scopes: [O, CG],
    destructive: true,
    body: McpServerCreate,
    response: McpServer,
  },
  patchMcp: {
    method: 'PATCH',
    path: '/mcp/:name',
    summary: 'Change an MCP server (If-Match); built-in entries keep transport, command, args and url',
    tags: ['mcp'],
    scopes: [O, CG],
    destructive: true,
    params: z.object({ name: NonEmptyString }),
    body: McpServerPatch,
    ifMatch: true,
    response: McpServer,
  },
  deleteMcp: {
    method: 'DELETE',
    path: '/mcp/:name',
    summary:
      'Remove an owner-defined MCP server (built-ins can only be disabled). Reports the auto-created secrets it ' +
      'leaves unused; `delete_secret=true` deletes them',
    tags: ['mcp'],
    scopes: [O, CG],
    destructive: true,
    params: z.object({ name: NonEmptyString }),
    query: z.object({ delete_secret: QueryFlag.optional() }),
    ifMatch: true,
    response: OkResponse.extend(UnusedSecrets.shape),
  },
  listBrowsers: {
    method: 'GET',
    path: '/browsers',
    summary: 'Built-in browser sessions on the connected nodes (SPEC §14.1)',
    tags: ['browsers'],
    scopes: [O],
    query: listQuery({ project_id: 'string', node_id: 'string' }),
    response: listOf(BrowserSession),
  },
  openBrowser: {
    method: 'POST',
    path: '/projects/:id/browsers',
    summary:
      "Start a headless Chromium session of the project on a node (CDP through the master at the session's cdp_path)",
    tags: ['browsers'],
    scopes: [O],
    params: z.object({ id: NonEmptyString }),
    body: BrowserOpenRequest,
    response: BrowserSession,
  },
  closeBrowser: {
    method: 'DELETE',
    path: '/browsers/:id',
    summary: 'Close a browser session',
    tags: ['browsers'],
    scopes: [O],
    params: z.object({ id: Ulid }),
    response: OkResponse,
  },
  listTerminals: {
    method: 'GET',
    path: '/terminals',
    summary: 'Terminals (PTY sessions) on the connected nodes (SPEC §14.1)',
    tags: ['terminals'],
    scopes: [O],
    query: listQuery({ node_id: 'string', run_id: 'string', project_id: 'string', kind: 'string' }),
    response: listOf(Terminal),
  },
  openTerminal: {
    method: 'POST',
    path: '/terminals',
    summary:
      "Open a terminal: a shell in a run's container (input only while the run is taken over) or in a managed container; attach over WebSocket at attach_path",
    tags: ['terminals'],
    scopes: [O],
    body: TerminalOpenRequest,
    response: Terminal,
  },
  getTerminal: {
    method: 'GET',
    path: '/terminals/:id',
    summary: 'A terminal',
    tags: ['terminals'],
    scopes: [O],
    params: z.object({ id: Ulid }),
    response: Terminal,
  },
  getTerminalHistory: {
    method: 'GET',
    path: '/terminals/:id/history',
    summary:
      "The commands typed in a terminal's shell (last 500; bash terminals) — e.g. to turn them into Dockerfile lines",
    tags: ['terminals'],
    scopes: [O],
    params: z.object({ id: Ulid }),
    response: z.object({ lines: z.array(z.string()) }),
  },
  closeTerminal: {
    method: 'DELETE',
    path: '/terminals/:id',
    summary: 'Close a terminal (ends its shell)',
    tags: ['terminals'],
    scopes: [O],
    params: z.object({ id: Ulid }),
    response: OkResponse,
  },
  listAutomations: {
    method: 'GET',
    path: '/automations',
    summary: 'Automation rules (SPEC §17.11): global ones and those of every project',
    tags: ['automations'],
    scopes: [O, CG],
    query: listQuery({ project_id: 'string', name: 'string', enabled: 'boolean', created_at: 'time' }),
    response: listOf(Automation),
  },
  getAutomation: {
    method: 'GET',
    path: '/automations/:id',
    summary: 'One automation rule',
    tags: ['automations'],
    scopes: [O, CG],
    params: z.object({ id: Ulid }),
    response: Automation,
  },
  createAutomation: {
    method: 'POST',
    path: '/automations',
    summary:
      'Add an automation rule `when <events> [if <conditions>] then <action>` (global, or a project with `project`)',
    tags: ['automations'],
    scopes: [O, CG],
    body: AutomationCreate,
    response: Automation,
    status: 201,
  },
  patchAutomation: {
    method: 'PATCH',
    path: '/automations/:id',
    summary: 'Change an automation rule (If-Match)',
    tags: ['automations'],
    scopes: [O, CG],
    params: z.object({ id: Ulid }),
    body: AutomationPatch,
    ifMatch: true,
    response: Automation,
  },
  deleteAutomation: {
    method: 'DELETE',
    path: '/automations/:id',
    summary:
      'Remove an automation rule and its execution log. Reports the auto-created webhook secret it leaves unused; ' +
      '`delete_secret=true` deletes it',
    tags: ['automations'],
    scopes: [O, CG],
    params: z.object({ id: Ulid }),
    query: z.object({ delete_secret: QueryFlag.optional() }),
    ifMatch: true,
    response: OkResponse.extend(UnusedSecrets.shape),
  },
  listRunbooks: {
    method: 'GET',
    path: '/projects/:id/runbooks',
    summary: "A project's runbooks (SPEC §17.34): repeatable procedures run as a chat",
    tags: ['runbooks'],
    scopes: [O, C],
    params: ProjectParams,
    query: listQuery({ name: 'string', policy: 'enum' }),
    response: listOf(Runbook),
  },
  createRunbook: {
    method: 'POST',
    path: '/projects/:id/runbooks',
    summary: 'Save a runbook `{name, prompt, inputs?, requires?, expected_result?, policy?}` (409 for a taken name)',
    tags: ['runbooks'],
    scopes: [O, C],
    params: ProjectParams,
    body: RunbookCreate,
    response: Runbook,
    status: 201,
  },
  getRunbook: {
    method: 'GET',
    path: '/runbooks/:id',
    summary: 'One runbook',
    tags: ['runbooks'],
    scopes: [O, C],
    params: z.object({ id: Ulid }),
    response: Runbook,
  },
  patchRunbook: {
    method: 'PATCH',
    path: '/runbooks/:id',
    summary: 'Change a runbook (If-Match)',
    tags: ['runbooks'],
    scopes: [O, C],
    params: z.object({ id: Ulid }),
    body: RunbookPatch,
    ifMatch: true,
    response: Runbook,
  },
  deleteRunbook: {
    method: 'DELETE',
    path: '/runbooks/:id',
    summary: 'Remove a runbook (its past runs and summaries stay)',
    tags: ['runbooks'],
    scopes: [O, C],
    params: z.object({ id: Ulid }),
    ifMatch: true,
    response: OkResponse,
  },
  runRunbook: {
    method: 'POST',
    path: '/runbooks/:id/run',
    summary:
      'Run a runbook now: a chat session whose first message is its prompt with `inputs` filled (400 for a missing or unknown input)',
    tags: ['runbooks'],
    scopes: [O, C],
    params: z.object({ id: Ulid }),
    body: RunbookRunRequest,
    response: Run,
    status: 201,
  },
  listSchedules: {
    method: 'GET',
    path: '/schedules',
    summary:
      'Schedules: cron-like recurring actions, global or per project (`?project=`); controllers see their project',
    tags: ['schedules'],
    scopes: [O, C],
    query: listQuery(
      { project_id: 'string', name: 'string', enabled: 'boolean' },
      { project: NonEmptyString.optional() },
    ),
    response: listOf(Schedule),
  },
  getSchedule: {
    method: 'GET',
    path: '/schedules/:id',
    summary: 'One schedule with its next and last fire',
    tags: ['schedules'],
    scopes: [O, C],
    params: z.object({ id: Ulid }),
    response: Schedule,
  },
  createSchedule: {
    method: 'POST',
    path: '/schedules',
    summary:
      "Add a schedule `{name, cron, action}` in the owner's timezone (project with `project`; global ones only owner)",
    tags: ['schedules'],
    scopes: [O, C],
    body: ScheduleCreate,
    response: Schedule,
    status: 201,
  },
  patchSchedule: {
    method: 'PATCH',
    path: '/schedules/:id',
    summary: 'Change a schedule (If-Match); a new cron or enabling it recomputes the next fire',
    tags: ['schedules'],
    scopes: [O, C],
    params: z.object({ id: Ulid }),
    body: SchedulePatch,
    ifMatch: true,
    response: Schedule,
  },
  deleteSchedule: {
    method: 'DELETE',
    path: '/schedules/:id',
    summary: 'Remove a schedule',
    tags: ['schedules'],
    scopes: [O, C],
    params: z.object({ id: Ulid }),
    ifMatch: true,
    response: OkResponse,
  },
  runSchedule: {
    method: 'POST',
    path: '/schedules/:id/run',
    summary: 'Fire a schedule now (its next regular fire stays)',
    tags: ['schedules'],
    scopes: [O, C],
    params: z.object({ id: Ulid }),
    response: Schedule,
  },
  listPipelines: {
    method: 'GET',
    path: '/pipelines',
    summary:
      'Pipelines (SPEC §17.45): triggers, rules and steps on targets, global or per project (`?project=`); controllers see their project',
    tags: ['pipelines'],
    scopes: [O, C, R],
    query: listQuery(
      { project_id: 'string', name: 'string', enabled: 'boolean' },
      { project: NonEmptyString.optional() },
    ),
    response: listOf(Pipeline),
  },
  getPipeline: {
    method: 'GET',
    path: '/pipelines/:id',
    summary: 'One pipeline by id, or by name with `?project=` (`:id` = the name)',
    tags: ['pipelines'],
    scopes: [O, C, R],
    params: z.object({ id: NonEmptyString }),
    query: z.object({ project: NonEmptyString.optional() }),
    response: Pipeline,
  },
  createPipeline: {
    method: 'POST',
    path: '/pipelines',
    summary:
      'Add a pipeline: fields or the whole definition as `yaml` (project with `project`; global ones only the owner). ' +
      'Every problem (unknown target or integration, missing secret, invalid trigger, …) comes back in one 400',
    tags: ['pipelines'],
    scopes: [O, C],
    body: PipelineCreate,
    response: Pipeline,
    status: 201,
  },
  patchPipeline: {
    method: 'PATCH',
    path: '/pipelines/:id',
    summary:
      'Change a pipeline (If-Match; a new version in its history). Turning approval off or runs_may_run on is owner-only',
    tags: ['pipelines'],
    scopes: [O, C],
    params: z.object({ id: NonEmptyString }),
    query: z.object({ project: NonEmptyString.optional() }),
    body: PipelinePatch,
    ifMatch: true,
    response: Pipeline,
  },
  deletePipeline: {
    method: 'DELETE',
    path: '/pipelines/:id',
    summary: 'Remove a pipeline (its history stays)',
    tags: ['pipelines'],
    scopes: [O, C],
    params: z.object({ id: NonEmptyString }),
    query: z.object({ project: NonEmptyString.optional() }),
    ifMatch: true,
    response: OkResponse,
  },
  testPipeline: {
    method: 'POST',
    path: '/pipelines/:id/test',
    summary:
      'Dry-run (§17.45.5): resolve triggers, conditions, windows, targets, secrets (by name) and placeholders and show ' +
      'the plan; nothing runs, nothing is sent',
    tags: ['pipelines'],
    scopes: [O, C, R],
    params: z.object({ id: NonEmptyString }),
    query: z.object({ project: NonEmptyString.optional() }),
    body: PipelineTestRequest,
    response: PipelinePlan,
  },
  runPipeline: {
    method: 'POST',
    path: '/pipelines/:id/run',
    summary:
      'Start a manual run (SPEC §17.45.5): a `pipeline_run` job; the concurrency rule (queue, replace, ' +
      'skip) applies. Runs may start only pipelines with runs_may_run',
    tags: ['pipelines'],
    scopes: [O, C, R],
    params: z.object({ id: NonEmptyString }),
    query: z.object({ project: NonEmptyString.optional() }),
    body: PipelineRunRequest,
    response: PipelineRun,
    status: 202,
  },
  listPipelineRuns: {
    method: 'GET',
    path: '/pipelines/:id/runs',
    summary: 'Runs of a pipeline, newest first (steps with status, exit code and duration; logs on the run)',
    tags: ['pipelines'],
    scopes: [O, C, R],
    params: z.object({ id: NonEmptyString }),
    query: listQuery({ status: 'string' }, { project: NonEmptyString.optional() }),
    response: listOf(PipelineRun),
  },
  getPipelineRun: {
    method: 'GET',
    path: '/pipeline-runs/:id',
    summary: 'One pipeline run with every step’s log (redacted: secret values never appear)',
    tags: ['pipelines'],
    scopes: [O, C, R],
    params: z.object({ id: Ulid }),
    response: PipelineRunDetail,
  },
  cancelPipelineRun: {
    method: 'POST',
    path: '/pipeline-runs/:id/cancel',
    summary: 'Cancel a run: the current step is stopped and nothing else runs (no rollback)',
    tags: ['pipelines'],
    scopes: [O, C, R],
    params: z.object({ id: Ulid }),
    response: PipelineRun,
  },
  rerunPipelineRun: {
    method: 'POST',
    path: '/pipeline-runs/:id/rerun',
    summary:
      'Rerun from a step (default: the first failed one) with the same pipeline version, trigger, commits and vars; ' +
      'earlier steps’ outputs are copied',
    tags: ['pipelines'],
    scopes: [O, C, R],
    params: z.object({ id: Ulid }),
    body: PipelineRerunRequest,
    response: PipelineRun,
    status: 202,
  },
  listAutomationExecutions: {
    method: 'GET',
    path: '/automations/:id/executions',
    summary: 'Execution log of an automation rule, newest first',
    tags: ['automations'],
    scopes: [O, CG],
    params: z.object({ id: Ulid }),
    query: listQuery({ status: 'enum', event_type: 'string', started_at: 'time' }),
    response: listOf(AutomationExecution),
  },
  listSkills: {
    method: 'GET',
    path: '/skills',
    summary:
      'Skills library (SPEC §13.2): built-ins, global skills and project skills (`?project=` adds one ' +
      "project's own; confined tokens see their project's)",
    tags: ['skills'],
    scopes: [O, C],
    query: listQuery({ name: 'string', scope: 'enum' }, { project: NonEmptyString.optional() }),
    response: listOf(Skill),
  },
  getSkill: {
    method: 'GET',
    path: '/skills/:id',
    summary: 'One skill with its SKILL.md and files (built-ins: `builtin:<name>`)',
    tags: ['skills'],
    scopes: [O, C],
    params: SkillIdParams,
    response: Skill,
  },
  createSkill: {
    method: 'POST',
    path: '/skills',
    summary:
      'Add a custom skill (global, or a project with `project`); its frontmatter name may be a built-in to override ' +
      'it in that scope. 409 `exists` when the scope has the name already. Global skills: owner and global controller',
    tags: ['skills'],
    scopes: [O, C],
    body: SkillCreate,
    response: Skill,
    status: 201,
  },
  patchSkill: {
    method: 'PATCH',
    path: '/skills/:id',
    summary: 'Change a custom skill (If-Match; a new version in its history). Built-ins are read-only',
    tags: ['skills'],
    scopes: [O, C],
    params: SkillIdParams,
    body: SkillPatch,
    ifMatch: true,
    response: Skill,
  },
  deleteSkill: {
    method: 'DELETE',
    path: '/skills/:id',
    summary: 'Remove a custom skill (an overridden built-in applies again)',
    tags: ['skills'],
    scopes: [O, C],
    params: SkillIdParams,
    ifMatch: true,
    response: OkResponse,
  },
  listProjectSkills: {
    method: 'GET',
    path: '/projects/:id/skills',
    summary:
      'The skills a project resolves (project > global > built-in) with the session modes enabling them ' +
      '(config `skills.<mode>`) and their estimated context cost',
    tags: ['skills'],
    scopes: [O, C, R],
    params: ProjectParams,
    query: listQuery({ name: 'string', scope: 'enum' }),
    response: listOf(ProjectSkill),
  },
  checkMcp: {
    method: 'POST',
    path: '/mcp/:name/check',
    summary:
      'Check an MCP server on nodes: start it, list its tools and estimate their context cost; stores the result',
    tags: ['mcp'],
    scopes: [O, CG],
    params: z.object({ name: NonEmptyString }),
    body: McpCheckRequest,
    response: McpCheckList,
  },
  installMcp: {
    method: 'POST',
    path: '/mcp/:name/install',
    summary:
      "Install an MCP server's pinned version (install.kind npx → npm, uvx/pip → uv) into tools/mcp-<name>/<version> " +
      'on one node or every connected node, then check it there; runs as an mcp_install job',
    tags: ['mcp'],
    scopes: [O, CG],
    params: z.object({ name: NonEmptyString }),
    body: McpCheckRequest,
    response: JobAccepted,
    status: 202,
  },
  getMcpChecks: {
    method: 'GET',
    path: '/mcp/:name/checks',
    summary: 'The latest check of an MCP server per node',
    tags: ['mcp'],
    scopes: [O, C],
    params: z.object({ name: NonEmptyString }),
    response: McpCheckList,
  },
  importMcp: {
    method: 'POST',
    path: '/mcp/import',
    summary: 'Import servers from a Claude .mcp.json or Codex config.toml snippet (dry run by default)',
    tags: ['mcp'],
    scopes: [O, CG],
    destructive: true,
    body: McpImportRequest,
    response: McpImportResult,
  },
  getProjectMcp: {
    method: 'GET',
    path: '/projects/:id/mcp',
    summary: 'MCP servers a run of the project gets in a mode (effective config mcp.<mode> in the catalog)',
    tags: ['mcp'],
    scopes: [O, C],
    params: ProjectParams,
    query: ProjectMcpQuery,
    response: ProjectMcp,
  },

  // ── Global config (SPEC §5) ───────────────────────────────────────────────
  getConfig: {
    method: 'GET',
    path: '/config',
    summary: 'Global config overrides (?effective=1 merged with the defaults, ?explain=1 with provenance)',
    tags: ['config'],
    scopes: [O, CG],
    query: ConfigGetQuery,
    response: ConfigDocument,
  },
  patchConfig: {
    method: 'PATCH',
    path: '/config',
    summary: 'Change the global config (JSON Merge Patch; null removes a key, {"$null": true} stores null)',
    tags: ['config'],
    scopes: [O, CG],
    query: ConfigPatchQuery,
    body: ConfigPatch,
    ifMatch: true,
    response: ConfigDocument,
  },

  getPermissions: {
    method: 'GET',
    path: '/permissions',
    summary:
      'Effective permissions per run type and controller: value, shipped default and the layer that ' +
      'decided it; `project` adds its layer, `role` one role, `changed=1` only values that differ from the default',
    tags: ['config'],
    scopes: [O, C, R],
    query: PermissionsQuery,
    response: PermissionsView,
  },

  checkConfig: {
    method: 'GET',
    path: '/config/check',
    summary:
      'Names in the global config and every project override that no account, secret, MCP server or skill answers ' +
      'to',
    tags: ['config'],
    scopes: [O, CG],
    response: ConfigCheck,
  },
  getDangerSwitches: {
    method: 'GET',
    path: '/config/danger',
    summary: 'Danger switches that are on right now (controllers may approve / change security settings)',
    tags: ['config'],
    scopes: [O, CG, C],
    response: DangerState,
  },
  setDangerSwitch: {
    method: 'POST',
    path: '/config/danger',
    summary:
      'Turn a danger switch on (owner password, auto-revert, default 60 min) or off, globally or for a project ' +
      '(owner only; decision 51)',
    tags: ['config'],
    scopes: [O],
    body: DangerSwitchRequest,
    response: DangerState,
  },

  // ── Jobs (SPEC §17.20) ────────────────────────────────────────────────────
  listJobs: {
    method: 'GET',
    path: '/jobs',
    summary: 'List jobs, newest first (project controllers and run tokens: their project only)',
    tags: ['jobs'],
    scopes: [O, C, R],
    query: JobListQuery,
    response: listOf(Job),
  },
  getJobStats: {
    method: 'GET',
    path: '/jobs/stats',
    summary: 'Count all jobs by status and kind (project controllers and run tokens: their project only)',
    tags: ['jobs'],
    scopes: [O, C, R],
    query: JobStatsQuery,
    response: JobStats,
  },
  waitFor: {
    method: 'POST',
    path: '/wait',
    summary:
      'Wait until a run ends (or runs), a node is online, a provisioning session or step gets somewhere, a job ends or ' +
      'an artifact appears; answers when reached, when it never can be, or after timeout_s (at most 120 s)',
    tags: ['wait'],
    scopes: [O, C, R],
    body: WaitRequest,
    response: WaitResponse,
  },
  getJob: {
    method: 'GET',
    path: '/jobs/:id',
    summary: 'Show a job',
    tags: ['jobs'],
    scopes: [O, C, R],
    params: IdParams,
    response: Job,
  },
  listJobLogs: {
    method: 'GET',
    path: '/jobs/:id/logs',
    summary: 'Log lines of a job, oldest first',
    tags: ['jobs'],
    scopes: [O, C, R],
    params: IdParams,
    query: JobLogQuery,
    response: listOf(JobLogLine),
  },
  cancelJob: {
    method: 'POST',
    path: '/jobs/:id/cancel',
    summary: 'Cancel a queued or running job',
    tags: ['jobs'],
    scopes: [O, C],
    params: IdParams,
    ifMatch: true,
    response: Job,
  },
  retryJob: {
    method: 'POST',
    path: '/jobs/:id/retry',
    summary: 'Queue a failed or cancelled job again (fresh attempt budget)',
    tags: ['jobs'],
    scopes: [O, C],
    params: IdParams,
    ifMatch: true,
    response: JobAccepted,
    status: 202,
  },
  runGc: {
    method: 'POST',
    path: '/system/gc',
    summary: 'Garbage collection (expired idempotency keys, …) as a job',
    tags: ['jobs'],
    scopes: [O, CG],
    body: GcRequest,
    response: JobAccepted,
    status: 202,
  },
  getMasterStorage: {
    method: 'GET',
    path: '/system/storage',
    summary:
      "The master's data dir: its path, the size of everything under it (measured on demand, cached " +
      '10 minutes, capped) and the free space of its filesystem; owner only (the path is not on the public /version)',
    tags: ['system'],
    scopes: [O],
    response: MasterStorage,
  },
  getServerEnvironment: {
    method: 'GET',
    path: '/system/environment',
    summary:
      'The documented VIBEM_* variables of the master: the value in effect since its start, whether it is ' +
      'the default, and the file and command that change it for this kind of install; secrets only as set or not set',
    tags: ['system'],
    scopes: [O, CG],
    response: ServerEnvironment,
  },
  getStorageUse: {
    method: 'GET',
    path: '/system/storage/use',
    summary:
      'What each Storage and retention setting governs now: activity log and entity history rows and ' +
      'bytes, transcripts, backups, deleted projects and workshops; measured on demand, cached 10 minutes; owner only',
    tags: ['system'],
    scopes: [O],
    response: StorageUse,
  },
  getMasterUpdates: {
    method: 'GET',
    path: '/system/updates',
    summary:
      "What's new after each master update: the builds the master started on, newest first, each with " +
      'the tasks whose runs were merged between the build before and it (notable fixes first)',
    tags: ['system'],
    scopes: [O, CG],
    response: MasterUpdateList,
  },
  getMasterUpdate: {
    method: 'GET',
    path: '/system/update',
    summary:
      'The master update check: the running build, the newest release of the channel on GHCR with its ' +
      'release notes, whether it is newer, the last and next check and the command that installs it (`how`: config ' +
      '`updates.command`, or the install.sh --update line; the master never updates itself)',
    tags: ['system'],
    scopes: [O, CG, C],
    response: MasterUpdateStatus,
  },
  checkMasterUpdate: {
    method: 'POST',
    path: '/system/update/check',
    summary:
      'Check for a newer master release now (also with `updates.check` off) and answer the new status; ' +
      'the Updates inbox item follows',
    tags: ['system'],
    scopes: [O, CG],
    response: MasterUpdateStatus,
  },
  getDbStats: {
    method: 'GET',
    path: '/system/db',
    summary:
      "The master database's statistics: file and WAL size, pages and free pages, the biggest tables " +
      'with rows, bytes and growth per day, the tables that grow without bound with the retention setting of each, ' +
      'and the history (sampled every minute; range 24h|7d|30d). The owner and both controllers; no SQL',
    tags: ['system'],
    scopes: [O, CG, C],
    query: DbStatsQuery,
    response: DbStats,
  },
  resetDbQueries: {
    method: 'POST',
    path: '/system/db/queries/reset',
    summary:
      'Forget the per-statement query timing of `GET /system/db`: the slow statement list starts again ' +
      'from now; the per-minute history stays. Owner only',
    tags: ['system'],
    scopes: [O],
    response: DbQueriesReset,
  },
  getGitProxyStats: {
    method: 'GET',
    path: '/system/git-proxy',
    summary:
      "Load of the master's git proxy: pack transfers holding a slot and waiting for one, the limits " +
      '(config git.proxy_*), peaks, counters and bytes since the master started',
    tags: ['system'],
    scopes: [O, CG],
    response: GitProxyStats,
  },
  getMasterHistory: {
    method: 'GET',
    path: '/system/history',
    summary:
      "The master's own memory history: RSS, V8 heap, live heap, cgroup working set and file cache of " +
      'the master process, sampled every 15 s into 1-minute buckets (kept 24 h) or 15-minute buckets (kept 30 days), ' +
      'oldest first; also without an in-process node',
    tags: ['system'],
    scopes: [O, CG],
    query: NodeHistoryQuery,
    response: MasterHistory,
  },
  getSystemLogs: {
    method: 'GET',
    path: '/system/logs',
    summary:
      "The master's own recent log lines, oldest first, secrets redacted (kept in memory since its start, " +
      'at most 1000); `follow=true` streams NDJSON lines live (not over MCP)',
    tags: ['system'],
    scopes: [O, CG],
    query: MasterLogsQuery,
    response: MasterLogs,
  },

  runBackup: {
    method: 'POST',
    path: '/backup',
    summary:
      'Back up the master now as a job (database, vault key, internal TLS, built-in git repos, artifacts, transcripts; SPEC §15); `parts`/`repos` pick a subset',
    tags: ['jobs'],
    scopes: [O],
    body: BackupRequest,
    response: JobAccepted,
    status: 202,
  },
  getBackups: {
    method: 'GET',
    path: '/backups',
    summary: 'Complete backups in the backup directory, newest first, with the backup settings',
    tags: ['jobs'],
    scopes: [O],
    response: BackupList,
  },
  getBackupEstimate: {
    method: 'GET',
    path: '/backups/estimate',
    summary: 'What each backup part would take now, and the built-in git repos with their size',
    tags: ['jobs'],
    scopes: [O],
    response: BackupEstimate,
  },
  downloadBackup: {
    method: 'GET',
    path: '/backups/:name/download',
    summary: 'A complete backup as a tar archive (`<name>.tar`; owner only: one with the vault key opens every secret)',
    tags: ['jobs'],
    scopes: [O],
    params: BackupNameParams,
    response: z.string().describe('binary content (application/x-tar)'),
  },
  deleteBackup: {
    method: 'DELETE',
    path: '/backups/:name',
    summary: 'Deletes a complete backup from the backup directory',
    tags: ['jobs'],
    scopes: [O],
    params: BackupNameParams,
    response: OkResponse,
  },

  // ── Database maintenance (task VM-461; owner, danger mode; never allow_all) ─
  getDbBackups: {
    method: 'GET',
    path: '/admin/db/backups',
    summary: "Copies of the master's database taken by database maintenance, newest first",
    tags: ['database'],
    scopes: [O],
    response: DbBackupList,
  },
  createDbBackup: {
    method: 'POST',
    path: '/admin/db/backup',
    summary: "A consistent copy of the master's database now (`<db>.bak-<stamp>` in the backups directory, pruned)",
    tags: ['database'],
    scopes: [O],
    body: DbBackupRequest,
    response: DbBackup,
    status: 201,
  },
  getDbMaintenanceLast: {
    method: 'GET',
    path: '/admin/db/last',
    summary: 'What each maintenance action last did since the master started: when, how long, its result or error',
    tags: ['database'],
    scopes: [O],
    response: DbMaintenanceLast,
  },
  getDbIntegrity: {
    method: 'GET',
    path: '/admin/db/integrity',
    summary: 'SQLite integrity and foreign key check of the master database',
    tags: ['database'],
    scopes: [O],
    response: DbIntegrity,
  },
  getDbMigrations: {
    method: 'GET',
    path: '/admin/db/migrations',
    summary: 'Every migration of this build: applied, pending, out of order; applied rows no build entry matches',
    tags: ['database'],
    scopes: [O],
    response: DbMigrations,
  },
  applyDbMigrations: {
    method: 'POST',
    path: '/admin/db/migrations/apply',
    summary: 'Apply pending (also skipped, out-of-order) migrations after a copy of the database',
    tags: ['database'],
    scopes: [O],
    response: DbRepairResult,
  },
  setDbNodeStatus: {
    method: 'POST',
    path: '/admin/db/nodes/:id/status',
    summary: "Repair a node's stored status (e.g. a stuck cordon) after a copy of the database, with the reason",
    tags: ['database'],
    scopes: [O],
    params: NodeParams,
    body: DbNodeStatusRequest,
    response: DbRepairResult,
  },
  scanDbSecrets: {
    method: 'POST',
    path: '/admin/db/scan-secrets',
    summary: 'Scan every text column for token-shaped values: table, column and row counts, never the values',
    tags: ['database'],
    scopes: [O],
    response: DbSecretScan,
  },
  runDbSql: {
    method: 'POST',
    path: '/admin/db/sql',
    summary:
      'One SQL statement on the master database: reads (secrets redacted), or a write — dry run first; from a controller ' +
      'only with the owner confirmation that shows the statement and the rows it changes; a copy is taken first',
    tags: ['database'],
    scopes: [O],
    body: DbSqlRequest,
    response: DbSqlResult,
    destructive: ({ body }) => {
      const b = body as { read_only?: boolean; dry_run?: boolean } | undefined;
      return b?.read_only === false && b.dry_run !== true;
    },
  },
});

// The registry is split into several `defineRoutes` calls: as one object literal its inferred type grew past what the
// compiler serializes into declarations (TS7056). Keep new sections in any part.
const nodeRoutes = defineRoutes({
  // ── Nodes and accounts (read) ─────────────────────────────────────────────
  listNodes: {
    method: 'GET',
    path: '/nodes',
    summary: 'List nodes',
    tags: ['nodes'],
    scopes: [O, C, R],
    query: listQuery({ name: 'string', arch: 'string', status: 'enum', taints: 'array' }),
    response: listOf(Node),
  },
  getNode: {
    method: 'GET',
    path: '/nodes/:id',
    summary: 'Show a node',
    tags: ['nodes'],
    scopes: [O, C, R],
    params: NodeParams,
    response: Node,
  },
  getNodeLogs: {
    method: 'GET',
    path: '/nodes/:id/logs',
    summary:
      "The node agent's own log as the master kept it (last 500 lines / 24 h, redacted; also of a disconnected or " +
      'cordoned node); `follow=true` streams NDJSON lines live from the connected node (protocol ≥ 36)',
    tags: ['nodes'],
    scopes: [O, CG],
    params: NodeParams,
    query: NodeLogsQuery,
    response: NodeLogs,
  },
  getNodeHistory: {
    method: 'GET',
    path: '/nodes/:id/history',
    summary:
      'Resource history of a node: CPU, load, memory, disk and temperature from its heartbeats in ' +
      '1-minute buckets (kept 24 h) or 15-minute buckets (kept 30 days), oldest first; readable with `nodes.read` like ' +
      'the node itself (project controllers and runs too)',
    tags: ['nodes'],
    scopes: [O, C, R],
    params: NodeParams,
    query: NodeHistoryQuery,
    response: NodeHistory,
  },
  getNodeInventory: {
    method: 'GET',
    path: '/nodes/:id/inventory',
    summary: "The node's last inventory report: containers, images, volumes, networks (managed and unmanaged)",
    tags: ['nodes'],
    scopes: [O, CG],
    params: NodeParams,
    response: NodeInventoryView,
  },
  getContainerLogs: {
    method: 'GET',
    path: '/nodes/:id/containers/:container/logs',
    summary:
      "A container's last log lines (run tokens: only their run's containers); `follow=true` streams them as text/plain until the container stops",
    tags: ['nodes'],
    scopes: [O, C, R],
    params: ContainerParams,
    query: ContainerLogsQuery,
    response: DockerActionResult,
  },
  inspectContainer: {
    method: 'GET',
    path: '/nodes/:id/containers/:container',
    summary: "Docker's inspect data of a container",
    tags: ['nodes'],
    scopes: [O, C, R],
    params: ContainerParams,
    response: DockerActionResult,
  },
  stopContainer: {
    method: 'POST',
    path: '/nodes/:id/containers/:container/stop',
    summary: 'Stop a managed container (SIGTERM, SIGKILL after 10 s)',
    tags: ['nodes'],
    scopes: [O, C, R],
    params: ContainerParams,
    response: DockerActionResult,
  },
  restartContainer: {
    method: 'POST',
    path: '/nodes/:id/containers/:container/restart',
    summary: 'Restart a managed container',
    tags: ['nodes'],
    scopes: [O, C, R],
    params: ContainerParams,
    response: DockerActionResult,
  },
  removeContainer: {
    method: 'DELETE',
    path: '/nodes/:id/containers/:container',
    summary: 'Remove a managed container (?force=true also removes a running one)',
    tags: ['nodes'],
    scopes: [O, C, R],
    params: ContainerParams,
    query: DockerRemoveQuery,
    response: DockerActionResult,
  },
  removeImage: {
    method: 'DELETE',
    path: '/nodes/:id/images/:image',
    summary:
      'Remove a managed image (?force=true even when tagged/used). Run tokens: images their run or an ended run of ' +
      'their project built through the Docker proxy',
    tags: ['nodes'],
    scopes: [O, C, R],
    params: ImageParams,
    query: DockerRemoveQuery,
    response: DockerActionResult,
  },
  removeVolume: {
    method: 'DELETE',
    path: '/nodes/:id/volumes/:volume',
    summary:
      'Remove a managed volume (?force=true even when in use). Run tokens: volumes their run or an ended run of ' +
      'their project created through the Docker proxy',
    tags: ['nodes'],
    scopes: [O, C, R],
    destructive: true,
    params: VolumeParams,
    query: DockerRemoveQuery,
    response: DockerActionResult,
  },
  wipeNodeAccounts: {
    method: 'POST',
    path: '/nodes/:id/wipe-accounts',
    summary: "Remove the node's local account logins (accounts not in use by a session; SPEC §17.30.1)",
    tags: ['nodes'],
    scopes: [O],
    params: NodeParams,
    response: NodeAccountsWiped,
  },
  updateNodeImage: {
    method: 'POST',
    path: '/nodes/:id/image-update',
    summary:
      "Update the node to the master's image, as a job node.update: the published node and run images " +
      'the master runs (never built), drain (unless force), the node replaces its own container — also a ' +
      'node cordoned for a protocol mismatch, through the update offer on its next connect — then the job waits for ' +
      "it to reconnect on the master's protocol and runs the smoke. 409 up_to_date (without force or reinstall), in_process, " +
      'not_connected, update_running, local_build (the master runs an unpublished build)',
    tags: ['nodes'],
    scopes: [O, CG],
    params: NodeParams,
    body: NodeUpdateRequest,
    response: JobAccepted,
    status: 202,
  },
  testRegistry: {
    method: 'POST',
    path: '/registry/test',
    summary:
      'Test the effective container registry through a node: login, push and pull of a tiny image; ' +
      'the result is a verdict and the three steps, never a credential',
    tags: ['nodes'],
    scopes: [O, CG],
    body: RegistryTestRequest,
    response: RegistryTestResult,
  },
  getRegistryUsage: {
    method: 'GET',
    path: '/registry/usage',
    summary:
      'What the project images take in the container registry: per project images, versions, bytes and the versions ' +
      'beyond the cleanup policy (current + previous per image), with the last cleanup job; cached 5 min, ' +
      '?refresh=true measures again',
    tags: ['nodes'],
    scopes: [O, CG],
    query: z.object({ refresh: QueryFlag.optional() }),
    response: RegistryUsage,
  },
  cleanupRegistry: {
    method: 'POST',
    path: '/registry/cleanup',
    summary:
      'Delete project image versions beyond keep (default 2: current + previous per image) as job registry.cleanup; ' +
      'keep < 2 answers 409 confirmation_required with the preview unless confirm_prune is true',
    tags: ['nodes'],
    scopes: [O, CG],
    destructive: ({ body }) => {
      const b = body as { keep?: number; dry_run?: boolean } | undefined;
      return (b?.keep ?? 2) < 2 && b?.dry_run !== true;
    },
    body: RegistryCleanupRequest,
    response: JobAccepted,
    status: 202,
  },
  nodeDiskGc: {
    method: 'POST',
    path: '/nodes/:id/gc',
    summary:
      'Disk GC on the node in the SPEC §4.7.1 order (dangling images, old run images, inactive caches, archived ' +
      'workspaces) down to a target; dry run by default',
    tags: ['nodes'],
    scopes: [O, CG],
    destructive: ({ body }) => (body as { dry_run?: boolean } | undefined)?.dry_run === false,
    params: NodeParams,
    body: NodeDiskGcRequest,
    response: NodeDiskGcResult,
  },
  nodeDockerLeftovers: {
    method: 'POST',
    path: '/nodes/:id/docker-leftovers',
    summary:
      'Docker leftovers of the node without a VibeMachine label (exited build containers, images without a name, build ' +
      'cache, anonymous volumes) with sizes; dry_run false removes the chosen kinds',
    tags: ['nodes'],
    scopes: [O, CG],
    destructive: ({ body }) => (body as { dry_run?: boolean } | undefined)?.dry_run === false,
    params: NodeParams,
    body: NodeDockerLeftoversRequest,
    response: NodeDockerLeftoversResult,
  },
  getNodeTools: {
    method: 'GET',
    path: '/nodes/:id/tools',
    summary: 'Tools in the node data dir (claude, codex, …): installed versions and current',
    tags: ['nodes'],
    scopes: [O, CG],
    params: NodeParams,
    response: NodeTools,
  },
  getNodePackages: {
    method: 'GET',
    path: '/nodes/:id/packages',
    summary:
      'Every Nix profile on one node: the shared profile and each project profile with its generation, ' +
      'installed versions, missing packages and what the last sync failed on (with log lines), and the newest sync job',
    tags: ['nodes'],
    scopes: [O, CG],
    params: NodeParams,
    response: NodeNixProfiles,
  },
  getPreviewSettings: {
    method: 'GET',
    path: '/settings/preview',
    summary:
      'Host suffix of per-run preview origins and where it comes from: config preview.host, VIBEM_PREVIEW_HOST or ' +
      'the <master ip>.sslip.io default (decision 47)',
    tags: ['system'],
    scopes: [O, CG],
    response: PreviewSettings,
  },
  checkPreviewDns: {
    method: 'POST',
    path: '/settings/preview/check-dns',
    summary:
      'Check DNS: resolve a random <name>-1.<suffix> and report whether it points at the master (docs/PREVIEW-DNS.md)',
    tags: ['system'],
    scopes: [O, CG],
    response: PreviewDnsCheck,
  },
  getToolCatalog: {
    method: 'GET',
    path: '/tools/catalog',
    summary:
      'Tools nodes can install (provider CLIs, Playwright + Chromium, MCP servers) and the master-level preinstall ' +
      'list every node installs on join (config tools.preinstall / tools.exclude)',
    tags: ['nodes'],
    scopes: [O, CG],
    response: ToolCatalog,
  },
  addCatalogEntry: {
    method: 'POST',
    path: '/tools/catalog/custom',
    summary:
      'Add or replace a custom catalog entry (a nixpkgs package under a catalog name, config tools.custom); ' +
      'selectable for the preinstall list like seed entries',
    tags: ['nodes'],
    scopes: [O, CG],
    body: ToolCatalogCustom,
    response: ToolCatalog,
  },
  removeCatalogEntry: {
    method: 'DELETE',
    path: '/tools/catalog/custom/:name',
    summary: 'Remove a custom catalog entry (and from tools.preinstall)',
    tags: ['nodes'],
    scopes: [O, CG],
    params: ToolCatalogNameParams,
    response: ToolCatalog,
  },
  getToolLatest: {
    method: 'GET',
    path: '/tools/catalog/:name/latest',
    summary:
      "The registry's newest version of a catalog tool (source tool) and when it was checked: the newer of the last " +
      'tool_update check of any node and the last Check now',
    tags: ['nodes'],
    scopes: [O, CG],
    params: ToolCatalogNameParams,
    response: ToolLatest,
  },
  checkToolLatest: {
    method: 'POST',
    path: '/tools/catalog/:name/latest',
    summary:
      "Check now: asks the npm registry for the tool's newest version at once; a failed check keeps the " +
      'older answer and says why in error. Nothing is installed',
    tags: ['nodes'],
    scopes: [O, CG],
    params: ToolCatalogNameParams,
    response: ToolLatest,
  },
  getToolList: {
    method: 'GET',
    path: '/tools/list',
    summary:
      'A tool list (SPEC §17.32.1): the global list every node has (config tools.preinstall) or ' +
      "?project= a project's own (tools.project); entries are catalog names or nix:<attr>",
    tags: ['nodes'],
    scopes: [O, C],
    query: ToolListQuery,
    response: ToolList,
  },
  editToolList: {
    method: 'POST',
    path: '/tools/list',
    summary:
      'Add or remove tools of the global list or a project list in one audited config change: catalog names, ' +
      'nixpkgs attributes or nix:<attr>; an attribute outside the catalog becomes a custom entry (owner, global ' +
      'controller) or a nix:<attr> entry (project controllers); Nix profiles follow in package_sync jobs',
    tags: ['nodes'],
    scopes: [O, C],
    body: ToolListChange,
    response: ToolList,
  },
  migrateTools: {
    method: 'POST',
    path: '/tools/migrate',
    summary:
      'Move the legacy package lists (packages.shared, packages.project) into the tool lists (SPEC §17.32.1): ' +
      'dry_run (default) returns the config diff per layer and the derived Nix profiles before/after; ' +
      'apply refuses when a profile would lose a package (409 profiles_shrink)',
    tags: ['nodes'],
    scopes: [O],
    body: ToolMigrationRequest,
    response: ToolMigration,
  },
  requestTools: {
    method: 'POST',
    path: '/tools/requests',
    summary:
      'An agent asks for tools (Nix packages) for its project: tools.agent_policy decides — listed in tools.project ' +
      'at once or after an approval inbox item (alias of POST /packages/requests)',
    tags: ['nodes'],
    scopes: [O, C, R],
    body: PackageRequest,
    response: PackageRequestResult,
  },
  getPackages: {
    method: 'GET',
    path: '/packages',
    summary:
      'Nix packages (SPEC §17.32): the shared list (or ?project= a project list), nixpkgs revision, pins, ' +
      'agent policy and what every node has of the list',
    tags: ['nodes'],
    scopes: [O, C],
    query: PackagesQuery,
    response: PackagesOverview,
  },
  searchPackages: {
    method: 'GET',
    path: '/packages/search',
    summary:
      'Search nixpkgs (the cluster revision) by attribute and description; 409 index_building with the ' +
      'nixpkgs_index job while the revision is being indexed',
    tags: ['nodes'],
    scopes: [O, C],
    query: PackageSearchQuery,
    response: PackageSearchResult,
  },
  requestPackages: {
    method: 'POST',
    path: '/packages/requests',
    summary:
      'An agent asks for packages for its project: tools.agent_policy decides — added at once (allow, catalog ' +
      'packages) or an approval inbox item (gate package_install) whose approval adds them',
    tags: ['nodes'],
    scopes: [O, C, R],
    body: PackageRequest,
    response: PackageRequestResult,
  },
  packageRequestState: {
    method: 'GET',
    path: '/packages/requests/state',
    summary:
      "Whether requested packages are installed on the requesting run's node (else every connected node), still " +
      'waiting for approval, rejected or failed',
    tags: ['nodes'],
    scopes: [O, C, R],
    query: PackageRequestStateQuery,
    response: PackageRequestState,
  },
  previewNixpkgs: {
    method: 'POST',
    path: '/packages/nixpkgs/preview',
    summary:
      "Queue a nixpkgs_preview job: version changes of every listed package between packages.nixpkgs and the channel's newest revision",
    tags: ['nodes'],
    scopes: [O, CG],
    body: NixpkgsPreviewRequest,
    response: NixpkgsPreviewAccepted,
    status: 202,
  },
  setNixpkgs: {
    method: 'POST',
    path: '/packages/nixpkgs',
    summary: 'Move the cluster to a nixpkgs commit (config packages.nixpkgs); nodes re-install in package_sync jobs',
    tags: ['nodes'],
    scopes: [O, CG],
    body: NixpkgsRevisionRequest,
    response: NixpkgsRevisionChanged,
  },
  addPackages: {
    method: 'POST',
    path: '/packages',
    summary:
      'Add packages to the shared list (config packages.shared) or a project list (packages.project); every ' +
      'connected node converges in a package_sync job',
    tags: ['nodes'],
    scopes: [O, C],
    body: PackageChangeRequest,
    response: PackageChangeResult,
  },
  removePackages: {
    method: 'POST',
    path: '/packages/remove',
    summary: 'Remove packages from the shared list or a project list; nodes drop them in package_sync jobs',
    tags: ['nodes'],
    scopes: [O, C],
    body: PackageChangeRequest,
    response: PackageChangeResult,
  },
  pinPackage: {
    method: 'POST',
    path: '/packages/pins',
    summary: 'Keep a package at a nixpkgs commit (config tools.pins), or unpin it with revision null',
    tags: ['nodes'],
    scopes: [O, CG],
    body: PackagePinRequest,
    response: PackagePins,
  },
  syncPackages: {
    method: 'POST',
    path: '/packages/sync',
    summary: 'Queue package_sync jobs now (one node or every connected node of protocol ≥ 11)',
    tags: ['nodes'],
    scopes: [O, C],
    body: PackageJobRequest,
    response: PackageJobsAccepted,
    status: 202,
  },
  gcPackages: {
    method: 'POST',
    path: '/packages/gc',
    summary: 'Queue package_gc jobs: drop old profile generations and collect unreferenced Nix store paths',
    tags: ['nodes'],
    scopes: [O, CG],
    destructive: true,
    body: PackageJobRequest,
    response: PackageJobsAccepted,
    status: 202,
  },
  checkNodeTools: {
    method: 'POST',
    path: '/nodes/:id/tools/check',
    summary:
      'Queue a tool_update job for the node now: compare each tool with the registry and act on tools.policy ' +
      '(auto installs, notify asks in the inbox)',
    tags: ['nodes'],
    scopes: [O, CG],
    params: NodeParams,
    response: JobAccepted,
    status: 202,
  },
  updateNodePackages: {
    method: 'POST',
    path: '/nodes/:id/packages/update',
    summary:
      'Update packages on the node: a packages_update job — catalog tools to their latest versions ' +
      '(smoke-tested) and the Nix profiles converged to the cluster revision; OS packages are only listed',
    tags: ['nodes'],
    scopes: [O, CG],
    params: NodeParams,
    body: PackagesUpdateRequest,
    response: JobAccepted,
    status: 202,
  },
  updateAllNodePackages: {
    method: 'POST',
    path: '/nodes/packages/update',
    summary: 'Update packages on every connected ready node: one packages_update job per node',
    tags: ['nodes'],
    scopes: [O, CG],
    body: PackagesUpdateRequest,
    response: UpdatesApplied,
    status: 202,
  },
  getHeldToolUpdates: {
    method: 'GET',
    path: '/updates/tools',
    summary:
      'Held tool updates: per tool and offered version the nodes whose newest check found it (policy ' +
      'notify), without versions skipped in tools.skip — the Tools tab\'s "Updates waiting for you" row',
    tags: ['nodes'],
    scopes: [O, CG],
    response: HeldToolUpdates,
  },
  applyUpdates: {
    method: 'POST',
    path: '/updates/apply',
    summary:
      '"Update all" of the updates digest: queue a tool_update job with apply for every node the digest ' +
      'offers tool versions on — offered versions are installed like policy auto (smoke-tested); OS updates stay manual',
    tags: ['nodes'],
    scopes: [O, CG],
    response: UpdatesApplied,
    status: 202,
  },
  updateNodeTool: {
    method: 'POST',
    path: '/nodes/:id/tools/:name/update',
    summary:
      'Install a tool version (default: latest) on the node, smoke-test it and make it current; sessions keep their ' +
      'version',
    tags: ['nodes'],
    scopes: [O, CG],
    params: NodeToolParams,
    body: NodeToolChangeRequest,
    response: NodeToolChange,
  },
  rollbackNodeTool: {
    method: 'POST',
    path: '/nodes/:id/tools/:name/rollback',
    summary: 'Make an installed older tool version current again (default: the newest older one)',
    tags: ['nodes'],
    scopes: [O, CG],
    params: NodeToolParams,
    body: NodeToolChangeRequest,
    response: NodeToolChange,
  },
  getNodeDevices: {
    method: 'GET',
    path: '/nodes/:id/devices',
    summary: 'Devices of a node: discovered over sysfs, with the owner settings (SPEC §4.8)',
    tags: ['nodes'],
    scopes: [O, CG],
    params: NodeParams,
    response: z.object({ items: z.array(Device) }),
  },
  patchNodeDevice: {
    method: 'PATCH',
    path: '/nodes/:id/devices/:dev',
    summary: 'Name a device and set expose / exclusive / protect / projects (owner)',
    tags: ['nodes'],
    scopes: [O, CG],
    params: NodeParams.extend({
      dev: described(z.string().min(1).max(100), 'Device ULID, label (case-insensitive) or kind when unique'),
    }),
    body: DevicePatch,
    ifMatch: true,
    response: Device,
  },
  getTestDevices: {
    method: 'GET',
    path: '/test-devices',
    summary:
      'Test devices with their state and who holds them; runs and project controllers see those of their project (SPEC §4.8)',
    tags: ['nodes'],
    scopes: [O, C, R],
    response: z.object({ items: z.array(TestDeviceView) }),
  },
  getFoundTestDevices: {
    method: 'GET',
    path: '/test-devices/found',
    summary:
      'Devices nodes found over USB and on their network that are not registered yet; each is ready to be added (SPEC §4.8)',
    tags: ['nodes'],
    scopes: [O, CG],
    response: z.object({ items: z.array(TestDeviceProposal) }),
  },
  createTestDevice: {
    method: 'POST',
    path: '/test-devices',
    summary:
      'Register a test device: connection (SSH, ADB, attached to a node), credential, labels, allowed projects, notes',
    tags: ['nodes'],
    scopes: [O, CG],
    body: TestDeviceCreate,
    response: TestDeviceView,
    status: 201,
  },
  updateTestDevice: {
    method: 'PATCH',
    path: '/test-devices/:dev',
    summary: 'Change a test device',
    tags: ['nodes'],
    scopes: [O, CG],
    params: TestDeviceParams,
    body: TestDevicePatch,
    ifMatch: true,
    response: TestDeviceView,
  },
  deleteTestDevice: {
    method: 'DELETE',
    path: '/test-devices/:dev',
    summary: 'Remove a test device (409 while a run holds it)',
    tags: ['nodes'],
    scopes: [O, CG],
    destructive: true,
    params: TestDeviceParams,
    response: OkResponse,
  },
  useTestDevice: {
    method: 'POST',
    path: '/test-devices/:dev/use',
    summary: 'Mark a test device as in use by the owner (optionally until a time) or free it again',
    tags: ['nodes'],
    scopes: [O, CG],
    params: TestDeviceParams,
    body: TestDeviceUse,
    response: TestDeviceView,
  },
  takeTestDevice: {
    method: 'POST',
    path: '/test-devices/:dev/take',
    summary: 'Take a test device for the calling run, exclusively until it ends or releases it (409 with why)',
    tags: ['nodes'],
    scopes: [R],
    params: TestDeviceParams,
    response: TestDeviceView,
  },
  releaseTestDevice: {
    method: 'POST',
    path: '/test-devices/:dev/release',
    summary: 'Give back a test device the calling run holds',
    tags: ['nodes'],
    scopes: [R],
    params: TestDeviceParams,
    response: TestDeviceView,
  },
  getTestDeviceConnection: {
    method: 'GET',
    path: '/test-devices/:dev/connection',
    summary:
      'How to reach a test device (address, adb serial or device node) and its credential, only for the run holding it',
    tags: ['nodes'],
    scopes: [R],
    params: TestDeviceParams,
    response: TestDeviceAccess,
  },
  reportTestDevice: {
    method: 'POST',
    path: '/test-devices/:dev/facts',
    summary: 'What the run holding a test device read from it: model, OS, architecture, screen, battery, free space',
    tags: ['nodes'],
    scopes: [R],
    params: TestDeviceParams,
    body: TestDeviceFacts,
    response: TestDeviceView,
  },
  authorizeTestDevice: {
    method: 'POST',
    path: '/test-devices/:dev/authorize',
    summary:
      'Have an Android device over Wi-Fi accept the ADB key: with its pairing code, or by the question on its screen',
    tags: ['nodes'],
    scopes: [O, CG],
    params: TestDeviceParams,
    body: TestDeviceAuthorize,
    response: TestDeviceView,
  },
  patchNode: {
    method: 'PATCH',
    path: '/nodes/:id',
    summary:
      'Change node settings: labels, taints, capacity, work windows, resources (allocatable/reserve/per-run max)',
    tags: ['nodes'],
    scopes: [O, CG],
    params: NodeParams,
    body: NodePatch,
    ifMatch: true,
    response: Node,
  },
  cordonNode: {
    method: 'POST',
    path: '/nodes/:id/cordon',
    summary: 'Cordon a node: it takes no new runs, active runs go on; only the owner or the global controller lifts it',
    tags: ['nodes'],
    scopes: [O, CG],
    params: NodeParams,
    response: Node,
  },
  uncordonNode: {
    method: 'POST',
    path: '/nodes/:id/uncordon',
    summary:
      'Uncordon a node, whatever cordoned it (owner, protocol mismatch, an update, a drain): it takes runs again',
    tags: ['nodes'],
    scopes: [O, CG],
    params: NodeParams,
    response: Node,
  },
  drainNode: {
    method: 'POST',
    path: '/nodes/:id/drain',
    summary:
      'Drain a node: no new runs and its active runs finish — `draining` until they ended, then `cordoned` ' +
      '(`cordon_reason: drain`) until uncordoned. `finish=1` also asks each running task run ' +
      'on it to "Finish and stop": finish its current task, take no new one, end',
    tags: ['nodes'],
    scopes: [O, CG],
    params: NodeParams,
    query: z.object({ finish: QueryFlag.optional() }),
    response: Node,
  },
  getTestMachines: {
    method: 'GET',
    path: '/runs/:id/test-machines',
    summary:
      "The run's node-managed test machines (privileged containers with systemd and their own dockerd), " +
      'asked from every connected node; run tokens: their own run',
    tags: ['runs'],
    scopes: [O, R],
    params: IdParams,
    response: TestMachineList,
  },
  getNodeTestMachines: {
    method: 'GET',
    path: '/nodes/:id/test-machines',
    summary:
      'The test machines on a node, of every run; a node that is not connected or could not answer is in ' +
      '`errors`. Remove one through its run: DELETE /runs/:run_id/test-machines/:tm',
    tags: ['nodes'],
    scopes: [O, CG],
    params: NodeParams,
    response: TestMachineList,
  },
  createTestMachine: {
    method: 'POST',
    path: '/runs/:id/test-machines',
    summary:
      'Create a throwaway privileged test machine for the run on a node (systemd PID 1, own dockerd, memory capped, ' +
      'removed at run end, TTL or by orphan reaping). Needs the node setting runtime.allow_test_machines ' +
      'and the project setting test_machines.enabled (both owner-only; else 403 test_machines_not_allowed); one per ' +
      'run; refused under a restricted egress policy. Run tokens: their own run',
    tags: ['runs'],
    scopes: [O, R],
    params: IdParams,
    body: TestMachineCreate,
    response: TestMachine,
    status: 201,
  },
  execTestMachine: {
    method: 'POST',
    path: '/runs/:id/test-machines/:tm/exec',
    summary:
      'Run a shell script as root inside a test machine as a job (output = job log, redacted; follow it with GET ' +
      '.../exec/:job); audited as test_machine.exec. Run tokens: their own run',
    tags: ['runs'],
    scopes: [O, R],
    params: TestMachineParams,
    body: TestMachineExecRequest,
    // JSON can expand control characters sixfold; the schema caps the script itself at 8 MiB UTF-8.
    bodyLimit: 50 * 1024 * 1024,
    response: JobAccepted,
    status: 202,
  },
  copyIntoTestMachine: {
    method: 'PUT',
    path: '/runs/:id/test-machines/:tm/files',
    summary: 'Stream a tar archive into a path of this run’s test machine; run tokens: own run only',
    tags: ['runs'],
    scopes: [O, R],
    params: TestMachineParams,
    query: TestMachineCopyQuery,
    response: TestMachineCopyResult,
    bodyLimit: 60 * 1024 * 1024,
  },
  copyOutOfTestMachine: {
    method: 'GET',
    path: '/runs/:id/test-machines/:tm/files',
    summary: 'Stream a path from this run’s test machine as a Docker tar archive; run tokens: own run only',
    tags: ['runs'],
    scopes: [O, R],
    params: TestMachineParams,
    query: TestMachineCopyQuery,
    response: TestMachineCopyResult,
  },
  getTestMachineExec: {
    method: 'GET',
    path: '/runs/:id/test-machines/:tm/exec/:job',
    summary: "A test machine script's job and its log lines after `after`; run tokens: their own run",
    tags: ['runs'],
    scopes: [O, R],
    params: TestMachineExecParams,
    query: TestMachineExecLogQuery,
    response: TestMachineExecLog,
  },
  bootstrapTestMachine: {
    method: 'POST',
    returnsSecret: true,
    path: '/runs/:id/test-machines/:tm/bootstrap',
    summary:
      "A one-time bootstrap line bound to the run's own test machine: run it inside the machine (vibem " +
      "test-machine exec); its probe is then the run's to provision itself (sessions without an agent, self-approved " +
      'plan, join token, finish); the node it joins as is tainted vibem.test-machine. Run tokens: their own run',
    tags: ['runs'],
    scopes: [O, R],
    params: TestMachineParams,
    response: ProvisionTokenCreated,
    status: 201,
  },
  removeTestMachine: {
    method: 'DELETE',
    path: '/runs/:id/test-machines/:tm',
    summary: 'Remove a test machine: its container and its Docker volume, nothing else; run tokens: their own run',
    tags: ['runs'],
    scopes: [O, R],
    params: TestMachineParams,
    response: TestMachineRemoved,
  },
  execNode: {
    method: 'POST',
    path: '/nodes/:id/exec',
    summary:
      "Run a shell command on a node as a job (output = job log, redacted): as node (default) = the node's own user, no " +
      'root; as host = root on the machine, only where the owner set runtime.allow_host_exec',
    tags: ['nodes'],
    scopes: [O, CG],
    // Root on a machine: every controller call needs the owner's approval (task VM-347).
    destructive: ({ body }) => (body as { as?: string } | undefined)?.as === 'host',
    params: NodeParams,
    body: NodeExecRequest,
    response: JobAccepted,
    status: 202,
  },
  addNodeMount: {
    method: 'POST',
    path: '/nodes/:id/mounts',
    summary:
      'Add an automatic mount: a host path of the node passed into runs of its scope (ro by default; a controller needs the owner to confirm rw)',
    tags: ['nodes'],
    scopes: [O, CG],
    destructive: ({ body }) => (body as { mode?: string } | undefined)?.mode === 'rw',
    params: NodeParams,
    body: NodeMountInput,
    response: Node,
    status: 201,
  },
  deleteNode: {
    method: 'DELETE',
    path: '/nodes/:id',
    summary:
      'Remove a joined node: its token is revoked and its record deleted; the machine keeps its data, ' +
      'unless `wipe`: the node then stops its runs, deletes its data dir and removes its own container',
    tags: ['nodes'],
    scopes: [O, CG, R],
    destructive: true,
    params: NodeParams,
    query: z.object({ wipe: QueryFlag.optional() }),
    ifMatch: true,
    response: z.object({
      id: z.string(),
      name: z.string(),
      removed: z.literal(true),
      /** The node accepted the wipe (task VM-275); false = its data stays (not asked, offline, older or built in). */
      wiped: z.boolean(),
      /** What the node is wiping, when it does. */
      wipe: NodeRemoveResult.optional(),
      /** What stays and why (`pi-1 is offline: its data stays on the machine`, a native service unit to disable). */
      notes: z.array(z.string()),
    }),
  },
  removeNodeMount: {
    method: 'DELETE',
    path: '/nodes/:id/mounts/:mount',
    summary: 'Remove an automatic mount of the node',
    tags: ['nodes'],
    scopes: [O, CG],
    params: NodeParams.extend({
      mount: described(z.string().min(1).max(1000), 'Mount id (m1), target or source path'),
    }),
    response: Node,
  },
  setNodeEnv: {
    method: 'PUT',
    path: '/nodes/:id/env/:name',
    summary: 'Set an env var the node passes into runs of its scope: a value or a vault secret reference',
    tags: ['nodes'],
    scopes: [O, CG],
    params: NodeParams.extend({ name: described(z.string().min(1).max(128), 'Env var name') }),
    body: NodeEnvInput,
    response: Node,
  },
  unsetNodeEnv: {
    method: 'DELETE',
    path: '/nodes/:id/env/:name',
    summary: 'Remove an env var of the node',
    tags: ['nodes'],
    scopes: [O, CG],
    params: NodeParams.extend({ name: described(z.string().min(1).max(128), 'Env var name') }),
    response: Node,
  },
  createNodeJoinToken: {
    method: 'POST',
    returnsSecret: true,
    path: '/nodes/tokens',
    summary:
      'Create a single-use node join token (with the internal CA fingerprint to pin). The global controller gets no ' +
      'value: the token and the join line go to an owner-only inbox item',
    tags: ['nodes'],
    scopes: [O, CG],
    body: NodeJoinTokenCreate,
    response: NodeJoinTokenResult,
    status: 201,
  },
  createProvisionToken: {
    method: 'POST',
    returnsSecret: true,
    path: '/nodes/provision-tokens',
    summary:
      'Create a one-time provisioning token for the autonomous bootstrap line (SPEC §17.36; 1 h, single use; 409 ' +
      'without node TLS). The global controller gets no value: the line goes to an owner-only inbox item',
    tags: ['nodes'],
    scopes: [O, CG],
    body: ProvisionTokenCreate,
    response: ProvisionTokenResult,
    status: 201,
  },
  registerProbe: {
    method: 'POST',
    returnsSecret: true,
    path: '/probes/register',
    summary: 'A provisioning probe registers with its one-time provisioning token (SPEC §17.36; secret once)',
    tags: ['nodes'],
    // Public: the provisioning token in the body is the credential (single use).
    scopes: [PUBLIC],
    body: ProbeRegisterRequest,
    response: ProbeRegistered,
    status: 201,
  },
  listProbes: {
    method: 'GET',
    path: '/probes',
    summary: 'Provisioning probes: machines being added autonomously, their inventory and open sessions',
    tags: ['nodes'],
    scopes: [O],
    query: listQuery({ status: 'string', created_at: 'time' }),
    response: listOf(Probe),
  },
  deleteProbe: {
    method: 'DELETE',
    path: '/probes/:id',
    summary:
      'Owner removes a machine being added: cancels and deletes its provisioning sessions, revokes the probe; `undo` first runs the rollback of every executed step and uninstalls the probe on the (online) machine',
    tags: ['nodes'],
    scopes: [O],
    params: IdParams,
    query: z.object({ undo: QueryFlag.optional() }),
    response: ProbeRemoved,
  },
  deleteProvision: {
    method: 'DELETE',
    path: '/provisions/:id',
    summary: 'Owner deletes an ended provisioning session (done, failed or cancelled)',
    tags: ['nodes'],
    scopes: [O],
    params: IdParams,
    response: OkResponse,
  },
  clearProvisions: {
    method: 'POST',
    path: '/provisions/clear',
    summary: 'Owner deletes every ended provisioning session (cancelled and failed)',
    tags: ['nodes'],
    scopes: [O],
    body: z.object({}).strict(),
    response: ProvisionsCleared,
  },
  createProvision: {
    method: 'POST',
    path: '/provisions',
    summary: 'Start a provisioning session on a probe (SPEC §17.36): opens the probe for its root commands',
    tags: ['nodes'],
    scopes: [O, R],
    body: ProvisionSessionCreate,
    response: ProvisionSession,
    status: 201,
  },
  listProvisions: {
    method: 'GET',
    path: '/provisions',
    summary: 'Provisioning sessions (newest first)',
    tags: ['nodes'],
    scopes: [O],
    query: listQuery({ status: 'string', probe_id: 'string', created_at: 'time' }),
    response: listOf(ProvisionSession),
  },
  getProvision: {
    method: 'GET',
    path: '/provisions/:id',
    summary: "A provisioning session with the probe's inventory (owner, or the session's own agent run)",
    tags: ['nodes'],
    scopes: [O, R],
    params: IdParams,
    response: ProvisionSessionDetail,
  },
  proposeProvisionPlan: {
    method: 'POST',
    path: '/provisions/:id/plan',
    summary: "The session's agent proposes (or revises) the plan; the session waits for the owner's approval",
    tags: ['nodes'],
    scopes: [O, R],
    params: IdParams,
    body: ProvisionPlanPropose,
    response: ProvisionSession,
  },
  approveProvision: {
    method: 'POST',
    path: '/provisions/:id/approve',
    summary: 'Owner approves the plan and, by id, the dangerous steps (network/disk/kernel need their own approval)',
    tags: ['nodes'],
    scopes: [O, R],
    params: IdParams,
    body: ProvisionApprove,
    response: ProvisionSession,
  },
  rejectProvision: {
    method: 'POST',
    path: '/provisions/:id/reject',
    summary: 'Owner rejects the proposed plan with a note; the agent revises it',
    tags: ['nodes'],
    scopes: [O],
    params: IdParams,
    body: ProvisionReject,
    response: ProvisionSession,
  },
  retryProvisionStep: {
    method: 'POST',
    path: '/provisions/:id/steps/:step/retry',
    summary: 'Owner approves running a failed step again, or reopens a done one; the agent is told to run it again',
    tags: ['nodes'],
    scopes: [O, R],
    params: z.object({ id: Ulid, step: z.string().max(20) }),
    response: ProvisionSession,
  },
  updateProvisionStep: {
    method: 'POST',
    path: '/provisions/:id/steps/:step',
    summary: "The agent reports a step's progress (running, done, failed, skipped)",
    tags: ['nodes'],
    scopes: [O, R],
    params: z.object({ id: Ulid, step: z.string().max(20) }),
    body: ProvisionStepUpdate,
    response: ProvisionSession,
  },
  execProvision: {
    method: 'POST',
    path: '/provisions/:id/exec',
    summary:
      'A root command on the machine through the probe (inspection before approval, else inside an approved step; the safety guard refuses network/disk/kernel commands outside a step approved for them)',
    tags: ['nodes'],
    scopes: [O, R],
    params: IdParams,
    body: ProvisionExec,
    response: ProvisionExecResult,
  },
  finishProvision: {
    method: 'POST',
    path: '/provisions/:id/finish',
    summary: 'The agent marks the machine joining, or ends the session done/failed with its report',
    tags: ['nodes'],
    scopes: [O, R],
    params: IdParams,
    body: ProvisionFinish,
    response: ProvisionSession,
  },
  startProvisionAgent: {
    method: 'POST',
    path: '/provisions/:id/agent',
    summary: "Owner (re)starts the session's provisioning agent when it has none running",
    tags: ['nodes'],
    scopes: [O],
    params: IdParams,
    body: ProvisionAgentStart,
    response: ProvisionSession,
  },
  createProvisionJoinToken: {
    method: 'POST',
    returnsSecret: true,
    path: '/provisions/:id/join-token',
    summary:
      'The agent gets a single-use node join token and the script that starts the node service on the machine (after approval)',
    tags: ['nodes'],
    scopes: [O, R],
    params: IdParams,
    body: ProvisionJoinTokenRequest,
    response: ProvisionJoinToken,
    status: 201,
  },
  joinProvision: {
    method: 'POST',
    path: '/provisions/:id/join',
    summary:
      'The master mints the node join token and runs the node-service script inside an approved step; the step is done once the node connected (the token never reaches the agent)',
    tags: ['nodes'],
    scopes: [O, R],
    params: IdParams,
    body: ProvisionJoin,
    response: ProvisionJoinResult,
  },
  cancelProvision: {
    method: 'POST',
    path: '/provisions/:id/cancel',
    summary: 'Owner cancels the session (the probe stops accepting its commands)',
    tags: ['nodes'],
    scopes: [O, R],
    params: IdParams,
    response: ProvisionSession,
  },
  getNodeCa: {
    method: 'GET',
    path: '/nodes/ca',
    summary: 'The internal CA certificate of the node channel; 404 without TLS',
    tags: ['nodes'],
    // Public: a joining node fetches it and checks it against the fingerprint of its join token.
    scopes: [PUBLIC],
    response: NodeCa,
  },
  joinNode: {
    method: 'POST',
    returnsSecret: true,
    path: '/nodes/join',
    summary: 'Join a node with a join token (returns the node token once)',
    tags: ['nodes'],
    // The join token travels in the body (API.md); the master checks it.
    scopes: [PUBLIC],
    body: NodeJoinRequest,
    response: NodeJoined,
    status: 201,
  },
  listAccounts: {
    method: 'GET',
    path: '/accounts',
    summary: 'List accounts',
    tags: ['accounts'],
    scopes: [O, CG],
    query: listQuery({ provider: 'enum', name: 'string', kind: 'enum', state: 'enum', priority: 'number' }),
    response: listOf(Account),
  },
  getProviderModels: {
    method: 'GET',
    path: '/provider-models',
    summary: "Claude models read daily from Anthropic's Models API with an API-key account; empty without one",
    tags: ['accounts'],
    scopes: [O, CG],
    response: ProviderModelList,
  },
  createAccount: {
    method: 'POST',
    path: '/accounts',
    deprecated: integrationAlias('POST /integrations', '/integrations'),
    summary: 'Register an account (vault secret or node-local login; SPEC §4.9, §17.30.1)',
    tags: ['accounts'],
    scopes: [O],
    body: AccountCreate,
    response: Account,
    status: 201,
  },
  getAccount: {
    method: 'GET',
    path: '/accounts/:id',
    summary: 'Get an account',
    tags: ['accounts'],
    scopes: [O, CG],
    params: AccountParams,
    response: Account,
  },
  updateAccount: {
    method: 'PATCH',
    path: '/accounts/:id',
    summary: 'Update an account (name, priority, allowed projects, secret; state back to ok)',
    tags: ['accounts'],
    scopes: [O, CG],
    params: AccountParams,
    body: AccountPatch,
    ifMatch: true,
    response: Account,
  },
  deleteAccount: {
    method: 'DELETE',
    path: '/accounts/:id',
    deprecated: integrationAlias('DELETE /integrations/:ref', '/integrations/:ref'),
    summary: 'Delete an account (its runs keep account_id = null)',
    tags: ['accounts'],
    scopes: [O],
    params: AccountParams,
    ifMatch: true,
    response: OkResponse,
  },
  loginAccount: {
    method: 'POST',
    path: '/accounts/:id/login',
    summary:
      'Start the device login of a node account on a node (Codex): returns the URL and one-time code; the login ' +
      'finishes on the node when the owner confirms',
    tags: ['accounts'],
    scopes: [O],
    params: AccountParams,
    body: AccountLoginRequest,
    response: AccountLoginPrompt,
  },
  refreshAccountLimits: {
    method: 'POST',
    path: '/accounts/:id/refresh-limits',
    summary:
      'Refresh the account\'s provider-reported limits with one tiny call (cheapest model, low effort, "reply OK") ' +
      'on a node; waits for the answer',
    tags: ['accounts'],
    scopes: [O],
    params: AccountParams,
    body: AccountRefreshRequest,
    response: AccountRefreshResult,
  },
  checkAccountLogin: {
    method: 'POST',
    path: '/accounts/:id/check-login',
    summary:
      "Check the account's logins now: the vault credential and each connected node holding it, with calls " +
      'that spend no limits; a refused login turns invalid with its re-login item. 409 (reason `busy`) while one runs',
    tags: ['accounts'],
    scopes: [O],
    params: AccountParams,
    response: AccountLoginCheckResult,
  },
  startSetupToken: {
    method: 'POST',
    path: '/accounts/setup-token',
    summary:
      'Claude "Log in here": run `claude setup-token` on a node and return its sign-in URL; finish with the code',
    tags: ['accounts'],
    scopes: [O],
    body: SetupTokenStart,
    response: SetupTokenPrompt,
  },
  finishSetupToken: {
    method: 'POST',
    path: '/accounts/setup-token/:login_id',
    summary:
      'Finish a Claude "Log in here" with the pasted code: the token goes straight into the vault of a new or an ' +
      'existing Claude account',
    tags: ['accounts'],
    scopes: [O],
    params: SetupTokenParams,
    body: SetupTokenFinish,
    response: Account,
  },
  cancelSetupToken: {
    method: 'DELETE',
    path: '/accounts/setup-token/:login_id',
    summary: 'Stop a pending Claude "Log in here"',
    tags: ['accounts'],
    scopes: [O],
    params: SetupTokenParams,
    response: OkResponse,
  },

  // ── API tokens ────────────────────────────────────────────────────────────
  listTokens: {
    method: 'GET',
    path: '/tokens',
    summary: 'List API tokens (metadata only)',
    tags: ['tokens'],
    scopes: [O],
    query: listQuery({ name: 'string', scope: 'string', created_at: 'time', expires_at: 'time', last_used_at: 'time' }),
    response: listOf(ApiToken),
  },
  createToken: {
    method: 'POST',
    returnsSecret: true,
    path: '/tokens',
    summary: 'Create an API token; the secret is returned once',
    tags: ['tokens'],
    scopes: [O],
    body: ApiTokenCreate,
    response: ApiTokenCreated,
    status: 201,
  },
  patchToken: {
    method: 'PATCH',
    path: '/tokens/:id',
    summary: 'Rename an API token (display name only; If-Match)',
    tags: ['tokens'],
    scopes: [O],
    params: IdParams,
    body: ApiTokenPatch,
    ifMatch: true,
    response: ApiToken,
  },
  deleteToken: {
    method: 'DELETE',
    path: '/tokens/:id',
    summary: 'Revoke an API token',
    tags: ['tokens'],
    scopes: [O],
    params: IdParams,
    ifMatch: true,
    response: OkResponse,
  },

  // ── Secrets vault ─────────────────────────────────────────────────────────
  listSecrets: {
    method: 'GET',
    path: '/secrets',
    summary: 'List secrets (metadata only; values are write-only)',
    tags: ['secrets'],
    scopes: [O],
    query: listQuery({ name: 'string', project_ids: 'array', created_at: 'time', updated_at: 'time' }),
    response: listOf(Secret),
  },
  putSecret: {
    method: 'POST',
    path: '/secrets',
    summary: 'Create or replace a secret',
    tags: ['secrets'],
    scopes: [O],
    body: SecretPut,
    ifMatch: true,
    response: Secret,
    status: 201,
  },
  patchSecret: {
    method: 'PATCH',
    path: '/secrets/:name',
    summary:
      'Rename a secret (If-Match): every reference follows in one transaction, or 409 lists the users it cannot rewrite; a former name resolves',
    tags: ['secrets'],
    scopes: [O],
    params: SecretParams,
    body: SecretPatch,
    ifMatch: true,
    response: Secret,
  },
  generateSshKey: {
    method: 'POST',
    path: '/secrets/ssh-key',
    summary:
      'Generate an ed25519 SSH key pair: the private key goes to the vault, the answer has the public key to add on the remote',
    tags: ['secrets'],
    scopes: [O],
    body: SshKeyGenerate,
    response: SshKeyGenerated,
    status: 201,
  },
  deleteSecret: {
    method: 'DELETE',
    path: '/secrets/:name',
    summary: 'Delete a secret',
    tags: ['secrets'],
    scopes: [O],
    params: SecretParams,
    ifMatch: true,
    response: OkResponse,
  },
  cleanupSecrets: {
    method: 'POST',
    path: '/secrets/cleanup',
    summary: 'Delete auto-created secrets (pasted values) that nothing references any more; `dry_run` only lists them',
    tags: ['secrets'],
    scopes: [O],
    body: SecretCleanup,
    response: UnusedSecrets,
  },
  exportSecrets: {
    method: 'POST',
    path: '/secrets/export',
    summary:
      'Export every vault secret (names, values, project scopes) into one file encrypted with a key derived from ' +
      '`passphrase` (scrypt + AES-256-GCM), to move them to a new master; owner only, never opened to ' +
      'controllers; event `secret.exported`',
    tags: ['secrets'],
    scopes: [O],
    body: SecretsExportRequest,
    response: SecretsExportResult,
    returnsSecret: true,
  },
  importSecrets: {
    method: 'POST',
    path: '/secrets/import',
    summary:
      'Import a secrets file of `POST /secrets/export` with its passphrase: existing names are skipped unless ' +
      '`replace`, projects are matched by slug then id (missing ones reported), `dry_run` only plans; owner only; ' +
      'event `secret.imported`',
    tags: ['secrets'],
    scopes: [O],
    body: SecretsImportRequest,
    response: SecretsImportResult,
    bodyLimit: 16 * 1024 * 1024,
  },
  getPreferences: {
    method: 'GET',
    path: '/preferences',
    summary:
      "The owner's preferences synced across devices (SPEC §17.39): pinned sidebar projects in order " +
      '(archived and trashed projects left out)',
    tags: ['preferences'],
    scopes: [O],
    response: OwnerPreferences,
  },
  patchPreferences: {
    method: 'PATCH',
    path: '/preferences',
    summary:
      'Change owner preferences: `pinned_projects` = the whole new list (ids or slugs, in order; unknown, archived, ' +
      'trashed or internal projects → 400); If-Match optional; event `preferences.changed`',
    tags: ['preferences'],
    scopes: [O],
    body: OwnerPreferencesPatch,
    ifMatch: true,
    response: OwnerPreferences,
  },
  getPushKey: {
    method: 'GET',
    path: '/push/key',
    summary: "Web Push: the master's VAPID public key, for `pushManager.subscribe`",
    tags: ['push'],
    scopes: [O],
    response: PushKey,
  },
  subscribePush: {
    method: 'POST',
    path: '/push/subscribe',
    summary: 'Register this browser for Web Push `{endpoint, keys {p256dh, auth}, label?}` (same endpoint = replaced)',
    tags: ['push'],
    scopes: [O],
    body: PushSubscribeRequest,
    response: PushSubscription,
    status: 201,
  },
  listPushSubscriptions: {
    method: 'GET',
    path: '/push/subscriptions',
    summary: 'Browsers and devices that get Web Push notifications',
    tags: ['push'],
    scopes: [O],
    query: listQuery({ label: 'string', created_at: 'time' }),
    response: listOf(PushSubscription),
  },
  deletePushSubscription: {
    method: 'DELETE',
    path: '/push/subscriptions/:id',
    summary: 'Stop Web Push to one device',
    tags: ['push'],
    scopes: [O],
    params: z.object({ id: Ulid }),
    response: OkResponse,
  },
  testPush: {
    method: 'POST',
    path: '/push/test',
    summary: 'Send a test notification to one subscription (`id`) or all; gone subscriptions are removed',
    tags: ['push'],
    scopes: [O],
    body: PushTestRequest,
    response: PushSendResult,
  },
  testTelegram: {
    method: 'POST',
    path: '/notifications/telegram/test',
    summary: 'Send a test message through the Telegram bot: `{ok, error}`',
    tags: ['push'],
    scopes: [O],
    response: TelegramTestResult,
  },
  testNtfy: {
    method: 'POST',
    path: '/notifications/ntfy/test',
    summary: 'Publish a test notification to the ntfy topic: `{ok, error}`',
    tags: ['push'],
    scopes: [O],
    response: TelegramTestResult,
  },
  testDiscord: {
    method: 'POST',
    path: '/notifications/discord/test',
    summary: 'Post a test notification to the Discord channel: `{ok, error}`',
    tags: ['push'],
    scopes: [O],
    response: TelegramTestResult,
  },
  testSlack: {
    method: 'POST',
    path: '/notifications/slack/test',
    summary: 'Post a test notification to the Slack channel: `{ok, error}`',
    tags: ['push'],
    scopes: [O],
    response: TelegramTestResult,
  },
  testMatrix: {
    method: 'POST',
    path: '/notifications/matrix/test',
    summary: 'Post a test notification to the Matrix room: `{ok, error}`',
    tags: ['push'],
    scopes: [O],
    response: TelegramTestResult,
  },
  testSmtp: {
    method: 'POST',
    path: '/notifications/smtp/test',
    summary: 'Send a test email to the recipients: `{ok, error}`',
    tags: ['push'],
    scopes: [O],
    response: TelegramTestResult,
  },
  testWebhook: {
    method: 'POST',
    path: '/notifications/webhook/test',
    summary: 'Post a signed test notification to the webhook receiver: `{ok, error}`',
    tags: ['push'],
    scopes: [O],
    response: TelegramTestResult,
  },
  answerByLink: {
    method: 'POST',
    path: '/notifications/answer/:token',
    summary:
      'Answer an inbox item from an ntfy button: the signed, expiring token names the item and option; ' +
      'it works once (the item is answered afterwards); approvals are refused',
    tags: ['push'],
    scopes: [PUBLIC],
    params: z.object({ token: z.string().max(200) }),
    response: AnswerByLinkResult,
  },
});

/** Apart from the others: the compiler writes out each table's type, which has a size limit. */
const projectFileRoutes = defineRoutes({
  // ── Project files (SPEC §17.46, VM-3075) ───────────────────────────────────
  getProjectFiles: {
    method: 'GET',
    path: '/projects/:id/project-files',
    summary:
      "The project's files (large files outside git, read-only at /vibem/files in every run): totals, limits, one " +
      'folder (`?dir=`), the copies on the nodes and unfinished uploads',
    tags: ['project-files'],
    scopes: [O, C, R],
    params: ProjectParams,
    query: ProjectFilesQuery,
    response: ProjectFiles,
  },
  getProjectFilesManifest: {
    method: 'GET',
    path: '/projects/:id/project-files/manifest',
    summary: "Every entry of the project's files with its sha256 (nodes: projects with a run or a copy on the node)",
    tags: ['project-files'],
    scopes: [O, C, R, N],
    params: ProjectParams,
    response: ProjectFilesManifest,
  },
  getProjectFileContent: {
    method: 'GET',
    path: '/projects/:id/project-files/content/:sha256',
    summary:
      "Download one of the project's files by its sha256; `Range: bytes=<from>-` continues a download (nodes: projects " +
      'with a run or a copy on the node)',
    tags: ['project-files'],
    scopes: [O, C, R, N],
    params: ProjectFileContentParams,
    query: ProjectFileContentQuery,
    response: z.string().describe('binary content'),
  },
  addProjectFiles: {
    method: 'POST',
    path: '/projects/:id/project-files',
    summary:
      'Add files, folders and links (an existing file of the same path is replaced). Answers per entry `done`, or ' +
      '`upload` with where to send the content; announcing the same file again continues its upload. Refused with 413 ' +
      'when it passes `project_files.max_gb` or would not fit on the disk',
    tags: ['project-files'],
    scopes: [O, C],
    params: ProjectParams,
    body: ProjectFilesAdd,
    response: ProjectFilesAdded,
  },
  uploadProjectFile: {
    method: 'PUT',
    path: '/projects/:id/project-files/uploads/:upload',
    summary:
      'Send content of an announced file: the raw body goes to `offset` (409 `offset_mismatch` names the right one). ' +
      'What arrived before a broken connection is kept; the last byte completes and checks the file',
    tags: ['project-files'],
    scopes: [O, C],
    params: ProjectFileUploadParams,
    query: ProjectFileUploadQuery,
    response: ProjectFileUploadResult,
  },
  cancelProjectFileUpload: {
    method: 'DELETE',
    path: '/projects/:id/project-files/uploads/:upload',
    summary: 'Give up an unfinished upload and free its space',
    tags: ['project-files'],
    scopes: [O, C],
    params: ProjectFileUploadParams,
    response: OkResponse,
  },
  removeProjectFiles: {
    method: 'DELETE',
    path: '/projects/:id/project-files',
    summary:
      "Remove a file, link or folder of the project's files (`?path=`): frees the space on the master and all nodes",
    tags: ['project-files'],
    scopes: [O, C],
    destructive: true,
    params: ProjectParams,
    query: ProjectFilesRemoveQuery,
    response: ProjectFilesRemoved,
  },
});

/** Builds (SPEC §17.47, task VM-3139). */
const buildRoutes = defineRoutes({
  listBuilds: {
    method: 'GET',
    path: '/builds',
    summary: 'Builds, newest first (filter by project, package, channel; `artifact`: the builds of these files)',
    tags: ['builds'],
    scopes: [O, C, R],
    query: BuildListQuery,
    response: listOf(Build),
  },
  createBuild: {
    method: 'POST',
    path: '/builds',
    summary:
      'Record a file artifact or a registry image as a build of a named package; without `tasks` it lists the ' +
      "project's tasks merged since the package's previous build",
    tags: ['builds'],
    scopes: [O, C, R],
    body: BuildCreate,
    response: Build,
    status: 201,
  },
  getBuild: {
    method: 'GET',
    path: '/builds/:id',
    summary: 'A build with its tasks and installations',
    tags: ['builds'],
    scopes: [O, C, R],
    params: IdParams,
    response: Build,
  },
  updateBuild: {
    method: 'PATCH',
    path: '/builds/:id',
    summary:
      "Change a build's test state, channel or notes, or recommend it (takes the mark from its channel's previous one)",
    tags: ['builds'],
    scopes: [O, C, R],
    params: IdParams,
    ifMatch: true,
    body: BuildPatch,
    response: Build,
  },
  addBuildInstall: {
    method: 'POST',
    path: '/builds/:id/installs',
    summary: 'Record that a build was installed on a test device, node, server, deploy target or anything else',
    tags: ['builds'],
    scopes: [O, C, R],
    params: IdParams,
    body: BuildInstallCreate,
    response: Build,
    status: 201,
  },
  deleteBuild: {
    method: 'DELETE',
    path: '/builds/:id',
    summary: "Remove a build's record (its file stays an artifact)",
    tags: ['builds'],
    scopes: [O, C],
    params: IdParams,
    ifMatch: true,
    response: OkResponse,
  },
});

const operationIds = [coreRoutes, taskRoutes, restRoutes, nodeRoutes, projectFileRoutes, buildRoutes].flatMap((part) =>
  Object.keys(part),
);
for (const [i, id] of operationIds.entries()) {
  if (operationIds.indexOf(id) !== i) throw new Error(`duplicate route operation id: ${id}`);
}

export const routes: typeof coreRoutes &
  typeof taskRoutes &
  typeof restRoutes &
  typeof nodeRoutes &
  typeof projectFileRoutes &
  typeof buildRoutes = {
  ...coreRoutes,
  ...taskRoutes,
  ...restRoutes,
  ...nodeRoutes,
  ...projectFileRoutes,
  ...buildRoutes,
};

export type Routes = typeof routes;
export type OperationId = keyof Routes;

/** All routes as a list (for registration and document generation). */
export const routeList: readonly RouteDef[] = Object.values(routes);
