/**
 * Removing this node from its machine (task VM-275, protocol 33 `node.remove`). The owner removed the node on the
 * master and asked to wipe the machine. The node first answers with its plan (`plan`), then — once the master has the
 * answer — stops its runs (main), deletes its data (`wipe`) and removes its own container (`removeContainer`).
 *
 * A container cannot delete the named volumes it still mounts, and deleting itself ends this process: so a short-lived
 * helper container of the node's own image (Docker socket only, no network, no capabilities, auto-removed) waits until
 * the node container is gone and then deletes its `vibem-*` named volumes (`vibem-node-data`: config, token, spool).
 * Other volumes are never touched (CLAUDE.md rule 2). A native install (no container) stops and exits; its service unit
 * stays for the owner to disable.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { NodeRemoveResult } from '@vibem/shared';
import { VIBEM_LABELS } from '@vibem/shared/node';
import { removeTree } from './remove-tree.js';

export interface SelfRemoveDocker {
  json<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T>;
}

export interface SelfRemoveFs {
  readdir(dir: string): Promise<string[]>;
  rm(path: string): Promise<void>;
}

export const hostRemoveFs: SelfRemoveFs = {
  readdir: (dir) => readdir(dir),
  rm: (path) => removeTree(path, { maxRetries: 2 }),
};

export interface SelfRemoveOptions {
  /** The node data dir (its contents go; the dir itself may be a bind mount and stays, empty). */
  dataDir: string;
  /** The node's files outside the data dir: its config (master URL, token) and transcript spool. */
  extraPaths: readonly string[];
  /** Its own container (hostname inside Docker), null for a native install. */
  selfContainer: string | null;
  docker?: SelfRemoveDocker;
  /** Where the Docker socket is inside the node container (`DOCKER_HOST` unix path). */
  dockerSocket?: string;
  fs?: SelfRemoveFs;
  log?: (msg: string) => void;
}

/** The plan plus what the node needs to carry it out. */
export interface SelfRemovePlan extends NodeRemoveResult {
  containerId: string | null;
  image: string | null;
  /** Host path of the Docker socket the node container mounts (for the volume helper). */
  socketSource: string | null;
}

interface ContainerInspect {
  Id?: string;
  Name?: string;
  Image?: string;
  Config?: { Image?: string; Labels?: Record<string, string> | null };
  Mounts?: { Type?: string; Name?: string; Source?: string; Destination?: string }[];
}

/** Waits (≤ 2 min) until the node container is gone, then deletes the named volumes. CommonJS for `node -e`. */
export const VOLUME_HELPER_SCRIPT = [
  "const http = require('node:http');",
  'const call = (method, path) => new Promise((done) => {',
  "  const req = http.request({ socketPath: '/var/run/docker.sock', method, path }, (res) => {",
  "    res.resume(); res.on('end', () => done(res.statusCode));",
  '  });',
  "  req.on('error', () => done(0)); req.end();",
  '});',
  '(async () => {',
  '  const self = encodeURIComponent(process.env.VIBEM_SELF);',
  '  for (let i = 0; i < 120; i++) {',
  "    if ((await call('GET', '/containers/' + self + '/json')) === 404) break;",
  '    await new Promise((r) => setTimeout(r, 1000));',
  '  }',
  '  for (const v of JSON.parse(process.env.VIBEM_VOLUMES)) {',
  "    const code = await call('DELETE', '/volumes/' + encodeURIComponent(v));",
  "    console.log('volume ' + v + ': ' + code);",
  '  }',
  '})();',
].join('\n');

export class SelfRemover {
  private readonly fs: SelfRemoveFs;
  private readonly socket: string;

  constructor(private readonly opts: SelfRemoveOptions) {
    this.fs = opts.fs ?? hostRemoveFs;
    this.socket = opts.dockerSocket ?? '/var/run/docker.sock';
  }

  /** What the node will remove (`command.result` of `node.remove`); nothing is touched yet. */
  async plan(wipe: boolean): Promise<SelfRemovePlan> {
    const notes: string[] = [];
    const base = { data_dir: this.opts.dataDir, notes };
    if (!this.opts.selfContainer || !this.opts.docker) {
      notes.push(
        'not in a container: the node stops and exits; disable its service on the machine so it does not start again ' +
          '(it can no longer connect)',
      );
      return { ...base, container: null, volumes: [], containerId: null, image: null, socketSource: null };
    }
    let inspect: ContainerInspect;
    try {
      inspect = await this.opts.docker.json<ContainerInspect>(
        'GET',
        `/containers/${encodeURIComponent(this.opts.selfContainer)}/json`,
      );
    } catch (err) {
      notes.push(
        `its own container was not found (${err instanceof Error ? err.message : String(err)}): the node stops and ` +
          'exits; remove the container on the machine',
      );
      return { ...base, container: null, volumes: [], containerId: null, image: null, socketSource: null };
    }
    const name = (inspect.Name ?? this.opts.selfContainer).replace(/^\//, '');
    const named = (inspect.Mounts ?? []).filter((m) => m.Type === 'volume' && m.Name);
    let volumes = wipe ? named.filter((m) => m.Name!.startsWith('vibem-')).map((m) => m.Name!) : [];
    for (const m of named) {
      if (wipe && !m.Name!.startsWith('vibem-')) notes.push(`volume ${m.Name} stays (only vibem- volumes are removed)`);
    }
    const socketSource =
      (inspect.Mounts ?? []).find((m) => m.Type === 'bind' && m.Destination === this.socket)?.Source ?? null;
    if (volumes.length && !socketSource) {
      notes.push(`volumes ${volumes.join(', ')} stay: no Docker socket mount to remove them after the container`);
      volumes = [];
    }
    const project = inspect.Config?.Labels?.['com.docker.compose.project'];
    if (project) {
      notes.push(`its compose project ${project} stays defined (docker compose -p ${project} down there tidies it)`);
    }
    notes.push('Docker images stay on the machine (docker image prune -a there frees them)');
    return {
      ...base,
      container: name,
      volumes,
      containerId: inspect.Id ?? this.opts.selfContainer,
      image: inspect.Image ?? inspect.Config?.Image ?? null,
      socketSource,
    };
  }

  /** Deletes the data dir's contents and the node's config and spool; returns what could not be deleted. */
  async wipe(): Promise<string[]> {
    const errors: string[] = [];
    const remove = async (path: string) => {
      try {
        await this.fs.rm(path);
      } catch (err) {
        errors.push(`${path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    let entries: string[] = [];
    try {
      entries = await this.fs.readdir(this.opts.dataDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        errors.push(`${this.opts.dataDir}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const e of entries) await remove(join(this.opts.dataDir, e));
    for (const p of this.opts.extraPaths) await remove(p);
    for (const e of errors) this.opts.log?.(`wipe: ${e}`);
    return errors;
  }

  /**
   * Starts the volume helper (when there are volumes), turns off the container's restart policy (should the delete
   * fail, the exit does not bring it back) and force-deletes the node's own container — which ends this process.
   * Returns only when there is no container or deleting it failed.
   */
  async removeContainer(plan: SelfRemovePlan): Promise<void> {
    const docker = this.opts.docker;
    if (!docker || !plan.containerId) return;
    const id = plan.containerId;
    if (plan.volumes.length && plan.image && plan.socketSource) {
      const name = `vibem-node-wipe-${id.slice(0, 12).toLowerCase()}`;
      try {
        await docker.json('DELETE', `/containers/${name}?force=1`).catch(() => undefined);
        const helper = await docker.json<{ Id: string }>('POST', `/containers/create?name=${name}`, {
          Image: plan.image,
          Entrypoint: ['node', '-e', VOLUME_HELPER_SCRIPT],
          Cmd: [],
          User: '0:0',
          Env: [`VIBEM_SELF=${id}`, `VIBEM_VOLUMES=${JSON.stringify(plan.volumes)}`],
          Labels: {
            [VIBEM_LABELS.managed]: 'true',
            [VIBEM_LABELS.kind]: 'node-wipe',
            [VIBEM_LABELS.createdBy]: 'system',
          },
          HostConfig: {
            AutoRemove: true,
            Binds: [`${plan.socketSource}:/var/run/docker.sock`],
            NetworkMode: 'none',
            Memory: 64 * 1024 * 1024,
            MemorySwap: 64 * 1024 * 1024,
            PidsLimit: 32,
            CapDrop: ['ALL'],
            SecurityOpt: ['no-new-privileges'],
            RestartPolicy: { Name: 'no' },
          },
        });
        await docker.json('POST', `/containers/${helper.Id}/start`);
      } catch (err) {
        this.opts.log?.(
          `node removal: volume helper failed (${err instanceof Error ? err.message : String(err)}); ` +
            `volumes ${plan.volumes.join(', ')} stay`,
        );
      }
    }
    await docker
      .json('POST', `/containers/${encodeURIComponent(id)}/update`, { RestartPolicy: { Name: 'no' } })
      .catch((err: Error) => this.opts.log?.(`node removal: restart policy not cleared (${err.message})`));
    this.opts.log?.(`node removal: removing container ${plan.container ?? id}`);
    try {
      await docker.json('DELETE', `/containers/${encodeURIComponent(id)}?force=1`);
    } catch (err) {
      this.opts.log?.(
        `node removal: container ${plan.container ?? id} not removed (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }
}

/** The public part of a plan (`command.result.result`). */
export function publicPlan(plan: SelfRemovePlan): NodeRemoveResult {
  return { container: plan.container, volumes: plan.volumes, data_dir: plan.data_dir, notes: plan.notes };
}
