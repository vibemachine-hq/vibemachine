export const PRODUCT_NAME = 'VibeMachine';
export const CLI_NAME = 'vibem';
/**
 * Version of the VibeMachine packages: the root `package.json` version, kept in sync across the monorepo (checked by
 * `build-info.test.ts`; 0.<milestone>.x until 1.0, task 371).
 */
export const VERSION = '0.5.6';
/** Master ⇄ node protocol version (SPEC §3.3). 2: `run.event` / `run.ack` (task 39). 3: `inventory` (task 180). 4: `docker.action` / `docker.result` (task 233). 5: `secrets.request` / `secrets.result`, `accounts.wipe` / `command.result` (task 214), `tunnel.*` (task 158). 6: `disk.gc` (task 132), `mcp.check` (task 137), `run.monitor` (task 183). 7: `run.start` / `run.stop` / `run.status` / `run.exit` (task 268). 8: `tools.list` / `tools.update` / `tools.rollback` (task 211), `account.login` / `account.login_done` (task 281). 9: `mcp.install`, `mcp.check.server.install`, `run.start.mcp_installs` (task 257). 10: `inventory.request` (task 262), `logs.open` (task 258). 11: `packages.converge` / `packages.list` / `packages.gc` (task 297). 12: `run.control`, `run.stop.kill` (task 184), `run.steer` (task 316). 13: `files` (task 167). 14: `git.merge` (task 333). 15: `browser.open` / `browser.close` / `browser.list`, `tunnel.open.run_id` = `browser-<id>` (task 165). 16: `run.start.interactive`, `run.input`, `run.exit.outcome` `idle` (task 359). 17: `script.run` (automation scripts, task 356). 18: `run.start.skills` (task 145). 19: `run.stop.keep` (takeover, task 81). 20: `project.purge` (task 452). 21: `terminal.open` / `terminal.close` / `terminal.list`, `terminal.attach` (task 480). 22: `account.probe` (task 541), `attachments` on `run.start` / `run.input` / `run.steer` (task 537). 23: `account.setup_token` / `account.setup_token_code` / `account.setup_token_cancel` (task 545). 24: `run.step` (run system log, task VM-54). 25: `run.start.max_run_minutes` null = no wall-clock limit (controller/chat, task VM-87). 26: `run.start.attachments` also under `attachments/task-<KEY>/` (a task's files, task VM-150). 27: `watchdog.config` / `watchdog.events` / `watchdog.ack` (master-down watchdog, task VM-144). 28: `run.push` (push on demand, task VM-154), `run.salvaged` (salvaged lost runs, task VM-155). 29: `registry.test` (container registry test, task VM-206). 30: `image.build` / `image.build_cancel` / `command.progress` (node image build job, task VM-277). 31: `hello.capabilities.deploy_targets`, `script.run.deploy_target` (node deploy targets, task VM-231). Also 31: the session env variable `VIBEM_REGISTRY_AUTH` is node-only (registry images, task VM-208). Also 31: `sessions.prune` (provider session files of runs past transcript retention, task VM-7). 32: `script.run.checkout` (deploy a chosen source, task VM-255). Also 32: `mounts.watch` and the heartbeat's `mount_sources` (placement knows node mount sources, task VM-226). 33: `node.remove` (remove the node and wipe the machine, task VM-275). Also 33: `hello.build_commit` (node auto-update, task VM-438), `node.self_update` (task VM-439). 34: `host.inspect` (read-only host inspection through the node, task VM-136). 35: `node.exec` / `node.exec_cancel`, `command.progress.stream` (commands on nodes, task VM-347). 36: `hello.log` / `heartbeat.log` (the node's own log buffer), `hello.capabilities.node_log`, `logs.open.source` `node` (follow the node's own log, task VM-470). 37: `test_machine.create` / `test_machine.list` / `test_machine.exec` / `test_machine.exec_cancel` / `test_machine.remove` / `test_machine.reap` (node-managed test machines, task VM-534). 38: `run.control` action `sleep` (sleep an interactive session now, task VM-957). 39: `run.git_status` (the run branch's local commits while it runs, task VM-944). 40: `script.run.tools` (the project's tools in a pipeline docker step, task VM-849). 41: `run.start.provider` `gemini` (opencode harness; removed in VM-1726), `sessions.prune` / `terminal.open` providers of `PROVIDERS` (task VM-1155). 42: `script.run.workspace_key`, `script.release`, `script.stop`, `ScriptRunResult.stopped` (pipeline steps share a checkout per node, a cancel stops the step, task VM-1152). 43: `mcp.sidecar` / `mcp.sidecar_stop` (stdio MCP servers of integrations in node sidecars, task VM-1058). 44: `run.start.provider` `openrouter` (opencode harness, task VM-1313; removed in VM-1726). 45: `run.start.openrouter` (OpenRouter routing, task VM-1314), `run.start.harness` (Claude Code for OpenRouter's anthropic/* models, task VM-1316); both removed in VM-1726. 46: `test_machine.copy.*` streams with acknowledgements (VM-1534). 47: `secrets.request.adopt` (a restarted node re-adopts a running run: its env without a new run token, VM-1661). 48: `git.merge.sha` (merge the reviewed commit, VM-1995). 49: `NodeAttachment` without `data` and `attachment.fetch` / `attachment.chunk` / `attachment.ack` / `attachment.end` (large attachments streamed into the workspace, VM-2106). 50: `docker.leftovers` (unlabelled Docker leftovers, VM-3077). 51: `run.start.project_files`, `project_files.prune`, `project_files.copies`, run step `files` (project files, VM-3075). 52: `script.run.files` (a pipeline step's input builds, VM-3142). Also 52: `script.run.collect`, `ScriptRunResult.collect_error` (a file a pipeline step built, VM-3148); `run.input.message_id`, `run.start.prompt_id` (a message goes in once and is reported read, VM-3158; older nodes ignore them). */
export const PROTOCOL_VERSION = 52;
/** Default HTTP port of the master during development (CLAUDE.md rule 2). */
export const DEFAULT_PORT = 3100;
/** How far the owner may raise a held run's limit: this many times the limit (VM-1763). */
export const GUARD_OWNER_RAISE_FACTOR = 10;
/** Prefix of every REST endpoint (API.md). */
export const API_PREFIX = '/api/v1';

export const ROLES = ['master', 'node', 'master+node'] as const;
export type Role = (typeof ROLES)[number];

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/**
 * Node tools (SPEC §17.30) an MCP server's stdio command needs on the session PATH (task 288): the browser MCPs use
 * the Chromium of the `playwright` tool (via the run image's `/usr/local/bin/chromium` wrapper).
 */
export const MCP_COMMAND_TOOLS: Readonly<Record<string, readonly string[]>> = {
  'playwright-mcp': ['playwright'],
  'chrome-devtools-mcp': ['playwright'],
};

/** Prefix of a task assumption the owner has answered (task 313); every other assumption is still open. */
export const ANSWERED_ASSUMPTION_PREFIX = 'Answered: ';
export const isOpenAssumption = (text: string): boolean => !text.startsWith(ANSWERED_ASSUMPTION_PREFIX);

/**
 * What a wrong guess would cost (`vibem assume --risky <kind>`, task VM-3122): only an assumption of one of these kinds
 * is an inbox card of its own. Everything else, design and naming choices included, goes to the morning digest.
 */
export const ASSUMPTION_RISKS = ['data_loss', 'publishing', 'money', 'security', 'owner_device'] as const;
export type AssumptionRisk = (typeof ASSUMPTION_RISKS)[number];
export const ASSUMPTION_RISK_LABELS: Record<AssumptionRisk, string> = {
  data_loss: 'data loss',
  publishing: 'publishing',
  money: 'money',
  security: 'security',
  owner_device: "the owner's devices",
};

/**
 * Built-in skills a global controller session gets on top of `skills.controller` (SPEC §13.2: global-only skills,
 * task 146); the UI names them instead of "not enabled" (task 451). `owner-checks` (task VM-460) is used in danger mode.
 * `pipeline-planning` and `chat-files` are also project controller defaults; listed here so the global controller keeps
 * them when the global `skills.controller` list is the owner's own. VM-1733: no built-in `file-bug` any more.
 */
export const GLOBAL_CONTROLLER_SKILLS: readonly string[] = [
  'project-setup',
  'node-and-accounts',
  'owner-checks',
  'pipeline-planning',
  'chat-files',
];

/** What a run asks the project controller to do (task VM-244); `other` for anything else. */
export const CONTROLLER_REQUEST_ACTIONS = ['cancel_task', 'reprioritise', 'merge', 'settings', 'other'] as const;

/**
 * Why a run needs the controller for a request (task VM-888, VM-803 T-cause), so new requests can be measured:
 * `missing_right` — the run may not do it itself but should be able to; `platform` — a VibeMachine bug or gap blocks
 * the run; `decision` — a real owner/controller decision (scope, priority, another's task); `config` — project, host
 * or node configuration; `other` — none of these (also what a request without a cause counts as).
 */
export const CONTROLLER_REQUEST_CAUSES = ['missing_right', 'platform', 'decision', 'config', 'other'] as const;
export type ControllerRequestCause = (typeof CONTROLLER_REQUEST_CAUSES)[number];
/** Short labels of the causes (inbox chips, digest lines). */
export const CONTROLLER_REQUEST_CAUSE_LABELS: Record<ControllerRequestCause, string> = {
  missing_right: 'missing right',
  platform: 'platform',
  decision: 'decision',
  config: 'config',
  other: 'other',
};

/**
 * Reason of a succeeded run during which a process was killed for memory (task VM-313): the agent finished with exit
 * 0 and an ok result, so the run succeeds and is merged; `exit.oom` stays true and the run log's end step warns.
 */
export const OOM_CHILD_NOTE =
  'agent finished; a process was killed for memory during the run (OOM) — consider a higher memory limit';

/**
 * How a node words, in the reason of a succeeded run, that it stopped background jobs the agent left running (task
 * VM-3090): the hold for them ran out, or they outlived the final result. The commands follow.
 */
export const JOBS_STOPPED_NOTE = 'background job(s) still running were stopped';
export const LEFTOVERS_STOPPED_NOTE = 'leftover background commands were stopped';

/**
 * How a node words a run it refused at start because of a node-side placement condition (task VM-135: a required
 * mount missing); such a failure is not the task's fault and counts no attempt (task VM-226).
 */
export const PLACEMENT_REFUSED_PREFIX = 'placement refused on this node: ';

/**
 * Start of the reason of a work run whose post-run push the remote refused for auth/permission (task VM-2182: a
 * read-only token or deploy key). The run ends failed; the repo's credential, not the task, failed: no attempt is
 * counted, and it counts as a setup failure for the project's setup hold.
 */
export const PUSH_DENIED_PREFIX = 'push denied by the remote: ';

/**
 * Hit delimiters of `SearchHit.snippet` (task VM-359): Unicode private-use characters, so Markdown in the indexed
 * text (`**bold**`) can never be mistaken for a hit. A client wraps the text between them in `<mark>`.
 */
export const SEARCH_MARK_START = '\uE000';
export const SEARCH_MARK_END = '\uE001';

/**
 * Outcomes of a failure diagnosis (task VM-1022), here without zod so the CLI's light entry has them (`vibem diagnosis
 * done --outcome`).
 */
export const DIAGNOSIS_OUTCOMES = ['retry', 'reopen', 'fix', 'report', 'none', 'bug'] as const;

/**
 * Former settings that are fixed values now (workflow v2, VM-1601, proposal VM-1592 §4.4; their old defaults):
 * a run repeating a create of the same title within this many minutes gets its first task back (`duplicates`).
 */
export const DUPLICATES_WINDOW_MINUTES = 10;
/** A work run's stdin stays open this long for a pending background job's notification turn (task VM-338). */
export const RUN_BACKGROUND_HOLD_MINUTES = 10;
/** After a work run's final result its leftover background commands get this long before the node stops it (VM-966). */
export const RUN_LEFTOVER_GRACE_MINUTES = 5;
/** At most this many new failure causes per project an hour reach the controller (task VM-1022). */
export const DIAGNOSES_PER_HOUR = 6;

/**
 * Run timings derived from a mode's `max_run_minutes` (VM-1601, proposal VM-1592 §4.4): with fewer minutes than
 * `min_minutes_for_new_task` left a run takes no new task (`too_late_in_run`, VM-84); `warn_before_minutes` before its
 * limit the node writes "N minutes left" into the session (VM-169). Dev 120 → 30/15, test 60 → 15/15, merge 30 → 7/7.
 */
export function runTimings(maxRunMinutes: number): { min_minutes_for_new_task: number; warn_before_minutes: number } {
  const quarter = Math.floor(Math.max(0, maxRunMinutes) / 4);
  return { min_minutes_for_new_task: Math.min(30, quarter), warn_before_minutes: Math.min(15, quarter) };
}

/**
 * Most tasks one test run verifies (its review queue and the nudge to continue; VM-1786: fixed since `cycle.size`
 * went, which set it before).
 */
export const TEST_RUN_MAX_TASKS = 20;

/** Folder import (SPEC §17.34): files above this many MB are left out unless the caller asks for more, up to the limit. */
export const IMPORT_MAX_FILE_MB = 10;
export const IMPORT_MAX_FILE_MB_LIMIT = 100;
/** Folder import by upload (VM-2833): the archive, what it unpacks to, and how many entries it may have. */
export const IMPORT_ARCHIVE_MAX_BYTES = 256 * 1024 * 1024;
export const IMPORT_UNPACKED_MAX_BYTES = 1024 * 1024 * 1024;
export const IMPORT_MAX_ENTRIES = 100_000;
/** At most this many included and left-out files are listed in the answer; the counts are complete. */
export const IMPORT_LISTED_FILES = 1000;

/**
 * What fills a node's Docker without a `vibem.*` label while nobody uses it (task VM-3077): exited containers of failed
 * build steps, images without a name, build cache, anonymous volumes. Removed only when chosen.
 */
export const DOCKER_LEFTOVER_KINDS = ['containers', 'images', 'build_cache', 'volumes'] as const;
export type DockerLeftoverKind = (typeof DOCKER_LEFTOVER_KINDS)[number];

/** Names of project run images built from `.vibemachine/Dockerfile`: this and the project's slug. */
export const PROJECT_IMAGE_PREFIX = 'vibem-project-';

/**
 * Whether an agent decision was recorded without a card (tasks VM-1621, VM-3122): it is stored as `expired` with OK by
 * `auto`, like a card nobody answered, but never had an auto-resolve time. Nobody was asked, so it is no missed card.
 */
export const recordedWithoutCard = (item: {
  type: string;
  status: string;
  auto_resolve_at?: string | null | undefined;
  answer?: { by: string } | null | undefined;
}): boolean =>
  item.type === 'assumption' && item.status === 'expired' && item.answer?.by === 'auto' && !item.auto_resolve_at;
