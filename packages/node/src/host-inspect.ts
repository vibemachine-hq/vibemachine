/**
 * Read-only host inspection through the node (task VM-136, protocol 34 `host.inspect`; owner decision 2026-12-02,
 * option a). A machine that became a node no longer has its provisioning probe (task 511), so the controller's
 * diagnostic reads (`vibem diag inspect --node …`) come through the node instead: one command in a throwaway container
 * of the run image with the host's `/` read-only at `/host`, as `nobody` (65534) plus the `adm` group (gid 4: reads
 * the journal and `/var/log` on Debian-family hosts), no capabilities, no new privileges, no network, a read-only
 * root filesystem, 128 MB, 64 pids and a time limit. It cannot change the machine, start services or talk to Docker:
 * root commands stay with the probe (or the owner-approved node exec, task VM-347).
 */
import type { ProbeCommand, ProbeExecResult } from '@vibem/shared';
import { PROBE_OUTPUT_MAX, VIBEM_LABELS } from '@vibem/shared/node';
import { LineSink, type NodeExecOutput } from './node-exec.js';

/** Where the host's `/` is mounted in the inspection container. */
export const HOST_ROOT = '/host';
/** The inspection container's user: nobody, plus `adm` (gid 4) for the journal and `/var/log`. */
export const INSPECT_USER = '65534:65534';
export const INSPECT_GROUPS = ['4'];
const MB = 1024 * 1024;

export interface HostInspectDocker {
  json<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T>;
  logsSplit(id: string, maxBytes: number): Promise<{ stdout: string; stderr: string; truncated: boolean }>;
  /** The output while the command runs, until it ends; without it only the result has the output. */
  followSplit?(id: string, onData: (stream: 'stdout' | 'stderr', chunk: Buffer) => void): Promise<void>;
}

/** How long the followed output may take to end after the command did. */
const FOLLOW_GRACE_MS = 2000;

export interface HostInspectorOptions {
  docker: HostInspectDocker;
  /** The image the command runs in (the node's run image: shell, coreutils, journalctl). */
  image: string;
  /** The node's id (`vibem.node` label: only this node reaps its leftovers). */
  nodeId?: string;
  log?: (msg: string) => void;
  /** Output kept per stream (default `PROBE_OUTPUT_MAX`). */
  maxOutput?: number;
  /** What is mounted at `/host` (default the host's `/`; tests use a named volume where host binds are refused). */
  hostSource?: string;
  /**
   * Root with `DAC_READ_SEARCH` only, to see every directory (task VM-3074). For the node's own fixed scripts: a
   * command from the master must never run with it.
   */
  searchAll?: boolean;
}

/** The argv a command runs as: a script goes through `sh -c`. */
export function inspectArgv(command: ProbeCommand): string[] {
  return 'argv' in command ? [...command.argv] : ['sh', '-c', command.script];
}

/** The container create body (exported for tests: every confinement in one place). */
export function inspectContainerBody(
  image: string,
  argv: readonly string[],
  nodeId?: string,
  hostSource = '/',
  searchAll = false,
) {
  return {
    Image: image,
    Entrypoint: [argv[0]!],
    Cmd: argv.slice(1),
    User: searchAll ? '0:0' : INSPECT_USER,
    WorkingDir: HOST_ROOT,
    Env: [
      `VIBEM_HOST_ROOT=${HOST_ROOT}`,
      'HOME=/tmp',
      'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    ],
    NetworkDisabled: true,
    Labels: {
      [VIBEM_LABELS.managed]: 'true',
      [VIBEM_LABELS.kind]: 'host-inspect',
      [VIBEM_LABELS.createdBy]: 'system',
      ...(nodeId ? { [VIBEM_LABELS.node]: nodeId } : {}),
    },
    HostConfig: {
      Binds: [`${hostSource}:${HOST_ROOT}:ro`],
      ReadonlyRootfs: true,
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,size=16m' },
      GroupAdd: INSPECT_GROUPS,
      NetworkMode: 'none',
      Memory: 128 * MB,
      MemorySwap: 128 * MB,
      PidsLimit: 64,
      NanoCpus: 500_000_000,
      CapDrop: ['ALL'],
      ...(searchAll ? { CapAdd: ['DAC_READ_SEARCH'] } : {}),
      SecurityOpt: ['no-new-privileges'],
      RestartPolicy: { Name: 'no' },
    },
  };
}

const errorResult = (error: string): ProbeExecResult => ({
  ok: false,
  exit_code: null,
  signal: null,
  timed_out: false,
  stdout: '',
  stderr: '',
  truncated: false,
  error,
});

export class HostInspector {
  private seq = 0;
  constructor(private readonly opts: HostInspectorOptions) {}

  /** Sends the container's output on as it comes; the answer waits for its end, not for a stream that hangs. */
  private follow(id: string, out: NodeExecOutput): (() => Promise<void>) | undefined {
    const { docker } = this.opts;
    if (!docker.followSplit) return undefined;
    const max = this.opts.maxOutput ?? PROBE_OUTPUT_MAX;
    // The agent redacts the node's token in what it sends.
    const sink = (stream: 'stdout' | 'stderr') => new LineSink(stream, out, max, (s) => s);
    const sinks = { stdout: sink('stdout'), stderr: sink('stderr') };
    let ended = false;
    const done = docker
      .followSplit(id, (stream, chunk) => {
        if (!ended) sinks[stream].write(chunk);
      })
      .catch((err: unknown) => this.opts.log?.(`host inspect: output not followed (${message(err)})`));
    return async () => {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([done, new Promise((r) => (timer = setTimeout(r, FOLLOW_GRACE_MS)))]);
      clearTimeout(timer);
      ended = true;
      sinks.stdout.end();
      sinks.stderr.end();
    };
  }

  /**
   * Runs one command; never throws for the command's own failure (the result says so), only for Docker errors. `out`
   * gets the output lines while it runs (VM-3036); the result has the output in any case.
   */
  async run(command: ProbeCommand, timeoutS: number, out?: NodeExecOutput): Promise<ProbeExecResult> {
    const { docker } = this.opts;
    const argv = inspectArgv(command);
    const name = `vibem-host-inspect-${Date.now().toString(36)}-${(this.seq++).toString(36)}`;
    let id: string;
    try {
      ({ Id: id } = await docker.json<{ Id: string }>(
        'POST',
        `/containers/create?name=${name}`,
        inspectContainerBody(this.opts.image, argv, this.opts.nodeId, this.opts.hostSource, this.opts.searchAll),
      ));
    } catch (err) {
      return errorResult(`the inspection container was not created: ${message(err)}`);
    }
    try {
      try {
        await docker.json('POST', `/containers/${id}/start`);
      } catch (err) {
        // e.g. the command does not exist in the image (OCI runtime: executable file not found).
        return errorResult(`the command did not start: ${message(err)}`);
      }
      const followed = out ? this.follow(id, out) : undefined;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        void docker.json('POST', `/containers/${id}/kill`).catch(() => undefined);
      }, timeoutS * 1000);
      let status: number;
      try {
        // The wait outlives the kill by a margin: it returns as soon as the container stops.
        ({ StatusCode: status } = await docker.json<{ StatusCode: number }>(
          'POST',
          `/containers/${id}/wait`,
          undefined,
          (timeoutS + 30) * 1000,
        ));
      } finally {
        clearTimeout(timer);
      }
      await followed?.();
      const logs = await docker.logsSplit(id, this.opts.maxOutput ?? PROBE_OUTPUT_MAX);
      const killed = timedOut || status === 137;
      return {
        ok: status === 0 && !timedOut,
        exit_code: killed ? null : status,
        signal: killed ? 'SIGKILL' : null,
        timed_out: timedOut,
        stdout: logs.stdout,
        stderr: logs.stderr,
        truncated: logs.truncated,
        error: timedOut ? `took longer than ${timeoutS} s` : null,
      };
    } finally {
      await docker
        .json('DELETE', `/containers/${id}?force=1&v=1`)
        .catch((err: unknown) => this.opts.log?.(`host inspect: container ${name} not removed (${message(err)})`));
    }
  }
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 500);
