import { z } from 'zod';
import { BodyText, TitleText, Timestamp, Ulid } from './common.js';
import { named } from './registry.js';
import { Task } from './task.js';

/**
 * Deferred follow-ups (task VM-887, SPEC §4.3 "Follow-ups"): "do X when Y". A follow-up is a task in
 * `backlog` with a trigger; nobody is asked about it before the trigger holds. Then a `dev` follow-up becomes `ready`
 * and a `controller` one is sent to the project controller as a queued message.
 */
export const FOLLOWUP_KINDS = ['merged', 'deployed', 'answered'] as const;
export const FollowupKind = named('FollowupKind', z.enum(FOLLOWUP_KINDS));
export type FollowupKind = z.infer<typeof FollowupKind>;

export const FOLLOWUP_FOR = ['dev', 'controller'] as const;
export const FollowupFor = z.enum(FOLLOWUP_FOR);
export type FollowupFor = z.infer<typeof FollowupFor>;

export const FollowupStatus = z.enum(['waiting', 'fired', 'cancelled']);
export type FollowupStatus = z.infer<typeof FollowupStatus>;

/** `merged:<KEY>` · `deployed:<KEY>[@<pipeline>]` · `answered:<inbox id>`. */
export const FOLLOWUP_WHEN_PATTERN = /^(merged|deployed|answered):([A-Za-z0-9_-]{1,64})(?:@([A-Za-z0-9_.-]{1,64}))?$/;

export const Followup = named(
  'Followup',
  z.object({
    id: Ulid,
    project_id: Ulid,
    /** The follow-up task (backlog until the trigger holds). */
    task_id: Ulid,
    kind: FollowupKind,
    /** The task (`merged`, `deployed`) or inbox item (`answered`) it waits for. */
    ref_id: Ulid,
    /**
     * `deployed`: the pipeline's name (VM-991: a succeeded pipeline run counts as deployed); null = any pipeline of the
     * project (`master` = the master's own build).
     */
    env: z.string().nullable(),
    for: FollowupFor,
    status: FollowupStatus,
    /** The trigger as given (`merged:VM-303`). */
    when: z.string(),
    created_by: z.string(),
    created_at: Timestamp,
    fired_at: Timestamp.nullable(),
  }),
);
export type Followup = z.infer<typeof Followup>;

/** `POST /projects/:id/followups` (task VM-887). */
export const FollowupCreate = named(
  'FollowupCreate',
  z.object({
    title: TitleText,
    description: BodyText.optional(),
    /** `merged:<KEY>` · `deployed:<KEY>[@<pipeline>]` · `answered:<inbox id>`. */
    when: z.string().regex(FOLLOWUP_WHEN_PATTERN, 'merged:<KEY>, deployed:<KEY>[@<pipeline>] or answered:<inbox id>'),
    /** `dev` (default): the task becomes ready; `controller`: a message to the project controller. */
    for: FollowupFor.optional(),
  }),
);
export type FollowupCreate = z.input<typeof FollowupCreate>;

export const FollowupCreated = named('FollowupCreated', z.object({ followup: Followup, task: Task }));
export type FollowupCreated = z.infer<typeof FollowupCreated>;
