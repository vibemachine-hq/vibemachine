/**
 * Node deploy targets and node-side health checks (SPEC §17.12 node deploy targets, kept by VM-991): the names a node's
 * `deploy-targets.json` accepts and the checks a node runs for a `script.run` (pipeline node steps).
 */
import { z } from 'zod';
import { named } from './registry.js';

/** Name of a node deploy target (VM-230/231): the names a node's `deploy-targets.json` accepts. */
export const DeployTargetName = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,31}$/, 'expected a deploy target name: lower-case letters, digits and -');


/**
 * A health check the deploying node runs beside the deploy (VM-258), after the deploy command succeeded: `http` = the
 * node GETs `url` (e.g. `http://127.0.0.1:3100/api/v1/health` — the node's own view, which the master may not reach)
 * until it answers `expect_status` (200); `command` = `sh -c <command>` in a container like the deploy's (same
 * checkout, env and deploy-target Docker socket), exit 0 passes. Each within `timeout_seconds` (default 60).
 */
export const NodeHealthCheck = named(
  'NodeHealthCheck',
  z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('http'),
      url: z.url({ protocol: /^https?$/ }).max(2000),
      expect_status: z.int().min(100).max(599).optional(),
      timeout_seconds: z.int().min(1).max(600).optional(),
    }),
    z.object({
      kind: z.literal('command'),
      command: z.string().trim().min(1).max(4000),
      timeout_seconds: z.int().min(1).max(600).optional(),
    }),
  ]),
);
export type NodeHealthCheck = z.infer<typeof NodeHealthCheck>;

/** The outcome of one health check (VM-258): who ran it, what, pass/fail, why, how long. */
export const HealthCheckResult = named(
  'HealthCheckResult',
  z.object({
    /** `master` = a URL check by the master; `node` = one of `checks`, run by the node. */
    by: z.enum(['master', 'node']),
    kind: z.enum(['http', 'command']),
    /** The URL or the command. */
    target: z.string(),
    ok: z.boolean(),
    /** `HTTP 200`, `exit 0`, or why it failed (`HTTP 502 (expected 200)`, `no answer within 60 s`, `exit 3: …`). */
    detail: z.string(),
    duration_ms: z.int().min(0),
  }),
);
export type HealthCheckResult = z.infer<typeof HealthCheckResult>;
