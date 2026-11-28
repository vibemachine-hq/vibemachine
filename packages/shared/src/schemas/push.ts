/**
 * Web Push subscriptions (task 86, SPEC §11): one per browser/device the owner enabled notifications on. The keys
 * (`p256dh`, `auth`) are stored but never returned.
 */
import { z } from 'zod';
import { Timestamp, Ulid } from './common.js';
import { named } from './registry.js';

const B64u = z.string().regex(/^[A-Za-z0-9_-]+={0,2}$/, 'expected base64url');

export const PushSubscription = named(
  'PushSubscription',
  z.object({
    id: Ulid,
    endpoint: z.string(),
    /** "Pixel 8 · Chrome" — given when subscribing, else derived from the user agent. */
    label: z.string(),
    user_agent: z.string().nullable(),
    created_at: Timestamp,
    last_ok_at: Timestamp.nullable(),
    last_error: z.string().nullable(),
    /** Failed sends in a row (a 404/410 from the push service removes the subscription at once). */
    failures: z.int().min(0),
  }),
);
export type PushSubscription = z.infer<typeof PushSubscription>;

export const PushSubscribeRequest = named(
  'PushSubscribeRequest',
  z.object({
    endpoint: z
      .url()
      .max(2000)
      .refine((u) => u.startsWith('https://'), 'push endpoints are https URLs'),
    keys: z.object({ p256dh: B64u.max(200), auth: B64u.max(100) }),
    label: z.string().trim().min(1).max(100).optional(),
  }),
);
export type PushSubscribeRequest = z.infer<typeof PushSubscribeRequest>;

/** `GET /push/key`: the VAPID public key for `pushManager.subscribe({applicationServerKey})`. */
export const PushKey = named('PushKey', z.object({ public_key: z.string() }));
export type PushKey = z.infer<typeof PushKey>;

export const PushTestRequest = named('PushTestRequest', z.object({ id: Ulid.optional() }));
export type PushTestRequest = z.infer<typeof PushTestRequest>;

export const PushSendResult = named(
  'PushSendResult',
  z.object({
    sent: z.int().min(0),
    failed: z.int().min(0),
    removed: z.int().min(0),
    results: z.array(z.object({ id: Ulid, status: z.int(), error: z.string().nullable() })),
  }),
);
export type PushSendResult = z.infer<typeof PushSendResult>;

/** `POST /notifications/telegram/test` (task 88). */
export const TelegramTestResult = named(
  'TelegramTestResult',
  z.object({ ok: z.boolean(), error: z.string().nullable() }),
);
export type TelegramTestResult = z.infer<typeof TelegramTestResult>;

/** `POST /notifications/answer/:token` (task 289): shown by ntfy after the tap. */
export const AnswerByLinkResult = named('AnswerByLinkResult', z.object({ ok: z.boolean(), message: z.string() }));
export type AnswerByLinkResult = z.infer<typeof AnswerByLinkResult>;
