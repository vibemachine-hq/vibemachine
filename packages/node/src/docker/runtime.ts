/**
 * Docker runtime (SPEC §6.1 step 4, §17.28; task 36): one container per run, created with the run's mounts, env,
 * resource limits (memory = memory+swap, CPUs, PIDs), the image's non-root user, `no-new-privileges`, an init
 * process, never the host network, and the label contract (`vibem.managed`, `vibem.kind`, `vibem.run`, …).
 * Output is streamed from an attach made before start (stdin is written there too); `stop` sends SIGINT, waits the
 * grace period, then kills. Exited containers are removed. `reapOrphans` removes managed run containers whose run
 * is no longer active (node restart).
 */
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import type {
  Runtime,
  RuntimeCapabilities,
  RuntimeExit,
  RuntimeHandle,
  RuntimeInstance,
  RuntimeSpec,
} from '@vibem/shared';
import { VIBEM_LABELS } from '@vibem/shared';
import { DockerApiError, DockerEngine, FrameDecoder, tarFiles, type ContainerSummary } from './engine.js';

/** The label keys the runtime enforces (the full contract is `VIBEM_LABELS`, SPEC §17.28). */
export const RUN_LABELS = VIBEM_LABELS;

/** Container name of a run (`vibem-` prefix, CLAUDE.md rule 2). */
export const runContainerName = (runId: string) => `vibem-run-${runId.toLowerCase()}`;

export interface DockerRuntimeOptions {
  engine?: DockerEngine;
  /** Applied when the spec has no limits (default 2 GiB, 2 CPUs, 1024 PIDs). */
  defaultLimits?: { memoryMb: number; cpus: number; pids: number };
  /** Owner of `files` written into the container (default 1000:1000). */
  filesOwner?: { uid: number; gid: number };
}

const MB = 1024 * 1024;

export class DockerRuntime implements Runtime {
  readonly name = 'docker';
  readonly capabilities: RuntimeCapabilities = {
    isolation: 'container',
    resourceLimits: true,
    networkPolicy: true,
    gpu: false,
    inspect: true,
  };
  private readonly engine: DockerEngine;

  constructor(private readonly opts: DockerRuntimeOptions = {}) {
    this.engine = opts.engine ?? new DockerEngine();
  }

  /** The Engine API body of `POST /containers/create` for a spec (exported for tests). */
  createBody(spec: RuntimeSpec): Record<string, unknown> {
    if (!spec.image) throw new Error('docker runtime needs spec.image');
    const network = spec.network ?? 'bridge';
    if (network === 'host') throw new Error('runs never use the host network');
    const d = this.opts.defaultLimits ?? { memoryMb: 2048, cpus: 2, pids: 1024 };
    const memory = Math.round((spec.limits?.memoryMb ?? d.memoryMb) * MB);
    return {
      Image: spec.image,
      Cmd: [...spec.argv],
      Env: Object.entries(spec.env).map(([k, v]) => `${k}=${v}`),
      WorkingDir: spec.cwd,
      ...(spec.user ? { User: spec.user } : {}),
      Labels: {
        ...spec.labels,
        [RUN_LABELS.managed]: 'true',
        [RUN_LABELS.kind]: spec.labels?.[RUN_LABELS.kind] ?? 'run',
        [RUN_LABELS.run]: spec.runId,
        [RUN_LABELS.createdBy]: spec.labels?.[RUN_LABELS.createdBy] ?? 'system',
      },
      Tty: false,
      OpenStdin: spec.stdin !== undefined,
      StdinOnce: spec.stdin !== undefined,
      AttachStdin: spec.stdin !== undefined,
      AttachStdout: true,
      AttachStderr: true,
      HostConfig: {
        Memory: memory,
        MemorySwap: memory,
        NanoCpus: Math.round((spec.limits?.cpus ?? d.cpus) * 1e9),
        PidsLimit: spec.limits?.pids ?? d.pids,
        NetworkMode: network,
        Init: true,
        SecurityOpt: ['no-new-privileges'],
        ShmSize: 256 * MB,
        Mounts: (spec.mounts ?? []).map((m) => ({
          Type: m.type ?? 'bind',
          Source: m.source,
          Target: m.target,
          ReadOnly: m.readonly ?? true,
        })),
        RestartPolicy: { Name: 'no' },
      },
    };
  }

  async start(spec: RuntimeSpec): Promise<RuntimeHandle> {
    const name = runContainerName(spec.runId);
    // A leftover container of the same run (crashed node) is replaced.
    await this.engine.json('DELETE', `/containers/${name}?force=1`).catch(ignoreNotFound);
    const created = await this.engine.json<{ Id: string }>(
      'POST',
      `/containers/create?name=${encodeURIComponent(name)}`,
      this.createBody(spec),
    );
    const id = created.Id;
    try {
      if (spec.files && Object.keys(spec.files).length > 0) {
        await this.engine.putArchive(id, '/', tarFiles(spec.files, this.opts.filesOwner ?? {}));
      }
      const stream = await this.engine.attach(id, spec.stdin !== undefined);
      const lines = new PassThrough();
      const decoder = new FrameDecoder((_s, payload) => lines.write(payload));
      stream.on('data', (c: Buffer) => decoder.push(c));
      stream.on('end', () => lines.end());
      stream.on('close', () => lines.end());
      stream.on('error', () => lines.end());
      await this.engine.json('POST', `/containers/${id}/start`);
      if (spec.stdin !== undefined) stream.end(spec.stdin);
      return this.handle(id, lines);
    } catch (err) {
      await this.engine.json('DELETE', `/containers/${id}?force=1`).catch(() => undefined);
      throw err;
    }
  }

  private handle(id: string, lines: PassThrough): RuntimeHandle {
    let killedByUs = false;
    let signal: string | undefined;
    const done = (async (): Promise<RuntimeExit> => {
      const res = await this.engine.json<{ StatusCode: number }>('POST', `/containers/${id}/wait`, undefined, 0);
      // OOM kill (memory limit = memory+swap): reported so the run fails with reason `oom` (SPEC §4.7.1, task 131).
      const state = await this.engine
        .json<{ State?: { OOMKilled?: boolean } }>('GET', `/containers/${id}/json`)
        .catch(() => undefined);
      const exit: RuntimeExit = {
        exitCode: res.StatusCode,
        killed: killedByUs,
        ...(signal ? { signal } : {}),
        ...(state?.State?.OOMKilled ? { oom: true } : {}),
      };
      await this.engine.json('DELETE', `/containers/${id}?force=1`).catch(() => undefined);
      return exit;
    })();
    const engine = this.engine;
    return {
      id,
      async *output() {
        const rl = createInterface({ input: lines, crlfDelay: Infinity });
        for await (const line of rl) yield line;
      },
      wait: () => done,
      async stop(graceMs: number) {
        signal = 'SIGINT';
        await engine.json('POST', `/containers/${id}/kill?signal=SIGINT`).catch(() => undefined);
        const graceful = await Promise.race([
          done.then(() => true),
          new Promise<false>((r) => setTimeout(() => r(false), graceMs).unref()),
        ]);
        if (!graceful) {
          killedByUs = true;
          signal = 'SIGKILL';
          await engine.json('POST', `/containers/${id}/kill?signal=SIGKILL`).catch(() => undefined);
        }
        return done;
      },
    };
  }

  async list(): Promise<RuntimeInstance[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: [`${RUN_LABELS.managed}=true`] }));
    const all = await this.engine.json<ContainerSummary[]>('GET', `/containers/json?all=1&filters=${filters}`);
    return all.map((c) => ({
      id: c.Id,
      runId: c.Labels?.[RUN_LABELS.run] ?? null,
      state: c.State === 'running' || c.State === 'restarting' ? 'running' : 'exited',
      labels: c.Labels ?? {},
    }));
  }

  /**
   * Removes managed run containers whose run is not active (after a node restart nothing is attached to them any
   * more). Returns the removed containers.
   */
  async reapOrphans(activeRunIds: ReadonlySet<string>): Promise<RuntimeInstance[]> {
    const orphans = (await this.list()).filter(
      (c) => c.labels[RUN_LABELS.kind] === 'run' && (!c.runId || !activeRunIds.has(c.runId)),
    );
    for (const c of orphans) await this.engine.json('DELETE', `/containers/${c.id}?force=1`).catch(ignoreNotFound);
    return orphans;
  }
}

function ignoreNotFound(err: unknown): void {
  if (err instanceof DockerApiError && err.status === 404) return;
  throw err;
}
