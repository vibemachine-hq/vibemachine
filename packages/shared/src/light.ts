/**
 * `@vibem/shared/light` (task 227): the zod-free part of the shared package for fast-starting clients (the `vibem`
 * CLI): the API client core (no response validation), constants and formatters. Types come from the full entry
 * (`import type … from '@vibem/shared'`, erased at runtime). Nothing imported here may load zod — guarded by
 * `light.test.ts`.
 */
export * from './client/core.js';
export * from './constants.js';
export * from './build-ident.js';
export * from './native-bundles.js';
export * from './deprecation.js';
export * from './suggest.js';
export * from './wait.js';
export * from './git-credential.js';
export * from './api/call-context.js';
export { ROUTE_MANIFEST, type RouteMeta } from './api/manifest.js';
export {
  PROJECT_ARCHIVE_PARTS,
  SETTINGS_ARCHIVE_FORMAT,
  SETTINGS_ARCHIVE_MAX_BYTES,
  SETTINGS_ARCHIVE_VERSION,
  SETTINGS_CONFIG_REFUSED,
  parseArchiveParts,
} from './schemas/archive-parts.js';
export * from './schemas/project-files-rules.js';
export { TASK_ACTIONS } from './schemas/task-actions.js';
export * from './schemas/run-profile-core.js';
export {
  OWNER_CHECK_VERIFIED_IN,
  OWNER_CHECK_VERIFIED_IN_LABELS,
  aboutMinutes,
  runPartLines,
  type OwnerCheckVerifiedIn,
} from './schemas/owner-check.js';
export { TEMPLATE_WORKSPACE_FILES } from './schemas/template-files.js';
export * from './schemas/rules.js';
export * from './test-device-text.js';
export { formatTaskNext, formatTaskNote } from './format/next.js';
export { codeChangeHint, taskRoute, taskRouteText, type TaskTypeRouting, type TaskRoute } from './format/task-route.js';
export { quoteUntrusted, untrustedTaskBlock, untrustedTitle, UNTRUSTED_RULE } from './format/untrusted.js';
export { DOCTOR_TRIGGER_TEXT, doctorCheckLines, doctorSummary, plural } from './format/doctor.js';
export { hideMarkers, packageRequestAttrs, packageRequestMarker, packageRequestText } from './format/markers.js';
export { plainText } from './format/plain-text.js';
export { formatDuration, runLogEntryLines, runLogText } from './format/run-log.js';
export * from './format/transcript-scan.js';
export { configFreeKey, configPathKeys, overrideAtPath, EXPLICIT_NULL } from './config/path.js';
export { CONFIG_SHAPE, configKeysAt, configShapeAt, type ConfigShape } from './config/shape.js';
export { expandModeDefaults, MODE_DEFAULT_GROUPS, MODE_DEFAULT_KEY } from './config/mode-defaults.js';
export { preGateCommandsSummary, preGateLine } from './config/merge-gate.js';
export * from './permissions-catalog.js';
export { createClientCore as createClient } from './client/core.js';
export { slugify, uniqueSlug, SLUG_MAX } from './format/slug.js';
export { deriveKeyPrefix, KEY_PREFIX_PATTERN, uniqueKeyPrefix } from './key-prefix.js';
export * from './format/ui-shots.js';
export { deployKeyPage, genericRemoteInfo, isSshRemoteUrl, repoSshKeyName } from './format/generic-remote.js';
export { agentBranchPatternProblem, EXAMPLE_RUN_ID, isRunBranch, runBranchName } from './format/run-branch.js';
export { reserveExplanation } from './schemas/node-reserve.js';
export {
  ACCOUNT_PLAN_PATTERN,
  currentUsageWindow,
  planLabel,
  planRatio,
  providerWindowOf,
  shownProviderWindow,
  windowCapacity,
} from './account-plan.js';
export { USAGE_GROUPS, type UsageGroup } from './schemas/usage-groups.js';
export { LIVE_SMOKE_PROVIDER_IDS, LIVE_SMOKE_PROVIDERS } from './live-smoke.js';
export {
  MASTER_LOG_KEEP_LINES,
  NODE_LOG_KEEP_LINES,
  NODE_LOG_LEVELS,
  formatNodeLogLine,
  logLevelAtLeast,
  type NodeLogLevel,
} from './schemas/node-log-rules.js';
export {
  NODE_HISTORY_KEEP_MS,
  NODE_HISTORY_RESOLUTIONS,
  NODE_HISTORY_STEP_MS,
  nodeHistoryResolutionFor,
  type NodeHistoryResolution,
} from './schemas/node-resource-history-rules.js';
export {
  NODE_SETTINGS,
  NODE_SETTING_GROUPS,
  formatNodeSetting,
  nodeSettingDefaultText,
  nodeSettingMeta,
  parseNodeSettingText,
} from './schemas/node-settings-meta.js';
export {
  NODE_BUILTIN_MOUNTS,
  NODE_MOUNT_MODES,
  nodeEnvNameProblem,
  nodeMountPresence,
  nodeMountSourceProblem,
  nodeMountTargetProblem,
  nodeScopeLabel,
} from './schemas/node-mounts-rules.js';
export {
  ATTACHMENT_IMAGE_TYPES,
  ATTACHMENT_MAX_FILES,
  ATTACHMENT_TOTAL_MAX_MB,
  ATTACHMENT_INLINE_MAX_MB,
  ATTACHMENT_FILE_MAX_MB,
  attachmentMimeOf,
  MEDIA_MIME,
} from './schemas/attachment-limits.js';
export { attachmentPathName } from './schemas/attachment-names.js';
export * from './schemas/follow-up-when.js';
export { INSTALL_SCRIPT_URL, nodeInstallCommand } from './format/node-install.js';
