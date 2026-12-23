/**
 * Pure pieces of pipeline triggers and rules (SPEC §17.45.3/§17.45.4, task VM-989): windows in the owner's timezone,
 * the schedule slot a cron trigger is due for (missed fires collapse into one) and the webhook signature.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { inWorkWindows, nextCronTime, type PipelineRules } from '@vibem/shared';
import type { Repositories } from '../db/index.js';

type Window = NonNullable<PipelineRules['windows']>[number];

/** `{days: mon-fri, from: 08:00, to: 20:00}` → `mon-fri 08:00-20:00` (the work-window syntax). */
const asWorkWindow = (w: Window) => `${w.days === 'daily' ? '' : `${w.days} `}${w.from}-${w.to}`;

/** Whether `ts` lies in one of the windows (none = always). */
export function inWindows(ts: number, windows: readonly Window[] | undefined, timeZone: string): boolean {
  if (!windows?.length) return true;
  return inWorkWindows(ts, windows.map(asWorkWindow), timeZone);
}

/** The next moment (minute resolution) at or after `ts` inside a window, within 8 days; null when none. */
export function nextWindowStart(ts: number, windows: readonly Window[] | undefined, timeZone: string): number | null {
  if (inWindows(ts, windows, timeZone)) return ts;
  const minute = 60_000;
  const start = Math.ceil(ts / minute) * minute;
  for (let t = start; t <= ts + 8 * 24 * 60 * minute; t += minute) {
    if (inWindows(t, windows, timeZone)) return t;
  }
  return null;
}

/**
 * The newest cron slot in `(after, now]`, or null when none is due: fires missed while the master was down collapse
 * into the latest one. `after` is the last slot fired (or when the trigger was set up: history is never replayed).
 */
export function dueSlot(cron: string, after: number, now: number, timeZone: string): number | null {
  let slot: number | null = null;
  let t = after;
  // A minutely cron over a long downtime takes at most a day's worth of steps: older slots are never due.
  t = Math.max(t, now - 24 * 60 * 60_000);
  for (let i = 0; i < 2000; i++) {
    const next = nextCronTime(cron, t, timeZone);
    if (next === null || next > now) break;
    slot = next;
    t = next;
  }
  return slot;
}

/** `sha256=<hex>` (or the bare hex) of the HMAC-SHA256 of the raw body with `key`. */
export function webhookSignature(body: Buffer | string, key: string): string {
  return `sha256=${createHmac('sha256', key).update(body).digest('hex')}`;
}

/** Constant-time check of an `X-VibeMachine-Signature` header (`sha256=<hex>` or `<hex>`). */
export function verifyWebhookSignature(body: Buffer | string, key: string, header: string | undefined): boolean {
  if (!header) return false;
  const want = Buffer.from(webhookSignature(body, key).slice('sha256='.length), 'hex');
  const hex = header.trim().replace(/^sha256=/i, '');
  if (!/^[0-9a-f]{64}$/i.test(hex)) return false;
  const got = Buffer.from(hex, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Why a pipeline's project starts nothing (SPEC §4.1: archived, done or in the trash; paused is no reason), or null.
 * A global pipeline has no project to close.
 */
export function closedProject(repos: Pick<Repositories, 'projects'>, projectId: string | null): string | null {
  if (projectId === null) return null;
  const project = repos.projects.get(projectId);
  if (!project) return 'the project is gone';
  if (project.status === 'active' || project.status === 'paused') return null;
  return project.status === 'deleted'
    ? `project ${project.slug} is in the trash`
    : `project ${project.slug} is ${project.status}`;
}
