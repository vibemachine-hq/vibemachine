/**
 * Events of workers for a controller (task VM-3159, SPEC §10 "Requests from runs"): a run's request, an owner check the
 * controller does, a failure to diagnose, … Each is one card in the controller's chat with a thread of its own; the
 * controller's work and reply on it stay in that thread, out of the owner's conversation.
 */
import { z } from 'zod';
import { named } from './registry.js';
import { BodyText, Timestamp, Ulid } from './common.js';

export const CONTROLLER_EVENT_KINDS = [
  'run_request',
  'owner_check',
  'diagnosis',
  'design_review',
  'guard_hold',
  'follow_up',
] as const;
export type ControllerEventKind = (typeof CONTROLLER_EVENT_KINDS)[number];

/**
 * `new` waits for the controller · `in_work` it is on it (or waits for something itself) · `done` / `declined` ·
 * `needs_you` the owner has to decide or do something: the note says what.
 */
export const CONTROLLER_EVENT_STATES = ['new', 'in_work', 'done', 'declined', 'needs_you'] as const;
export type ControllerEventState = (typeof CONTROLLER_EVENT_STATES)[number];

export const ControllerEventMessage = named(
  'ControllerEventMessage',
  z.object({
    /** `owner`, `controller:<project id>`, `controller:global` or `system`. */
    by: z.string(),
    text: z.string(),
    at: Timestamp,
    /** The owner's message has not reached the controller yet. */
    waiting: z.boolean().optional(),
  }),
);
export type ControllerEventMessage = z.infer<typeof ControllerEventMessage>;

export const ControllerEvent = named(
  'ControllerEvent',
  z.object({
    id: Ulid,
    /** The project whose controller handles it (the internal project: the global controller). */
    project_id: Ulid,
    kind: z.enum(CONTROLLER_EVENT_KINDS),
    /** Who asks, in words (`dev run ABC123`, `VibeMachine`). */
    source: z.string(),
    /** The run it comes from or is about, else null. */
    source_run_id: z.string().nullable(),
    title: z.string(),
    /** What the controller was told. */
    text: z.string(),
    /** Blocking or security: handled before the other waiting events. */
    urgent: z.boolean(),
    state: z.enum(CONTROLLER_EVENT_STATES),
    /** The outcome in a line or two; with `needs_you` what the owner has to decide or do. */
    note: z.string().nullable(),
    /** The note is for the owner's conversation: something they asked for is finished. */
    tell_owner: z.boolean(),
    /** The inbox item it is about, or the one that asks the owner. */
    inbox_item_id: z.string().nullable(),
    diagnosis_id: z.string().nullable(),
    /** The owner's messages and the controller's replies, oldest first. */
    thread: z.array(ControllerEventMessage),
    /** The controller sessions that worked on it, oldest first. */
    run_ids: z.array(z.string()),
    created_at: Timestamp,
    /** When the controller first got it. */
    started_at: Timestamp.nullable(),
    /** When it was last done, declined or handed to the owner. */
    settled_at: Timestamp.nullable(),
    /** When it last came to need the owner; kept after the owner answered. */
    needs_owner_at: Timestamp.nullable(),
  }),
);
export type ControllerEvent = z.infer<typeof ControllerEvent>;

export const ControllerEventList = named('ControllerEventList', z.object({ items: z.array(ControllerEvent) }));
export type ControllerEventList = z.infer<typeof ControllerEventList>;

/** `POST /controller-events/:id/state`: the controller (or the owner) says what became of it. */
export const ControllerEventUpdate = named(
  'ControllerEventUpdate',
  z.object({
    /** `in_work`: it goes on after this turn (a job, a merge); `needs_you`: the owner is asked, `note` says what. */
    state: z.enum(['in_work', 'done', 'declined', 'needs_you']),
    note: BodyText.optional(),
    /** Only with `done`/`declined` and a note: show the note in the owner's conversation. */
    tell_owner: z.boolean().optional(),
  }),
);
export type ControllerEventUpdate = z.input<typeof ControllerEventUpdate>;

/** `POST /controller-events/:id/messages`: a message in its thread; the owner's goes to the controller. */
export const ControllerEventSay = named('ControllerEventSay', z.object({ text: z.string().trim().min(1).max(20_000) }));
export type ControllerEventSay = z.input<typeof ControllerEventSay>;
