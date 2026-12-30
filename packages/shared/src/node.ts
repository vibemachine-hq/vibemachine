/**
 * `@vibem/shared/node` (task VM-762): the runtime values of the shared package the node agent and the probe use —
 * the node/probe channel schemas, limits and the zod-free rules — without the config schema, the API routes, the
 * OpenAPI builder, the typed client, MCP and the formatters, which the full entry loads (~15 MB RSS of schema objects
 * the node never touches). Types still come from the full entry (`import type … from '@vibem/shared'`, erased at
 * runtime). `node.test.ts` guards the runtime import graph; add a value here when node code needs it.
 */
export {
  API_PREFIX,
  JOBS_STOPPED_NOTE,
  LEFTOVERS_STOPPED_NOTE,
  OOM_CHILD_NOTE,
  PLACEMENT_REFUSED_PREFIX,
  PROJECT_IMAGE_PREFIX,
  PROTOCOL_VERSION,
  VERSION,
} from './constants.js';
export { envCredentialHelper, printGitCredential } from './git-credential.js';
export { mergeHead } from './merge-head.js';
export { bootId, pidReused, processIdentity } from './process-identity.js';
export { REDACTED, Redactor, maskValues } from './redact.js';
export { DEFAULT_GIT_IDENTITY, gitIdentityEnv } from './git-identity.js';
export { GENERATED_RULES_FILES, RULES_MAX_BYTES, RULES_SOURCE, generatedRules, isGeneratedRules } from './rules.js';
export {
  EGRESS_MASTER_PORT,
  MASTER_TLS_NAME,
  egressHost,
  planRunNetwork,
  projectNetworkName,
} from './config/network.js';
export {
  COMMAND_LINE_MAX,
  DOCKER_LOGS_MAX_BYTES,
  MasterToNodeMessage,
  NODE_EXEC_MEMORY_DEFAULT_MB,
  NODE_EXEC_MEMORY_MAX_MB,
  NODE_EXEC_OUTPUT_MAX,
  NODE_HEARTBEAT_INTERVAL_MS,
  NODE_INVENTORY_INTERVAL_MS,
  NODE_UPDATE_LOG_TAIL,
  NODE_WS_CLOSE,
  NodeRunExitMessage,
  NodeRunSalvagedMessage,
  NodeUpdateOffer,
  RUN_EVENT_BATCH,
  RUN_SALVAGE_PROTOCOL,
  RUN_STEP_PROTOCOL,
  isStrayBranch,
  salvageBranch,
  strayBranch,
  SCRIPT_OUTPUT_MAX_BYTES,
  SHARED_SCRIPT_WORKSPACE_IDLE_MS,
  TEST_MACHINES_PER_RUN,
  TEST_MACHINE_COPY_CHUNK_BYTES,
  TEST_MACHINE_COPY_PROTOCOL,
  TEST_MACHINE_EXPIRES_LABEL,
  TEST_MACHINE_ID_LABEL,
  TEST_MACHINE_KIND,
  TEST_MACHINE_PREFIX,
  TRANSCRIPT_LINE_MAX,
  TUNNEL_CHUNK,
  TUNNEL_MAX_STREAMS,
  TUNNEL_WINDOW,
  TUNNEL_WS_MAX_MESSAGE,
  WATCHDOG_PROTOCOL,
  ATTACHMENT_STREAM_PROTOCOL,
} from './schemas/node-protocol.js';
export { MasterToProbeMessage, PROBE_OUTPUT_MAX, PROBE_PROTOCOL, PROBE_WS_CLOSE } from './schemas/probe.js';
export { INVENTORY_MAX_ITEMS, VIBEM_LABELS, clipInventory, managedLabels } from './schemas/inventory.js';
export {
  PUBLISHED_IMAGE_REGISTRY,
  publishedImage,
  REGISTRY_AUTH_ENV,
  registryAccessOf,
  registryRunImageRef,
} from './schemas/container-registry.js';
export { runPressureLimits } from './schemas/node-reserve.js';
export {
  nodeMountSourceProblem,
  nodeMountTargetProblem,
  normalMountPath,
  pathWithin,
} from './schemas/node-mounts-rules.js';
export {
  NODE_LOG_KEEP_LINES,
  NODE_LOG_PROTOCOL,
  clipNodeLogText,
  nodeLogLevel,
  splitNodeLogLine,
} from './schemas/node-log-rules.js';
export { BROWSER_CDP_PORT, browserTarget } from './schemas/browser.js';
export {
  PUSH_FILE_LIMIT_BYTES,
  PUSH_REFUSED,
  RUN_GIT_STATUS_MAX_SHAS,
  RUN_LOG_OUTPUT_MAX,
  isCoreDumpPath,
} from './schemas/run.js';
export {
  FILES_DIFF_MAX_FILES,
  FILES_DOWNLOAD_MAX_BYTES,
  FILES_PATCH_MAX_BYTES,
  FILES_READ_MAX_BYTES,
  FILES_SEARCH_MAX,
  FILES_TREE_MAX,
} from './schemas/files.js';
export {
  PROJECT_FILES_ENV,
  PROJECT_FILES_PATH,
  PROJECT_FILES_PROTOCOL,
  projectFilePathProblem,
  projectFilesCanonical,
  projectFilesSize,
  projectLinkProblem,
} from './schemas/project-files-rules.js';
export { ATTACHMENTS_DIR } from './schemas/attachment-limits.js';
export { ATTACHMENT_PATH } from './schemas/attachment.js';
export { attachmentFileName } from './schemas/attachment-names.js';
export { ARTIFACT_MAX_BYTES } from './schemas/artifact.js';
export { TERMINAL_SCROLLBACK_BYTES } from './schemas/terminal.js';
