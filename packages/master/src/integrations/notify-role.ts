/**
 * The `notify` integration role switches delivery (task VM-1354, SPEC §17.44.5): a config patch that sets
 * `integrations.roles.notify` on a layer rewrites that layer's notification table (`notifications.routes`, VM-1734:
 * a channel is on where the table names it) to the targets the role names — a built-in or migrated row by its channel
 * name (`webpush`, `ntfy`, …), a notify integration the owner added by its own name (VM-1352). Each event keeps the
 * named targets it routes; a target no event routes yet gets every event already routed somewhere, so switching it on
 * really delivers; a target left out of the role leaves every event. Removing the role from a layer (null) leaves the
 * table as it is. A patch that sets `notifications.routes` itself wins (it is not rewritten).
 *
 * This replaces the legacy bridge's notify mapping (VM-819), which only knew the built-in channels.
 */
import {
  DEFAULT_CONFIG,
  NOTIFICATION_CHANNELS,
  NOTIFY_EVENTS,
  type Config,
  type JsonObject,
  type NotifyEvent,
} from '@vibem/shared';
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
 * The patch with the layer's notification table (`notifications.routes`) following a change of
 * `integrations.roles.notify`; the patch itself when it does not set the role, removes it or sets the routes itself.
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
  if (notifications && 'routes' in notifications) return patch;
  const value = roles.notify;
  if (!Array.isArray(value)) return patch; // null: the table stays; invalid: validation answers it
  const targets: string[] = [];
  for (const name of value) {
    if (typeof name !== 'string') return patch;
    // Unknown names and rows of another kind are left to the role check, which refuses them with its own reason.
    const target = notifyTargetOf(rowNamed(name));
    if (target !== undefined && !targets.includes(target)) targets.push(target);
  }
  const routes = effective?.notifications.routes ?? DEFAULT_CONFIG.notifications.routes;
  const named = new Set(Object.values(routes).flat());
  const fresh = targets.filter((n) => !named.has(n));
  // A fresh target joins the events routed somewhere; with none routed at all, the events routed by default.
  const joins = (event: NotifyEvent) =>
    named.size > 0 ? (routes[event] ?? []).length > 0 : DEFAULT_CONFIG.notifications.routes[event].length > 0;
  const routePatch: JsonObject = {};
  for (const event of NOTIFY_EVENTS as readonly NotifyEvent[]) {
    const list = routes[event] ?? [];
    const next = [...list.filter((n) => targets.includes(n)), ...(joins(event) ? fresh : [])];
    if (next.length !== list.length || next.some((n, i) => n !== list[i])) routePatch[event] = next;
  }
  if (Object.keys(routePatch).length === 0) return patch;
  return { ...patch, notifications: { ...notifications, routes: routePatch } };
}
