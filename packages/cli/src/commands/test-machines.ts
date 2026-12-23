// Test machine commands (task VM-534, SPEC §17.43): `vibem test-machine create|ls|exec|rm` — a run's throwaway
// privileged machines (systemd + their own dockerd) that a node creates and owns.
import type { TestMachine, TestMachineExecLog } from '@vibem/shared';
import localPath, { basename, posix } from 'node:path';
import { ApiError } from '@vibem/shared/light';
import { UsageError, type Command } from '../command.js';
import type { Context } from '../context.js';
import { outlast } from '../outlast.js';
import { line, oneLine } from '../output.js';
import { raw } from '../raw.js';
import { shellLine } from './nodes.js';
import { packFile, unpackFile } from '../tar-stream.js';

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

function machinePath(value: string): { id: string; path: string } | null {
  const match = /^([a-z0-9]{4,16}-\d{1,4}):(.*)$/s.exec(value);
  if (!match) return null;
  const path = match[2]!;
  if (!path.startsWith('/')) {
    throw new UsageError('test-machine paths must be absolute, e.g. <id>:/tmp/input.bin or <id>:/tmp/');
  }
  return { id: match[1]!, path };
}

/** Where a copy lands (VM-2105): `dir` + `name`, like `cp`/`docker cp`. */
export interface CopyTarget {
  dir: string;
  name: string;
}

/**
 * The rules of `vibem test-machine cp` for one destination: one ending in `/` or naming an existing directory gets
 * the file under its source name; anything else is the file's own path (its parent directory must exist).
 */
export function copyTarget(
  destination: string,
  sourceName: string,
  isDirectory: boolean,
  path: Pick<typeof posix, 'dirname' | 'basename'> = posix,
): CopyTarget {
  if (destination.endsWith('/') || isDirectory) {
    return { dir: destination.replace(/\/+$/, '') || '/', name: sourceName };
  }
  return { dir: path.dirname(destination), name: path.basename(destination) };
}

const EMPTY_TAR = new Uint8Array(1024);

/** Whether a test-machine path is an existing directory: an empty archive extracts there only then (no side effect). */
async function machineDirectory(ctx: Context, endpoint: (path: string) => string, path: string): Promise<boolean> {
  try {
    await raw(ctx, 'PUT', endpoint(path), { body: EMPTY_TAR, type: 'application/x-tar' });
    return true;
  } catch (err) {
    const e = err as ApiError;
    const reason = (e.details as { reason?: string } | undefined)?.reason;
    if (e instanceof ApiError && (e.status === 404 || reason === 'not_a_directory')) return false;
    throw err;
  }
}

async function copy(ctx: Context, runId: string, source: string, destination: string): Promise<void> {
  const fromMachine = machinePath(source);
  const toMachine = machinePath(destination);
  if (!!fromMachine === !!toMachine) {
    throw new UsageError('one side must be a local file and the other <test-machine-id>:/absolute/path');
  }
  const query = (path: string) => new URLSearchParams({ path }).toString();
  const endpoint = (id: string) => (path: string) =>
    `/runs/${encodeURIComponent(runId)}/test-machines/${encodeURIComponent(id)}/files?${query(path)}`;
  if (toMachine) {
    if (!ctx.io.openRead || !ctx.io.fileSize) throw new UsageError('this CLI build cannot stream local files');
    if (source.endsWith('/')) throw new UsageError(`${source} is a directory; cp copies one file`);
    const size = await ctx.io.fileSize(source);
    const files = endpoint(toMachine.id);
    const target = copyTarget(
      toMachine.path,
      basename(source),
      !toMachine.path.endsWith('/') && (await machineDirectory(ctx, files, toMachine.path)),
    );
    const at = posix.join(target.dir, target.name);
    const data = await ctx.io.openRead(source);
    ctx.io.err(`copying ${source} to ${toMachine.id}:${at} (${size} bytes)`);
    try {
      await raw(ctx, 'PUT', files(target.dir), { body: packFile(target.name, size, data), type: 'application/x-tar' });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 409)) {
        throw new ApiError(
          err.status,
          err.code,
          `${toMachine.id}:${target.dir} is not an existing directory; the parent of a destination file must exist`,
          err.details,
        );
      }
      throw err;
    }
    ctx.print({ copied: true, bytes: size, source, destination: `${toMachine.id}:${at}` }, () => [
      `copied ${size} bytes to ${toMachine.id}:${at}`,
    ]);
    return;
  }
  if (!ctx.io.writeStream || !ctx.io.pathKind) throw new UsageError('this CLI build cannot stream files to disk');
  const remote = fromMachine!;
  if (remote.path.endsWith('/') || remote.path === '/') {
    throw new UsageError(`${remote.id}:${remote.path} is a directory; cp copies one file`);
  }
  const name = posix.basename(remote.path);
  const target = copyTarget(destination, name, (await ctx.io.pathKind(destination)) === 'directory', localPath);
  if ((await ctx.io.pathKind(target.dir)) !== 'directory') {
    throw new UsageError(`${target.dir} is not an existing directory; the parent of a destination file must exist`);
  }
  const at = localPath.join(target.dir, target.name);
  ctx.io.err(`copying ${remote.id}:${remote.path} to ${at}`);
  const res = await raw(ctx, 'GET', endpoint(remote.id)(remote.path));
  if (!res.body) throw new Error('the master returned an empty file stream');
  const body = res.body as unknown as AsyncIterable<Uint8Array>;
  await ctx.io.writeStream(at, unpackFile(body, name), { overwrite: ctx.flag('overwrite') });
  ctx.print({ copied: true, source, destination: at }, () => [`copied ${remote.id}:${remote.path} to ${at}`]);
}

/** Long-poll of one follow request (VM-1562): the master answers on new output, the job's end or after this. */
export const EXEC_WAIT_S = 25;

/**
 * Follows a script's job: stdout lines to stdout, stderr and the platform's lines to stderr; exits with the script's
 * exit code (1 when it did not run or was killed). With --json, prints the finished job. Each request long-polls
 * (`wait_s`, VM-1562): a 60 s script costs a few requests, not one every half second (which burnt the run's
 * api_calls guard). A master without the long-poll answers at once: then the waits back off from 1 s to 5 s.
 */
async function follow(ctx: Context, runId: string, tm: string, jobId: string, timeoutS: number): Promise<number> {
  const sleep = ctx.io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = ctx.io.now ?? Date.now;
  const deadline = now() + timeoutS * 1000;
  const patient = outlast(ctx.io, deadline);
  let after = 0;
  let backoff = 1000;
  for (;;) {
    let page: TestMachineExecLog;
    const asked = now();
    do {
      page = await patient(() => {
        const wait = Math.max(0, Math.min(EXEC_WAIT_S, Math.floor((deadline - now()) / 1000)));
        return ctx.call('getTestMachineExec', {
          params: { id: runId, tm, job: jobId },
          query: { after, wait_s: wait } as never,
        });
      });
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
    // Answered at once (an older master without the long-poll, or a burst of output): wait, backing off, so a chatty
    // or old-master script still costs at most one request a second at first and one per 5 s later.
    if (now() - asked < 1000) {
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 5000);
    } else backoff = 1000;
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
    path: ['test-machine', 'cp'],
    summary: 'stream one file between this run and its test machine (<id>:/path on either side), like cp',
    details: () => [
      'Destination rules (the same both ways, local → <id>:/path and <id>:/path → local):',
      '  ends in / or names an existing directory: the file goes into it under its source name',
      '  anything else: the file is written at exactly that path; its parent directory must exist',
      'Examples:',
      '  vibem test-machine cp ./a.txt <id>:/root/other.txt   writes /root/other.txt',
      '  vibem test-machine cp ./a.txt <id>:/root/            writes /root/a.txt',
      '  vibem test-machine cp <id>:/var/log/syslog ./logs/   writes ./logs/syslog',
    ],
    args: [
      { name: 'source', required: true },
      { name: 'destination', required: true },
    ],
    options: {
      run: runOpt,
      overwrite: { type: 'boolean', description: 'replace an existing local destination file' },
    },
    async run(ctx) {
      await copy(ctx, runOf(ctx), ctx.arg('source') as string, ctx.arg('destination') as string);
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
