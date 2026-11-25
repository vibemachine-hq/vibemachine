/**
 * Tunnel targets in Docker (task 158): a run's port is reached at its container's address on the container's network
 * (the node daemon runs on the Docker host or in a container attached to the same networks). The container must be
 * running; managed run containers are named `vibem-run-<run id>`.
 */
import type { TunnelResolver } from '../tunnel.js';
import type { DockerEngine } from './engine.js';
import { runContainerName } from './runtime.js';

export function dockerTunnelResolver(engine: Pick<DockerEngine, 'json'>): TunnelResolver {
  return async (runId, port) => {
    const info = await engine
      .json<{
        State?: { Running?: boolean };
        NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> };
      }>('GET', `/containers/${encodeURIComponent(runContainerName(runId))}/json`)
      .catch(() => undefined);
    if (!info?.State?.Running) throw new Error(`run ${runId} has no running container on this node`);
    const host = Object.values(info.NetworkSettings?.Networks ?? {}).find((n) => n.IPAddress)?.IPAddress;
    if (!host) throw new Error(`the container of run ${runId} has no network address`);
    return { host, port };
  };
}
