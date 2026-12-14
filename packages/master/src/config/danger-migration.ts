/**
 * Danger switches into presets (task VM-1929, part 3 of VM-1754; SPEC §10 "Danger switches are permission presets"):
 * the startup config sweep turns a stored layer's `controllers.allow_approvals` / `allow_security_changes` /
 * `allow_all` (+ `_until`) into the preset's marker `permissions_presets.<switch>` and its permission keys
 * (`permissions.<controller role>` + `permissions_until`, `syncPresetKeys`), and removes the old keys. Each change is a
 * line of the layer's migration notice (`sweepConfigLayers`): a switch on until a time keeps that time; one on until
 * turned off gets the presets' longest window (7 days from the migration); an expired one is dropped with the keys
 * VM-1928 wrote for it; one stored off is removed. Idempotent: a migrated layer holds no old key.
 */
import { OLD_SWITCH_KEYS, PRESET_SWITCH_NAMES, type ConfigLayerChange, type JsonObject } from '@vibem/shared';
import { PRESET_MAX_MINUTES, syncPresetKeys } from '../auth/presets.js';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Whether a stored layer still has an old danger switch key. */
export function hasOldSwitches(doc: unknown): boolean {
  const c = isObject(doc) ? doc.controllers : undefined;
  return isObject(c) && OLD_SWITCH_KEYS.some((k) => k in c);
}

/** One layer's old switches as presets, with a change per switch for the notice; `doc` itself when it has none. */
export function migrateDangerSwitches(
  doc: unknown,
  layer: 'global' | 'project',
  nowMs: number,
): { doc: unknown; changes: ConfigLayerChange[] } {
  if (!hasOldSwitches(doc)) return { doc, changes: [] };
  const before = doc as JsonObject;
  const controllers = { ...(before.controllers as Record<string, unknown>) };
  const presets: Record<string, unknown> = isObject(before.permissions_presets)
    ? { ...before.permissions_presets }
    : {};
  // The expiries VM-1928 wrote preset keys with: `syncPresetKeys` removes keys carrying one of them.
  const owned: Record<string, string> = {};
  const changes: ConfigLayerChange[] = [];
  const who = layer === 'global' ? 'controllers' : "this project's controller";
  for (const sw of PRESET_SWITCH_NAMES) {
    const untilKey = `${sw}_until`;
    if (!(sw in controllers) && !(untilKey in controllers)) continue;
    const on = controllers[sw] === true;
    const until = typeof controllers[untilKey] === 'string' ? (controllers[untilKey] as string) : null;
    delete controllers[sw];
    delete controllers[untilKey];
    if (until !== null) owned[sw] = until;
    const key = `controllers.${sw}`;
    const value = { [sw]: on, [untilKey]: until };
    if (!on) {
      changes.push({ key, value, use: null, note: `\`${key}\` (off) removed: the danger switches are presets now` });
      continue;
    }
    if (until !== null && Date.parse(until) <= nowMs) {
      changes.push({
        key,
        value,
        use: null,
        note: `\`${key}\` had expired at ${until}: removed with the permissions it had opened`,
      });
      continue;
    }
    const at = until ?? new Date(nowMs + PRESET_MAX_MINUTES * 60_000).toISOString();
    const was = typeof presets[sw] === 'string' ? (presets[sw] as string) : null;
    const end = was !== null && Date.parse(was) > Date.parse(at) ? was : at;
    presets[sw] = end;
    changes.push({
      key,
      value,
      use: `permissions_presets.${sw}`,
      note:
        `\`${key}\` on ${until ? `until ${until}` : 'until turned off'} → the \`${sw}\` preset until ${end}` +
        (until ? '' : ' (presets always end: 7 days, the longest window)') +
        `: allow keys in \`permissions\` of ${who} that expire with it (Settings › Permissions shows them)`,
    });
  }
  const next: JsonObject = { ...before };
  if (Object.keys(controllers).length) next.controllers = controllers as JsonObject;
  else delete next.controllers;
  for (const sw of PRESET_SWITCH_NAMES) if (presets[sw] === null) delete presets[sw];
  if (Object.keys(presets).length) next.permissions_presets = presets as JsonObject;
  else delete next.permissions_presets;
  // The keys of the old markers (on or expired) are the presets' too; the active presets' keys are written anew.
  const was: JsonObject = { ...before, permissions_presets: { ...presets, ...owned } as JsonObject };
  return { doc: syncPresetKeys(was, next, layer, nowMs), changes };
}
