/**
 * Test machines (task VM-534, SPEC §17.43): throwaway privileged "machines" — a container with systemd as PID 1 and its
 * own dockerd — that the **node agent** creates and owns for a run, so a run can check machine installs and joins
 * without starting privileged containers itself (its Docker proxy still refuses them; CLAUDE.md rule 4). Both the
 * node's owner (`runtime.allow_test_machines`) and the project's owner (`test_machines.enabled`) must turn them on.
 */
import { z } from 'zod';
import {
  NodeExecResult,
  TEST_MACHINE_EXEC_DEFAULT_S,
  TEST_MACHINE_EXEC_MAX_BYTES,
  TEST_MACHINE_EXEC_MAX_S,
  TEST_MACHINE_MEMORY_DEFAULT_MB,
  TEST_MACHINE_MEMORY_MAX_MB,
  TEST_MACHINE_MEMORY_MIN_MB,
  TEST_MACHINE_TTL_MAX_MIN,
  TestMachineId,
} from './node-protocol.js';
import { Job, JobLogLine } from './job.js';
import { named } from './registry.js';
import { Timestamp, Ulid } from './common.js';

/**
 * A node that joined from a run's test machine (task VM-535): its labels name the machine and the run, its taint keeps
 * every run off it (placement refuses it even when a run requires the label).
 */
export const TEST_NODE_LABEL = 'vibem.test-machine';
export const TEST_NODE_RUN_LABEL = 'vibem.test-run';
export const TEST_NODE_TAINT = 'vibem.test-machine:NoSchedule';

/** Whether a node is a run's test node (task VM-535). */
export function isTestNode(node: { labels?: Readonly<Record<string, string>> | null }): boolean {
  return Boolean(node.labels?.[TEST_NODE_LABEL]);
}

/** Job kind of a script in a test machine (its log is the script's output, like `node.exec`). */
export const TEST_MACHINE_EXEC_JOB = 'test_machine.exec';

export const TestMachineParams = named(
  'TestMachineParams',
  z.object({ id: Ulid, tm: TestMachineId }).strict(),
  'A run id and one of its test machine ids',
);
export const TestMachineExecParams = named(
  'TestMachineExecParams',
  z.object({ id: Ulid, tm: TestMachineId, job: Ulid }).strict(),
);

export const TestMachine = named(
  'TestMachine',
  z.object({
    /** `<run suffix>-<n>`; the container is `vibem-test-machine-<id>`. */
    id: TestMachineId,
    run_id: Ulid,
    node_id: Ulid,
    node: z.string(),
    /** Native architecture of the node (no emulation). */
    arch: z.string(),
    /** Docker state of the container (`running`, `exited`, …). */
    status: z.string(),
    container: z.string(),
    volume: z.string(),
    image: z.string(),
    memory_mb: z.int().min(0),
    created_at: Timestamp.nullable(),
    expires_at: Timestamp.nullable(),
    /**
     * The provisioning probe bound to the machine (task VM-554): registered from its bootstrap line, the newest one;
     * null before the bootstrap line ran. The run drives it with `POST /provisions {probe_id}`.
     */
    probe_id: Ulid.nullable(),
  }),
  'A node-managed privileged test machine of a run (task VM-534)',
);
export type TestMachine = z.infer<typeof TestMachine>;

export const TestMachineCreate = named(
  'TestMachineCreate',
  z
    .object({
      /** The node (id or name) that hosts it; any node, not necessarily the run's. */
      node: z.string().min(1).max(200),
      memory_mb: z.int().min(TEST_MACHINE_MEMORY_MIN_MB).max(TEST_MACHINE_MEMORY_MAX_MB).optional(),
      /** Minutes until the node removes it; default = the run's time left, at most 240. */
      ttl_min: z.int().min(1).max(TEST_MACHINE_TTL_MAX_MIN).optional(),
    })
    .strict(),
);
export type TestMachineCreate = z.infer<typeof TestMachineCreate>;
export { TEST_MACHINE_MEMORY_DEFAULT_MB };

export const TestMachineList = named(
  'TestMachineList',
  z.object({
    items: z.array(TestMachine),
    /** Nodes that could not be asked (offline nodes are skipped silently; this lists answers that failed). */
    errors: z.array(z.object({ node: z.string(), message: z.string() })),
  }),
);
export type TestMachineList = z.infer<typeof TestMachineList>;

export const TestMachineExecRequest = named(
  'TestMachineExecRequest',
  z
    .object({
      /** A shell script (`sh -c`, as root inside the machine). */
      script: z
        .string()
        .min(1)
        .max(TEST_MACHINE_EXEC_MAX_BYTES)
        .refine((script) => new TextEncoder().encode(script).byteLength <= TEST_MACHINE_EXEC_MAX_BYTES),
      timeout_s: z.int().min(1).max(TEST_MACHINE_EXEC_MAX_S).default(TEST_MACHINE_EXEC_DEFAULT_S),
    })
    .strict(),
);
export type TestMachineExecRequest = z.input<typeof TestMachineExecRequest>;

/** Query string for streamed test-machine file copy endpoints. */
export const TestMachineCopyQuery = named(
  'TestMachineCopyQuery',
  z.object({ path: z.string().min(1).max(4096) }).strict(),
);
export const TestMachineCopyResult = named('TestMachineCopyResult', z.object({ copied: z.literal(true) }).strict());

/** `job.result` of a `test_machine.exec` job. */
export const TestMachineExecJobResult = named(
  'TestMachineExecJobResult',
  NodeExecResult.extend({
    test_machine: TestMachineId,
    node_id: Ulid,
    stdout_tail: z.string(),
    stderr_tail: z.string(),
  }),
);
export type TestMachineExecJobResult = z.infer<typeof TestMachineExecJobResult>;

/** Longest long-poll of `GET /runs/:id/test-machines/:tm/exec/:job` (`wait_s`, VM-1562). */
export const TEST_MACHINE_EXEC_WAIT_MAX_S = 30;

export const TestMachineExecLogQuery = named(
  'TestMachineExecLogQuery',
  z
    .object({
      after: z.coerce.number().int().min(0).default(0),
      /**
       * Long-poll (VM-1562): wait up to this many seconds for a line after `after` or the job's end before answering,
       * so following a script costs a request per output burst or `wait_s`, not one every half second. 0 = at once.
       */
      wait_s: z.coerce.number().int().min(0).max(TEST_MACHINE_EXEC_WAIT_MAX_S).default(0),
    })
    .strict(),
);

/** `GET /runs/:id/test-machines/:tm/exec/:job`: the job and its log lines after `after` (output lines `out| `/`err| `). */
export const TestMachineExecLog = named(
  'TestMachineExecLog',
  z.object({ job: Job, lines: z.array(JobLogLine), more: z.boolean() }),
);
export type TestMachineExecLog = z.infer<typeof TestMachineExecLog>;

export const TestMachineRemoved = named(
  'TestMachineRemoved',
  z.object({ id: TestMachineId, node: z.string(), container: z.string(), volume: z.string() }),
);
export type TestMachineRemoved = z.infer<typeof TestMachineRemoved>;
