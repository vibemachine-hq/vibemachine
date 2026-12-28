/**
 * Docker actions on the node (SPEC §17.28, task 233): logs, inspect, stop, restart and remove of containers, remove of
 * images and volumes, requested by the master over the node channel (`docker.action`). The master authorises the
 * caller; the node refuses objects without `vibem.managed=true` (on a container: not just copied from its image,
 * VM-3088) unless the request allows unmanaged ones.
 */
import type { LogsOpenMessage, NodeDockerActionMessage, NodeDockerResultMessage } from '@vibem/shared';
import { DOCKER_LOGS_MAX_BYTES, VIBEM_LABELS } from '@vibem/shared/node';
import type { Readable } from 'node:stream';
import { DockerApiError, type DockerEngine } from './engine.js';
import { inspectedOwnLabels } from './own-labels.js';
import { hasSeveralNames, removeImageUnforced } from './image-remove.js';

/** The engine calls the actions need (a fake in tests). */
export type ActionEngine = Pick<DockerEngine, 'json' | 'logs'>;

export type DockerActionOutcome = Pick<NodeDockerResultMessage, 'ok' | 'result' | 'error'>;
export type DockerActionHandler = (msg: NodeDockerActionMessage) => Promise<DockerActionOutcome>;

/** Seconds Docker waits after SIGTERM before SIGKILL on stop/restart. */
const STOP_TIMEOUT_S = 10;

class ActionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const enc = encodeURIComponent;

/** Handler that performs `docker.action` requests against `engine`. */
export function dockerActions(engine: ActionEngine): DockerActionHandler {
  const managed = (labels: Record<string, string> | null | undefined, msg: NodeDockerActionMessage, what: string) => {
    if (labels?.[VIBEM_LABELS.managed] !== 'true' && !msg.allow_unmanaged) {
      throw new ActionError('forbidden', `${what} ${msg.target} is not managed by VibeMachine`);
    }
  };
  const run = async (msg: NodeDockerActionMessage): Promise<Record<string, unknown>> => {
    const t = enc(msg.target);
    switch (msg.action) {
      case 'container.logs':
      case 'container.inspect':
      case 'container.stop':
      case 'container.restart':
      case 'container.rm': {
        const info = await engine.json<{
          Id: string;
          Image?: string;
          Config?: { Labels?: Record<string, string> | null; Tty?: boolean };
        }>('GET', `/containers/${t}/json`);
        managed(await inspectedOwnLabels(engine, info), msg, 'container');
        const id = info.Id;
        if (msg.action === 'container.inspect') return { inspect: info };
        if (msg.action === 'container.logs') {
          let logs = await engine.logs(id, { tail: msg.tail ?? 200, tty: info.Config?.Tty === true });
          if (Buffer.byteLength(logs) > DOCKER_LOGS_MAX_BYTES) logs = logs.slice(-DOCKER_LOGS_MAX_BYTES);
          return { logs };
        }
        if (msg.action === 'container.stop') await engine.json('POST', `/containers/${id}/stop?t=${STOP_TIMEOUT_S}`);
        else if (msg.action === 'container.restart') {
          await engine.json('POST', `/containers/${id}/restart?t=${STOP_TIMEOUT_S}`);
        } else await engine.json('DELETE', `/containers/${id}?force=${msg.force ? 'true' : 'false'}`);
        return {};
      }
      case 'image.rm': {
        const info = await engine.json<{
          Id: string;
          RepoTags?: string[] | null;
          RepoDigests?: string[] | null;
          Config?: { Labels?: Record<string, string> | null };
        }>('GET', `/images/${t}/json`);
        managed(info.Config?.Labels, msg, 'image');
        const image = { id: info.Id, tags: info.RepoTags ?? [], digests: info.RepoDigests ?? [] };
        // An id means the image with all its names (VM-3076); a name keeps Docker's own meaning.
        if (!msg.force && msg.target === info.Id && hasSeveralNames(image)) {
          // Docker would drop the first names before it notices the container at the last one.
          const containers = await engine.json<{ Id: string; Names?: string[]; ImageID?: string }[]>(
            'GET',
            '/containers/json?all=true',
          );
          const user = containers.find((c) => c.ImageID === info.Id);
          if (user) {
            const name = user.Names?.[0]?.replace(/^\//, '') || user.Id.slice(0, 12);
            throw new ActionError('conflict', `image is used by container ${name}`);
          }
          await removeImageUnforced(engine, image);
          return {};
        }
        await engine.json('DELETE', `/images/${t}?force=${msg.force ? 'true' : 'false'}`);
        return {};
      }
      case 'volume.rm': {
        const info = await engine.json<{ Labels?: Record<string, string> | null }>('GET', `/volumes/${t}`);
        managed(info.Labels, msg, 'volume');
        await engine.json('DELETE', `/volumes/${t}?force=${msg.force ? 'true' : 'false'}`);
        return {};
      }
    }
  };
  return async (msg) => {
    try {
      return { ok: true, result: await run(msg) };
    } catch (err) {
      const code =
        err instanceof ActionError
          ? err.code
          : err instanceof DockerApiError
            ? err.status === 404
              ? 'not_found'
              : err.status === 409
                ? 'conflict'
                : 'failed'
            : 'failed';
      // Engine errors read "DELETE /containers/<id>: <docker message>": the request line is noise for users (task 250).
      const message = (err as Error).message.replace(/^[A-Z]+ \/\S*: /, '');
      return { ok: false, error: { code, message: message.slice(0, 2000) } };
    }
  };
}

/** An error with the tunnel's error code (`not_found`, `forbidden`, `failed`). */
class CodedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * `logs.open` (task 258): follows a container's log for the tunnel. The same rule as `container.logs`: managed
 * containers, unmanaged ones only when the master allowed them.
 */
export function containerLogFollower(
  engine: Pick<DockerEngine, 'json' | 'followLogs'>,
): (msg: LogsOpenMessage) => Promise<Readable> {
  return async (msg) => {
    let info: { Id: string; Image?: string; Config?: { Labels?: Record<string, string> | null; Tty?: boolean } };
    try {
      info = await engine.json('GET', `/containers/${enc(msg.container)}/json`);
    } catch (err) {
      if (err instanceof DockerApiError && err.status === 404) {
        throw new CodedError('not_found', `container ${msg.container} not found`);
      }
      throw new CodedError('failed', (err as Error).message.replace(/^[A-Z]+ \/\S*: /, ''));
    }
    if (!msg.allow_unmanaged && (await inspectedOwnLabels(engine, info))[VIBEM_LABELS.managed] !== 'true') {
      throw new CodedError('forbidden', `container ${msg.container} is not managed by VibeMachine`);
    }
    return engine.followLogs(info.Id, { tail: msg.tail, tty: info.Config?.Tty === true });
  };
}

/** Actions that change the node's Docker state (the node reports a fresh inventory after them). */
export function isMutatingAction(action: NodeDockerActionMessage['action']): boolean {
  return action !== 'container.logs' && action !== 'container.inspect';
}
