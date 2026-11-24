import { z } from 'zod';
import { ROLES } from '../constants.js';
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
  }),
);
export type VersionInfo = z.infer<typeof VersionInfo>;
