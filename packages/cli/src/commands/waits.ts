// Wait commands (task VM-809): `vibem run|node|provision|job|artifact wait` replace controllers' sleep loops. They poll
// the API with the IO's clock (1 s, growing ×1.5 to 10 s), print each new state to stderr and the final state line to
// stdout. A master that is away (a restart) counts as "not yet" until the timeout (VM-2381). Exit 0 when reached, 1 on timeout or when it can no longer be reached (a run waited for `running` ended).
import { RUN_WAIT_STEPS, waitFor, waitSpecProblems, type WaitResult, type WaitSpec } from '@vibem/shared/light';
import { UsageError, type Command, type OptionSpec } from '../command.js';
import type { Context } from '../context.js';
import { outlast } from '../outlast.js';
import { follow } from './ops.js';

export const DEFAULT_WAIT_S = 600;

export const timeout: OptionSpec = {
  type: 'string',
  value: '<s>',
  description: `give up after s seconds (default ${DEFAULT_WAIT_S}; 0 = check once)`,
};

export async function wait(ctx: Context, spec: WaitSpec): Promise<number> {
  const problems = waitSpecProblems(spec);
  if (problems.length > 0) throw new UsageError(problems.join('; '), ctx.command);
  const timeoutS = ctx.int('timeout', { min: 0 }) ?? DEFAULT_WAIT_S;
  const now = ctx.io.now ?? Date.now;
  const patient = outlast(ctx.io, now() + timeoutS * 1000);
  let first = true;
  const result: WaitResult = await waitFor(spec, {
    fetch: (operationId, input) => patient(() => ctx.call(operationId as never, input as never)),
    sleep: ctx.io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    now,
    timeoutMs: timeoutS * 1000,
    // The first state is the starting point; later ones are progress (stderr keeps stdout to the final line).
    onState: (state) => {
      if (!first) ctx.io.err(state);
      first = false;
    },
  });
  ctx.print(result, () => [result.state]);
  if (result.outcome === 'timeout') ctx.io.err(`vibem: not reached after ${timeoutS}s: ${result.state}`);
  if (result.outcome === 'never') ctx.io.err(`vibem: can no longer be reached: ${result.state}`);
  return result.outcome === 'reached' ? 0 : 1;
}

export const waitCommands: Command[] = [
  {
    path: ['run', 'wait'],
    summary:
      'wait until a run ended (or is running, has a status, or a system log step finished); exit 1 on timeout with ' +
      'its status, or when the step failed',
    args: [{ name: 'id', required: true }],
    options: {
      until: {
        type: 'string',
        value: '<state>',
        description: 'ended (default: any end state) | running | a run status',
      },
      step: {
        type: 'string',
        value: '<step>',
        description: `a system log step (vibem run log <id> --system) finished: ${RUN_WAIT_STEPS.join(' | ')}`,
      },
      timeout,
    },
    run: (ctx) =>
      wait(ctx, {
        kind: 'run',
        id: ctx.arg('id')!,
        ...opt('until', ctx.str('until')),
        ...opt('step', ctx.str('step')),
      }),
  },
  {
    path: ['node', 'wait'],
    summary: 'wait until a node joined and is online (or has a status)',
    args: [{ name: 'node', required: true }],
    options: {
      status: {
        type: 'string',
        value: '<status>',
        description: 'online (default: connected) | ready | cordoned | draining | unreachable',
      },
      timeout,
    },
    run: (ctx) => wait(ctx, { kind: 'node', id: ctx.arg('node')!, ...opt('until', ctx.str('status')) }),
  },
  {
    path: ['provision', 'wait'],
    summary: 'wait until a provisioning session ended, reached a state, or one of its steps is done',
    args: [{ name: 'id', required: true }],
    options: {
      state: {
        type: 'string',
        value: '<state>',
        description:
          'ended (default) | inspecting | awaiting_approval | executing | joining | done | failed | cancelled',
      },
      step: {
        type: 'string',
        value: '<n>',
        description: 'step id or 1-based number: wait until it is done or skipped',
      },
      timeout,
    },
    run: (ctx) =>
      wait(ctx, {
        kind: 'provision',
        id: ctx.arg('id')!,
        ...opt('until', ctx.str('state')),
        ...opt('step', ctx.str('step')),
      }),
  },
  {
    path: ['job', 'wait'],
    summary: 'follow a job until it ends, printing progress (exit 1 unless it succeeds)',
    args: [{ name: 'id', required: true }],
    options: { timeout: { ...timeout, description: `give up after s seconds (default ${DEFAULT_WAIT_S})` } },
    async run(ctx) {
      const timeoutS = ctx.int('timeout', { min: 1 }) ?? DEFAULT_WAIT_S;
      const deadline = (ctx.io.now ?? Date.now)() + timeoutS * 1000;
      const job = await outlast(ctx.io, deadline)(() => ctx.call('getJob', { params: { id: ctx.arg('id')! } }));
      return follow(ctx, job, { timeoutS, deadline });
    },
  },
  {
    path: ['artifact', 'wait'],
    summary: 'wait until an artifact whose name matches a glob is linked to a task (or uploaded by a run)',
    options: {
      task: { type: 'string', value: '<KEY>', description: 'the task the artifact is linked to' },
      run: { type: 'string', value: '<run-id>', description: 'only artifacts of this run' },
      name: { type: 'string', value: '<glob>', description: 'name glob, * and ? (default *), case-insensitive' },
      timeout,
    },
    run: (ctx) =>
      wait(ctx, {
        kind: 'artifact',
        ...opt('task', ctx.str('task')),
        ...opt('run', ctx.str('run')),
        ...opt('name', ctx.str('name')),
      }),
  },
];

function opt<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, string>);
}
