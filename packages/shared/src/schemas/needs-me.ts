// The 'Needs me' queue (task VM-1752): every open owner action across projects in one list — inbox items (questions,
// decisions, approvals, assumptions, owner checks, health …) and pending chat requests (plans, diffs, owner actions,
// sign-ins …) — each with what it blocks and the recommended answer.
import { z } from 'zod';
import { RUN_MODES, Timestamp, Ulid } from './common.js';
import { ChatRequest } from './chat-request.js';
import { InboxItem, InboxProjectRef, Urgency } from './inbox.js';
import { named } from './registry.js';

export const NEEDS_ME_SOURCES = ['inbox', 'chat_request'] as const;
export type NeedsMeSource = (typeof NEEDS_ME_SOURCES)[number];

/** What an item holds up: a task, a run, a controller or chat session, a project's runs, a node. */
export const NEEDS_ME_BLOCK_TYPES = ['task', 'run', 'session', 'project', 'node'] as const;
export type NeedsMeBlockType = (typeof NEEDS_ME_BLOCK_TYPES)[number];

export const NeedsMeBlock = named(
  'NeedsMeBlock',
  z.object({
    type: z.enum(NEEDS_ME_BLOCK_TYPES),
    /** Task, run, project or node id. */
    id: z.string(),
    /** One line: `VM-12 Tasks API`, `dev run`, `Controller chat`, `runs of Shop`, `node pi-5`. */
    label: z.string(),
    /** A task's or run's status. */
    status: z.string().nullable(),
    /** A run's or session's mode. */
    mode: z.enum(RUN_MODES).nullable(),
  }),
);
export type NeedsMeBlock = z.infer<typeof NeedsMeBlock>;

export const NeedsMeItem = named(
  'NeedsMeItem',
  z.object({
    source: z.enum(NEEDS_ME_SOURCES),
    /** The inbox item's or chat request's id. */
    id: Ulid,
    /** null = a global item. `internal` = the global controller's own project. */
    project: InboxProjectRef.extend({ internal: z.boolean() }).nullable(),
    /** The inbox type (`owner_task` = an owner check) or `chat:<kind>` of a chat request. */
    kind: z.string(),
    title: z.string(),
    urgency: Urgency,
    /** Something waits for it (the asker marked it blocking, or it holds up a live run or session). */
    blocking: z.boolean(),
    created_at: Timestamp,
    blocks: z.array(NeedsMeBlock),
    /** The recommended answer: the option key and its label; null = none (answer it in its card). */
    recommended: z.object({ key: z.string(), label: z.string() }).nullable(),
    /** *Accept all recommended* takes it (never gated approvals, owner checks or chat requests). */
    accept: z.boolean(),
    /** Why accept-all skips it (null when it takes it). */
    accept_skip: z.string().nullable(),
    /** The full item (source `inbox`). */
    inbox: InboxItem.optional(),
    /** The full request (source `chat_request`). */
    request: ChatRequest.optional(),
  }),
  "An open owner action of the 'Needs me' queue (task VM-1752)",
);
export type NeedsMeItem = z.infer<typeof NeedsMeItem>;

export const NeedsMeList = named(
  'NeedsMeList',
  z.object({
    /** Most blocking first, then most urgent, then newest. */
    items: z.array(NeedsMeItem),
    /** `items.length`: the nav badge. */
    count: z.int().nonnegative(),
    /** How many items *Accept all recommended* would answer. */
    acceptable: z.int().nonnegative(),
  }),
);
export type NeedsMeList = z.infer<typeof NeedsMeList>;
