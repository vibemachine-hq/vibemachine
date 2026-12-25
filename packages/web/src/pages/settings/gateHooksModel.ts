/**
 * Gate webhooks (`gate_hooks`, task VM-2824): the entries of one config layer read from the explain's leaf rows and the
 * staged edits, and the edits a form or a removal stages. An entry is staged whole (`gate_hooks.<gate>`): a layer's
 * entry must name its webhook, so a project that changes one field of an inherited one stores the address too.
 */
import { EXPLICIT_NULL } from '@vibem/shared/light';
import { GATE_INFO, validateSetting, type SecretInput } from '@vibem/shared';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { configIssueText, type ConfigLayer, type ConfigRow, type PendingEdit } from '../../ui/config.js';

export const GATE_HOOKS_KEY = 'gate_hooks';
/** The master's time limit of a hook without one (`gates/service.ts`). */
export const DEFAULT_HOOK_TIMEOUT_S = 30;
const FIELDS = ['webhook', 'secret', 'timeout_seconds'] as const;

export interface GateHook {
  webhook: string;
  /** A vault secret's name, a value pasted now (stored in the vault on save), or null: not signed. */
  secret: SecretInput | null;
  timeout: number | null;
}

export interface GateHookEntry {
  gate: string;
  /** What applies once the staged edits are saved; for an entry staged for removal, what is removed. */
  hook: GateHook;
  /** The entry of the layer below, which stays when this layer's is removed. */
  lower: GateHook | null;
  /** The saved entry, if any. */
  saved: GateHook | null;
  /** This layer has an entry of its own (saved). */
  own: boolean;
  staged: 'set' | 'removed' | null;
}

export const hookPath = (gate: string) => `${GATE_HOOKS_KEY}.${gate}`;
export const isGateHookKey = (path: string) => path === GATE_HOOKS_KEY || path.startsWith(`${GATE_HOOKS_KEY}.`);
export const gateLabel = (gate: string) => GATE_INFO[gate]?.label ?? gate;

function hookOf(field: (name: (typeof FIELDS)[number]) => unknown): GateHook | null {
  const webhook = field('webhook');
  if (typeof webhook !== 'string') return null;
  const secret = field('secret');
  const timeout = field('timeout_seconds');
  return {
    webhook,
    secret: typeof secret === 'string' ? secret : null,
    timeout: typeof timeout === 'number' ? timeout : null,
  };
}

const isMarker = (v: unknown) => typeof v === 'object' && v !== null && '$null' in v;

/** The entry a staged patch leaves behind: a null field falls back to the layer below. */
function patched(value: Record<string, unknown>, lower: GateHook | null): GateHook {
  const secret = value.secret;
  return {
    webhook: String(value.webhook ?? lower?.webhook ?? ''),
    secret: isMarker(secret) ? null : ((secret as SecretInput | null | undefined) ?? lower?.secret ?? null),
    timeout: (value.timeout_seconds as number | null | undefined) ?? lower?.timeout ?? null,
  };
}

/** Every webhook this layer shows, by gate name. */
export function gateHookEntries(
  rows: readonly ConfigRow[],
  pending: ReadonlyMap<string, PendingEdit>,
  layer: ConfigLayer,
): GateHookEntry[] {
  const prefix = `${GATE_HOOKS_KEY}.`;
  const gates = new Set<string>();
  for (const path of [...rows.map((r) => r.path), ...pending.keys()]) {
    if (path.startsWith(prefix)) gates.add(path.slice(prefix.length).split('.')[0]!);
  }
  const by = new Map(rows.map((r) => [r.path, r]));
  return [...gates].sort().flatMap((gate): GateHookEntry[] => {
    const row = (name: string) => by.get(`${hookPath(gate)}.${name}`);
    const own = FIELDS.some((f) => row(f)?.source === layer);
    const saved = hookOf((f) => row(f)?.value);
    const lower = hookOf((f) => (row(f)?.source === layer ? row(f)?.overridden.at(-1)?.value : row(f)?.value));
    const edit = pending.get(hookPath(gate));
    if (edit?.kind === 'set') {
      const hook = patched(edit.value as Record<string, unknown>, lower);
      return [{ gate, hook, lower, saved, own, staged: 'set' }];
    }
    if (!saved) return [];
    return [{ gate, hook: saved, lower, saved, own, staged: edit ? 'removed' : null }];
  });
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Stages `hook` for `gate`; one equal to the saved entry drops the staged edit. */
export function stageHook(
  editing: ConfigEditing,
  gate: string,
  hook: GateHook,
  entry: Pick<GateHookEntry, 'saved' | 'lower'> | undefined,
): void {
  const { saved, lower } = entry ?? { saved: null, lower: null };
  if (same(hook, saved)) return editing.undo(hookPath(gate));
  const secret = same(hook.secret, lower?.secret ?? null) ? null : (hook.secret ?? { ...EXPLICIT_NULL });
  // The time limit cannot be stored as "none": over an inherited one the default is named.
  const timeout = hook.timeout === (lower?.timeout ?? null) ? null : (hook.timeout ?? DEFAULT_HOOK_TIMEOUT_S);
  editing.edit(hookPath(gate), { kind: 'set', value: { webhook: hook.webhook, secret, timeout_seconds: timeout } });
}

/** Removes this layer's entry: a saved one with the save, one only staged at once. */
export function removeHook(editing: ConfigEditing, entry: GateHookEntry): void {
  if (entry.own) editing.edit(hookPath(entry.gate), { kind: 'reset' });
  else editing.undo(hookPath(entry.gate));
}

/** The gates a new webhook can be for: the ones in force and the shipped ones, without those that have a webhook. */
export function freeGates(active: readonly string[], entries: readonly GateHookEntry[]): string[] {
  const taken = new Set(entries.map((e) => e.gate));
  return [...new Set([...active, ...Object.keys(GATE_INFO)])].filter((g) => !taken.has(g));
}

/** Why the address is refused, in plain words; null when it is fine. */
export function webhookProblem(webhook: string): string | null {
  const text = webhook.trim();
  if (!text) return 'Enter the address to call.';
  return validateSetting(`${GATE_HOOKS_KEY}.x.webhook`, text)
    ? 'Enter a full address that starts with http:// or https://.'
    : null;
}

/** The time limit typed: '' = the default (null); undefined when it is no whole number from 1 to 600. */
export function parseTimeout(text: string): number | null | undefined {
  const t = text.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isInteger(n) && n >= 1 && n <= 600 ? n : undefined;
}

/** What the master refused about a gate's entry with the last save. */
export function hookErrors(errors: ReadonlyMap<string, string>, gate: string): string[] {
  const path = hookPath(gate);
  return [...errors].flatMap(([key, message]) =>
    key === path || key.startsWith(`${path}.`) ? [configIssueText(key, message)] : [],
  );
}
