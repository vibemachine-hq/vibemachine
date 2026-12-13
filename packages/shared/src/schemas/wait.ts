import { z } from 'zod';
import { WAIT_KINDS, waitSpecProblems } from '../wait.js';
import { described } from './registry.js';

/** Longest server-side wait of one `POST /wait` call (task VM-809); wait again for longer. */
export const WAIT_MAX_S = 120;
export const WAIT_DEFAULT_S = 60;

/** `POST /wait` (task VM-809): what to wait for and how long (see `WaitSpec` in wait.ts). */
export const WaitRequest = z
  .object({
    kind: described(z.enum(WAIT_KINDS), 'run | node | provision | job | artifact | pipeline_run'),
    id: described(z.string().min(1).max(200).optional(), 'run, provision or job id; node ULID or name'),
    until: described(
      z.string().min(1).max(40).optional(),
      'run: ended (default) | running | a status; node: online (default) | a status; provision: ended (default) | a status',
    ),
    step: described(
      z.string().min(1).max(100).optional(),
      'provision: wait until this step (id or 1-based) is done; run: until this system log step (push, merge, …) finished',
    ),
    task: described(z.string().min(1).max(100).optional(), 'artifact: task key or id it is linked to'),
    run: described(z.string().min(1).max(100).optional(), 'artifact: only artifacts of this run'),
    name: described(z.string().min(1).max(500).optional(), 'artifact: name glob (* and ?), default *'),
    timeout_s: described(
      z.number().int().min(0).max(WAIT_MAX_S).optional(),
      `give up after this many seconds (default ${WAIT_DEFAULT_S}, at most ${WAIT_MAX_S}; 0 = check once)`,
    ),
  })
  .superRefine((spec, ctx) => {
    for (const message of waitSpecProblems(spec)) ctx.addIssue({ code: 'custom', message });
  });
export type WaitRequest = z.input<typeof WaitRequest>;

export const WaitResponse = z.object({
  /** reached; timeout = still pending after timeout_s; never = cannot be reached any more (e.g. the run ended). */
  outcome: z.enum(['reached', 'timeout', 'never']),
  /** One-line state, e.g. `run 01… succeeded`. */
  state: z.string(),
  /** The object read last (run, node, provisioning session, job, artifact); null when there is none yet. */
  item: z.record(z.string(), z.unknown()).nullable(),
  waited_ms: z.number().int(),
});
export type WaitResponse = z.infer<typeof WaitResponse>;
