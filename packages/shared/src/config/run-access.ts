/**
 * Run access as one ladder (task VM-1755, owner plan 01M9QW370NAVRZRD0N71HAPJ2Y): container → + Docker in runs → + test
 * machines → host access → full access. The ladder is a view over today's keys, not a key of its own: each step is a
 * fixed set of values of `docker_in_run.enabled`, `test_machines.enabled`, `runtime.<mode>` and `full_access`, and a
 * layer's step is read back from them. Values off the ladder (host runtime for dev runs only, test machines without
 * Docker in runs) are named as exceptions of the step they reach. The other run-access keys (container user, memory
 * limit, setup scripts) are details of the steps, not steps. Owner-only keys stay owner-only: the config service decides
 * who may write them, whatever edits the ladder stages.
 */
import { WORK_MODES, type WorkMode } from '../schemas/common.js';

export const RUN_ACCESS_STEPS = ['container', 'docker', 'test_machines', 'host', 'full'] as const;
export type RunAccessStep = (typeof RUN_ACCESS_STEPS)[number];

export interface RunAccessStepInfo {
  label: string;
  /** What runs can do at this step, in one line. */
  line: string;
  /** A key of the step only the owner may change (controllers get 403, even under a danger switch). */
  ownerOnly: boolean;
  /** The node setting a node needs before it takes runs at this step (null = every node). */
  nodeSetting: { key: string; label: string } | null;
}

export const RUN_ACCESS: Record<RunAccessStep, RunAccessStepInfo> = {
  container: {
    label: 'Container',
    line: 'Each run works in its own container with its repos and caches; nothing else on the node is reachable.',
    ownerOnly: false,
    nodeSetting: null,
  },
  docker: {
    label: 'Docker in runs',
    line: 'Runs also start sibling containers (a database for tests) through a filtered Docker proxy, memory-capped.',
    ownerOnly: false,
    nodeSetting: { key: 'runtime.docker_in_run', label: 'Docker in runs' },
  },
  test_machines: {
    label: 'Test machines',
    line: 'Runs also get a throwaway privileged machine with systemd and its own Docker, removed at run end.',
    ownerOnly: true,
    nodeSetting: { key: 'runtime.allow_test_machines', label: 'Allow test machines' },
  },
  host: {
    label: 'Host access',
    line: 'Runs execute directly on the node as a systemd unit of the run user: weaker isolation, no egress allowlist.',
    ownerOnly: false,
    nodeSetting: { key: 'runtime.allowed_runtimes', label: 'Allowed runtimes: host' },
  },
  full: {
    label: 'Full access',
    line: 'Runs get the whole machine: passwordless sudo on the host (root in containers), network full.',
    ownerOnly: true,
    nodeSetting: { key: 'runtime.allow_full_access', label: 'Allow full machine access' },
  },
};

/** The keys a step sets (flat config paths). */
export const RUN_ACCESS_STEP_KEYS: readonly string[] = [
  'docker_in_run.enabled',
  'test_machines.enabled',
  ...WORK_MODES.map((m) => `runtime.${m}`),
  'full_access',
];

/** Every key the ladder covers: the step keys and the details under it. */
export const RUN_ACCESS_KEYS: readonly string[] = [
  ...RUN_ACCESS_STEP_KEYS,
  'docker_in_run.mem_limit_mb',
  ...WORK_MODES.map((m) => `run_as.${m}`),
  'host_setup',
  'host_root_setup',
];

/** Whether a flat config path belongs to the ladder (per-mode keys in any form: `runtime.dev`, `runtime.default`). */
export function isRunAccessKey(path: string): boolean {
  if (RUN_ACCESS_KEYS.includes(path)) return true;
  const [group, mode] = path.split('.', 2);
  return (
    (group === 'runtime' || group === 'run_as') && mode !== undefined && !path.slice(group.length + 1).includes('.')
  );
}

/** The step keys' values of an effective config. */
export interface RunAccessValues {
  docker_in_run: boolean;
  test_machines: boolean;
  runtime: Record<WorkMode, string>;
  full_access: boolean;
}

/** The values of a step, as flat config paths. */
export function runAccessValues(step: RunAccessStep): Record<string, unknown> {
  const at = RUN_ACCESS_STEPS.indexOf(step);
  const reach = (s: RunAccessStep) => at >= RUN_ACCESS_STEPS.indexOf(s);
  return {
    'docker_in_run.enabled': reach('docker'),
    'test_machines.enabled': reach('test_machines'),
    ...Object.fromEntries(WORK_MODES.map((m) => [`runtime.${m}`, reach('host') ? 'host' : 'docker'])),
    full_access: reach('full'),
  };
}

const flat = (v: RunAccessValues): Record<string, unknown> => ({
  'docker_in_run.enabled': v.docker_in_run,
  'test_machines.enabled': v.test_machines,
  ...Object.fromEntries(WORK_MODES.map((m) => [`runtime.${m}`, v.runtime[m]])),
  full_access: v.full_access,
});

const list = (modes: readonly string[]) =>
  modes.length === 1 ? modes[0]! : `${modes.slice(0, -1).join(', ')} and ${modes.at(-1)!}`;

/**
 * The step a layer reaches (the highest whose own key is on) and how its values differ from that step's: one line per
 * difference, e.g. `Docker in runs off`, `test and merge runs in containers`. `modeName` = the word for a run mode (the
 * UI's simple mode has its own).
 */
export function runAccessOf(
  v: RunAccessValues,
  modeName: (mode: WorkMode) => string = (m) => m,
): { step: RunAccessStep; exceptions: string[] } {
  const hostModes = WORK_MODES.filter((m) => v.runtime[m] === 'host');
  const step: RunAccessStep = v.full_access
    ? 'full'
    : hostModes.length
      ? 'host'
      : v.test_machines
        ? 'test_machines'
        : v.docker_in_run
          ? 'docker'
          : 'container';
  const want = runAccessValues(step);
  const have = flat(v);
  const exceptions: string[] = [];
  if (have['docker_in_run.enabled'] !== want['docker_in_run.enabled']) {
    exceptions.push(`Docker in runs ${v.docker_in_run ? 'on' : 'off'}`);
  }
  if (have['test_machines.enabled'] !== want['test_machines.enabled']) {
    exceptions.push(`test machines ${v.test_machines ? 'on' : 'off'}`);
  }
  const wantRuntime = want['runtime.dev'];
  const odd = WORK_MODES.filter((m) => v.runtime[m] !== wantRuntime);
  if (odd.length) {
    const where = v.runtime[odd[0]!] === 'host' ? 'on the host' : 'in containers';
    exceptions.push(`${list(odd.map(modeName))} runs ${where}`);
  }
  return { step, exceptions };
}

/** The step values of a flat value lookup (config rows, staged edits). */
export function runAccessValuesFrom(valueOf: (path: string) => unknown): RunAccessValues {
  return {
    docker_in_run: valueOf('docker_in_run.enabled') === true,
    test_machines: valueOf('test_machines.enabled') === true,
    runtime: Object.fromEntries(
      WORK_MODES.map((m) => [m, valueOf(`runtime.${m}`) === 'host' ? 'host' : 'docker']),
    ) as Record<WorkMode, string>,
    full_access: valueOf('full_access') === true,
  };
}
