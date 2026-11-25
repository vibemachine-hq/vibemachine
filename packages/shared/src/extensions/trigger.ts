/** Trigger source (SPEC §17.11 automations, §17.4): cron, webhooks, git pushes, … start automations/runs. */
import type { Extension } from './registry.js';

export interface TriggerSourceCapabilities {
  /** Receives HTTP calls (needs a route on the master). */
  inbound: boolean;
  /** Fires on its own schedule. */
  scheduled: boolean;
}

export interface TriggerFired {
  /** Source name + its own trigger id (e.g. a schedule id). */
  source: string;
  triggerId: string;
  /** ISO time it fired. */
  at: string;
  payload: Readonly<Record<string, unknown>>;
  /** Dedup key: the same key fires an automation once. */
  key: string;
}

export interface TriggerSource extends Extension<TriggerSourceCapabilities> {
  readonly name: string;
  /** Starts listening; `emit` is called per fired trigger. Returns a stop function. */
  start(emit: (fired: TriggerFired) => void): Promise<() => Promise<void>>;
}
