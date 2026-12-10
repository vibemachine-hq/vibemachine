// Test machine commands (task VM-534, SPEC §17.43): `vibem test-machine create|ls|exec|rm` — a run's throwaway
// privileged machines (systemd + their own dockerd) that a node creates and owns.
import type { TestMachine, TestMachineExecLog } from '@vibem/shared';
import { UsageError, type Command } from '../command.js';
import type { Context } from '../context.js';
import { line, oneLine } from '../output.js';
import { shellLine } from './nodes.js';

/** Prefixes of a script's output lines in its job log (`NODE_EXEC_LOG_PREFIX`; the CLI keeps zod out). */
const PREFIX = { stdout: 'out| ', stderr: 'err| ' } as const;

const runOpt = { type: 'string', value: '<run>', description: 'the run (default: this run, $VIBEM_RUN_ID)' } as const;

function runOf(ctx: Context): string {
  const id = ctx.str('run') ?? ctx.io.env.VIBEM_RUN_ID;
  if (!id) throw new UsageError('no run: give --run <id> or run inside a run ($VIBEM_RUN_ID)', ctx.command);
  return id;
}

function tmLine(t: TestMachine): string {
  return line(
    t.id,
    t.status,
    `${t.node} (${t.arch})`,
    `${t.memory_mb} MB`,
    t.expires_at ? `until ${t.expires_at}` : '',
    t.container,
    t.probe_id ? `probe ${t.probe_id}` : '',
  );
}

/**
 * Follows a script's job: stdout lines to stdout, stderr and the platform's lines to stderr; exits with the script's
 * exit code (1 when it did not run or was killed). With --json, prints the finished job.
 */
async function follow(ctx: Context, runId: string, tm: string, jobId: string, timeoutS: number): Promise<number> {
  const sleep = ctx.io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = ctx.io.now ?? Date.now;
  const deadline = now() + timeoutS * 1000;
  let after = 0;
  for (;;) {
    let page: TestMachineExecLog;
    do {
      page = await ctx.call('getTestMachineExec', { params: { id: runId, tm, job: jobId }, query: { after } as never });
      for (const l of page.lines) {
        after = Math.max(after, l.seq);
        if (ctx.json) continue;
        if (l.line.startsWith(PREFIX.stdout)) ctx.io.out(l.line.slice(PREFIX.stdout.length));
        else if (l.line.startsWith(PREFIX.stderr)) ctx.io.err(l.line.slice(PREFIX.stderr.length));
        else if (!/^attempt \d+/.test(l.line)) ctx.io.err(`vibem: ${l.line}`);
      }
    } while (page.more);
    const job = page.job;
    if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled') {
      if (ctx.json) ctx.print(job, () => []);
      else if (job.status !== 'succeeded') ctx.io.err(`vibem: ${job.status}: ${oneLine(job.error ?? '', 300)}`);
      const code = (job.result as { exit_code?: number | null } | null)?.exit_code;
      return job.status === 'succeeded' ? 0 : typeof code === 'number' && code > 0 ? Math.min(code, 255) : 1;
    }
    if (now() >= deadline) {
      ctx.io.err(`vibem: script ${jobId} is still ${job.status}`);
      return 1;
    }
    await sleep(500);
  }
}

export const testMachineCommands: readonly Command[] = [
  {
    path: ['test-machine', 'create'],
    summary:
      'inside a run: ask a node for a throwaway privileged test machine (systemd PID 1, its own dockerd, memory capped; ' +
      'removed at run end or TTL). Needs the node setting runtime.allow_test_machines and the project setting ' +
      'test_machines.enabled (owner-only); one per run: vibem test-machine create --node deck',
    options: {
      node: { type: 'string', value: '<node>', description: 'the node that hosts it (any node)' },
      'memory-mb': { type: 'string', value: '<mb>', description: 'memory cap (default 3072, max 4096)' },
      ttl: {
        type: 'string',
        value: '<min>',
        description: "minutes until it is removed (default the run's time left, max 240)",
      },
      run: runOpt,
    },
    async run(ctx) {
      const node = ctx.str('node');
      if (!node) throw new UsageError('--node is required', ctx.command);
      const memory = ctx.int('memory-mb', { min: 512, max: 4096 });
      const ttl = ctx.int('ttl', { min: 1, max: 240 });
      const tm = await ctx.call('createTestMachine', {
        params: { id: runOf(ctx) },
        body: { node, ...(memory ? { memory_mb: memory } : {}), ...(ttl ? { ttl_min: ttl } : {}) },
      });
      ctx.print(tm, () => [tmLine(tm), `vibem test-machine exec ${tm.id} -- systemctl is-system-running --wait`]);
    },
  },
  {
    path: ['test-machine', 'ls'],
    summary: "the run's test machines on every connected node",
    options: { run: runOpt },
    async run(ctx) {
      const res = await ctx.call('getTestMachines', { params: { id: runOf(ctx) } });
      ctx.print(res, () => [
        ...(res.items.length ? res.items.map(tmLine) : ['no test machines']),
        ...res.errors.map((e) => `${e.node}: ${oneLine(e.message, 200)}`),
      ]);
    },
  },
  {
    path: ['test-machine', 'exec'],
    summary:
      'run a shell script as root inside a test machine and stream its output; the words after -- or, without them, ' +
      'stdin (up to 8 MiB): vibem test-machine exec <id> -- docker info',
    args: [
      { name: 'id', required: true },
      { name: 'script', required: false, rest: true },
    ],
    options: {
      timeout: { type: 'string', value: '<s>', description: 'seconds before it is killed (default 600, max 3600)' },
      detach: { type: 'boolean', description: 'only start it: print the job id' },
      run: runOpt,
    },
    async run(ctx) {
      const runId = runOf(ctx);
      const tm = ctx.arg('id') as string;
      const words = (ctx.args.script as string[] | undefined) ?? [];
      const script = words.length > 0 ? shellLine(words) : (await ctx.io.readStdin()).trimEnd();
      if (!script.trim()) throw new UsageError('no script: give it after -- or on stdin', ctx.command);
      const timeout = ctx.int('timeout', { min: 1, max: 3600 });
      const accepted = await ctx.call('execTestMachine', {
        params: { id: runId, tm },
        body: { script, ...(timeout ? { timeout_s: timeout } : {}) },
      });
      if (ctx.flag('detach')) {
        ctx.print(accepted, () => [`${accepted.job_id}  started`]);
        return 0;
      }
      return follow(ctx, runId, tm, accepted.job_id, (timeout ?? 600) + 180);
    },
  },
  {
    path: ['test-machine', 'bootstrap'],
    summary:
      "a one-time bootstrap line bound to this run's test machine: run it inside the machine (it installs the " +
      'provisioning probe), then drive the probe with vibem provision start <probe> --no-agent, plan, approve, ' +
      'join-token, exec, finish — the run approves its own test machine; the node it joins as takes no runs',
    args: [{ name: 'id', required: true }],
    options: { run: runOpt },
    async run(ctx) {
      const tm = ctx.arg('id') as string;
      const created = await ctx.call('bootstrapTestMachine', { params: { id: runOf(ctx), tm } });
      const url =
        created.bootstrap_url ??
        `${new URL(ctx.settings.api).origin.replace(/^https:/i, 'http:')}${created.bootstrap_path}`;
      ctx.print(created, () => [
        line(created.id, `"${created.name}" expires ${created.expires_at}`),
        `curl -fsSL ${url} | sh`,
        `in the machine: vibem test-machine exec ${tm} -- 'curl -fsSL ${url} | sh'`,
        `then: vibem test-machine ls shows its probe id for vibem provision start <probe> --no-agent`,
        ...(created.bootstrap_warning ? [`note: ${created.bootstrap_warning}`] : []),
      ]);
    },
  },
  {
    path: ['test-machine', 'rm'],
    summary: 'remove a test machine: its container and its Docker volume, nothing else',
    args: [{ name: 'id', required: true }],
    options: { run: runOpt },
    async run(ctx) {
      const r = await ctx.call('removeTestMachine', { params: { id: runOf(ctx), tm: ctx.arg('id') as string } });
      ctx.print(r, () => [`${r.id} removed from ${r.node} (${r.container}, ${r.volume})`]);
    },
  },
];
