/**
 * Node settings catalog (task VM-134), zod-free for the CLI's light entry: every resource, runtime, scheduling and
 * maintenance knob of a node with its group, type, default and description. The node page's Settings card,
 * `vibem node set --help` and `PATCH /nodes/:id` (`settings`) read it. Node settings are a ceiling: project or config
 * values above them are capped for the node's runs, with a note in the run log (never a silent wait).
 *
 * Storage: the `resource` keys live in `Node.resources`, the `capacity` keys in `Node.capacity`, labels/taints/work
 * windows in their own node fields; everything else in the node's flat `settings` map (key → value, absent = default).
 */

export const NODE_SETTING_GROUPS = ['resources', 'runtime', 'scheduling', 'maintenance'] as const;
export type NodeSettingGroup = (typeof NODE_SETTING_GROUPS)[number];

/** The modes a node setting or a mount/env scope can name. Research and design tasks run as dev runs (VM-1839, VM-2471). */
export const NODE_RUN_MODES = ['dev', 'test', 'merge', 'controller', 'chat', 'terminal'] as const;
export type NodeRunMode = (typeof NODE_RUN_MODES)[number];
export const NODE_RUNTIMES = ['docker', 'host'] as const;
export const NETWORK_CEILINGS = ['full', 'allowlist', 'none'] as const;
export const THERMAL_POLICIES = ['throttle', 'refuse', 'off'] as const;
/**
 * `follow_master` (VM-1593, the default): the master's build as soon as the node has no active runs (drained through
 * the `node.update` job: images, self-replace, smoke, rollback), any time of day.
 */
export const AUTO_UPDATE_CHANNELS = ['off', 'stable', 'latest', 'follow_master'] as const;
/** How placement counts the memory of a node's active runs (VM-1311); `inherit` = the config's `placement.memory_mode`. */
export const NODE_MEMORY_MODES = ['inherit', 'reserved', 'used'] as const;

export type NodeSettingType =
  /** Number (`int` = whole), with `min`/`max`; `nullable` = null is a value of its own (e.g. "no limit"). */
  | 'number'
  | 'int'
  | 'boolean'
  | 'enum'
  | 'enum_list'
  | 'string'
  | 'string_list'
  /** `key=value` labels. */
  | 'map'
  /** Cordon/drain: changed with the node actions, not with `set`. */
  | 'status';

export interface NodeSettingMeta {
  key: string;
  group: NodeSettingGroup;
  label: string;
  description: string;
  type: NodeSettingType;
  unit?: string;
  min?: number;
  max?: number;
  options?: readonly string[];
  /** Pattern of a `string` value or of each `string_list` item. */
  pattern?: RegExp;
  patternHint?: string;
  maxItems?: number;
  /** Default value; `defaultText` explains a computed one (e.g. "detected total minus reserve"). */
  default: unknown;
  defaultText?: string;
  /** Where it is stored (see the file comment). */
  storage: 'settings' | 'resource' | 'capacity' | 'node';
  /** When a change applies. */
  applies: 'new runs' | 'placement' | 'running runs' | 'node';
}

const MODE_LIMITS: NodeSettingMeta[] = NODE_RUN_MODES.map((mode) => ({
  key: `max_runs_per_mode.${mode}`,
  group: 'resources',
  // 'Max terminals', not 'Max terminal terminals' (VM-706).
  label: mode === 'terminal' ? 'Max terminals' : `Max ${mode} runs`,
  description:
    mode === 'terminal'
      ? 'Workspace terminals open at once on this node; empty = no limit of its own.'
      : `Active ${mode} runs at once on this node, on top of Max runs; empty = no limit of its own.`,
  type: 'int',
  min: 0,
  max: 1000,
  default: null,
  defaultText: 'no limit',
  storage: 'settings',
  applies: 'placement',
}));

const IP = /^(\d{1,3}(\.\d{1,3}){3}|[0-9A-Fa-f:]{2,39})$/;

export const NODE_SETTINGS: readonly NodeSettingMeta[] = [
  // ── Resources ───────────────────────────────────────────────────────────
  ...(['cpus', 'memory_mb', 'disk_gb'] as const).map((k): NodeSettingMeta => ({
    key: `reserve.${k}`,
    group: 'resources',
    label: `Reserve ${unitLabelOf(k)}`,
    description: `Kept for the host, master and node; never given to runs.`,
    type: k === 'memory_mb' ? 'int' : 'number',
    unit: unitOf(k),
    min: 0,
    max: k === 'cpus' ? 1024 : 16 * 1024 * 1024,
    default: k === 'cpus' ? 0 : k === 'disk_gb' ? 20 : null,
    ...(k === 'memory_mb' ? { defaultText: 'max(768 MB, 10% of RAM), at most 4 GB' } : {}),
    storage: 'resource',
    applies: 'placement',
  })),
  ...(['cpus', 'memory_mb', 'disk_gb', 'pids'] as const).map((k): NodeSettingMeta => ({
    key: `allocatable.${k}`,
    group: 'resources',
    label: `Allocatable ${unitLabelOf(k)}`,
    description:
      k === 'disk_gb'
        ? 'Disk budget of VibeMachine on this node (images, caches, workspaces, run layers); GC works against it.'
        : 'What all runs on this node may request together.',
    type: k === 'cpus' || k === 'disk_gb' ? 'number' : 'int',
    unit: unitOf(k),
    min: k === 'pids' ? 64 : k === 'memory_mb' ? 64 : 0.1,
    max: k === 'cpus' ? 1024 : k === 'pids' ? 4_194_304 : 16 * 1024 * 1024,
    default: k === 'pids' ? 8192 : null,
    ...(k === 'pids' ? {} : { defaultText: 'detected total minus reserve' }),
    storage: 'resource',
    applies: 'placement',
  })),
  ...(['cpus', 'memory_mb', 'disk_gb'] as const).map((k): NodeSettingMeta => ({
    key: `per_run_max.${k}`,
    group: 'resources',
    label: `Per-run max ${unitLabelOf(k)}`,
    description:
      k === 'disk_gb'
        ? 'Disk quota of one run (container layer + session dir): warned at 90 %, stopped at 100 %.'
        : 'Ceiling of one run: a project limit above it is capped with a note in the run log.',
    type: k === 'memory_mb' ? 'int' : 'number',
    unit: unitOf(k),
    min: k === 'memory_mb' ? 64 : 0.1,
    max: k === 'cpus' ? 1024 : 16 * 1024 * 1024,
    default: null,
    defaultText: 'allocatable',
    storage: 'resource',
    applies: 'new runs',
  })),
  ...(['cpus', 'memory_mb'] as const).map((k): NodeSettingMeta => ({
    key: `per_run_default.${k}`,
    group: 'resources',
    label: `Per-run default ${unitLabelOf(k)}`,
    description: 'Limit of a run whose project sets none (automatic limit); empty = the per-run max.',
    type: k === 'memory_mb' ? 'int' : 'number',
    unit: unitOf(k),
    min: k === 'memory_mb' ? 64 : 0.1,
    max: k === 'cpus' ? 1024 : 16 * 1024 * 1024,
    default: null,
    defaultText: 'per-run max',
    storage: 'settings',
    applies: 'new runs',
  })),
  {
    key: 'runs.swap_mb',
    group: 'resources',
    label: 'Swap per run',
    description: 'Swap a run may use on top of its memory limit (0 = none: a run over its limit is OOM-killed).',
    type: 'int',
    unit: 'MB',
    min: 0,
    max: 1024 * 1024,
    default: 0,
    storage: 'settings',
    applies: 'new runs',
  },
  {
    key: 'max_runs',
    group: 'resources',
    label: 'Max runs',
    description: 'Work runs (dev, test, merge) the scheduler starts at once on this node.',
    type: 'int',
    min: 0,
    max: 1000,
    default: 1,
    storage: 'capacity',
    applies: 'placement',
  },
  ...MODE_LIMITS,
  {
    key: 'min_free_ram_mb',
    group: 'resources',
    label: 'Min free RAM',
    description: 'No new runs while the node reports less free RAM.',
    type: 'int',
    unit: 'MB',
    min: 0,
    max: 16 * 1024 * 1024,
    default: 1024,
    storage: 'capacity',
    applies: 'placement',
  },
  {
    key: 'placement.memory_mode',
    group: 'resources',
    label: 'Memory counting',
    description:
      "How placement counts the memory of this node's active runs: reserved = their memory requests; used = their " +
      'recent peak use plus headroom (config placement.memory_headroom_pct, at least placement.memory_floor_mb), so ' +
      "more runs fit while they use less than they reserve; inherit = the config's placement.memory_mode. After an " +
      'OOM kill on the node it counts reserved for a while.',
    type: 'enum',
    options: NODE_MEMORY_MODES,
    default: 'inherit',
    storage: 'settings',
    applies: 'placement',
  },
  {
    key: 'max_load_per_core',
    group: 'resources',
    label: 'Max load per core',
    description:
      'No new runs while the 1-minute load average is above this many per CPU core (1.5 on 8 cores = 12); when it ' +
      'stays above for 2 min the node halves the CPU limit of its newest run, restored once the load drops (runs ' +
      'started after a change use the new value). 0 = off.',
    type: 'number',
    min: 0,
    max: 100,
    default: 1.5,
    storage: 'settings',
    applies: 'placement',
  },
  {
    key: 'max_temp_c',
    group: 'resources',
    label: 'Max temperature',
    description: 'At or above it the thermal policy applies; it ends 5 °C below.',
    type: 'number',
    unit: '°C',
    min: 30,
    max: 120,
    default: 80,
    storage: 'capacity',
    applies: 'running runs',
  },
  {
    key: 'thermal_policy',
    group: 'resources',
    label: 'Thermal policy',
    description:
      'A hot node: throttle = no new runs and running runs get half their CPU; refuse = no new runs only; off = ignore the temperature.',
    type: 'enum',
    options: THERMAL_POLICIES,
    default: 'throttle',
    storage: 'settings',
    applies: 'running runs',
  },
  {
    key: 'runs.cpu_shares',
    group: 'resources',
    label: 'Run CPU weight',
    description:
      'CPU weight of run containers against the host, master and node (Docker CpuShares; they run with 1024).',
    type: 'int',
    min: 2,
    max: 1024,
    default: 256,
    storage: 'settings',
    applies: 'new runs',
  },
  {
    key: 'runs.memory_high_pct',
    group: 'resources',
    label: 'memory.high',
    description:
      'The kernel reclaims a run’s memory above this share of its limit (at least 64 MB below it); 100 = off.',
    type: 'int',
    unit: '%',
    min: 50,
    max: 100,
    default: 95,
    storage: 'settings',
    applies: 'new runs',
  },
  {
    key: 'runs.oom_score_adj',
    group: 'resources',
    label: 'OOM priority',
    description: 'OOM score adjustment of runs: higher = killed earlier than the host, master and node (0).',
    type: 'int',
    min: 0,
    max: 1000,
    default: 800,
    storage: 'settings',
    applies: 'new runs',
  },
  {
    key: 'disk.gc_threshold_pct',
    group: 'resources',
    label: 'GC threshold',
    description: 'Disk GC starts above this share of the disk budget; while above it the node takes no runs.',
    type: 'int',
    unit: '%',
    min: 10,
    max: 100,
    default: 90,
    storage: 'settings',
    applies: 'node',
  },
  {
    key: 'disk.gc_target_pct',
    group: 'resources',
    label: 'GC target',
    description: 'Disk GC frees down to this share of the budget (below the threshold).',
    type: 'int',
    unit: '%',
    min: 5,
    max: 99,
    default: 80,
    storage: 'settings',
    applies: 'node',
  },
  {
    key: 'disk.host_floor_pct',
    group: 'resources',
    label: 'Host free floor',
    description: 'No new runs while the host filesystem has less free space than this.',
    type: 'int',
    unit: '%',
    min: 0,
    max: 90,
    default: 10,
    storage: 'settings',
    applies: 'placement',
  },
  {
    key: 'disk.images_budget_gb',
    group: 'resources',
    label: 'Image budget',
    description: 'Run and project images above it count as disk pressure (GC, no new runs); empty = no own budget.',
    type: 'number',
    unit: 'GB',
    min: 1,
    max: 1024 * 1024,
    default: null,
    defaultText: 'no own budget',
    storage: 'settings',
    applies: 'node',
  },
  {
    key: 'disk.caches_budget_gb',
    group: 'resources',
    label: 'Cache budget',
    description: 'Package caches above it count as disk pressure (GC, no new runs); empty = no own budget.',
    type: 'number',
    unit: 'GB',
    min: 1,
    max: 1024 * 1024,
    default: null,
    defaultText: 'no own budget',
    storage: 'settings',
    applies: 'node',
  },
  // ── Runtime ─────────────────────────────────────────────────────────────
  {
    key: 'runtime.allowed_runtimes',
    group: 'runtime',
    label: 'Allowed runtimes',
    description: 'Runtimes runs may use here (docker = container per run, host = systemd unit).',
    type: 'enum_list',
    options: NODE_RUNTIMES,
    default: [...NODE_RUNTIMES],
    storage: 'settings',
    applies: 'placement',
  },
  {
    key: 'runtime.allowed_modes',
    group: 'runtime',
    label: 'Allowed modes',
    description: 'Run modes this node takes (terminal = workspace terminals).',
    type: 'enum_list',
    options: NODE_RUN_MODES,
    default: [...NODE_RUN_MODES],
    storage: 'settings',
    applies: 'placement',
  },
  {
    key: 'runtime.run_image',
    group: 'runtime',
    label: 'Run image',
    description: 'Image of agent runs on this node instead of the node’s own run image (must exist on the node).',
    type: 'string',
    pattern: /^[a-z0-9][a-z0-9._\-/:@]{0,254}$/,
    patternHint: 'an image reference, e.g. vibemachine-run:dev',
    default: null,
    defaultText: 'the node’s run image',
    storage: 'settings',
    applies: 'new runs',
  },
  {
    key: 'runtime.docker_in_run',
    group: 'runtime',
    label: 'Docker in runs',
    description: 'Runs of projects with docker_in_run on get a filtered Docker socket here.',
    type: 'boolean',
    default: true,
    storage: 'settings',
    applies: 'new runs',
  },
  {
    key: 'runtime.docker_in_run_max_mb',
    group: 'runtime',
    label: 'Docker in runs memory cap',
    description: 'Ceiling of the memory a run’s sibling containers may use together; empty = the project’s value.',
    type: 'int',
    unit: 'MB',
    min: 256,
    max: 16 * 1024 * 1024,
    default: null,
    defaultText: 'no cap',
    storage: 'settings',
    applies: 'new runs',
  },
  {
    key: 'runtime.run_image_ttl_hours',
    group: 'runtime',
    label: 'Kept run images',
    description:
      'Images a run built and labelled vibem.keep=true stay after the run; they are removed this many hours after ' +
      'the run ended, once no container uses them (other images of a run go at its end).',
    type: 'int',
    unit: 'h',
    min: 1,
    max: 8760,
    default: 72,
    storage: 'settings',
    applies: 'node',
  },
  {
    key: 'runtime.network_ceiling',
    group: 'runtime',
    label: 'Network ceiling',
    description:
      'The widest network policy runs get here (full > allowlist > none); a project policy above it is narrowed.',
    type: 'enum',
    options: NETWORK_CEILINGS,
    default: 'full',
    storage: 'settings',
    applies: 'new runs',
  },
  {
    key: 'runtime.dns',
    group: 'runtime',
    label: 'DNS servers',
    description: 'DNS servers of run containers; empty = Docker’s default.',
    type: 'string_list',
    pattern: IP,
    patternHint: 'an IP address',
    maxItems: 5,
    default: [],
    storage: 'settings',
    applies: 'new runs',
  },
  {
    key: 'runtime.extra_hosts',
    group: 'runtime',
    label: 'Extra hosts',
    description: 'host:ip entries added to /etc/hosts of run containers.',
    type: 'string_list',
    pattern: /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?:(\d{1,3}(\.\d{1,3}){3}|[0-9A-Fa-f:]{2,39})$/,
    patternHint: 'host:ip, e.g. gitea.example.com:192.0.2.5',
    maxItems: 50,
    default: [],
    storage: 'settings',
    applies: 'new runs',
  },
  {
    key: 'runtime.devices',
    group: 'runtime',
    label: 'Device passthrough',
    description: 'Exposed host devices may be passed into runs of this node.',
    type: 'boolean',
    default: true,
    storage: 'settings',
    applies: 'new runs',
  },
  {
    key: 'runtime.gpus',
    group: 'runtime',
    label: 'GPU passthrough',
    description: 'GPU devices may be passed into runs of this node.',
    type: 'boolean',
    default: true,
    storage: 'settings',
    applies: 'new runs',
  },
  {
    key: 'runtime.allow_full_access',
    group: 'runtime',
    label: 'Allow full machine access',
    description:
      'Projects with Full machine access may run here: host runs get passwordless sudo (or root), Docker runs are ' +
      'container root with default capabilities. Gives this machine away to their agents; only you can change it.',
    type: 'boolean',
    default: false,
    storage: 'settings',
    applies: 'placement',
  },
  {
    key: 'runtime.allow_host_exec',
    group: 'runtime',
    label: 'Allow root commands',
    description:
      'You and the Controller may run commands as root on this machine (POST /nodes/:id/exec as host); ' +
      "every controller call waits for your approval. Commands as the node's own user need no switch. Only you can " +
      'change it.',
    type: 'boolean',
    default: false,
    storage: 'settings',
    applies: 'node',
  },
  {
    key: 'runtime.allow_test_machines',
    group: 'runtime',
    label: 'Allow test machines',
    description:
      'Runs of projects with test machines turned on may ask this node for throwaway privileged test machines ' +
      '(systemd and their own dockerd, memory capped, removed at run end) to check machine installs and joins. ' +
      'The node creates and owns them; runs still cannot start privileged containers themselves. Only you can change it.',
    type: 'boolean',
    default: false,
    storage: 'settings',
    applies: 'node',
  },
  // ── Scheduling ──────────────────────────────────────────────────────────
  {
    key: 'labels',
    group: 'scheduling',
    label: 'Labels',
    description: 'key=value labels runs can require or prefer (placement.<mode>.require/prefer, task requirements).',
    type: 'map',
    default: {},
    storage: 'node',
    applies: 'placement',
  },
  {
    key: 'taints',
    group: 'scheduling',
    label: 'Taints',
    description: 'key=value:NoSchedule|PreferNoSchedule|NoExecute: only runs requiring key=value come here.',
    type: 'string_list',
    pattern: /^[^=:\s]+(=[^:\s]*)?:(NoSchedule|PreferNoSchedule|NoExecute)$/,
    patternHint: 'key=value:NoSchedule|PreferNoSchedule|NoExecute',
    maxItems: 50,
    default: [],
    storage: 'node',
    applies: 'placement',
  },
  {
    key: 'work_windows',
    group: 'scheduling',
    label: 'Work windows',
    description: 'Work runs start only inside one of them (owner time zone); empty = any time.',
    type: 'string_list',
    patternHint: '[days ]HH:MM-HH:MM, e.g. Mon-Fri 09:00-18:00',
    maxItems: 20,
    default: [],
    storage: 'node',
    applies: 'placement',
  },
  {
    key: 'status',
    group: 'scheduling',
    label: 'Cordon / drain',
    description:
      'cordoned = no new runs; draining = no new runs and the node empties (vibem node cordon|drain|uncordon).',
    type: 'status',
    default: 'ready',
    storage: 'node',
    applies: 'placement',
  },
  {
    key: 'preferred_projects',
    group: 'scheduling',
    label: 'Preferred projects',
    description: 'Project slugs whose runs prefer this node (+8 in placement).',
    type: 'string_list',
    pattern: /^[a-z0-9][a-z0-9-]{0,63}$/,
    patternHint: 'a project slug',
    maxItems: 50,
    default: [],
    storage: 'settings',
    applies: 'placement',
  },
  // ── Maintenance ─────────────────────────────────────────────────────────
  {
    key: 'maintenance.auto_update',
    group: 'maintenance',
    label: 'Auto-update channel',
    description:
      "Which builds the node installs by itself. follow_master (default) = the master's own build as soon as the node has no active runs (no new runs are placed on it meanwhile; the update job smoke-tests it and rolls back on failure); latest = the master's build while idle, inside its prune window (else its work windows); stable = the same for tagged releases only; off = only by hand. Needs a master on published images; the node header shows the target and why.",
    type: 'enum',
    options: AUTO_UPDATE_CHANNELS,
    default: 'follow_master',
    storage: 'settings',
    applies: 'node',
  },
  {
    key: 'maintenance.update_check',
    group: 'maintenance',
    label: 'Update check',
    description:
      'Report pending OS updates, a needed reboot and an outdated node agent in the inbox (checked every 6 h, read-only; you apply them).',
    type: 'boolean',
    default: true,
    storage: 'settings',
    applies: 'node',
  },
  {
    key: 'maintenance.prune_window',
    group: 'maintenance',
    label: 'Prune schedule',
    description:
      'Once a day inside this window the master prunes the node’s unused managed containers, images and volumes; empty = by hand.',
    type: 'string',
    patternHint: '[days ]HH:MM-HH:MM, e.g. Sun 03:00-04:00',
    default: null,
    defaultText: 'by hand',
    storage: 'settings',
    applies: 'node',
  },
];

// Function declarations (hoisted): the catalog above uses them while the module initialises.
function unitOf(k: 'cpus' | 'memory_mb' | 'disk_gb' | 'pids'): string {
  return { cpus: 'CPUs', memory_mb: 'MB', disk_gb: 'GB', pids: 'PIDs' }[k];
}
function unitLabelOf(k: 'cpus' | 'memory_mb' | 'disk_gb' | 'pids'): string {
  return { cpus: 'CPUs', memory_mb: 'memory', disk_gb: 'disk', pids: 'PIDs' }[k];
}

/** Keys of the catalog. */
export const NODE_SETTING_KEYS: readonly string[] = NODE_SETTINGS.map((s) => s.key);
const BY_KEY = new Map(NODE_SETTINGS.map((s) => [s.key, s]));
export function nodeSettingMeta(key: string): NodeSettingMeta | undefined {
  return BY_KEY.get(key);
}

/** Default of a key as text (`2`, `docker, host`, `detected total minus reserve`). */
export function nodeSettingDefaultText(meta: NodeSettingMeta): string {
  if (meta.defaultText) return meta.defaultText;
  return formatNodeSetting(meta, meta.default);
}

/** A value as text, with its unit. */
export function formatNodeSetting(meta: NodeSettingMeta, value: unknown): string {
  // Unset = the named default in force ('no limit', 'by hand', …; VM-706), '—' only when nothing names it.
  if (value === null || value === undefined) return meta.defaultText ?? '—';
  if (Array.isArray(value)) return value.length ? value.join(', ') : 'none';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'object') {
    const e = Object.entries(value as Record<string, string>);
    return e.length ? e.map(([k, v]) => `${k}=${v}`).join(', ') : 'none';
  }
  if (typeof value === 'number') {
    const n = Math.round(value * 100) / 100;
    return meta.unit ? `${n}${meta.unit === '%' || meta.unit === '°C' ? '' : ' '}${meta.unit}` : String(n);
  }
  return String(value);
}

/**
 * Parses a CLI/text value for a key (`vibem node set --set key=value`): `default` → null (back to the default),
 * numbers, `true/false/on/off/yes/no`, comma-separated lists, `k=v,…` maps. Throws with a human message.
 */
export function parseNodeSettingText(key: string, text: string): unknown {
  const meta = nodeSettingMeta(key);
  if (!meta) throw new Error(`unknown node setting ${key} (see vibem node set --help)`);
  if (meta.type === 'status') throw new Error(`${key} changes with vibem node cordon|uncordon|drain`);
  const t = text.trim();
  if (t === 'default') return null;
  const list = () =>
    t === '' || t === 'none'
      ? []
      : t
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
  switch (meta.type) {
    case 'number':
    case 'int': {
      if (t === '' || t === 'none') {
        if (meta.default === null) return null;
        throw new Error(`${key} needs a number`);
      }
      const n = Number(t);
      if (!Number.isFinite(n)) throw new Error(`${key} needs a number, not ${t}`);
      return n;
    }
    case 'boolean':
      if (/^(true|on|yes|1)$/i.test(t)) return true;
      if (/^(false|off|no|0)$/i.test(t)) return false;
      throw new Error(`${key} needs true or false, not ${t}`);
    case 'enum':
      return t;
    case 'string':
      return t === '' || t === 'none' ? null : t;
    case 'enum_list':
    case 'string_list':
      return list();
    case 'map':
      return Object.fromEntries(
        list().map((kv) => {
          const i = kv.indexOf('=');
          if (i < 1) throw new Error(`${key} needs key=value items, not ${kv}`);
          return [kv.slice(0, i), kv.slice(i + 1)];
        }),
      );
  }
}

/**
 * Checks a value against the catalog (type, bounds, options, pattern); null = valid. `null` is always valid (back to
 * the default). Work windows and prune windows are checked by the full schema (they need the schedule parser).
 */
export function nodeSettingProblem(key: string, value: unknown): string | null {
  const meta = nodeSettingMeta(key);
  if (!meta) return `${key} is not a node setting`;
  if (meta.type === 'status') return `${key} changes with the cordon/uncordon/drain actions`;
  if (value === null) return null;
  switch (meta.type) {
    case 'number':
    case 'int':
      if (typeof value !== 'number' || !Number.isFinite(value)) return `${key} must be a number`;
      if (meta.type === 'int' && !Number.isInteger(value)) return `${key} must be a whole number`;
      if (meta.min !== undefined && value < meta.min) return `${key} must be at least ${meta.min}`;
      if (meta.max !== undefined && value > meta.max) return `${key} must be at most ${meta.max}`;
      return null;
    case 'boolean':
      return typeof value === 'boolean' ? null : `${key} must be true or false`;
    case 'enum':
      return typeof value === 'string' && meta.options!.includes(value)
        ? null
        : `${key} must be one of ${meta.options!.join(', ')}`;
    case 'string':
      if (typeof value !== 'string' || value.length > 500) return `${key} must be a text`;
      return meta.pattern && !meta.pattern.test(value) ? `${key}: expected ${meta.patternHint}` : null;
    case 'enum_list':
    case 'string_list': {
      if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) return `${key} must be a list`;
      if (meta.maxItems !== undefined && value.length > meta.maxItems) {
        return `${key} takes at most ${meta.maxItems} items`;
      }
      if (meta.options) {
        const bad = value.find((v) => !meta.options!.includes(v as string));
        if (bad !== undefined) return `${key}: ${bad} is not one of ${meta.options.join(', ')}`;
      }
      if (meta.pattern) {
        const bad = value.find((v) => !meta.pattern!.test(v as string));
        if (bad !== undefined) return `${key}: ${bad} — expected ${meta.patternHint}`;
      }
      return null;
    }
    case 'map':
      if (typeof value !== 'object' || Array.isArray(value)) return `${key} must be key=value pairs`;
      return Object.values(value as object).every((v) => typeof v === 'string') ? null : `${key} values must be text`;
  }
}
