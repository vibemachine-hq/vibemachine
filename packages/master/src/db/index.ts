import { automationRepository } from './repositories/automations.js';
import { skillRepository } from './repositories/skills.js';
import { gitGrantRepository } from './repositories/git-grants.js';
import { gitProviderRepository } from './repositories/git-providers.js';
import { integrationRepository } from './repositories/integrations.js';
import { integrationRunTokenRepository } from './repositories/integration-run-tokens.js';
import { pipelineRunRepository } from './repositories/pipeline-runs.js';
import { pipelineRepository } from './repositories/pipelines.js';
import { openDatabase, type DatabaseHandle, type OpenDatabaseOptions } from './database.js';
import { createIdGenerator, type IdGenerator } from './ids.js';
import { accountRepository } from './repositories/accounts.js';
import { currentCorrelation } from '../observability/context.js';
import type { RepoContext } from './repositories/context.js';
import { historyRepository } from './repositories/history.js';
import { taskNotesRepository } from './repositories/task-notes.js';
import { followupRepository } from './repositories/followups.js';
import { diagnosisRepository } from './repositories/diagnoses.js';
import { runLogRepository } from './repositories/run-log.js';
import { idempotencyRepository } from './repositories/idempotency.js';
import { confirmationRepository } from './repositories/confirmations.js';
import { jobRepository } from './repositories/jobs.js';
import { inboxRepository } from './repositories/inbox.js';
import { memoryRepository } from './repositories/memory.js';
import { milestoneRepository } from './repositories/milestones.js';
import { laneRepository } from './repositories/lanes.js';
import {
  deviceRepository,
  testDeviceRepository,
  nodeLogRepository,
  nodePurgeRepository,
  nodeRepository,
  nodeSampleRepository,
} from './repositories/nodes.js';
import { masterSampleRepository } from './repositories/master-samples.js';
import { accountSampleRepository } from './repositories/account-samples.js';
import { dbSampleRepository } from './repositories/db-samples.js';
import { QueryTiming } from './timing.js';
import { masterUpdateRepository } from './repositories/master-updates.js';
import { runbookRepository } from './repositories/runbooks.js';
import { projectFileRepository } from './repositories/project-files.js';
import { projectRepository } from './repositories/projects.js';
import { promptRepository } from './repositories/prompts.js';
import { ownerRepository, sessionRepository } from './repositories/auth.js';
import { repoRepository } from './repositories/repos.js';
import { gitLinkRepository } from './repositories/git-links.js';
import { runRepository } from './repositories/runs.js';
import { mcpCatalogRepository, mcpCheckRepository, scheduleRepository } from './repositories/schedules.js';
import { pausePointRepository } from './repositories/pause-points.js';
import { cycleRepository } from './repositories/cycles.js';
import { flakyTestRepository } from './repositories/flaky-tests.js';
import { controllerPendingRepository } from './repositories/controller-pending.js';
import { controllerEventsRepository } from './repositories/controller-events.js';
import { controllerTurnInputsRepository } from './repositories/controller-turn-inputs.js';
import { controllerChatRepository } from './repositories/controller-chats.js';
import { chatRequestsRepository } from './repositories/chat-requests.js';
import { usageRepository } from './repositories/usage.js';
import { usageInsightsRepository } from './repositories/usage-insights.js';
import { cycleStatsRepository } from './repositories/cycle-stats.js';
import { artifactRepository } from './repositories/artifacts.js';
import { buildRepository } from './repositories/builds.js';
import {
  apiTokenRepository,
  configRepository,
  preferencesRepository,
  eventRepository,
  knownHostRepository,
  outboxCursorRepository,
  pushHeldRepository,
  telegramMessageRepository,
  provisionTokenRepository,
  probeRepository,
  provisionSessionRepository,
  pushSubscriptionRepository,
  secretRepository,
} from './repositories/system.js';
import { taskRepository } from './repositories/tasks.js';
import { searchRepository, transcriptIndexRepository } from './repositories/search.js';

export {
  MIGRATIONS_DIR,
  migrationState,
  openDatabase,
  runMigrations,
  type Db,
  type DatabaseHandle,
  type MigrationResult,
} from './database.js';
export { createIdGenerator, newId, type IdGenerator } from './ids.js';
export { deriveKeyPrefix, formatTaskKey, KEY_PREFIX_PATTERN, uniqueKeyPrefix } from './keys.js';
export type { RepoContext } from './repositories/context.js';
export type * from './repositories/accounts.js';
export type * from './repositories/auth.js';
export type * from './repositories/history.js';
export type * from './repositories/run-log.js';
export type * from './repositories/idempotency.js';
export type * from './repositories/confirmations.js';
export type * from './repositories/inbox.js';
export type * from './repositories/memory.js';
export type * from './repositories/milestones.js';
export type * from './repositories/lanes.js';
export type * from './repositories/followups.js';
export type * from './repositories/diagnoses.js';
export type * from './repositories/nodes.js';
export type * from './repositories/projects.js';
export type * from './repositories/prompts.js';
export type * from './repositories/search.js';
export type * from './repositories/repos.js';
export type * from './repositories/git-links.js';
export type * from './repositories/runs.js';
export type * from './repositories/schedules.js';
export type * from './repositories/system.js';
export type * from './repositories/tasks.js';

/** Typed data access for the master; routes use these instead of SQL. */
export function createRepositories(base: RepoContext) {
  const history = historyRepository(base);
  const ctx: RepoContext = { ...base, history: (input) => history.record(input) };
  return {
    history,
    projects: projectRepository(ctx),
    repos: repoRepository(ctx),
    gitLinks: gitLinkRepository(ctx),
    milestones: milestoneRepository(ctx),
    lanes: laneRepository(ctx),
    tasks: taskRepository(ctx),
    inbox: inboxRepository(ctx),
    runs: runRepository(ctx),
    runLog: runLogRepository(ctx),
    taskNotes: taskNotesRepository(ctx),
    followups: followupRepository(ctx),
    diagnoses: diagnosisRepository(ctx),
    nodes: nodeRepository(ctx),
    devices: deviceRepository(ctx),
    testDevices: testDeviceRepository(ctx),
    nodePurges: nodePurgeRepository(ctx),
    nodeLogs: nodeLogRepository(ctx),
    nodeSamples: nodeSampleRepository(ctx),
    masterSamples: masterSampleRepository(ctx),
    dbSamples: dbSampleRepository(ctx),
    accountSamples: accountSampleRepository(ctx),
    masterUpdates: masterUpdateRepository(ctx),
    accounts: accountRepository(ctx),
    memory: memoryRepository(ctx),
    search: searchRepository(ctx),
    transcriptIndex: transcriptIndexRepository(ctx),
    prompts: promptRepository(ctx),
    config: configRepository(ctx),
    preferences: preferencesRepository(ctx),
    secrets: secretRepository(ctx),
    events: eventRepository(ctx),
    pushSubscriptions: pushSubscriptionRepository(ctx),
    pushHeld: pushHeldRepository(ctx),
    telegramMessages: telegramMessageRepository(ctx),
    provisionTokens: provisionTokenRepository(ctx),
    probes: probeRepository(ctx),
    provisionSessions: provisionSessionRepository(ctx),
    apiTokens: apiTokenRepository(ctx),
    schedules: scheduleRepository(ctx),
    pausePoints: pausePointRepository(ctx),
    cycles: cycleRepository(ctx),
    flakyTests: flakyTestRepository(ctx),
    controllerPending: controllerPendingRepository(ctx),
    controllerEvents: controllerEventsRepository(ctx),
    controllerTurnInputs: controllerTurnInputsRepository(ctx),
    controllerChats: controllerChatRepository(ctx),
    chatRequests: chatRequestsRepository(ctx),
    mcpCatalog: mcpCatalogRepository(ctx),
    mcpChecks: mcpCheckRepository(ctx),
    automations: automationRepository(ctx),
    pipelines: pipelineRepository(ctx),
    pipelineRuns: pipelineRunRepository(ctx),
    skills: skillRepository(ctx),
    gitProviders: gitProviderRepository(ctx),
    gitGrants: gitGrantRepository(ctx),
    integrations: integrationRepository(ctx),
    integrationRunTokens: integrationRunTokenRepository(ctx),
    owner: ownerRepository(ctx),
    sessions: sessionRepository(ctx),
    idempotency: idempotencyRepository(ctx),
    confirmations: confirmationRepository(ctx),
    outboxCursors: outboxCursorRepository(ctx),
    knownHosts: knownHostRepository(ctx),
    jobs: jobRepository(ctx),
    usage: usageRepository(ctx),
    usageInsights: usageInsightsRepository(ctx),
    cycleStats: cycleStatsRepository(ctx),
    artifacts: artifactRepository(ctx),
    builds: buildRepository(ctx),
    runbooks: runbookRepository(ctx),
    projectFiles: projectFileRepository(ctx),
  };
}

export type Repositories = ReturnType<typeof createRepositories>;

export interface MasterDatabase extends DatabaseHandle {
  repos: Repositories;
  /** Runs `fn` in one SQLite transaction (better-sqlite3 is synchronous, so `fn` must be too). */
  transaction: <T>(fn: () => T) => T;
  /** The clock the repositories stamp rows with (ms; a fake one in tests), for code comparing stored times. */
  clock?: () => number;
  /** Query timing of the connection (task VM-1136); absent when turned off (`VIBEM_DB_TIMING=0`). */
  timing?: QueryTiming;
}

export interface CreateMasterDatabaseOptions extends OpenDatabaseOptions {
  /** Clock in ms (tests). */
  clock?: () => number;
  newId?: IdGenerator;
  /** Time every statement and transaction (task VM-1136; default true). */
  timing?: boolean;
}

/** Opens the database, applies migrations and builds the repositories. */
export function createMasterDatabase(opts: CreateMasterDatabaseOptions): MasterDatabase {
  const handle = openDatabase(opts);
  const clock = opts.clock ?? Date.now;
  // Before the repositories prepare their statements: those prepared earlier (migrations) are not timed.
  const timing = opts.timing === false ? undefined : new QueryTiming(clock);
  timing?.instrument(handle.sqlite);
  const ctx: RepoContext = {
    db: handle.db,
    newId: opts.newId ?? createIdGenerator(clock),
    now: () => new Date(clock()).toISOString(),
    actor: () => currentCorrelation()?.actor ?? 'system',
  };
  return {
    ...handle,
    repos: createRepositories(ctx),
    transaction: (fn) => handle.sqlite.transaction(fn)(),
    clock,
    ...(timing ? { timing } : {}),
  };
}
