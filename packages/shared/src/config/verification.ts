/**
 * The verification level (task VM-1756, owner plan 01M9QW370NAVRZRD0N71HAPJ2Y): `quick | standard | thorough` sets how
 * strictly work is checked through one preset of the verification keys. Like the guard level (VM-1684), every preset
 * key no layer sets takes the level's value and a value a layer sets wins: Settings shows it as an exception of the
 * level. `standard` is the built-in values, so a config that sets nothing checks as before. The details (test focus
 * areas, subagents, shared areas and commands of the pre-merge gate) are project content, not strictness: no level
 * sets them, they are listed under the level. The level is the baseline; the path map (VM-1745) adds checks by touched
 * path and a task's own `verification` field (VM-1746) adds checks for that task.
 */
import { DEFAULT_CONFIG, VERIFICATION_LEVELS, type Config, type VerificationLevel } from './schema.js';

/** The keys a level sets (flat config paths). */
export const VERIFICATION_PRESET_KEYS = [
  'prompt_builder.dev.verification',
  'prompt_builder.dev.ui_checks',
  'prompt_builder.test.verification',
  'prompt_builder.test.may_write_tests',
  'require_test_verification',
  'merge.pre_gate.max_packages',
  'merge.pre_gate.max_tasks',
] as const;
export type VerificationPresetKey = (typeof VERIFICATION_PRESET_KEYS)[number];

/** Keys listed under the level that no level sets (project content). */
export const VERIFICATION_DETAIL_KEYS = [
  'prompt_builder.dev.subagents',
  'prompt_builder.test.focus',
  'merge.pre_gate.commands',
  'merge.pre_gate.shared_paths',
] as const;

/** Every key the level covers: `verification.level`, the preset keys and the details. */
export const VERIFICATION_KEYS: readonly string[] = [
  'verification.level',
  ...VERIFICATION_PRESET_KEYS,
  ...VERIFICATION_DETAIL_KEYS,
];

export function isVerificationKey(path: string): boolean {
  return VERIFICATION_KEYS.includes(path);
}

export type VerificationPreset = { [K in VerificationPresetKey]: unknown };

const STANDARD: VerificationPreset = {
  'prompt_builder.dev.verification': DEFAULT_CONFIG.prompt_builder.dev.verification,
  'prompt_builder.dev.ui_checks': DEFAULT_CONFIG.prompt_builder.dev.ui_checks,
  'prompt_builder.test.verification': DEFAULT_CONFIG.prompt_builder.test.verification,
  'prompt_builder.test.may_write_tests': DEFAULT_CONFIG.prompt_builder.test.may_write_tests,
  require_test_verification: DEFAULT_CONFIG.require_test_verification,
  'merge.pre_gate.max_packages': DEFAULT_CONFIG.merge.pre_gate.max_packages,
  'merge.pre_gate.max_tasks': DEFAULT_CONFIG.merge.pre_gate.max_tasks,
};

/**
 * The presets. quick: dev runs check only what the task touched (no covering tests, no browser), a test pass checks
 * the review queue and only reports; standard: the built-in values; thorough: dev runs run the full gate including e2e
 * before review, and a branch over 3 packages or a merge over 5 tasks gets the pre-merge gate (when it has commands).
 * Every level keeps tasks waiting for a passing test run: switching that off is an exception.
 */
export const VERIFICATION_PRESETS: Record<VerificationLevel, VerificationPreset> = {
  quick: {
    ...STANDARD,
    'prompt_builder.dev.verification': 'minimal',
    'prompt_builder.dev.ui_checks': 'off',
    'prompt_builder.test.verification': 'queue',
    'prompt_builder.test.may_write_tests': false,
  },
  standard: STANDARD,
  thorough: {
    ...STANDARD,
    'prompt_builder.dev.verification': 'full',
    'prompt_builder.test.verification': 'full',
    'merge.pre_gate.max_packages': 3,
    'merge.pre_gate.max_tasks': 5,
  },
};

export interface VerificationLevelInfo {
  label: string;
  /** What the level checks, in one line. */
  line: string;
}

export const VERIFICATION_LEVEL_INFO: Record<VerificationLevel, VerificationLevelInfo> = {
  quick: {
    label: 'Quick',
    line:
      'Dev runs check only what a task touched (typecheck, lint, its own tests), no browser; a test pass checks the ' +
      'review queue and only reports.',
  },
  standard: {
    label: 'Standard',
    line:
      'Dev runs also run the tests covering what they touched and check changed pages in a browser; a test pass ' +
      'also runs the full suites once and may fix tests.',
  },
  thorough: {
    label: 'Thorough',
    line:
      'Dev runs also run the full quality gate including e2e before review; a branch over 3 packages or a merge ' +
      'over 5 tasks gets the pre-merge gate.',
  },
};

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function at(doc: unknown, path: string): unknown {
  let cur = doc;
  for (const seg of path.split('.')) {
    if (typeof cur !== 'object' || cur === null || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function setAt(doc: Record<string, unknown>, path: string, value: unknown): void {
  const segs = path.split('.');
  let cur = doc;
  for (const seg of segs.slice(0, -1)) {
    const next = cur[seg];
    cur[seg] = typeof next === 'object' && next !== null && !Array.isArray(next) ? { ...next } : {};
    cur = cur[seg] as Record<string, unknown>;
  }
  cur[segs.at(-1)!] = value;
}

function deleteAt(doc: Record<string, unknown>, path: string): void {
  const segs = path.split('.');
  const parents: Record<string, unknown>[] = [doc];
  let cur = doc;
  for (const seg of segs.slice(0, -1)) {
    const next = cur[seg];
    if (typeof next !== 'object' || next === null || Array.isArray(next)) return;
    cur[seg] = { ...next };
    cur = cur[seg] as Record<string, unknown>;
    parents.push(cur);
  }
  delete cur[segs.at(-1)!];
  // Objects left empty go (`merge: {}` after its last key).
  for (let i = segs.length - 2; i >= 0; i--) {
    const parent = parents[i]!;
    const child = parent[segs[i]!] as Record<string, unknown>;
    if (Object.keys(child).length === 0) delete parent[segs[i]!];
    else break;
  }
}

/** The preset keys' values of an effective config. */
export function verificationValues(config: Config): VerificationPreset {
  return Object.fromEntries(VERIFICATION_PRESET_KEYS.map((k) => [k, at(config, k)])) as VerificationPreset;
}

/** The preset keys whose value differs from the level's (the level's exceptions). */
export function verificationExceptions(
  level: VerificationLevel,
  valueOf: (path: VerificationPresetKey) => unknown,
): VerificationPresetKey[] {
  return VERIFICATION_PRESET_KEYS.filter((k) => !sameJson(valueOf(k), VERIFICATION_PRESETS[level][k]));
}

/**
 * The effective config with the level applied: every preset key no layer set (`isSet`) takes the level's value.
 * `standard` changes nothing.
 */
export function withVerificationLevel(config: Config, isSet: (path: string) => boolean): Config {
  const level = config.verification?.level ?? 'standard';
  if (level === 'standard') return config;
  const out = structuredClone(config) as unknown as Record<string, unknown>;
  for (const key of VERIFICATION_PRESET_KEYS) {
    if (!isSet(key)) setAt(out, key, structuredClone(VERIFICATION_PRESETS[level][key]));
  }
  return out as unknown as Config;
}

/** A value as a notice shows it. */
function shown(v: unknown): string {
  if (v === null) return 'null';
  return typeof v === 'string' ? v : JSON.stringify(v);
}

export interface VerificationFoldChange {
  key: string;
  value: unknown;
  use: string | null;
  note: string;
}

/**
 * Migration (VM-1756, the startup sweep): a stored layer that sets verification keys but no level gets the nearest
 * level — the one that needs the fewest exceptions to keep every effective value — when that is another level than the
 * one it inherits. The keys the level now gives go; the others stay as its exceptions, and a preset key the layer did
 * not set but the new level would change is written with its current value. `effective(doc)` resolves the layers below
 * with `doc` as this layer (null = it does not resolve: the layer is left as it is). Nothing changes for a layer that
 * sets a level, sets no preset key or is closest to its inherited level.
 */
export function foldVerificationLayer(
  doc: unknown,
  effective: (doc: unknown) => Config | null,
): { doc: unknown; changes: VerificationFoldChange[] } {
  const none = { doc, changes: [] };
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return none;
  if (at(doc, 'verification.level') !== undefined) return none;
  const named = VERIFICATION_PRESET_KEYS.filter((k) => at(doc, k) !== undefined);
  if (named.length === 0) return none;
  const now = effective(doc);
  if (!now) return none;
  const want = verificationValues(now);
  const inherited = now.verification.level;
  const base = structuredClone(doc) as Record<string, unknown>;
  for (const k of VERIFICATION_PRESET_KEYS) deleteAt(base, k);
  const candidates = VERIFICATION_LEVELS.flatMap((level) => {
    const cand = structuredClone(base);
    setAt(cand, 'verification.level', level);
    const got = effective(cand);
    if (!got) return [];
    const values = verificationValues(got);
    const pins = VERIFICATION_PRESET_KEYS.filter((k) => !sameJson(values[k], want[k]));
    for (const k of pins) setAt(cand, k, structuredClone(want[k]));
    return [{ level, doc: cand, pins }];
  });
  const stay = verificationExceptions(inherited, (k) => want[k]).length;
  // Fewest exceptions first; on a tie the inherited level, then the one nearer standard.
  const rank = (l: VerificationLevel) => (l === inherited ? 0 : l === 'standard' ? 1 : 2);
  const best = candidates
    .filter((c) => c.level !== inherited && c.pins.length < stay)
    .sort((a, b) => a.pins.length - b.pins.length || rank(a.level) - rank(b.level))[0];
  if (!best) return none;
  const check = effective(best.doc);
  if (!check || !sameJson(verificationValues(check), want)) return none;
  const label = VERIFICATION_LEVEL_INFO[best.level].label;
  const changes: VerificationFoldChange[] = [
    {
      key: 'verification.level',
      value: best.level,
      use: 'verification.level',
      note:
        `\`verification.level\` ${best.level}: the verification settings of this layer are closest to the level ` +
        `${label} (VM-1756); every effective value stays as it was`,
    },
  ];
  for (const k of named) {
    const value = at(doc, k);
    changes.push({
      key: k,
      value,
      use: 'verification.level',
      note: best.pins.includes(k)
        ? `\`${k}\` ${shown(value)} kept as an exception of the level ${label}`
        : `\`${k}\` ${shown(value)} dropped: the level ${label} sets it`,
    });
  }
  for (const k of best.pins.filter((k) => !named.includes(k))) {
    changes.push({
      key: k,
      value: want[k],
      use: 'verification.level',
      note: `\`${k}\` ${shown(want[k])} written as an exception of the level ${label}, so it keeps its value`,
    });
  }
  return { doc: best.doc, changes };
}
