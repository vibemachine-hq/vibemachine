// Lazy command registry (VM-1127): the bundled CLI loads only the command modules a line can name, so a start
// compiles and evaluates a few modules instead of all of them (~800 KB at VM-1127: +19 ms cold, +14 ms warm per call
// on top of a bare Node start). `COMMANDS` (index.ts) stays the eager list for tests and `vibem completion`;
// registry.test.ts checks that both list the same commands in the same order and that `words` are exactly the first
// words of each module's commands.
import type { Command } from '../command.js';
import { COMMAND_ALIASES } from '../resolve.js';

export interface CommandModule {
  /** The first words of the module's command paths. */
  readonly words: readonly string[];
  readonly load: () => Promise<readonly Command[]>;
}

/** Every command module, in the order of `COMMANDS` (the order of the overview and of the matching). */
export const COMMAND_MODULES: readonly CommandModule[] = [
  {
    words: ['version', 'status', 'whoami', 'login', 'logout'],
    load: async () => (await import('./core.js')).coreCommands,
  },
  {
    words: ['project', 'repo', 'git', 'config', 'danger', 'token', 'secret'],
    load: async () => (await import('./admin.js')).adminCommands,
  },
  { words: ['permissions'], load: async () => (await import('./permissions.js')).permissionCommands },
  { words: ['project', 'settings'], load: async () => (await import('./project-archive.js')).projectArchiveCommands },
  { words: ['project'], load: async () => (await import('./project-config-sync.js')).projectConfigSyncCommands },
  { words: ['template'], load: async () => (await import('./project-template.js')).projectTemplateCommands },
  { words: ['project'], load: async () => (await import('./project-pins.js')).projectPinCommands },
  { words: ['admin'], load: async () => (await import('./dbmaint.js')).dbMaintenanceCommands },
  {
    words: [
      'task',
      'next',
      'handoff',
      'summary',
      'assume',
      'verdict',
      'milestone',
      'request',
      'history',
      'pause-point',
    ],
    load: async () => (await import('./tasks.js')).taskCommands,
  },
  {
    words: ['inbox', 'ask', 'followup', 'notice', 'propose', 'approve-request'],
    load: async () => (await import('./inbox.js')).inboxCommands,
  },
  { words: ['chat'], load: async () => (await import('./chat-requests.js')).chatRequestCommands },
  {
    words: ['memory', 'state', 'prompt', 'rules', 'search', 'task'],
    load: async () => (await import('./knowledge.js')).knowledgeCommands,
  },
  {
    words: ['preview', 'job', 'container', 'gc', 'backup', 'activity', 'completion'],
    load: async () => (await import('./ops.js')).opsCommands,
  },
  { words: ['node', 'registry'], load: async () => (await import('./nodes.js')).nodeCommands },
  { words: ['device'], load: async () => (await import('./nodes.js')).deviceCommands },
  { words: ['test-device'], load: async () => (await import('./test-device.js')).testDeviceCommands },
  { words: ['provision', 'probe'], load: async () => (await import('./provisions.js')).provisionCommands },
  { words: ['container', 'image', 'volume'], load: async () => (await import('./containers.js')).containerCommands },
  {
    words: ['container', 'image', 'volume'],
    load: async () => (await import('./containers.js')).containerActionCommands,
  },
  { words: ['run', 'controller', 'chat', 'guard'], load: async () => (await import('./runs.js')).runCommands },
  { words: ['cycle'], load: async () => (await import('./cycle.js')).cycleCommands },
  { words: ['test'], load: async () => (await import('./flaky.js')).flakyCommands },
  { words: ['test-machine'], load: async () => (await import('./test-machines.js')).testMachineCommands },
  { words: ['tool'], load: async () => (await import('./tools.js')).toolCommands },
  { words: ['pkg'], load: async () => (await import('./packages.js')).packageCommands },
  { words: ['mcp'], load: async () => (await import('./mcp.js')).mcpCommands },
  { words: ['integration'], load: async () => (await import('./integrations.js')).integrationCommands },
  { words: ['pr', 'issue', 'ci', 'repo'], load: async () => (await import('./forge.js')).forgeCommands },
  { words: ['artifact', 'task'], load: async () => (await import('./artifacts.js')).artifactCommands },
  { words: ['build'], load: async () => (await import('./builds.js')).buildCommands },
  { words: ['automation'], load: async () => (await import('./automations.js')).automationCommands },
  { words: ['schedule'], load: async () => (await import('./schedules.js')).scheduleCommands },
  { words: ['pipeline'], load: async () => (await import('./pipelines.js')).pipelineCommands },
  { words: ['lane'], load: async () => (await import('./lanes.js')).laneCommands },
  { words: ['diagnosis'], load: async () => (await import('./diagnoses.js')).diagnosisCommands },
  { words: ['files'], load: async () => (await import('./project-files.js')).projectFileCommands },
  { words: ['runbook'], load: async () => (await import('./runbooks.js')).runbookCommands },
  { words: ['skill'], load: async () => (await import('./skills.js')).skillCommands },
  { words: ['browser'], load: async () => (await import('./browsers.js')).browserCommands },
  { words: ['terminal'], load: async () => (await import('./terminals.js')).terminalCommands },
  { words: ['usage'], load: async () => (await import('./usage.js')).usageCommands },
  { words: ['system'], load: async () => (await import('./system.js')).systemCommands },
  { words: ['doctor', 'diagnose', 'diag'], load: async () => (await import('./doctor.js')).doctorCommands },
  {
    words: ['run', 'node', 'provision', 'job', 'artifact'],
    load: async () => (await import('./waits.js')).waitCommands,
  },
  { words: ['account'], load: async () => (await import('./accounts.js')).accountCommands },
  { words: ['self-update'], load: async () => (await import('./self-update.js')).selfUpdateCommands },
];

/** Loads the given modules and concatenates their commands in registry order. */
async function loadModules(modules: readonly CommandModule[]): Promise<Command[]> {
  return (await Promise.all(modules.map((m) => m.load()))).flat();
}

/** Every command (help, the overview, unknown commands and their did-you-mean). */
export function loadAllCommands(): Promise<Command[]> {
  return loadModules(COMMAND_MODULES);
}

/**
 * The commands a line can name: those of every module owning its first word (or an alias's target word); all of
 * them when the line names none (help, options first, an unknown word). The commands of a first word always come
 * complete, so matching, `list` → `ls` and group help work on the subset as on the full list.
 */
export function loadCommandsFor(argv: readonly string[]): Promise<Command[]> {
  const first = argv[0];
  const words = new Set<string>();
  if (first === '--version' || first === '-V') words.add('version');
  else if (first !== undefined && first !== 'help' && !first.startsWith('-')) {
    words.add(first);
    // An alias's target module only when the line starts with the whole alias (`inbox search`, not `inbox mine`).
    for (const a of COMMAND_ALIASES) if (a.from.every((w, i) => argv[i] === w)) words.add(a.to[0]!);
  }
  const modules = COMMAND_MODULES.filter((m) => m.words.some((w) => words.has(w)));
  return loadModules(modules.length > 0 ? modules : COMMAND_MODULES);
}
