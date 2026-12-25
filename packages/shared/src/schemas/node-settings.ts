/**
 * Node settings (task VM-134): the stored `settings` map of a node, its validation and the effective value of every
 * catalog key ({@link NODE_SETTINGS}). Resource, capacity and scheduling keys keep their own node fields; the effective
 * view joins them so the UI, CLI and master read one flat map.
 */
import { z } from 'zod';
import { parseWorkWindow } from '../config/schedule.js';
import { named } from './registry.js';
import {
  NODE_RUN_MODES,
  NODE_SETTINGS,
  nodeSettingMeta,
  nodeSettingProblem,
  type AUTO_UPDATE_CHANNELS,
  type NODE_MEMORY_MODES,
  type NETWORK_CEILINGS,
  type NODE_RUNTIMES,
  type NodeRunMode,
  type THERMAL_POLICIES,
} from './node-settings-meta.js';

export * from './node-settings-meta.js';

/** Typed values of the keys stored in the node's `settings` map. */
export interface NodeSettingValues {
  'per_run_default.cpus': number | null;
  'per_run_default.memory_mb': number | null;
  'runs.swap_mb': number;
  'runs.cpu_shares': number;
  'runs.memory_high_pct': number;
  'runs.oom_score_adj': number;
  'max_runs_per_mode.dev': number | null;
  'max_runs_per_mode.test': number | null;
  'max_runs_per_mode.merge': number | null;
  'max_runs_per_mode.controller': number | null;
  'max_runs_per_mode.chat': number | null;
  'max_runs_per_mode.terminal': number | null;
  'placement.memory_mode': (typeof NODE_MEMORY_MODES)[number];
  max_load_per_core: number;
  thermal_policy: (typeof THERMAL_POLICIES)[number];
  'disk.gc_threshold_pct': number;
  'disk.gc_target_pct': number;
  'disk.host_floor_pct': number;
  'disk.images_budget_gb': number | null;
  'disk.caches_budget_gb': number | null;
  'runtime.allowed_runtimes': (typeof NODE_RUNTIMES)[number][];
  'runtime.allowed_modes': NodeRunMode[];
  'runtime.run_image': string | null;
  'runtime.docker_in_run': boolean;
  'runtime.docker_in_run_max_mb': number | null;
  'runtime.run_image_ttl_hours': number;
  'runtime.network_ceiling': (typeof NETWORK_CEILINGS)[number];
  'runtime.dns': string[];
  'runtime.extra_hosts': string[];
  'runtime.devices': boolean;
  'runtime.gpus': boolean;
  'runtime.allow_full_access': boolean;
  'runtime.allow_host_exec': boolean;
  'runtime.allow_test_machines': boolean;
  preferred_projects: string[];
  'maintenance.auto_update': (typeof AUTO_UPDATE_CHANNELS)[number];
  'maintenance.prune_window': string | null;
  'maintenance.update_check': boolean;
}
export type NodeSettingKey = keyof NodeSettingValues;

/** The effective value of a stored setting: the owner's value, else the catalog default. */
export function nodeSetting<K extends NodeSettingKey>(
  settings: Readonly<Record<string, unknown>> | null | undefined,
  key: K,
): NodeSettingValues[K] {
  const v = settings?.[key];
  if (v !== undefined && v !== null) return v as NodeSettingValues[K];
  const d = nodeSettingMeta(key)?.default;
  return (Array.isArray(d) ? [...d] : (d ?? null)) as NodeSettingValues[K];
}

/**
 * A stored list of node modes without `research`/`design` (VM-2471): their tasks run as dev runs, so the entries had no
 * effect. A list of only these becomes `dev`: it was meant for that work, and an empty scope would mean every mode.
 */
export function currentNodeRunModes(modes: readonly string[]): NodeRunMode[] {
  const kept = NODE_RUN_MODES.filter((m) => modes.includes(m));
  return kept.length || !modes.length ? kept : ['dev'];
}

const WINDOW_KEYS = new Set(['work_windows', 'maintenance.prune_window']);
function windowProblem(key: string, value: unknown): string | null {
  for (const w of Array.isArray(value) ? value : value === null ? [] : [value]) {
    try {
      parseWorkWindow(String(w));
    } catch {
      return `${key}: expected [days ]HH:MM-HH:MM, e.g. Mon-Fri 09:00-18:00, not ${String(w)}`;
    }
  }
  return null;
}

/** Problems of one key/value pair (catalog checks plus window syntax); null = valid. */
export function nodeSettingIssue(key: string, value: unknown): string | null {
  return nodeSettingProblem(key, value) ?? (WINDOW_KEYS.has(key) ? windowProblem(key, value) : null);
}

/**
 * Cross-key problems of the stored settings: a GC target not below the threshold. Values are effective ones (stored
 * or default).
 */
export function nodeSettingsProblems(settings: Readonly<Record<string, unknown>>): string[] {
  const out: string[] = [];
  const threshold = nodeSetting(settings, 'disk.gc_threshold_pct');
  const target = nodeSetting(settings, 'disk.gc_target_pct');
  if (target >= threshold)
    out.push(`disk.gc_target_pct (${target}) must be below disk.gc_threshold_pct (${threshold})`);
  return out;
}

/**
 * Node settings only the owner changes (task VM-36; `runtime.allow_host_exec` task VM-347; `runtime.allow_test_machines`
 * task VM-534): a controller's patch of one gets 403 — no danger switch opens them.
 */
export const OWNER_ONLY_NODE_SETTINGS: readonly string[] = [
  'runtime.allow_full_access',
  'runtime.allow_host_exec',
  'runtime.allow_test_machines',
];

const STORED = new Set(NODE_SETTINGS.filter((s) => s.storage === 'settings').map((s) => s.key));

/** The node's stored settings map (only `settings`-stored catalog keys, valid values; absent = default). */
export const NodeSettings = named(
  'NodeSettings',
  z.record(z.string(), z.unknown()).superRefine((map, ctx) => {
    for (const [k, v] of Object.entries(map)) {
      const problem = STORED.has(k) ? nodeSettingIssue(k, v) : `${k} is not a stored node setting`;
      if (problem) ctx.addIssue({ code: 'custom', path: [k], message: problem });
    }
  }),
  'Owner-set node settings (task VM-134): catalog key → value; absent keys use their default',
);
export type NodeSettings = Record<string, unknown>;

/** Effective value of every catalog key (task VM-134): `GET /nodes/:id` `effective_settings`. */
export const NodeEffectiveSettings = named('NodeEffectiveSettings', z.record(z.string(), z.unknown()));
export type NodeEffectiveSettings = Record<string, unknown>;

interface EffectiveInput {
  status: string;
  labels: Record<string, string>;
  taints: string[];
  work_windows: string[];
  capacity: { max_runs: number; min_free_ram_mb: number; max_temp_c: number };
  settings?: Readonly<Record<string, unknown>> | null;
  effective_resources: {
    reserve: { cpus: number | null; memory_mb: number | null; disk_gb: number | null };
    allocatable: { cpus: number | null; memory_mb: number | null; disk_gb: number | null; pids: number | null };
    limits_per_run_max: { cpus: number | null; memory_mb: number | null; disk_gb: number | null };
  };
}

/** Effective value of every catalog key of a node. */
export function effectiveNodeSettings(node: EffectiveInput): NodeEffectiveSettings {
  const out: Record<string, unknown> = {};
  const er = node.effective_resources;
  for (const meta of NODE_SETTINGS) {
    const [section, k] = meta.key.split('.') as [string, string];
    switch (meta.storage) {
      case 'resource': {
        const src =
          section === 'reserve' ? er.reserve : section === 'allocatable' ? er.allocatable : er.limits_per_run_max;
        out[meta.key] = (src as Record<string, number | null>)[k] ?? null;
        break;
      }
      case 'capacity':
        out[meta.key] = node.capacity[meta.key as 'max_runs'];
        break;
      case 'node':
        out[meta.key] = node[meta.key as 'labels' | 'taints' | 'work_windows' | 'status'];
        break;
      default:
        out[meta.key] = nodeSetting(node.settings, meta.key as NodeSettingKey);
    }
  }
  // An automatic per-run default is the per-run max.
  for (const k of ['cpus', 'memory_mb'] as const) {
    if (out[`per_run_default.${k}`] === null) out[`per_run_default.${k}`] = er.limits_per_run_max[k];
  }
  return out;
}

/** Network policies from widest to narrowest; a node's ceiling narrows a wider project policy (task VM-134). */
const NETWORK_ORDER = ['full', 'allowlist', 'none'] as const;
export function narrowNetwork<P extends (typeof NETWORK_ORDER)[number]>(
  policy: P,
  ceiling: (typeof NETWORK_ORDER)[number],
): (typeof NETWORK_ORDER)[number] {
  return NETWORK_ORDER.indexOf(policy) >= NETWORK_ORDER.indexOf(ceiling) ? policy : ceiling;
}
