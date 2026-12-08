/**
 * The `notify` integration role switches delivery (task VM-1354, SPEC §17.44.5): a config patch that sets
 * `integrations.roles.notify` on a layer also sets that layer's `notifications.channels` to the targets the role
 * names — a built-in or migrated row by its channel name (`webpush`, `ntfy`, …), a notify integration the owner added
 * by its own name (VM-1352). An added integration that no route of the layer names yet gets every event already routed
 * somewhere, so switching it on really delivers; routes stay in Notifications after that. Removing the role from a
 * layer (null) removes the layer's channels too (back to the default / the global value). A patch that sets
 * `notifications.channels` itself wins (it is not rewritten).
 *
 * This replaces the legacy bridge's notify mapping (VM-819), which only knew the built-in channels.
 */
import { NOTIFICATION_CHANNELS, NOTIFY_EVENTS, type Config, type JsonObject, type NotifyEvent } from '@vibem/shared';
import type { IntegrationRow } from '../db/repositories/integrations.js';
import { addedNotify } from '../push/integration-channel.js';

const BUILT_IN: ReadonlySet<string> = new Set(NOTIFICATION_CHANNELS);
const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The notification target an integration named in the role stands for; undefined = none (unknown, not notify). */
export function notifyTargetOf(row: IntegrationRow | undefined): string | undefined {
  if (!row || !row.kinds.includes('notify')) return undefined;
  if (addedNotify(row)) return row.name;
  return BUILT_IN.has(row.provider) ? row.provider : undefined;
}

/**
 * The patch with `notifications.channels` (and routes for added integrations no route names) following a change of
 * `integrations.roles.notify`; the patch itself when it does not set the role or sets the channels itself.
 * `effective` is the layer's effective config before the patch (its routes).
 */
export function withNotifyRole(
  patch: JsonObject,
  effective: Config | undefined,
  rowNamed: (name: string) => IntegrationRow | undefined,
): JsonObject {
  const roles = isObj(patch.integrations) && isObj(patch.integrations.roles) ? patch.integrations.roles : undefined;
  if (!roles || !('notify' in roles)) return patch;
  const notifications = isObj(patch.notifications) ? patch.notifications : undefined;
  if (notifications && 'channels' in notifications) return patch;
  const value = roles.notify;
  if (value === null) return { ...patch, notifications: { ...notifications, channels: null } };
  if (!Array.isArray(value)) return patch; // invalid: validation answers it
  const targets: string[] = [];
  const added: string[] = [];
  for (const name of value) {
    if (typeof name !== 'string') return patch;
    const row = rowNamed(name);
    const target = notifyTargetOf(row);
    // Unknown names and rows of another kind are left to the role check, which refuses them with its own reason.
    if (target === undefined) continue;
    if (!targets.includes(target)) targets.push(target);
    if (row && addedNotify(row)) added.push(target);
  }
  const next: JsonObject = { ...notifications, channels: targets };
  // Routes: an added integration newly switched on gets every event already routed somewhere (unless the patch routes).
  const routes = effective?.notifications.routes;
  if (routes && !(notifications && 'routes' in notifications)) {
    const named = new Set(Object.values(routes).flat());
    const fresh = added.filter((n) => !named.has(n));
    if (fresh.length > 0) {
      const routePatch: JsonObject = {};
      for (const event of NOTIFY_EVENTS as readonly NotifyEvent[]) {
        const list = routes[event] ?? [];
        if (list.length === 0) continue;
        routePatch[event] = [...list, ...fresh];
      }
      if (Object.keys(routePatch).length > 0) next.routes = routePatch;
    }
  }
  return { ...patch, notifications: next };
}
