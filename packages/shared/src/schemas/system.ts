import { z } from 'zod';
import { ROLES } from '../constants.js';
import { Timestamp } from './common.js';
import { named } from './registry.js';

export const Health = named(
  'Health',
  z.object({
    status: z.enum(['ok', 'degraded']),
    role: z.enum(ROLES),
    uptime_s: z.number().min(0),
  }),
);
export type Health = z.infer<typeof Health>;

export const VersionInfo = named(
  'VersionInfo',
  z.object({
    version: z.string(),
    /** Master ⇄ node protocol version. */
    protocol: z.int(),
    api: z.string(),
    /** Build stamp of the master (task 371); null when it runs from sources. */
    commit: z.string().nullable(),
    /** The build had uncommitted changes. */
    dirty: z.boolean().nullable(),
    built_at: Timestamp.nullable(),
    /** Image the master runs from (`VIBEM_IMAGE`, e.g. `vibemachine:deploy-<sha>`). */
    image: z.string().nullable(),
    /** Seconds since the master started. */
    uptime_s: z.int().min(0),
  }),
);
export type VersionInfo = z.infer<typeof VersionInfo>;

const PreviewHostFields = {
  /** Current suffix of preview origins `<run>-<port>.<suffix>`; null = sandboxed path mode only. */
  suffix: z.string().nullable(),
  /** `config` (preview.host), `env` (VIBEM_PREVIEW_HOST), `default` (<ip>.sslip.io), `off`, `none` (no master IP). */
  source: z.enum(['config', 'env', 'default', 'off', 'none']),
  master_ip: z.string().nullable(),
};

/** `GET /settings/preview` (task 271). */
export const PreviewSettings = named(
  'PreviewSettings',
  z.object(PreviewHostFields),
  'Where per-run preview origins live (decision 47)',
);
export type PreviewSettings = z.infer<typeof PreviewSettings>;

/** `POST /settings/preview/check-dns` (task 271). */
export const PreviewDnsCheck = named(
  'PreviewDnsCheck',
  z.object({
    ...PreviewHostFields,
    host: z.string().nullable(),
    addresses: z.array(z.string()),
    expected: z.array(z.string()),
    ok: z.boolean(),
    message: z.string(),
  }),
  'Whether a random preview host name resolves to the master',
);
export type PreviewDnsCheck = z.infer<typeof PreviewDnsCheck>;
