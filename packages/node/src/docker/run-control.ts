/**
 * Manual control of a running run's container (SPEC §17.29, task 184) through the Engine API: pause/unpause (cgroup
 * freezer), live CPU/memory limits (`docker update`), signals to a process or process group inside the container (one
 * `docker exec` of a POSIX sh loop as the container's own user: TERM, wait, then KILL), and stopping a child container
 * the run started (only containers labelled with the run, never its egress sidecar or another run's).
 */
import { VIBEM_LABELS } from '@vibem/shared/node';
import type { DockerEngine } from './engine.js';
import { EGRESS_ROLE_LABEL, runContainerName } from './runtime.js';

const MB = 1024 * 1024;

/** What the node's run executor needs to control a run (fake in unit tests). */
export interface RunControl {
  pause(runId: string): Promise<void>;
  resume(runId: string): Promise<void>;
  update(runId: string, limits: { cpus?: number; memoryMb?: number }): Promise<void>;
  /** Signals `pid` (or its group); TERM/INT are followed by KILL after `graceMs` when it is still alive. */
  kill(
    runId: string,
    pid: number,
    opts: { group?: boolean; signal?: 'TERM' | 'KILL' | 'INT'; graceMs?: number },
  ): Promise<'exited' | 'killed'>;
  /** Stops and removes a child container of the run (id prefix or name). */
  stopChild(runId: string, container: string): Promise<string>;
}

interface ApiContainer {
  Id: string;
  Names?: string[];
  State?: string;
  Labels?: Record<string, string>;
}

/**
 * Sends `$2` to `$1` (a pid, or `-pgid`), then polls every 0.2 s up to `$3` times while it lives and sends KILL at
 * the end. Prints `gone` when the target exited, `killed` after KILL, `nosuch` when it never existed / was not ours.
 */
const KILL_SCRIPT = [
  'kill -s "$2" "$1" 2>/dev/null || { echo nosuch; exit 0; }',
  '[ "$2" = KILL ] && { echo killed; exit 0; }',
  'i=0',
  'while kill -0 "$1" 2>/dev/null; do',
  '  i=$((i+1))',
  '  if [ "$i" -gt "$3" ]; then kill -s KILL "$1" 2>/dev/null; echo killed; exit 0; fi',
  '  sleep 0.2',
  'done',
  'echo gone',
].join('\n');

export class DockerRunControl implements RunControl {
  constructor(private readonly engine: Pick<DockerEngine, 'json' | 'exec'>) {}

  private async containers(runId: string): Promise<{ main: ApiContainer; children: ApiContainer[] }> {
    const name = runContainerName(runId);
    const all = await this.engine.json<ApiContainer[]>(
      'GET',
      `/containers/json?all=true&filters=${encodeURIComponent(JSON.stringify({ label: [`${VIBEM_LABELS.run}=${runId}`] }))}`,
    );
    const main = all.find((c) => (c.Names ?? []).includes(`/${name}`));
    if (!main) throw new Error('the run container does not exist on this node');
    const children = all.filter((c) => c !== main && c.Labels?.[EGRESS_ROLE_LABEL] === undefined);
    return { main, children };
  }

  async pause(runId: string): Promise<void> {
    const { main } = await this.containers(runId);
    if (main.State === 'paused') return;
    await this.engine.json('POST', `/containers/${main.Id}/pause`);
  }

  async resume(runId: string): Promise<void> {
    const { main } = await this.containers(runId);
    if (main.State !== 'paused') return;
    await this.engine.json('POST', `/containers/${main.Id}/unpause`);
  }

  async update(runId: string, limits: { cpus?: number; memoryMb?: number }): Promise<void> {
    const { main } = await this.containers(runId);
    await this.engine.json('POST', `/containers/${main.Id}/update`, {
      ...(limits.cpus !== undefined ? { NanoCpus: Math.round(limits.cpus * 1e9) } : {}),
      // Memory + swap together, like the runtime sets them (no swap beyond the limit).
      ...(limits.memoryMb !== undefined ? { Memory: limits.memoryMb * MB, MemorySwap: limits.memoryMb * MB } : {}),
    });
  }

  async kill(
    runId: string,
    pid: number,
    opts: { group?: boolean; signal?: 'TERM' | 'KILL' | 'INT'; graceMs?: number } = {},
  ): Promise<'exited' | 'killed'> {
    const { main } = await this.containers(runId);
    if (main.State !== 'running') throw new Error(`the run container is ${main.State ?? 'not running'}`);
    const info = await this.engine.json<{ Config?: { User?: string } }>('GET', `/containers/${main.Id}/json`);
    const user = info.Config?.User?.trim() || '0';
    const target = opts.group ? `-${pid}` : String(pid);
    const polls = Math.ceil((opts.graceMs ?? 5000) / 200);
    const out = (
      await this.engine.exec(main.Id, ['sh', '-c', KILL_SCRIPT, 'sh', target, opts.signal ?? 'TERM', String(polls)], {
        user,
      })
    ).trim();
    if (out === 'nosuch') throw new Error(`no process ${opts.group ? 'group ' : ''}${pid} of the run user in the run`);
    return out === 'killed' ? 'killed' : 'exited';
  }

  async stopChild(runId: string, container: string): Promise<string> {
    const { children } = await this.containers(runId);
    const want = container.replace(/^\//, '');
    const child = children.find(
      (c) => (want.length >= 12 && c.Id.startsWith(want)) || (c.Names ?? []).some((n) => n.replace(/^\//, '') === want),
    );
    if (!child) throw new Error(`${container} is not a child container of this run`);
    await this.engine.json('POST', `/containers/${child.Id}/stop?t=10`).catch(() => undefined);
    await this.engine.json('DELETE', `/containers/${child.Id}?force=1&v=1`);
    return (child.Names?.[0] ?? child.Id).replace(/^\//, '');
  }
}
