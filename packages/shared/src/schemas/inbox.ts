import { z } from 'zod';
import {
  BodyText,
  LabelText,
  NonEmptyString,
  TitleText,
  QueryFlag,
  TaskRef,
  Timestamp,
  Ulid,
  Version,
} from './common.js';
import { listQuery } from '../api/list.js';
import { named } from './registry.js';

/** SPEC §4.5 */
export const INBOX_TYPES = [
  'question',
  'decision',
  'approval',
  'blocked',
  'owner_task',
  'proposal',
  'limit',
  'node',
] as const;
export const InboxType = named('InboxType', z.enum(INBOX_TYPES));
export type InboxType = z.infer<typeof InboxType>;

export const URGENCIES = ['low', 'normal', 'urgent'] as const;
export const Urgency = named('Urgency', z.enum(URGENCIES));
export type Urgency = z.infer<typeof Urgency>;

export const INBOX_STATUSES = ['open', 'answered', 'resolved', 'expired'] as const;
export const InboxStatus = named('InboxStatus', z.enum(INBOX_STATUSES));
export type InboxStatus = z.infer<typeof InboxStatus>;

export const InboxOption = named(
  'InboxOption',
  z.object({
    key: NonEmptyString,
    label: NonEmptyString,
    description: z.string().optional(),
  }),
);
export type InboxOption = z.infer<typeof InboxOption>;

/**
 * An option as sent to `POST /inbox` (task 190): options are printed by `vibem inbox ls/show` and the UI and are
 * written by agents, so key and label are one-line text without control characters, the description a body.
 */
export const InboxOptionInput = named(
  'InboxOptionInput',
  z.object({
    key: LabelText,
    label: TitleText,
    description: BodyText.optional(),
  }),
);

export const InboxAnswer = named(
  'InboxAnswer',
  z.object({
    option: z.string().nullable(),
    text: z.string().nullable(),
    /** Who answered: `owner`, `controller:<project>`, … */
    by: z.string(),
    at: Timestamp,
  }),
);
export type InboxAnswer = z.infer<typeof InboxAnswer>;

export const InboxMessage = named(
  'InboxMessage',
  z.object({
    by: z.string(),
    text: z.string(),
    at: Timestamp,
  }),
);
export type InboxMessage = z.infer<typeof InboxMessage>;

export const InboxItem = named(
  'InboxItem',
  z.object({
    id: Ulid,
    version: Version,
    /** null = global item. */
    project_id: Ulid.nullable(),
    type: InboxType,
    title: NonEmptyString,
    /** Markdown. */
    context: z.string(),
    options: z.array(InboxOption),
    default_option: z.string().nullable(),
    urgency: Urgency,
    blocking: z.boolean(),
    task_ids: z.array(Ulid),
    run_id: Ulid.nullable(),
    /** Gated action for `approval` items (e.g. `deploy`, `publish`), null otherwise. */
    gate: z.string().nullable(),
    status: InboxStatus,
    answer: InboxAnswer.nullable(),
    thread: z.array(InboxMessage),
    created_by: z.string(),
    created_at: Timestamp,
  }),
  'Something that needs the owner (SPEC §4.5)',
);
export type InboxItem = z.infer<typeof InboxItem>;

/** `POST /inbox` (`vibem ask`, `vibem propose`, `vibem approve-request`). */
export const InboxCreate = named(
  'InboxCreate',
  z
    .object({
      type: InboxType,
      /** Defaults to the caller's project for run/controller tokens; omit for global items. */
      project_id: Ulid.nullable().optional(),
      title: TitleText,
      context: BodyText.optional(),
      options: z.array(InboxOptionInput).max(50).optional(),
      /** Key of the default option (stored as `default_option`). */
      default: LabelText.optional(),
      urgency: Urgency.optional(),
      blocking: z.boolean().optional(),
      task_ids: z.array(TaskRef).optional(),
      /** Required for `approval` items. */
      gate: LabelText.optional(),
    })
    .refine((v) => v.default === undefined || (v.options ?? []).some((o) => o.key === v.default), {
      message: 'default must be the key of one of the options',
      path: ['default'],
    })
    .refine((v) => v.type !== 'approval' || v.gate !== undefined, {
      message: 'approval items need a gate',
      path: ['gate'],
    }),
);
export type InboxCreate = z.input<typeof InboxCreate>;

/** `POST /inbox/:id/answer` — an option, a text, or both. */
export const InboxAnswerRequest = named(
  'InboxAnswerRequest',
  z
    .object({
      option: LabelText.optional(),
      text: BodyText.optional(),
    })
    .refine((v) => v.option !== undefined || (v.text !== undefined && v.text.trim() !== ''), {
      message: 'option or text is required',
    }),
);
export type InboxAnswerRequest = z.input<typeof InboxAnswerRequest>;

/** `GET /inbox` */
export const InboxListQuery = listQuery(
  {
    project_id: 'string',
    title: 'string',
    type: 'enum',
    urgency: 'enum',
    blocking: 'boolean',
    status: 'enum',
    task_ids: 'array',
    run_id: 'string',
    created_by: 'string',
    created_at: 'time',
  },
  {
    status: InboxStatus.optional(),
    project: z.string().optional(),
    type: InboxType.optional(),
    urgency: Urgency.optional(),
    /** Only items created by the calling token (`vibem inbox mine`). */
    mine: QueryFlag.optional(),
  },
);
export type InboxListQuery = z.input<typeof InboxListQuery>;

/** `POST /inbox/:id/messages` — a message in the item's thread. */
export const InboxMessageCreate = named('InboxMessageCreate', z.object({ text: BodyText }));
export type InboxMessageCreate = z.input<typeof InboxMessageCreate>;
