/**
 * Commands on nodes (task VM-347, SPEC §17.41): `POST /nodes/:id/exec` runs one shell command on a connected node as a
 * job (`node.exec`) whose log is the command's output (redacted). `as: node` (default) = the node's own non-root
 * service user; `as: host` = root on the machine, only on nodes whose owner turned on `runtime.allow_host_exec`, and a
 * controller's call needs the owner's confirmation every time. Owner and global controller only.
 */
import { z } from 'zod';
import {
  NODE_EXEC_AS,
  NODE_EXEC_MAX_S,
  NODE_EXEC_MEMORY_DEFAULT_MB,
  NODE_EXEC_MEMORY_MAX_MB,
  NodeExecResult,
} from './node-protocol.js';
import { named } from './registry.js';
import { Ulid } from './common.js';

/** Default time limit of a node command (s). */
export const NODE_EXEC_DEFAULT_S = 60;
/** Output tail kept in the job result per stream (characters; the whole output is the job log). */
export const NODE_EXEC_TAIL_MAX = 8 * 1024;
/** Job kind of a node command. */
export const NODE_EXEC_JOB = 'node.exec';
/** Prefixes of the command's output lines in the job log (other lines are the platform's own). */
export const NODE_EXEC_LOG_PREFIX = { stdout: 'out| ', stderr: 'err| ' } as const;

export const NodeExecRequest = named(
  'NodeExecRequest',
  z
    .object({
      /** A shell command line (`sh -c`). */
      command: z
        .string()
        .min(1)
        .max(64 * 1024),
      /** `node` (default): the node's service user, no root; `host`: root on the machine (owner-allowed nodes only). */
      as: z.enum(NODE_EXEC_AS).default('node'),
      timeout_s: z.int().min(1).max(NODE_EXEC_MAX_S).default(NODE_EXEC_DEFAULT_S),
      /** Memory cap of the command (MB). */
      memory_mb: z.int().min(16).max(NODE_EXEC_MEMORY_MAX_MB).default(NODE_EXEC_MEMORY_DEFAULT_MB),
      /** Absolute working directory; absent = the user's home. */
      cwd: z.string().min(1).max(1024).startsWith('/').optional(),
      /** Answer only when the command has ended (the job in the answer is finished); default false = at once. */
      wait: z.boolean().default(false),
    })
    .strict(),
);
export type NodeExecRequest = z.input<typeof NodeExecRequest>;

/** `job.result` of a `node.exec` job. */
export const NodeExecJobResult = named(
  'NodeExecJobResult',
  NodeExecResult.extend({
    node_id: Ulid,
    node_name: z.string(),
    as: z.enum(NODE_EXEC_AS),
    /** The last output per stream (redacted; the whole output is the job log). */
    stdout_tail: z.string(),
    stderr_tail: z.string(),
  }),
);
export type NodeExecJobResult = z.infer<typeof NodeExecJobResult>;
