import type { z } from 'zod';
import {
  DIAGNOSES_PER_HOUR,
  DUPLICATES_WINDOW_MINUTES,
  RUN_BACKGROUND_HOLD_MINUTES,
  RUN_LEFTOVER_GRACE_MINUTES,
  runTimings,
} from '../constants.js';
import { isRemovedProvider, modelProvider, PROVIDERS, REMOVED_PROVIDERS, type Provider } from '../schemas/common.js';
import { expandModeDefaults } from './mode-defaults.js';
import { isExplicitNull } from './path.js';
import {
  ANSWERING_CHANNELS,
  ConfigOverridesSchema,
  ConfigSchema,
  DEFAULT_CONFIG,
  NOTIFY_EVENTS,
  guardLevelTable,
  guardLevelTypes,
  shareText,
  VERIFICATION_LEVELS,
  VERIFICATION_PRESETS,
  type Config,
  type ConfigOverrides,
  type VerificationLevel,
  type VerificationPreset,
} from './schema.js';

/** Config layers in merge order (later wins). `default` is the built-in SPEC §5 defaults. */
export const CONFIG_LAYERS = ['default', 'global', 'project', 'mode', 'task'] as const;
export type ConfigLayer = (typeof CONFIG_LAYERS)[number];

/** Override documents per layer; missing layers are skipped. */
export type ConfigLayers = Partial<Record<Exclude<ConfigLayer, 'default'>, ConfigOverrides | null | undefined>>;

/** One validation problem with a dotted path into the config document (e.g. `modes.dev.effort`). */
export interface ConfigIssue {
  path: string;
  message: string;
}

export type ConfigValidation<T> = { ok: true; value: T } | { ok: false; errors: ConfigIssue[] };

/**
 * Records with free keys that get an explain entry of their own while they are empty (VM-2824), so a client can show the
 * setting with its default `{}`; with entries only their leaves are listed.
 */
const EMPTY_RECORD_ENTRIES: ReadonlySet<string> = new Set(['gate_hooks']);

/** Provenance of one leaf of the effective config (`vibem config get --effective --explain`). */
export interface ConfigExplainEntry {
  path: string;
  value: unknown;
  /** Layer the effective value comes from. */
  source: ConfigLayer;
  /** Earlier layers that set this path and were overridden, in merge order. */
  overridden: { source: ConfigLayer; value: unknown }[];
}

export interface EffectiveConfig {
  config: Config;
  /** Leaves in document order. Arrays and records with free keys (labels) are leaves: they are replaced whole. */
  explain: ConfigExplainEntry[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

/** Fixed-key objects of the config are merged key by key; everything else (arrays, label maps) is a leaf. */
const RECORD_PATHS = /^placement\.[^.]+\.(require|prefer)$/;
function isMergeable(path: string, v: unknown): v is Record<string, unknown> {
  return isPlainObject(v) && !RECORD_PATHS.test(path);
}

function toIssues(error: z.ZodError): ConfigIssue[] {
  return error.issues
    .map((i) => {
      const keys = i.code === 'unrecognized_keys' ? i.keys : [];
      const base = i.path.map(String).join('.');
      if (keys.length > 0) {
        return keys.map((k) => ({ path: base ? `${base}.${k}` : k, message: 'unknown key' }));
      }
      return [{ path: base || '(root)', message: i.message }];
    })
    .flat();
}

/** Pre-task-212 resource keys and where they live now. */
const LEGACY_RESOURCE_KEYS = { mem_limit_mb: 'memory_mb', cpus: 'cpus', pids: 'pids' } as const;

/**
 * One change {@link migrateConfigLayer} made to a stored or patched layer (VM-1601): the old key, its value, the key
 * that holds it now (null = nothing replaces it) and the line the owner's notice and a patch answer show.
 */
export interface ConfigLayerChange {
  key: string;
  value: unknown;
  use: string | null;
  note: string;
}

/** A value as the notice shows it: strings bare, lists joined, the rest as JSON. */
function shown(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return `[${value.join(', ')}]`;
  if (isExplicitNull(value)) return 'null';
  return JSON.stringify(value);
}

const REMOVED_WHY = 'Gemini and OpenRouter were removed from VibeMachine';

/**
 * The work modes whose run timings are derived from `max_run_minutes` (VM-1601). The research and design profiles go
 * whole ({@link migrateSideModes}).
 */
const TIMED_MODES = ['dev', 'test', 'merge'] as const;

/**
 * Settings retired by workflow v2 (VM-1601, proposal VM-1592 §4.4): dropped from a layer with a note saying why and
 * what holds it now. `why` gets the layer (a derived value is computed from the layer's own run length, else the
 * default's).
 */
const DROPPED: readonly {
  path: readonly string[];
  use: string | null;
  why: (layer: Record<string, unknown>) => string;
  /** The note leaves the value out: it may hold a pasted credential (`{"value": …}` of an old client). */
  hideValue?: boolean;
}[] = [
  // VM-1929: the danger switches are permission presets (`permissions_presets`); the master's startup sweep turns stored
  // ones into presets first, so only a patch or an imported layer still naming them reaches this row.
  ...(['allow_approvals', 'allow_security_changes', 'allow_all'] as const).flatMap((sw) =>
    [sw, `${sw}_until`].map((key) => ({
      path: ['controllers', key],
      use: `permissions_presets.${sw}`,
      why: () =>
        `the danger switch is a permission preset now: \`vibem config danger on ${sw}\` or Settings › Danger zone`,
    })),
  ),
  {
    path: ['alternation', 'test_every_runs'],
    use: 'workflow.mode',
    why: () => 'the count trigger is gone; `workflow.mode` decides when test runs start',
  },
  {
    path: ['alternation', 'review_gate'],
    use: 'workflow.max_review_tasks',
    why: () => 'the review gate is `workflow.max_review_tasks` now (0 = off)',
  },
  ...(['dev', 'test'] as const).map((m) => ({
    path: ['prompt_builder', m, 'max_tasks'],
    use: null,
    why: () =>
      m === 'dev'
        ? 'dev runs take tasks while dev work and run time are left'
        : 'a test pass verifies the tasks of its work cycle',
  })),
  ...(['dev', 'test', 'merge'] as const).map((m) => ({
    path: ['schedule', 'mode_windows', m],
    use: 'schedule.work_windows',
    why: () => 'mode windows are gone; `schedule.work_windows` still applies',
  })),
  ...TIMED_MODES.flatMap((m) =>
    (['min_minutes_for_new_task', 'warn_before_minutes'] as const).map((key) => ({
      path: ['modes', m, key],
      use: `modes.${m}.max_run_minutes`,
      why: (layer: Record<string, unknown>) => {
        const own = getConfigPath(layer, `modes.${m}.max_run_minutes`);
        const limit = typeof own === 'number' ? own : DEFAULT_CONFIG.modes[m].max_run_minutes;
        return `derived from the run length (now ${runTimings(limit)[key]})`;
      },
    })),
  ),
  { path: ['duplicates', 'window_minutes'], use: null, why: () => `now fixed at ${DUPLICATES_WINDOW_MINUTES}` },
  { path: ['runs', 'background_hold_minutes'], use: null, why: () => `now fixed at ${RUN_BACKGROUND_HOLD_MINUTES}` },
  { path: ['runs', 'leftover_grace_minutes'], use: null, why: () => `now fixed at ${RUN_LEFTOVER_GRACE_MINUTES}` },
  { path: ['failures', 'diagnoses_per_hour'], use: null, why: () => `now fixed at ${DIAGNOSES_PER_HOUR}` },
  // Retired before (dropped silently until VM-1601): `registry.prebuild_node_images` went with the node image builds
  // (VM-1581), `updates.auto_apply` with the self-update pipeline (VM-1582).
  { path: ['registry', 'prebuild_node_images'], use: null, why: () => 'nodes no longer build images' },
  // Settings v2 (VM-1695): the registry is the `registry` role's integration row; the master's data migration moved
  // the stored values (kind, URL, namespace, login, secrets) onto the row and set the role before this sweep drops them.
  {
    path: ['registry'],
    use: 'integrations.roles.registry',
    why: () => 'the registry is the `registry` role and its integration (Settings › Registry, Integrations › Registry)',
    hideValue: true,
  },
  { path: ['updates', 'auto_apply'], use: null, why: () => 'the self-update pipeline is gone' },
  // VM-1757: the ai role never chose a run's account; the account priority and each account's allowed projects do.
  {
    path: ['integrations', 'roles', 'ai'],
    use: null,
    why: () =>
      "runs never read it: the account priority and each AI account's allowed projects pick a run's account " +
      '(Integrations › AI)',
  },
  // Settings v2 (VM-1693): a channel's own settings live on its integration row; the master's data migration moved the
  // stored values there before this sweep drops them.
  ...(['telegram', 'ntfy', 'discord', 'slack', 'matrix', 'smtp', 'webhook'] as const).map((channel) => ({
    path: ['notifications', channel],
    use: null,
    why: () => `the channel's settings moved to its \`${channel}\` integration (Integrations › Notifications)`,
    hideValue: true,
  })),
  // Gemini and OpenRouter removed (VM-1726): their profiles and the paid live smoke checks' spend caps.
  ...REMOVED_PROVIDERS.map((p) => ({
    path: ['model_policy', 'providers', p],
    use: null,
    why: () => REMOVED_WHY,
  })),
  // The Rules page (VM-1735): the master's data migration moved every stored layer's additional instructions into the
  // versioned prompts `rules` / `rules.<mode>` of that layer before this sweep; a layer that still has one (an old
  // import) keeps its text in the note.
  ...([[], ['dev'], ['test'], ['merge']] as const).map((mode) => ({
    path: ['prompt_builder', ...mode, 'extra'],
    use: 'the Rules page (`vibem rules`)',
    why: () =>
      `run instructions live on the Rules page (\`vibem rules set${mode.length ? ` --mode ${mode[0]}` : ''}\`)`,
  })),
  // VM-1890: research and design tasks run as dev runs (VM-1839/1840) with the dev role; their own roles went.
  ...(['permissions', 'permissions_until'] as const).flatMap((key) =>
    (['research', 'design'] as const).map((role) => ({
      path: [key, role],
      use: `${key}.dev`,
      why: () =>
        `${role} tasks run as dev runs and use the dev role (\`${key}.dev\`, Settings › Permissions); ` +
        `set what they need there`,
    })),
  ),
  {
    path: ['integrations', 'smoke_spend_cap_usd'],
    use: null,
    why: () => 'the paid live smoke checks went with Gemini and OpenRouter',
  },
];

/** Objects whose keys all went: removed with the key (`schedule.mode_windows` with its three modes). */
const DROPPED_PARENTS: readonly (readonly string[])[] = [['schedule', 'mode_windows'], ['runs']];

/**
 * The verification keys workflow v2 merged into the two levels (VM-1602, proposal VM-1592 §4.6): `targeted_tests`,
 * `full_gate` and `allow_e2e` into `prompt_builder.dev.verification` (`minimal | targeted | full`), `full_suite` and
 * `browser_checks` into the new `prompt_builder.test.verification` (`queue | full`). Per layer the strongest setting
 * wins: `full` when e2e, a full gate or `verification: full` was on, else `minimal` without covering tests, else
 * `targeted`. A layer without the old keys is left as it is.
 */
function migrateVerification(out: Record<string, unknown>, changes: ConfigLayerChange[]): Record<string, unknown> {
  const pb = out.prompt_builder;
  if (!isPlainObject(pb)) return out;
  let next: Record<string, unknown> = pb;
  const dev = pb.dev;
  if (isPlainObject(dev) && ['targeted_tests', 'full_gate', 'allow_e2e'].some((k) => k in dev)) {
    const use = 'prompt_builder.dev.verification';
    const old = (['targeted_tests', 'full_gate', 'allow_e2e'] as const).filter((k) => k in dev);
    // The key (old or `verification` itself) that sets the level: `full` from e2e or a full gate, `minimal` from no
    // covering tests; the old defaults (`full_gate: never`, `allow_e2e: false`, `verification: targeted`) set nothing.
    const sets = (k: string, v: unknown): 'minimal' | 'full' | null => {
      if (k === 'allow_e2e') return v === true ? 'full' : null;
      if (k === 'full_gate') return v === 'always' || v === 'if_code_changed' ? 'full' : null;
      if (k === 'verification') return v === 'full' ? 'full' : null;
      return v === false ? 'minimal' : null;
    };
    const full = [...old, 'verification'].some((k) => sets(k, dev[k]) === 'full');
    const name = full ? 'full' : dev.targeted_tests === false ? 'minimal' : 'targeted';
    for (const k of old) {
      const key = `prompt_builder.dev.${k}`;
      changes.push({
        key,
        value: dev[k],
        use,
        note:
          sets(k, dev[k]) === name
            ? `\`${key}\` ${shown(dev[k])} → \`${use}\` ${name}${name === 'full' ? ' (the full gate including e2e, before each task goes to review)' : ''}`
            : `\`${key}\` ${shown(dev[k])} merged into \`${use}\` ${name}`,
      });
    }
    if (dev.verification === 'full' && !old.some((k) => sets(k, dev[k]) === 'full')) {
      changes.push({
        key: use,
        value: 'full',
        use,
        note: `\`${use}\` full now means the full gate including e2e before each task goes to review (was: the unit suite once)`,
      });
    }
    const { targeted_tests: _t, full_gate: _g, allow_e2e: _e, ...rest } = dev;
    next = { ...next, dev: { ...rest, verification: name } };
  }
  const test = pb.test;
  if (isPlainObject(test) && ('full_suite' in test || 'browser_checks' in test)) {
    const use = 'prompt_builder.test.verification';
    // Both old keys describe a full pass; an explicit `queue` in the same layer stays.
    const level = test.verification === 'queue' ? 'queue' : 'full';
    for (const k of ['full_suite', 'browser_checks'] as const) {
      if (!(k in test)) continue;
      const key = `prompt_builder.test.${k}`;
      const why =
        k === 'full_suite' && test[k] === 'when_review'
          ? ' (a test pass always has tasks to verify now, so when_review equals every_session)'
          : k === 'browser_checks' && test[k] === 'never'
            ? ' (browser checks run only when the project has a web UI)'
            : '';
      changes.push({
        key,
        value: test[k],
        use,
        note: `\`${key}\` ${shown(test[k])} merged into \`${use}\` ${level}${why}`,
      });
    }
    const { full_suite: _s, browser_checks: _b, ...rest } = test;
    next = { ...next, test: { ...rest, verification: level } };
  }
  return next === pb ? out : { ...out, prompt_builder: next };
}

/**
 * `cycle.size` (and `alternation.test_review_threshold`, which became it) is the review-queue limit again (VM-2126):
 * `workflow.max_review_tasks`, unless that is set in the same layer. A value that is not a valid limit is dropped.
 */
function moveReviewLimit(
  out: Record<string, unknown>,
  key: string,
  value: unknown,
  changes: ConfigLayerChange[],
): Record<string, unknown> {
  const use = 'workflow.max_review_tasks';
  const workflow: Record<string, unknown> = isPlainObject(out.workflow) ? { ...out.workflow } : {};
  const valid = typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 500;
  const kept = valid && !('max_review_tasks' in workflow);
  changes.push({
    key,
    value,
    use,
    note: kept
      ? `\`${key}\` ${shown(value)} → \`${use}\` ${shown(value)} (at this many tasks in review dev pauses and test runs start)`
      : `\`${key}\` ${shown(value)} dropped: ${valid ? `\`${use}\` is set in the same layer` : `not a valid \`${use}\``}`,
  });
  if (!kept) return out;
  return { ...out, workflow: { ...workflow, max_review_tasks: value } };
}

/**
 * `alternation` became `cycle` (VM-1606, proposal VM-1592 §4.5): `test_max_hours` → `cycle.max_hours` (a `cycle.*`
 * set in the same layer wins); any other `alternation` key goes. `cycle.size` (VM-1786), and
 * `test_review_threshold`, which had become it, move to `workflow.max_review_tasks` (VM-2126).
 */
function migrateCycle(out: Record<string, unknown>, changes: ConfigLayerChange[]): Record<string, unknown> {
  if (isPlainObject(out.cycle) && 'size' in out.cycle) {
    const { size, ...cycle } = out.cycle;
    out = Object.keys(cycle).length > 0 ? { ...out, cycle } : (({ cycle: _, ...rest }) => rest)(out);
    out = moveReviewLimit(out, 'cycle.size', size, changes);
  }
  if (!('alternation' in out)) return out;
  const { alternation, ...others } = out;
  let rest = others;
  const cycle: Record<string, unknown> = isPlainObject(rest.cycle) ? { ...rest.cycle } : {};
  const renames = { test_max_hours: 'max_hours' } as const;
  if (isPlainObject(alternation)) {
    for (const [k, v] of Object.entries(alternation)) {
      const key = `alternation.${k}`;
      const target = renames[k as keyof typeof renames];
      if (k === 'test_review_threshold') {
        rest = moveReviewLimit(rest, key, v, changes);
        continue;
      }
      if (!target) {
        changes.push({ key, value: v, use: null, note: `\`${key}\` ${shown(v)} dropped: the setting is gone` });
        continue;
      }
      const use = `cycle.${target}`;
      const kept = !(target in cycle);
      if (kept) cycle[target] = v;
      changes.push({
        key,
        value: v,
        use,
        note: kept
          ? `\`${key}\` ${shown(v)} → \`${use}\` (the longest dev phase of workflow.mode direct)`
          : `\`${key}\` ${shown(v)} dropped: \`${use}\` is set in the same layer`,
      });
    }
  } else {
    changes.push({
      key: 'alternation',
      value: alternation,
      use: null,
      note: `\`alternation\` ${shown(alternation)} dropped: the setting is gone`,
    });
  }
  return Object.keys(cycle).length || 'cycle' in rest ? { ...rest, cycle } : rest;
}

/**
 * The work cycle as one setting (VM-1723): `parallel.dev_runs` above 1 → `workflow.mode` parallel and
 * `workflow.max_dev_runs` that number, 1 → mode direct; `parallel.test_sessions` → `workflow.max_merge_test_runs`;
 * `parallel.tests` goes (direct runs a test pass alone, parallel beside dev). Every change gets a notice; a
 * `workflow.*` key set in the same layer wins.
 */
function migrateWorkflow(out: Record<string, unknown>, changes: ConfigLayerChange[]): Record<string, unknown> {
  const par = out.parallel;
  if (par === undefined) return out;
  const { parallel: _, ...rest } = out;
  if (!isPlainObject(par)) {
    changes.push({
      key: 'parallel',
      value: par,
      use: null,
      note: `\`parallel\` ${shown(par)} dropped: the setting is gone`,
    });
    return rest;
  }
  const workflow: Record<string, unknown> = isPlainObject(out.workflow) ? { ...out.workflow } : {};
  const move = (key: string, value: unknown, use: string, to: unknown, why: string) => {
    const kept = !(use.slice('workflow.'.length) in workflow);
    if (kept) workflow[use.slice('workflow.'.length)] = to;
    changes.push({
      key,
      value,
      use,
      note: kept
        ? `\`${key}\` ${shown(value)} → \`${use}\` ${shown(to)}${why}`
        : `\`${key}\` ${shown(value)} dropped: \`${use}\` is set in the same layer`,
    });
  };
  if ('dev_runs' in par) {
    const n = par.dev_runs;
    const parallel = typeof n === 'number' && n > 1;
    move(
      'parallel.dev_runs',
      n,
      'workflow.mode',
      parallel ? 'parallel' : 'direct',
      parallel ? ' (dev, merge and test runs at once)' : ' (one dev run, or one per open lane; then merge, then test)',
    );
    if (parallel) move('parallel.dev_runs', n, 'workflow.max_dev_runs', n, '');
  }
  if ('test_sessions' in par) {
    move(
      'parallel.test_sessions',
      par.test_sessions,
      'workflow.max_merge_test_runs',
      par.test_sessions,
      ' (merge runs and test runs at once, each)',
    );
  }
  if ('tests' in par) {
    changes.push({
      key: 'parallel.tests',
      value: par.tests,
      use: 'workflow.mode',
      note:
        `\`parallel.tests\` ${shown(par.tests)} dropped: \`workflow.mode\` decides it (direct = a test pass runs ` +
        'alone, parallel = beside dev runs)',
    });
  }
  for (const k of Object.keys(par).filter((k) => !['dev_runs', 'test_sessions', 'tests'].includes(k))) {
    changes.push({
      key: `parallel.${k}`,
      value: par[k],
      use: null,
      note: `\`parallel.${k}\` ${shown(par[k])} dropped: the setting is gone`,
    });
  }
  return Object.keys(workflow).length > 0 ? { ...rest, workflow } : rest;
}

/**
 * Tests beside dev as one setting (VM-1608, proposal VM-1592 §4.3): `parallel.concurrent_test` true → `parallel.tests`
 * beside_dev, false → exclusive (the old default, kept where a layer set it); `parallel.max_test_sessions` →
 * `parallel.test_sessions`. Automatic parallelism (VM-1642, §4.2): `parallel.max_lanes` → `parallel.dev_runs`, the
 * value as it is. A new key set in the same layer wins.
 */
function migrateParallel(out: Record<string, unknown>, changes: ConfigLayerChange[]): Record<string, unknown> {
  const par = out.parallel;
  if (!isPlainObject(par) || !('concurrent_test' in par || 'max_test_sessions' in par || 'max_lanes' in par)) {
    return out;
  }
  const { concurrent_test: concurrent, max_test_sessions: sessions, max_lanes: lanes, ...next } = par;
  if ('max_lanes' in par) {
    const key = 'parallel.max_lanes';
    const use = 'parallel.dev_runs';
    const kept = !('dev_runs' in next);
    if (kept) next.dev_runs = lanes;
    changes.push({
      key,
      value: lanes,
      use,
      note: kept
        ? `\`${key}\` ${shown(lanes)} → \`${use}\` (the total dev runs of the project, lanes included)`
        : `\`${key}\` ${shown(lanes)} dropped: \`${use}\` is set in the same layer`,
    });
  }
  if ('concurrent_test' in par) {
    const key = 'parallel.concurrent_test';
    const use = 'parallel.tests';
    const value = concurrent === true ? 'beside_dev' : 'exclusive';
    const kept = !('tests' in next);
    if (kept) next.tests = value;
    changes.push({
      key,
      value: concurrent,
      use,
      note: kept
        ? `\`${key}\` ${shown(concurrent)} → \`${use}\` ${value}${value === 'exclusive' ? ' (dev waits while a test pass runs; beside_dev is the new default)' : ''}`
        : `\`${key}\` ${shown(concurrent)} dropped: \`${use}\` is set in the same layer`,
    });
  }
  if ('max_test_sessions' in par) {
    const key = 'parallel.max_test_sessions';
    const use = 'parallel.test_sessions';
    const kept = !('test_sessions' in next);
    if (kept) next.test_sessions = sessions;
    changes.push({
      key,
      value: sessions,
      use,
      note: kept
        ? `\`${key}\` ${shown(sessions)} → \`${use}\``
        : `\`${key}\` ${shown(sessions)} dropped: \`${use}\` is set in the same layer`,
    });
  }
  return { ...out, parallel: next };
}

/**
 * Built-in model rules retired by VM-1660 (proposal VM-1597 §3.6): "80 % of the daily budget → sonnet low" (inert
 * while `budget.daily_usd` is null, the default) and "type chore → sonnet low" (it also caught large chores); the size
 * rules (VM-1659) replace them. A stored copy is recognised by its exact condition, change and reason.
 */
export const RETIRED_MODEL_RULES: readonly { rule: Record<string, unknown>; why: string }[] = [
  {
    rule: {
      when: { modes: ['dev'], types: ['chore'], providers: ['claude'] },
      set: { model: 'claude-sonnet-5-5', effort: 'low' },
      reason: 'chore: cheaper model',
    },
    why: 'it also caught large chores; size S tasks get the cheaper model',
  },
  {
    rule: {
      when: { min_budget_pct: 80, providers: ['claude'] },
      set: { model: 'claude-sonnet-5-5', effort: 'low' },
      reason: '80 % of the daily budget spent: cheaper model',
    },
    why: 'inert without `budget.daily_usd`; add your own `min_budget_pct` rule where a budget is set',
  },
  ...(['research', 'design'] as const).map((kind) => ({
    rule: {
      when: { modes: ['dev'], types: [kind], providers: ['claude'] },
      set: { model: 'claude-opus-5-5', effort: 'high' },
      reason: `${kind} task: stronger model`,
    },
    why: `the model table's ${kind} row (\`models.${kind}\`) sets the model of ${kind} tasks`,
  })),
];

const sameJson = (a: unknown, b: unknown): boolean => {
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && sameJson(a[k], b[k]));
  }
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
  return a === b;
};

/** The retired built-in model rules (VM-1660, VM-1957) a layer stored with its rules list, dropped with a note each. */
function migrateModelRules(out: Record<string, unknown>, changes: ConfigLayerChange[]): Record<string, unknown> {
  const policy = out.model_policy;
  if (!isPlainObject(policy) || !Array.isArray(policy.rules)) return out;
  const rules = policy.rules.filter((rule) => {
    const retired = RETIRED_MODEL_RULES.find((r) => sameJson(rule, r.rule));
    if (!retired) return true;
    changes.push({
      key: 'model_policy.rules',
      value: rule,
      use: null,
      note: `the built-in model rule "${String((rule as { reason?: unknown }).reason)}" dropped: ${retired.why}`,
    });
    return false;
  });
  return rules.length === policy.rules.length ? out : { ...out, model_policy: { ...policy, rules } };
}

/** Model ids of the removed providers: `gemini-*` (also `google/gemini-*`) and `openrouter/<vendor>/<model>`. */
const REMOVED_MODEL = /^\s*((google\/)?gemini-|openrouter\/)/i;
const isRemovedModel = (v: unknown): boolean => typeof v === 'string' && REMOVED_MODEL.test(v);

/**
 * Gemini and OpenRouter removed (VM-1726): a run profile (`modes.<mode>`, `controller`) whose provider or model is
 * theirs loses that provider and model (the layer below applies), a design variant of theirs goes, a fallback to them
 * goes (the layer below applies), and a model rule loses them from `when.providers` — and goes when it can no longer
 * match or would set one of them. `model_policy.providers.<p>` and the spend caps are {@link DROPPED} rows.
 */
function migrateRemovedProviders(out: Record<string, unknown>, changes: ConfigLayerChange[]): Record<string, unknown> {
  const drop = (key: string, value: unknown, what: string) =>
    changes.push({ key, value, use: null, note: `\`${key}\` ${shown(value)} dropped: ${what}` });
  const profile = (path: string, p: unknown): unknown => {
    if (!isPlainObject(p)) return p;
    const provider = isRemovedProvider(p.provider);
    const model = isRemovedModel(p.model);
    if (!provider && !model) return p;
    const next: Record<string, unknown> = { ...p };
    if (provider) {
      drop(`${path}.provider`, p.provider, `${REMOVED_WHY}; the provider of the layer below applies`);
      delete next.provider;
    }
    if (model) {
      drop(`${path}.model`, p.model, `${REMOVED_WHY}; the model of the layer below applies`);
      delete next.model;
    }
    return next;
  };
  let next = out;
  if (isPlainObject(next.modes)) {
    const modes: Record<string, unknown> = {};
    for (const [mode, p] of Object.entries(next.modes)) modes[mode] = profile(`modes.${mode}`, p);
    const design = modes.design;
    if (isPlainObject(design) && Array.isArray(design.variants)) {
      const variants = design.variants.filter((v, i) => {
        if (!isPlainObject(v) || !(isRemovedProvider(v.provider) || isRemovedModel(v.model))) return true;
        drop(`modes.design.variants.${i}`, v, REMOVED_WHY);
        return false;
      });
      if (variants.length !== design.variants.length) modes.design = { ...design, variants };
    }
    next = { ...next, modes };
  }
  if ('controller' in next) next = { ...next, controller: profile('controller', next.controller) };
  const limits = next.limits;
  if (isPlainObject(limits) && isPlainObject(limits.fallback)) {
    const fallback: Record<string, unknown> = {};
    for (const [mode, p] of Object.entries(limits.fallback)) {
      if (isRemovedProvider(p))
        drop(`limits.fallback.${mode}`, p, `${REMOVED_WHY}; the fallback of the layer below applies`);
      else fallback[mode] = p;
    }
    next = { ...next, limits: { ...limits, fallback } };
  }
  const policy = next.model_policy;
  if (isPlainObject(policy) && Array.isArray(policy.rules)) {
    let changed = false;
    const rules = policy.rules.flatMap((rule: unknown) => {
      if (!isPlainObject(rule)) return [rule];
      const when = isPlainObject(rule.when) ? rule.when : {};
      const set = isPlainObject(rule.set) ? rule.set : {};
      const reason = `the model rule "${String(rule.reason)}"`;
      if (isRemovedProvider(set.provider) || isRemovedModel(set.model)) {
        changed = true;
        drop('model_policy.rules', rule, `${reason} switches to a removed provider`);
        return [];
      }
      if (!Array.isArray(when.providers) || !when.providers.some(isRemovedProvider)) return [rule];
      changed = true;
      const providers = when.providers.filter((p) => !isRemovedProvider(p));
      if (providers.length === 0) {
        drop('model_policy.rules', rule, `${reason} matched only removed providers`);
        return [];
      }
      changes.push({
        key: 'model_policy.rules',
        value: rule,
        use: 'model_policy.rules',
        note: `${reason}: \`when.providers\` ${shown(when.providers)} → ${shown(providers)} (${REMOVED_WHY})`,
      });
      return [{ ...rule, when: { ...when, providers } }];
    });
    if (changed) next = { ...next, model_policy: { ...policy, rules } };
  }
  return next;
}

/** The rows of the model table (VM-1675): the session modes. */
const TABLE_ROWS = ['dev', 'test', 'merge', 'controller', 'chat'] as const;
const isProvider = (v: unknown): v is Provider => typeof v === 'string' && (PROVIDERS as readonly string[]).includes(v);

/**
 * The model table (VM-1675): a layer's `modes.<mode>.model|effort` and `controller.model|effort` move into the
 * `models.<mode>.<provider>` cell of the provider the same layer names (else the model's provider, else both columns);
 * `model_policy.providers.<p>` (the profile a run switched to) fills the `<p>` cells this layer leaves unset in the rows
 * whose provider is another (the layer's, else claude, the default); `limits.fallback` goes — the fallback is the
 * other provider's cell. A cell the layer already sets wins. One note per moved or dropped key.
 */
function migrateModelTable(out: Record<string, unknown>, changes: ConfigLayerChange[]): Record<string, unknown> {
  const profileKeys = (v: unknown) => isPlainObject(v) && ('model' in v || 'effort' in v);
  const modes = isPlainObject(out.modes) ? out.modes : null;
  const policy = isPlainObject(out.model_policy) ? out.model_policy : null;
  const limits = isPlainObject(out.limits) ? out.limits : null;
  const moving =
    (modes !== null && Object.values(modes).some(profileKeys)) ||
    profileKeys(out.controller) ||
    (policy !== null && 'providers' in policy) ||
    (limits !== null && 'fallback' in limits);
  if (!moving) return out;
  const own = isPlainObject(out.models) ? out.models : {};
  const added: Record<string, Record<string, Record<string, unknown>>> = {};
  const isSet = (row: string, p: string, field: string) => {
    const r = own[row];
    const cell = isPlainObject(r) ? r[p] : undefined;
    return (isPlainObject(cell) && field in cell) || added[row]?.[p]?.[field] !== undefined;
  };
  const put = (row: string, p: string, field: string, value: unknown) => {
    ((added[row] ??= {})[p] ??= {})[field] = value;
  };
  /**
   * Moves `model`/`effort` of one profile (`modes.dev`, `controller`) into its rows (`modes.dev` also into `chat`: a
   * chat ran on the dev profile); the rest of the profile stays.
   */
  const moveProfile = (
    key: string,
    rows: readonly string[],
    profile: Record<string, unknown>,
  ): Record<string, unknown> => {
    const columns: readonly Provider[] = isProvider(profile.provider)
      ? [profile.provider]
      : typeof profile.model === 'string' && modelProvider(profile.model)
        ? [modelProvider(profile.model)!]
        : PROVIDERS;
    const rest: Record<string, unknown> = { ...profile };
    for (const field of ['model', 'effort'] as const) {
      if (!(field in profile)) continue;
      const value = profile[field];
      delete rest[field];
      const uses: string[] = [];
      for (const row of rows) {
        for (const p of columns) {
          if (isSet(row, p, field)) continue;
          put(row, p, field, value);
          uses.push(`models.${row}.${p}.${field}`);
        }
      }
      const from = `${key}.${field}`;
      changes.push({
        key: from,
        value,
        use: uses[0] ?? null,
        note: uses.length
          ? `\`${from}\` ${shown(value)} → ${uses.map((u) => `\`${u}\``).join(' and ')} (${TABLE_WHY})`
          : `\`${from}\` ${shown(value)} dropped: \`models.${rows[0]}\` is set in the same layer`,
      });
    }
    return rest;
  };
  let next: Record<string, unknown> = { ...out };
  if (modes) {
    const moved: Record<string, unknown> = { ...modes };
    for (const row of ['dev', 'test', 'merge'] as const) {
      const profile = modes[row];
      if (isPlainObject(profile) && profileKeys(profile))
        moved[row] = moveProfile(`modes.${row}`, row === 'dev' ? ['dev', 'chat'] : [row], profile);
    }
    next.modes = moved;
  }
  if (isPlainObject(out.controller) && profileKeys(out.controller)) {
    next.controller = moveProfile('controller', ['controller'], out.controller);
  }
  if (policy && 'providers' in policy) {
    const { providers, ...rest } = policy;
    next.model_policy = rest;
    const rowProvider = (row: string): string => {
      const profile = row === 'controller' ? out.controller : row === 'chat' ? modes?.dev : modes?.[row];
      return isPlainObject(profile) && isProvider(profile.provider) ? profile.provider : 'claude';
    };
    for (const [p, profile] of Object.entries(isPlainObject(providers) ? providers : {})) {
      const key = `model_policy.providers.${p}`;
      if (!isProvider(p) || !isPlainObject(profile)) {
        changes.push({
          key,
          value: profile,
          use: null,
          note: `\`${key}\` ${shown(profile)} dropped: the setting is gone`,
        });
        continue;
      }
      const filled: string[] = [];
      for (const row of TABLE_ROWS) {
        if (rowProvider(row) === p) continue;
        for (const field of ['model', 'effort'] as const) {
          if (!(field in profile) || isSet(row, p, field)) continue;
          put(row, p, field, profile[field]);
          if (!filled.includes(row)) filled.push(row);
        }
      }
      changes.push({
        key,
        value: profile,
        use: filled.length ? `models.${filled[0]}.${p}` : null,
        note: filled.length
          ? `\`${key}\` ${shown(profile)} → the ${p} cells of \`models\` (${filled.join(', ')}) (${TABLE_WHY})`
          : `\`${key}\` ${shown(profile)} dropped: the ${p} cells of \`models\` are set (${TABLE_WHY})`,
      });
    }
    if (isPlainObject(providers) && Object.keys(providers).length === 0) {
      changes.push({
        key: 'model_policy.providers',
        value: providers,
        use: null,
        note: '`model_policy.providers` {} dropped',
      });
    }
  }
  if (limits && 'fallback' in limits) {
    const { fallback, ...rest } = limits;
    next.limits = rest;
    const entries = isPlainObject(fallback) ? Object.entries(fallback) : [['', fallback] as const];
    for (const [mode, value] of entries) {
      const key = mode ? `limits.fallback.${mode}` : 'limits.fallback';
      changes.push({
        key,
        value,
        use: null,
        note:
          value === 'none'
            ? `\`${key}\` none dropped: with \`limits.on_limit\` fallback every mode now falls back to the other provider's cell of \`models\``
            : `\`${key}\` ${shown(value)} dropped: the limit fallback is the other provider's cell of \`models\``,
      });
    }
  }
  if (Object.keys(added).length) {
    const models: Record<string, unknown> = { ...own };
    for (const [row, cells] of Object.entries(added)) {
      const r: Record<string, unknown> = isPlainObject(own[row]) ? { ...own[row] } : {};
      for (const [p, cell] of Object.entries(cells)) r[p] = { ...(isPlainObject(r[p]) ? r[p] : {}), ...cell };
      models[row] = r;
    }
    next = { ...next, models };
  }
  return next;
}

const TABLE_WHY = "the model table holds every mode's model and effort";

/**
 * The provider follows the account (VM-1906, owner 2026-12-14): a layer's `modes.<mode>.provider` and
 * `controller.provider` go — a run's provider is the provider of the account it gets, by account priority (VM-1728).
 * Runs after {@link migrateModelTable}, which still reads them
 * to pick the cells of moved models. A layer cannot see the accounts, so nothing is written in their place; one note
 * per dropped key. Modes left empty go with the other emptied objects; the `controller` namespace, empty now, goes.
 */
function migrateModeProviders(out: Record<string, unknown>, changes: ConfigLayerChange[]): Record<string, unknown> {
  const drop = (key: string, value: unknown) =>
    changes.push({
      key,
      value,
      use: null,
      note:
        `\`${key}\` ${shown(value)} dropped: the provider of a run is the provider of the account it gets, by ` +
        'account priority',
    });
  let next = out;
  if (isPlainObject(out.modes) && Object.values(out.modes).some((p) => isPlainObject(p) && 'provider' in p)) {
    const modes: Record<string, unknown> = { ...out.modes };
    for (const [mode, profile] of Object.entries(out.modes)) {
      if (!isPlainObject(profile) || !('provider' in profile)) continue;
      const { provider, ...rest } = profile;
      modes[mode] = rest;
      drop(`modes.${mode}.provider`, provider);
    }
    next = { ...next, modes };
  }
  if (isPlainObject(out.controller)) {
    // The `controller` namespace is gone with its last key: a layer storing it empty loses it too.
    const { provider, ...rest } = out.controller;
    if ('provider' in out.controller) drop('controller.provider', provider);
    if (Object.keys(rest).length === 0) {
      const { controller: _gone, ...others } = next;
      next = others;
    } else if ('provider' in out.controller) {
      next = { ...next, controller: rest };
    }
  }
  return next;
}

/** The account settings VM-1728 removed: the account's priority picks among the accounts of a provider. */
export const ACCOUNT_CHOICE_KEYS = ['account_order', 'account_strategy', 'accounts', 'reserved_accounts'] as const;

const ACCOUNT_WHY: Record<(typeof ACCOUNT_CHOICE_KEYS)[number], string> = {
  account_order:
    "an account's priority (Integrations › AI) picks among the accounts of a provider; set the " +
    'priorities to keep this order',
  account_strategy: 'a run takes the usable account of the best priority, of several the one with the most headroom',
  accounts: "every mode uses its provider's accounts by priority; the model table's other column is the limit fallback",
  reserved_accounts: "no account is reserved for a mode any more: every mode uses its provider's accounts by priority",
};

/**
 * Account choice from account priority only (VM-1728, owner 2026-12-13): `limits.account_order`,
 * `limits.account_strategy`, `limits.accounts.<mode>` and `limits.reserved_accounts` go. One note per key that held
 * something (each mode list on its own); empty lists, which change nothing, go silently. A layer cannot see the
 * accounts: the master's startup sweep turns the global `account_order` into account priorities before this runs.
 */
function migrateAccountChoice(out: Record<string, unknown>, changes: ConfigLayerChange[]): Record<string, unknown> {
  const limits = out.limits;
  if (!isPlainObject(limits) || !ACCOUNT_CHOICE_KEYS.some((k) => k in limits)) return out;
  const rest: Record<string, unknown> = { ...limits };
  const drop = (key: string, value: unknown, why: string) =>
    changes.push({ key, value, use: null, note: `\`${key}\` ${shown(value)} dropped: ${why}` });
  for (const k of ACCOUNT_CHOICE_KEYS) {
    if (!(k in limits)) continue;
    const value = limits[k];
    delete rest[k];
    if (Array.isArray(value) && value.length === 0) continue;
    if (k === 'accounts' && isPlainObject(value)) {
      for (const [mode, list] of Object.entries(value)) {
        if (Array.isArray(list) && list.length === 0) continue;
        drop(`limits.accounts.${mode}`, list, ACCOUNT_WHY.accounts);
      }
      continue;
    }
    drop(`limits.${k}`, value, ACCOUNT_WHY[k]);
  }
  return { ...out, limits: rest };
}

/** Whether a layer stores one of the {@link ACCOUNT_CHOICE_KEYS} (empty ones go without a note). */
const hasAccountChoice = (doc: Record<string, unknown>) =>
  isPlainObject(doc.limits) && ACCOUNT_CHOICE_KEYS.some((k) => k in (doc.limits as Record<string, unknown>));

/**
 * The controller refresh threshold (`controller.refresh_after_tokens`, else `controller.refresh_after`, task VM-78) is
 * the controllers' context warning since VM-1679: `context_limits.controller.warn` and `context_limits.global_controller.warn`
 * (a value set in the same layer wins).
 */
function migrateRefresh(out: Record<string, unknown>, changes: ConfigLayerChange[]): Record<string, unknown> {
  const c = out.controller;
  if (!isPlainObject(c) || !('refresh_after' in c || 'refresh_after_tokens' in c)) return out;
  const { refresh_after: share, refresh_after_tokens: tokens, ...controller } = c;
  const value =
    typeof tokens === 'number' && tokens > 0 ? tokens : typeof share === 'number' && share > 0 ? share : null;
  const context: Record<string, unknown> = isPlainObject(out.context_limits) ? { ...out.context_limits } : {};
  const set: string[] = [];
  if (value !== null) {
    for (const kind of ['controller', 'global_controller']) {
      const t: Record<string, unknown> = isPlainObject(context[kind]) ? { ...context[kind] } : {};
      if ('warn' in t) continue;
      // A share is written as one (VM-1730: `0.4` → `"40%"`).
      context[kind] = { ...t, warn: value <= 1 ? shareText(value) : value };
      set.push(`context_limits.${kind}.warn`);
    }
  }
  for (const [key, v] of [
    ['refresh_after', share],
    ['refresh_after_tokens', tokens],
  ] as const) {
    if (!(key in c)) continue;
    const from = `controller.${key}`;
    const used = v === value && value !== null;
    changes.push({
      key: from,
      value: v,
      use: 'context_limits.controller.warn',
      note:
        used && set.length > 0
          ? `\`${from}\` ${shown(v)} → \`${set.join('`, `')}\` (the controllers' context warning)`
          : `\`${from}\` ${shown(v)} dropped: ${used ? '`context_limits.*.warn` is set in the same layer' : 'superseded by `context_limits.controller.warn`'}`,
    });
  }
  return { ...out, controller, ...(set.length > 0 ? { context_limits: context } : {}) };
}

/**
 * One agent policy and one pin list (VM-1732): `packages.agent_policy` becomes `tools.agent_policy` of the same layer
 * (the per-layer alias it was: a layer's own `tools.agent_policy` wins), a stored `tools.agent_policy: null` (= "the
 * older setting") goes, and `packages.pins` (attr → nixpkgs commit) joins `tools.pins` (a key the layer already pins
 * there keeps that value).
 */
function migrateToolKnobs(out: Record<string, unknown>, changes: ConfigLayerChange[]): Record<string, unknown> {
  const pkgs = out.packages;
  const hasPolicy = isPlainObject(pkgs) && 'agent_policy' in pkgs;
  const hasPins = isPlainObject(pkgs) && 'pins' in pkgs;
  const nullPolicy = isPlainObject(out.tools) && 'agent_policy' in out.tools && out.tools.agent_policy === null;
  if (!hasPolicy && !hasPins && !nullPolicy) return out;
  const tools: Record<string, unknown> = isPlainObject(out.tools) ? { ...out.tools } : {};
  const packages: Record<string, unknown> = isPlainObject(pkgs) ? { ...pkgs } : {};
  if (nullPolicy && !hasPolicy) {
    delete tools.agent_policy;
    changes.push({
      key: 'tools.agent_policy',
      value: null,
      use: 'tools.agent_policy',
      note:
        '`tools.agent_policy` null dropped: it meant "follow Agents adding packages", which is now this one setting; ' +
        'the layer inherits the policy',
    });
  }
  if (hasPolicy) {
    const value = packages.agent_policy;
    delete packages.agent_policy;
    const own = typeof tools.agent_policy === 'string';
    if (!own) tools.agent_policy = value;
    changes.push({
      key: 'packages.agent_policy',
      value,
      use: 'tools.agent_policy',
      note: own
        ? `\`packages.agent_policy\` ${shown(value)} dropped: \`tools.agent_policy\` is set in the same layer and wins (one agent policy)`
        : `\`packages.agent_policy\` ${shown(value)} → \`tools.agent_policy\` (one agent policy for tools and packages)`,
    });
  }
  if (hasPins) {
    const value = packages.pins;
    delete packages.pins;
    const pins: Record<string, unknown> = isPlainObject(tools.pins) ? { ...tools.pins } : {};
    const moved: string[] = [];
    const kept: string[] = [];
    if (isPlainObject(value)) {
      for (const [attr, commit] of Object.entries(value)) {
        if (attr in pins) kept.push(attr);
        else {
          pins[attr] = commit;
          moved.push(attr);
        }
      }
    }
    if (moved.length > 0 || isPlainObject(tools.pins)) tools.pins = pins;
    changes.push({
      key: 'packages.pins',
      value,
      use: 'tools.pins',
      note:
        `\`packages.pins\` ${shown(value)} → \`tools.pins\` (one pin list: a version pins a tool, a nixpkgs commit a ` +
        `package)` +
        (kept.length ? `; \`tools.pins\` already pinned ${kept.map((k) => `\`${k}\``).join(', ')}, kept` : ''),
    });
  }
  const next: Record<string, unknown> = { ...out };
  if (isPlainObject(out.tools) || Object.keys(tools).length > 0) next.tools = tools;
  if (isPlainObject(pkgs)) next.packages = packages;
  return next;
}

/**
 * Context thresholds in one explicit unit (VM-1730): a bare fraction (≤ 1, the share of the context window that
 * `controller.refresh_after` and early VM-1679 layers stored) is written as a percentage (`0.4` → `"40%"`), tokens
 * stay numbers.
 */
function migrateContextUnits(out: Record<string, unknown>, changes: ConfigLayerChange[]): Record<string, unknown> {
  if (!isPlainObject(out.context_limits)) return out;
  let changed = false;
  const context: Record<string, unknown> = { ...out.context_limits };
  for (const [kind, t] of Object.entries(context)) {
    if (!isPlainObject(t)) continue;
    const next: Record<string, unknown> = { ...t };
    for (const key of ['warn', 'critical'] as const) {
      const v = t[key];
      if (typeof v !== 'number' || !(v > 0 && v <= 1)) continue;
      next[key] = shareText(v);
      const path = `context_limits.${kind}.${key}`;
      changes.push({
        key: path,
        value: v,
        use: path,
        note: `\`${path}\` ${shown(v)} → "${shareText(v)}" (a share of the context window, written as one)`,
      });
      changed = true;
    }
    context[kind] = next;
  }
  return changed ? { ...out, context_limits: context } : out;
}

/**
 * Notifications as one table (VM-1734): `notifications.channels` (the channels that are on) goes into the table
 * `notifications.routes` — each event keeps only the channels that were on (an event the layer does not route is read
 * from the defaults) — and `notifications.allow_approvals` with its per-channel overrides
 * `notifications.allow_approvals_channels.*` becomes one flag per channel column, `notifications.approvals.*` (an
 * override wins over the general switch; a flag the layer already sets wins over both). Delivery is unchanged.
 */
function migrateNotificationTable(out: Record<string, unknown>, changes: ConfigLayerChange[]): Record<string, unknown> {
  const n = out.notifications;
  if (!isPlainObject(n)) return out;
  const hasChannels = 'channels' in n;
  const hasApprovals = 'allow_approvals' in n || 'allow_approvals_channels' in n;
  if (!hasChannels && !hasApprovals) return out;
  const {
    channels,
    allow_approvals: all,
    allow_approvals_channels: overrides,
    ...rest
  } = n as Record<string, unknown> & {
    channels?: unknown;
    allow_approvals?: unknown;
    allow_approvals_channels?: unknown;
  };
  const next: Record<string, unknown> = { ...rest };
  if (hasChannels) {
    if (Array.isArray(channels)) {
      const on = new Set(channels.filter((c): c is string => typeof c === 'string'));
      const routes: Record<string, unknown> = isPlainObject(n.routes) ? { ...n.routes } : {};
      const narrowed: string[] = [];
      for (const event of NOTIFY_EVENTS) {
        const own = routes[event];
        const base = Array.isArray(own) ? (own as unknown[]) : DEFAULT_CONFIG.notifications.routes[event];
        const kept = base.filter((c) => typeof c === 'string' && on.has(c));
        if (kept.length === base.length) continue;
        routes[event] = kept;
        narrowed.push(`\`${event}\` ${shown(base)} → ${shown(kept)}`);
      }
      if (narrowed.length > 0 || isPlainObject(n.routes)) next.routes = routes;
      changes.push({
        key: 'notifications.channels',
        value: channels,
        use: 'notifications.routes',
        note:
          `\`notifications.channels\` ${shown(channels)} dropped: a channel is on where the notification table ` +
          `(\`notifications.routes\`) ticks it` +
          (narrowed.length > 0
            ? `; events keep only the channels that were on: ${narrowed.join(', ')}`
            : '; every routed channel was on, the table is unchanged'),
      });
    } else {
      changes.push({
        key: 'notifications.channels',
        value: channels,
        use: 'notifications.routes',
        note: `\`notifications.channels\` ${shown(channels)} dropped: the notification table decides`,
      });
    }
  }
  if (hasApprovals) {
    const general = typeof all === 'boolean' ? all : undefined;
    const per: Record<string, unknown> = isPlainObject(overrides) ? overrides : {};
    const approvals: Record<string, unknown> = isPlainObject(n.approvals) ? { ...n.approvals } : {};
    const set: string[] = [];
    const kept: string[] = [];
    for (const ch of ANSWERING_CHANNELS) {
      const o = per[ch];
      const value = typeof o === 'boolean' ? o : general;
      if (value === undefined) continue;
      if (ch in approvals) {
        kept.push(ch);
        continue;
      }
      approvals[ch] = value;
      set.push(`\`${ch}\` ${value ? 'on' : 'off'}`);
    }
    if (set.length > 0 || isPlainObject(n.approvals)) next.approvals = approvals;
    const tail =
      (set.length > 0 ? `: ${set.join(', ')}` : ': nothing to carry over (every channel followed the layer below)') +
      (kept.length > 0
        ? `; \`notifications.approvals\` already set ${kept.map((k) => `\`${k}\``).join(', ')}, kept`
        : '');
    for (const [key, value] of [
      ['allow_approvals', all],
      ['allow_approvals_channels', overrides],
    ] as const) {
      if (!(key in n)) continue;
      changes.push({
        key: `notifications.${key}`,
        value,
        use: 'notifications.approvals',
        note:
          `\`notifications.${key}\` ${shown(value)} → \`notifications.approvals\` (one “approvals from this ` +
          `channel” flag per column of the notification table)${tail}`,
      });
    }
  }
  return { ...out, notifications: next };
}

/** `doc` without `path`; the removed value, or undefined when the path is not there. */
function without(doc: Record<string, unknown>, path: readonly string[]): [Record<string, unknown>, unknown] {
  const [head, ...rest] = path as [string, ...string[]];
  if (!(head in doc)) return [doc, undefined];
  if (rest.length === 0) {
    const { [head]: value, ...out } = doc;
    return [out, value];
  }
  const sub = doc[head];
  if (!isPlainObject(sub)) return [doc, undefined];
  const [next, value] = without(sub, rest);
  return [{ ...doc, [head]: next }, value];
}

/** Research and design became task types of dev runs (VM-1727, VM-1840). */
const SIDE_KINDS = ['research', 'design'] as const;
type SideKind = (typeof SIDE_KINDS)[number];
const SIDE_GONE = 'research and design tasks are dev work';
/** Fields of `modes.<kind>` that keep their meaning as `task_types.<kind>.<field>`. */
const TYPE_FIELDS: Record<SideKind, readonly string[]> = {
  research: ['write_paths', 'max_tasks'],
  design: ['write_paths', 'max_tasks', 'approval', 'concurrency', 'variants'],
};
/** Why a `modes.<kind>` field goes without a new home. */
const SIDE_FIELD_WHY: Record<string, string> = {
  enabled: 'research and design tasks always follow their type rules in dev runs',
  task_types: 'the rules are by task type: `task_types.research` and `task_types.design`',
  max_run_minutes: '`modes.dev.max_run_minutes` applies',
  finish_timeout_minutes: '`modes.dev.finish_timeout_minutes` applies',
  min_minutes_for_new_task: 'derived from `modes.dev.max_run_minutes`',
  warn_before_minutes: 'derived from `modes.dev.max_run_minutes`',
};
/** Per-mode sections whose research/design copies go: dev runs use the dev value for every task type. */
const SIDE_COPIES: readonly (readonly string[])[] = [
  ['context_limits'],
  ['limits', 'fallback'],
  ['placement'],
  ['run_as'],
  ['runtime'],
  ['network'],
  ['mcp'],
  ['skills'],
  ['vibem_mcp', 'tools'],
  ['prompt_builder'],
];

/**
 * The model rules an earlier sweep moved from `modes.research|design` into a layer without rules of its own, when the
 * layer's list is exactly those rules followed by the built-in ones (VM-2027); null otherwise.
 */
function sweptSideRules(
  rules: readonly unknown[],
): { kind: SideKind; set: Record<string, unknown>; rule: Record<string, unknown> }[] | null {
  const moved: { kind: SideKind; set: Record<string, unknown>; rule: Record<string, unknown> }[] = [];
  for (const rule of rules) {
    if (!isPlainObject(rule) || !isPlainObject(rule.when) || !isPlainObject(rule.set)) break;
    const kind = SIDE_KINDS.find((k) => rule.reason === `${k} task (was modes.${k})`);
    if (!kind || !sameJson(rule.when, { modes: ['dev'], types: [kind] })) break;
    moved.push({ kind, set: rule.set, rule });
  }
  if (moved.length === 0) return null;
  const rest = rules.slice(moved.length);
  return BUILT_IN_RULE_VERSIONS.some((v) => sameJson(rest, v)) ? moved : null;
}

/**
 * The built-in model rules as they are now and as earlier releases stored them: before VM-2217 (2026-12-22) the
 * size S rule set `claude-sonnet-5-5`, so a list swept before then still counts as the built-ins.
 */
const BUILT_IN_RULE_VERSIONS: readonly unknown[] = [
  DEFAULT_CONFIG.model_policy.rules,
  DEFAULT_CONFIG.model_policy.rules.map((r) =>
    r.reason === 'size S: cheaper model' ? { ...r, set: { ...r.set, model: 'claude-sonnet-5-5' } } : r,
  ),
];

/**
 * Research and design are task types of dev runs (VM-1840): a layer's `modes.research|design` move to
 * `task_types.<kind>` (paths, task count, design approval, variants and their concurrency; a `task_types` key set in the
 * same layer wins), their provider/model/effort to a model rule for dev runs of that type first in the layer's own
 * rules — a layer without rules gets the model table's `models.<kind>` row instead (VM-2027: a rules list there would
 * replace the inherited rules; the provider picks the column and goes, VM-1906) and a layer an earlier sweep gave
 * `[those rules, …the built-in rules]` is repaired the same way —, `guards.run.<kind>` to `task_types.<kind>.guards`; a model rule's `when.modes` research/design
 * becomes dev with that task type; the other per-mode copies (network, MCP, skills, accounts, …) go: dev runs use the
 * dev value. Each change gets a notice.
 */
function migrateSideModes(out: Record<string, unknown>, changes: ConfigLayerChange[]): Record<string, unknown> {
  const own = isPlainObject(out.task_types) ? out.task_types : {};
  const moved: Record<SideKind, Record<string, unknown>> = { research: {}, design: {} };
  const drop = (key: string, value: unknown, why: string) =>
    changes.push({ key, value, use: null, note: `\`${key}\` ${shown(value)} dropped: ${why}` });
  const put = (kind: SideKind, field: string, value: unknown, key: string) => {
    const use = `task_types.${kind}.${field}`;
    const ownRules = isPlainObject(own[kind]) ? own[kind] : {};
    if (field in ownRules || field in moved[kind]) {
      changes.push({
        key,
        value,
        use,
        note: `\`${key}\` ${shown(value)} dropped: \`${use}\` is set in the same layer`,
      });
      return;
    }
    moved[kind][field] = value;
    changes.push({ key, value, use, note: `\`${key}\` ${shown(value)} → \`${use}\` (${kind} tasks are dev work)` });
  };
  let next = out;
  const newRules: Record<string, unknown>[] = [];
  const hasRules = isPlainObject(out.model_policy) && Array.isArray(out.model_policy.rules);
  // Rows of the model table this layer gets (VM-2027), by row and provider; a cell the layer sets itself wins.
  const ownModels = isPlainObject(out.models) ? out.models : {};
  const rows: Record<string, Record<string, Record<string, unknown>>> = {};
  const toRow = (kind: SideKind, set: Record<string, unknown>, from: string) => {
    const columns: readonly Provider[] = isProvider(set.provider)
      ? [set.provider]
      : typeof set.model === 'string' && modelProvider(set.model)
        ? [modelProvider(set.model)!]
        : PROVIDERS;
    for (const field of ['model', 'effort'] as const) {
      if (!(field in set)) continue;
      const uses: string[] = [];
      for (const p of columns) {
        const row = ownModels[kind];
        const cell = isPlainObject(row) ? row[p] : undefined;
        if ((isPlainObject(cell) && field in cell) || rows[kind]?.[p]?.[field] !== undefined) continue;
        ((rows[kind] ??= {})[p] ??= {})[field] = set[field];
        uses.push(`models.${kind}.${p}.${field}`);
      }
      changes.push({
        key: `${from}.${field}`,
        value: set[field],
        use: uses[0] ?? null,
        note: uses.length
          ? `\`${from}.${field}\` ${shown(set[field])} → ${uses.map((u) => `\`${u}\``).join(' and ')} (${kind} tasks are ` +
            'dev work; the layer has no model rules of its own, so it keeps inheriting them)'
          : `\`${from}.${field}\` ${shown(set[field])} dropped: \`models.${kind}\` is set in the same layer`,
      });
    }
    if ('provider' in set) {
      changes.push({
        key: `${from}.provider`,
        value: set.provider,
        use: null,
        note:
          `\`${from}.provider\` ${shown(set.provider)} dropped: the provider of a run is the provider of the account ` +
          'it gets, by account priority',
      });
    }
  };
  if (isPlainObject(next.modes) && SIDE_KINDS.some((k) => k in (next.modes as object))) {
    const modes: Record<string, unknown> = { ...next.modes };
    for (const kind of SIDE_KINDS) {
      if (!(kind in modes)) continue;
      const profile = modes[kind];
      delete modes[kind];
      if (!isPlainObject(profile)) {
        drop(`modes.${kind}`, profile, SIDE_GONE);
        continue;
      }
      const set: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(profile)) {
        const key = `modes.${kind}.${k}`;
        if (TYPE_FIELDS[kind].includes(k)) put(kind, k, v, key);
        else if (k === 'provider' || k === 'model' || k === 'effort') set[k] = v;
        else drop(key, v, `${SIDE_GONE}; ${SIDE_FIELD_WHY[k] ?? 'the setting is gone'}`);
      }
      if (Object.keys(set).length === 0) continue;
      if (!hasRules) {
        toRow(kind, set, `modes.${kind}`);
        continue;
      }
      const rule = { when: { modes: ['dev'], types: [kind] }, set, reason: `${kind} task (was modes.${kind})` };
      newRules.push(rule);
      changes.push({
        key: `modes.${kind}`,
        value: set,
        use: 'model_policy.rules',
        note: `\`modes.${kind}\` ${shown(set)} → a model rule for dev runs of ${kind} tasks in \`model_policy.rules\``,
      });
    }
    next = { ...next, modes };
  }
  const guards = next.guards;
  if (isPlainObject(guards) && isPlainObject(guards.run) && SIDE_KINDS.some((k) => k in (guards.run as object))) {
    const run: Record<string, unknown> = { ...guards.run };
    for (const kind of SIDE_KINDS) {
      if (!(kind in run)) continue;
      const limits = run[kind];
      delete run[kind];
      if (!isPlainObject(limits)) {
        drop(`guards.run.${kind}`, limits, SIDE_GONE);
        continue;
      }
      for (const [k, v] of Object.entries(limits)) {
        const key = `guards.run.${kind}.${k}`;
        const use = `task_types.${kind}.guards.${k}`;
        const ownGuards = isPlainObject(own[kind]) && isPlainObject(own[kind].guards) ? own[kind].guards : {};
        const mine = (moved[kind].guards ??= {}) as Record<string, unknown>;
        if (k in ownGuards) {
          changes.push({
            key,
            value: v,
            use,
            note: `\`${key}\` ${shown(v)} dropped: \`${use}\` is set in the same layer`,
          });
          continue;
        }
        mine[k] = v;
        changes.push({ key, value: v, use, note: `\`${key}\` ${shown(v)} → \`${use}\` (${kind} tasks are dev work)` });
      }
    }
    next = { ...next, guards: { ...guards, run } };
  }
  for (const path of SIDE_COPIES) {
    for (const kind of SIDE_KINDS) {
      const [rest, value] = without(next, [...path, kind]);
      if (value === undefined) continue;
      const parent = path.join('.');
      drop(`${parent}.${kind}`, value, `${SIDE_GONE}; \`${parent}.dev\` applies to them`);
      next = rest;
    }
  }
  const policy = next.model_policy;
  let rules: unknown[] | null = isPlainObject(policy) && Array.isArray(policy.rules) ? policy.rules : null;
  if (
    rules?.some(
      (r) =>
        isPlainObject(r) &&
        isPlainObject(r.when) &&
        Array.isArray(r.when.modes) &&
        r.when.modes.some((m) => (SIDE_KINDS as readonly unknown[]).includes(m)),
    )
  ) {
    rules = rules.map((rule) => {
      if (!isPlainObject(rule) || !isPlainObject(rule.when) || !Array.isArray(rule.when.modes)) return rule;
      const modes = rule.when.modes as unknown[];
      const kinds = modes.filter((m): m is SideKind => (SIDE_KINDS as readonly unknown[]).includes(m));
      if (kinds.length === 0) return rule;
      const work = modes.filter((m) => !kinds.includes(m as SideKind));
      const when: Record<string, unknown> = { ...rule.when };
      if (work.length > 0) when.modes = work;
      else {
        // Only research/design: the rule now matches dev runs of those task types.
        when.modes = ['dev'];
        const types = Array.isArray(when.types)
          ? (when.types as unknown[]).filter((t) => kinds.includes(t as SideKind))
          : kinds;
        when.types = types.length > 0 ? types : kinds;
      }
      changes.push({
        key: 'model_policy.rules',
        value: rule,
        use: 'model_policy.rules',
        note:
          `the model rule "${String(rule.reason)}" ${shown(rule.when)} now matches ${shown(when)}: ` + `${SIDE_GONE}`,
      });
      return { ...rule, when };
    });
  }
  if (newRules.length > 0) rules = [...newRules, ...(rules ?? [])];
  // Repair (VM-2027): an earlier sweep stored `[the moved rules, …exactly the built-in rules]` in a layer that had none.
  const swept = rules ? sweptSideRules(rules) : null;
  if (swept) {
    for (const { kind, set, rule } of swept) {
      changes.push({
        key: 'model_policy.rules',
        value: rule,
        use: `models.${kind}`,
        note:
          `the model rule "${String(rule.reason)}" and the copy of the built-in rules after it are undone: the layer ` +
          'had no model rules of its own, so it inherits them again',
      });
      toRow(kind, set, `model_policy.rules "${String(rule.reason)}"`);
    }
    rules = null;
  }
  const before = isPlainObject(policy) ? policy.rules : undefined;
  if (rules && rules !== before) {
    next = { ...next, model_policy: { ...(isPlainObject(policy) ? policy : {}), rules } };
  } else if (swept && isPlainObject(policy)) {
    const { rules: _gone, ...rest } = policy;
    next = { ...next, model_policy: rest };
  }
  if (Object.keys(rows).length > 0) {
    const models: Record<string, unknown> = { ...ownModels };
    for (const [kind, cells] of Object.entries(rows)) {
      const own = isPlainObject(ownModels[kind]) ? ownModels[kind] : {};
      const merged: Record<string, unknown> = { ...own };
      for (const [p, cell] of Object.entries(cells)) {
        merged[p] = { ...cell, ...(isPlainObject(own[p]) ? own[p] : {}) };
      }
      models[kind] = merged;
    }
    next = { ...next, models };
  }
  const kinds = SIDE_KINDS.filter((k) => Object.keys(moved[k]).length > 0);
  if (kinds.length > 0) {
    const types: Record<string, unknown> = { ...own };
    for (const kind of kinds) {
      const mine = isPlainObject(own[kind]) ? own[kind] : {};
      const guards = moved[kind].guards
        ? { guards: { ...(moved[kind].guards as object), ...(isPlainObject(mine.guards) ? mine.guards : {}) } }
        : {};
      types[kind] = { ...moved[kind], ...mine, ...guards };
    }
    next = { ...next, task_types: types };
  }
  return next;
}

/** A copy of `doc` with `value` at `path` (objects on the way are created or copied). */
function withValue(doc: Record<string, unknown>, path: readonly string[], value: unknown): Record<string, unknown> {
  const [head, ...rest] = path;
  if (head === undefined) return doc;
  const child = doc[head];
  return {
    ...doc,
    [head]: rest.length === 0 ? value : withValue(isPlainObject(child) ? child : {}, rest, value),
  };
}

/** The keys a verification preset sets, in a fixed order. */
const PRESET_KEYS = Object.keys(VERIFICATION_PRESETS.standard) as (keyof VerificationPreset)[];

/**
 * The nearest verification level of a layer that sets verification keys but no level (task VM-1756): the level that
 * needs the fewest exceptions, counting a key the layer does not set as the standard value it inherits today; a tie
 * keeps `standard`. Returns the level and the exceptions it needs (the layer's own values that differ from the preset,
 * and the standard values a key the layer does not set must keep), or null when `standard` is nearest — the layer's
 * keys then stay as they are, as exceptions of the default level.
 */
export function nearestVerificationLevel(
  set: Partial<Record<keyof VerificationPreset, unknown>>,
): { level: VerificationLevel; exceptions: Partial<Record<keyof VerificationPreset, unknown>> } | null {
  const valueOf = (k: keyof VerificationPreset) => (k in set ? set[k] : VERIFICATION_PRESETS.standard[k]);
  const diff = (level: VerificationLevel) =>
    PRESET_KEYS.filter((k) => !sameJson(valueOf(k), VERIFICATION_PRESETS[level][k]));
  let best: VerificationLevel = 'standard';
  for (const level of VERIFICATION_LEVELS) if (diff(level).length < diff(best).length) best = level;
  if (best === 'standard') return null;
  return { level: best, exceptions: Object.fromEntries(diff(best).map((k) => [k, valueOf(k)])) };
}

/**
 * Verification keys to a level (task VM-1756), once per stored layer (the master's data migration
 * `VM-1756-verification-level`; not on every read, since the keys stay valid as exceptions): a layer that sets the
 * keys a level's preset covers but no `verification.level` gets its nearest level ({@link nearestVerificationLevel});
 * its keys equal to the preset go, the others stay as exceptions, and a key it did not set keeps the value it had as
 * an exception where the level would change it. Nothing changes when `standard` is nearest. Each change is named. The
 * input is not modified.
 */
export function verificationLevelOfLayer(doc: unknown): { doc: unknown; changes: ConfigLayerChange[] } {
  if (!isPlainObject(doc)) return { doc, changes: [] };
  const changes: ConfigLayerChange[] = [];
  const out = verificationLevelOf(doc, changes);
  return { doc: changes.length ? out : doc, changes };
}

function verificationLevelOf(out: Record<string, unknown>, changes: ConfigLayerChange[]): Record<string, unknown> {
  if (isPlainObject(out.verification) && 'level' in out.verification) return out;
  const set: Partial<Record<keyof VerificationPreset, unknown>> = {};
  for (const k of PRESET_KEYS) {
    const v = getConfigPath(out, k);
    if (v !== undefined) set[k] = v;
  }
  if (Object.keys(set).length === 0) return out;
  const nearest = nearestVerificationLevel(set);
  if (!nearest) return out;
  const use = 'verification.level';
  let next = withValue(out, ['verification', 'level'], nearest.level);
  for (const k of PRESET_KEYS) {
    const path = k.split('.');
    if (k in nearest.exceptions) {
      const value = nearest.exceptions[k];
      next = withValue(next, path, value);
      changes.push({
        key: k,
        value,
        use: k,
        note:
          k in set
            ? `\`${k}\` ${shown(value)} kept as an exception of \`${use}\` ${nearest.level}`
            : `\`${k}\` ${shown(value)} (the value it had) set as an exception of \`${use}\` ${nearest.level}`,
      });
    } else if (k in set) {
      next = without(next, path)[0];
      changes.push({
        key: k,
        value: set[k],
        use,
        note: `\`${k}\` ${shown(set[k])} → \`${use}\` ${nearest.level} (its preset sets the same)`,
      });
    }
  }
  // Objects the moves emptied (`prompt_builder.dev` once its only key went) go; ones stored empty stay.
  return withoutEmptied(next, out);
}

/**
 * Reads a layer's retired settings as their current form and names every change (VM-1601): the pre-task-212 keys
 * `resources.mem_limit_mb|cpus|pids` as `resources.limits.memory_mb|cpus|pids` (an explicit `resources.limits.*` in
 * the same layer wins), `updates.channel: main` as `prerelease` (VM-1360); the settings workflow v2 retired and older
 * retired ones are dropped. Each layer (global, project, mode and task overrides) is read on its own, so inheritance
 * keeps its meaning. The input is not modified.
 */
export function migrateConfigLayer(doc: unknown): { doc: unknown; changes: ConfigLayerChange[] } {
  if (!isPlainObject(doc)) return { doc, changes: [] };
  const changes: ConfigLayerChange[] = [];
  let out: Record<string, unknown> = doc;
  for (const d of DROPPED) {
    const [next, value] = without(out, d.path);
    if (value === undefined) continue;
    // An object a drop above emptied (`registry` once its `prebuild_node_images` went) goes without a second notice.
    if (isPlainObject(value) && Object.keys(value).length === 0) {
      out = next;
      continue;
    }
    const key = d.path.join('.');
    const was = d.hideValue ? '' : ` ${shown(value)}`;
    changes.push({ key, value, use: d.use, note: `\`${key}\`${was} dropped: ${d.why(doc)}` });
    out = next;
  }
  for (const parent of DROPPED_PARENTS) {
    const [next, value] = without(out, parent);
    if (value === undefined) continue;
    // Emptied by the drops above, or a value that was never an object of known keys (an explicit null): gone too.
    if (!isPlainObject(value) || Object.keys(value).length > 0) {
      const key = parent.join('.');
      changes.push({ key, value, use: null, note: `\`${key}\` ${shown(value)} dropped: the setting is gone` });
    }
    out = next;
  }
  out = migrateVerification(out, changes);
  out = migrateCycle(out, changes);
  out = migrateParallel(out, changes);
  out = migrateWorkflow(out, changes);
  out = migrateModelRules(out, changes);
  out = migrateRefresh(out, changes);
  out = migrateContextUnits(out, changes);
  out = migrateToolKnobs(out, changes);
  out = migrateRemovedProviders(out, changes);
  out = migrateSideModes(out, changes);
  out = migrateModelTable(out, changes);
  out = migrateModeProviders(out, changes);
  out = migrateAccountChoice(out, changes);
  out = migrateNotificationTable(out, changes);
  out = withoutEmptied(out, doc);
  if (isPlainObject(out.updates) && out.updates.channel === 'main') {
    changes.push({
      key: 'updates.channel',
      value: 'main',
      use: 'updates.channel',
      note: '`updates.channel` main → prerelease (renamed)',
    });
    out = { ...out, updates: { ...out.updates, channel: 'prerelease' } };
  }
  if (isPlainObject(out.resources)) {
    const resources: Record<string, unknown> = { ...out.resources };
    const legacy = (Object.keys(LEGACY_RESOURCE_KEYS) as (keyof typeof LEGACY_RESOURCE_KEYS)[]).filter(
      (k) => k in resources,
    );
    if (legacy.length > 0) {
      const limits: Record<string, unknown> = isPlainObject(resources.limits) ? { ...resources.limits } : {};
      for (const k of legacy) {
        const target = LEGACY_RESOURCE_KEYS[k];
        const kept = !(target in limits);
        if (kept) limits[target] = resources[k];
        changes.push({
          key: `resources.${k}`,
          value: resources[k],
          use: `resources.limits.${target}`,
          note: kept
            ? `\`resources.${k}\` ${shown(resources[k])} → \`resources.limits.${target}\``
            : `\`resources.${k}\` ${shown(resources[k])} dropped: \`resources.limits.${target}\` is set in the same layer`,
        });
        delete resources[k];
      }
      resources.limits = limits;
      out = { ...out, resources };
    }
  }
  // An `alternation` (VM-1606) or `controller` (VM-1906) stored empty goes too: the namespace is gone, nothing to tell
  // the owner; so do empty account lists (VM-1728).
  return {
    doc:
      changes.length || 'alternation' in doc || 'parallel' in doc || 'controller' in doc || hasAccountChoice(doc)
        ? out
        : doc,
    changes,
  };
}

/** Objects the drops emptied (`alternation: {}` after its only key went) are removed; ones stored empty stay. */
function withoutEmptied(out: Record<string, unknown>, before: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(out)) {
    const was = before[k];
    if (isPlainObject(v) && isPlainObject(was) && v !== was) {
      const pruned = withoutEmptied(v, was);
      if (Object.keys(pruned).length === 0 && Object.keys(was).length > 0) continue;
      result[k] = pruned;
    } else {
      result[k] = v;
    }
  }
  return result;
}

/**
 * {@link migrateConfigLayer} without the list of changes, with each per-mode group's `default` expanded into the modes
 * the layer does not name (VM-1664, {@link expandModeDefaults}): how every layer is read.
 */
export function normalizeConfigLayer(doc: unknown): unknown {
  return expandModeDefaults(migrateConfigLayer(doc).doc);
}

/** Validates one override layer (on write: global config, project overrides, mode or task overrides). */
export function validateConfigOverrides(doc: unknown): ConfigValidation<ConfigOverrides> {
  const r = ConfigOverridesSchema.safeParse(normalizeConfigLayer(doc));
  return r.success ? { ok: true, value: r.data } : { ok: false, errors: toIssues(r.error) };
}

/** Validates a complete config document. */
export function validateConfig(doc: unknown): ConfigValidation<Config> {
  const r = ConfigSchema.safeParse(doc);
  return r.success ? { ok: true, value: r.data } : { ok: false, errors: toIssues(r.error) };
}

/**
 * Deep merge: objects merge key by key, arrays and label maps are replaced, `null` replaces (e.g. `budget.daily_usd:
 * null` removes a budget), `undefined` keys are skipped. Inputs are not mutated.
 */
export function mergeConfig<T>(base: T, override: unknown, path = ''): T {
  if (override === undefined) return base;
  if (!isMergeable(path, base) || !isMergeable(path, override)) return structuredClone(override) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (v === undefined) continue;
    out[k] = mergeConfig(out[k], v, path ? `${path}.${k}` : k);
  }
  return out as T;
}

/** Records, for every leaf path set by `doc`, the layer and value. */
function collectLeaves(
  doc: unknown,
  source: ConfigLayer,
  sink: Map<string, { source: ConfigLayer; value: unknown }[]>,
  path = '',
): void {
  if (doc === undefined) return;
  if (path !== '' && !isMergeable(path, doc)) {
    const list = sink.get(path) ?? [];
    list.push({ source, value: doc });
    sink.set(path, list);
    return;
  }
  if (!isPlainObject(doc)) return;
  for (const [k, v] of Object.entries(doc)) collectLeaves(v, source, sink, path ? `${path}.${k}` : k);
}

/**
 * Error thrown when a layer or the merged result is invalid. `layer` names the offending layer (`effective` when
 * the layers are individually valid but the merge result is not).
 */
export class ConfigValidationError extends Error {
  constructor(
    public readonly layer: ConfigLayer | 'effective',
    public readonly errors: ConfigIssue[],
  ) {
    super(`invalid config (${layer}): ${errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`);
    this.name = 'ConfigValidationError';
  }
}

/**
 * The guard level (VM-1684, VM-1729): under `strict` / `loose` every `guards.run.<mode>.<key>` no layer set takes
 * `STRICT_RUN_GUARDS` / `LOOSE_RUN_GUARDS`; a value any layer set wins. `normal` changes nothing.
 */
function withGuardLevel(merged: unknown, sources: Map<string, { source: ConfigLayer; value: unknown }[]>): unknown {
  const c = merged as Config;
  const table = c.guards?.level ? guardLevelTable(c.guards.level) : null;
  if (!table) return merged;
  const run: Record<string, Record<string, unknown>> = structuredClone(c.guards.run) as never;
  for (const [mode, level] of Object.entries(table)) {
    for (const [key, value] of Object.entries(level)) {
      const set = (sources.get(`guards.run.${mode}.${key}`) ?? []).some((e) => e.source !== 'default');
      if (!set && run[mode]) run[mode][key] = value;
    }
  }
  // The task types' guards (VM-1840) follow the level the same way.
  const types = structuredClone(c.task_types) as unknown as Record<string, { guards: Record<string, unknown> }>;
  for (const [type, level] of Object.entries(guardLevelTypes(c.guards.level) ?? {})) {
    for (const [key, value] of Object.entries(level)) {
      const set = (sources.get(`task_types.${type}.guards.${key}`) ?? []).some((e) => e.source !== 'default');
      if (!set && types[type]) types[type].guards[key] = value;
    }
  }
  return { ...c, guards: { ...c.guards, run }, task_types: types };
}

/**
 * The verification level (task VM-1756): every key of its preset that no layer at or below the level's layer sets
 * takes the preset's value; a key such a layer sets is an exception and wins. A key set only above the level's layer
 * (the global layer, under a project's level) follows the level. `standard` equals the built-in defaults.
 */
function withVerificationLevel(
  merged: unknown,
  sources: Map<string, { source: ConfigLayer; value: unknown }[]>,
): unknown {
  const c = merged as Config;
  const level = c.verification?.level;
  if (!level) return merged;
  const rank = (layer: ConfigLayer) => CONFIG_LAYERS.indexOf(layer);
  const levelRank = rank((sources.get('verification.level') ?? []).at(-1)?.source ?? 'default');
  let out = merged as Record<string, unknown>;
  for (const [key, value] of Object.entries(VERIFICATION_PRESETS[level])) {
    const own = (sources.get(key) ?? []).filter((e) => e.source !== 'default').at(-1);
    if (own && rank(own.source) >= levelRank) continue;
    out = withValue(out, key.split('.'), value);
    // A value set above the level's layer no longer applies: the key reads as following the level (a default).
    if (own) sources.set(key, [...(sources.get(key) ?? []), { source: 'default', value }]);
  }
  return out;
}

/** Effective configs kept by {@link resolveConfig}: a few per project of an installation. */
const RESOLVED_MAX = 64;
const RESOLVED = new Map<string, EffectiveConfig>();

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const v of Object.values(value)) deepFreeze(v);
  return value;
}

/**
 * Computes the effective config: defaults → global → project → mode → task, with provenance for every leaf.
 * Each layer is validated first; throws `ConfigValidationError` with paths on invalid input.
 *
 * The result is shared between callers and frozen: the same layers give the same object. Validating them takes
 * milliseconds and the master asks on every scheduler step and every usage report of a streaming run (VM-3081).
 */
export function resolveConfig(layers: ConfigLayers = {}): EffectiveConfig {
  const key = JSON.stringify(CONFIG_LAYERS.map((layer) => (layer === 'default' ? null : (layers[layer] ?? null))));
  let resolved = RESOLVED.get(key);
  if (resolved) RESOLVED.delete(key);
  else resolved = deepFreeze(computeConfig(layers));
  // Most recently used last: the first one goes when the map is full.
  RESOLVED.set(key, resolved);
  if (RESOLVED.size > RESOLVED_MAX) RESOLVED.delete(RESOLVED.keys().next().value!);
  return resolved;
}

function computeConfig(layers: ConfigLayers): EffectiveConfig {
  const sources = new Map<string, { source: ConfigLayer; value: unknown }[]>();
  collectLeaves(DEFAULT_CONFIG, 'default', sources);
  let merged: unknown = DEFAULT_CONFIG;
  for (const layer of CONFIG_LAYERS) {
    if (layer === 'default') continue;
    const doc = layers[layer];
    if (doc === undefined || doc === null) continue;
    const v = validateConfigOverrides(doc);
    if (!v.ok) throw new ConfigValidationError(layer, v.errors);
    collectLeaves(v.value, layer, sources);
    merged = mergeConfig(merged, v.value);
  }
  merged = withGuardLevel(merged, sources);
  merged = withVerificationLevel(merged, sources);
  const final = validateConfig(merged);
  if (!final.ok) throw new ConfigValidationError('effective', final.errors);

  const explain: ConfigExplainEntry[] = [];
  const walk = (node: unknown, path: string): void => {
    if (EMPTY_RECORD_ENTRIES.has(path) && isPlainObject(node) && Object.keys(node).length === 0) {
      explain.push({ path, value: node, source: 'default', overridden: [] });
      return;
    }
    if (path !== '' && !isMergeable(path, node)) {
      const hist = sources.get(path) ?? [];
      const last = hist[hist.length - 1];
      explain.push({
        path,
        value: node,
        source: last?.source ?? 'default',
        overridden: hist.slice(0, -1),
      });
      return;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) walk(v, path ? `${path}.${k}` : k);
  };
  walk(final.value, '');
  return { config: final.value, explain };
}

/** Value at a dotted path (`modes.dev.model`) or `undefined`. */
export function getConfigPath(config: unknown, path: string): unknown {
  let cur: unknown = config;
  for (const key of path.split('.')) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[key];
  }
  return cur;
}

/**
 * JSON Merge Patch (RFC 7396) for override documents: objects merge key by key, `null` removes a key,
 * `{"$null": true}` stores an explicit `null` (overrides lower layers), anything else (arrays, scalars) replaces.
 * Returns a new document; `target` is not modified.
 */
export function applyMergePatch(target: unknown, patch: unknown): unknown {
  if (isExplicitNull(patch)) return null;
  if (!isPlainObject(patch)) return patch;
  const out: Record<string, unknown> = isPlainObject(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (v === null) delete out[k];
    else out[k] = applyMergePatch(out[k], v);
  }
  return out;
}

/** Dotted paths of the leaves that differ between two override documents (added, removed or changed). */
export function changedConfigPaths(before: unknown, after: unknown, path = ''): string[] {
  if (isPlainObject(before) && isPlainObject(after) && !RECORD_PATHS.test(path)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    return keys.flatMap((k) => changedConfigPaths(before[k], after[k], path ? `${path}.${k}` : k));
  }
  if (isPlainObject(before) && after === undefined && !RECORD_PATHS.test(path)) {
    return changedConfigPaths(before, {}, path);
  }
  if (before === undefined && isPlainObject(after) && !RECORD_PATHS.test(path)) {
    return changedConfigPaths({}, after, path);
  }
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [path || '(root)'];
}

/** Removes objects left empty (e.g. after `null` removals), except label maps where `{}` is a meaningful override. */
export function pruneEmptyObjects(doc: unknown, path = ''): unknown {
  if (!isPlainObject(doc) || RECORD_PATHS.test(path)) return doc;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc)) {
    const p = path ? `${path}.${k}` : k;
    const pruned = pruneEmptyObjects(v, p);
    if (isPlainObject(pruned) && Object.keys(pruned).length === 0 && !RECORD_PATHS.test(p)) continue;
    out[k] = pruned;
  }
  return out;
}

export { configPathKeys, overrideAtPath, EXPLICIT_NULL, isExplicitNull, storedAsPatch } from './path.js';
