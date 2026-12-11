/**
 * Node deploy targets (SPEC §17.12 node deploy targets, kept by VM-991): the names a node's `deploy-targets.json`
 * accepts. The deploy-era health checks and environment variables of `script.run` went with VM-1590.
 */
import { z } from 'zod';

/** Name of a node deploy target (VM-230/231): the names a node's `deploy-targets.json` accepts. */
export const DeployTargetName = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,31}$/, 'expected a deploy target name: lower-case letters, digits and -');
