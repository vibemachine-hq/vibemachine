/** SPEC §17.37 self-test (`vibem doctor`): checks of the master and every node, each ok/warn/fail with a fix hint. */
import { z } from 'zod';
import { Timestamp } from './common.js';
import { named } from './registry.js';

export const DOCTOR_STATUSES = ['ok', 'warn', 'fail'] as const;
export const DoctorStatus = named('DoctorStatus', z.enum(DOCTOR_STATUSES));
export type DoctorStatus = z.infer<typeof DoctorStatus>;

export const DOCTOR_TRIGGERS = ['manual', 'daily', 'upgrade'] as const;
export const DoctorTrigger = named('DoctorTrigger', z.enum(DOCTOR_TRIGGERS));
export type DoctorTrigger = z.infer<typeof DoctorTrigger>;

export const DoctorCheck = named(
  'DoctorCheck',
  z.object({
    /** Stable id of the check (`disk`, `node.clock`, …); with `node_id` it names one result across reports. */
    id: z.string(),
    title: z.string(),
    scope: z.enum(['master', 'node']),
    node_id: z.string().nullable(),
    node_name: z.string().nullable(),
    status: DoctorStatus,
    detail: z.string(),
    /** What the owner can do about a warn/fail (null when ok). */
    fix: z.string().nullable(),
  }),
  'One self-test result (SPEC §17.37)',
);
export type DoctorCheck = z.infer<typeof DoctorCheck>;

export const DoctorReport = named(
  'DoctorReport',
  z.object({
    trigger: DoctorTrigger,
    /** Master version that ran the checks (a new version triggers an `upgrade` run). */
    vibem_version: z.string(),
    started_at: Timestamp,
    finished_at: Timestamp,
    /** The worst status of all checks. */
    status: DoctorStatus,
    counts: z.object({ ok: z.int(), warn: z.int(), fail: z.int() }),
    checks: z.array(DoctorCheck),
  }),
  'A self-test run (SPEC §17.37)',
);
export type DoctorReport = z.infer<typeof DoctorReport>;

export const DoctorState = named(
  'DoctorState',
  z.object({
    /** The last finished run (null before the first). */
    report: DoctorReport.nullable(),
    running: z.boolean(),
  }),
  'The last self-test report and whether one is running',
);
export type DoctorState = z.infer<typeof DoctorState>;

export const DoctorRunBody = named('DoctorRunBody', z.object({}).strict(), 'Run the self-test now (no options yet)');
export type DoctorRunBody = z.infer<typeof DoctorRunBody>;
