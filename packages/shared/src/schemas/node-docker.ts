/**
 * What a node's missing Docker means (task VM-2705). A node installed without Docker runs its sessions on the host
 * runtime: that is how it works, not a fault. A node whose Docker answered before and stopped is broken, also when it
 * offers the host runtime too. One rule for the node's problems, the self-test, placement and the web UI.
 */
import type { Node } from './node.js';
import { nodeSetting } from './node-settings.js';

/**
 * ok = Docker answers; down = it should and does not; host_only = the node has no Docker and takes host runs instead;
 * unknown = the node did not say.
 */
export type NodeDockerState = 'ok' | 'down' | 'host_only' | 'unknown';

type DockerFacts = Pick<Node, 'last_heartbeat'> & Partial<Pick<Node, 'settings'>>;

/** Whether runs of the host runtime can go to the node: it offers them and its settings allow them (SPEC §8). */
export function nodeTakesHostRuns(n: DockerFacts): boolean {
  return (
    (n.last_heartbeat?.runtimes ?? []).includes('host') &&
    nodeSetting(n.settings, 'runtime.allowed_runtimes').includes('host') &&
    nodeSetting(n.settings, 'runtime.network_ceiling') === 'full'
  );
}

export function nodeDockerState(n: DockerFacts): NodeDockerState {
  const hb = n.last_heartbeat;
  if (hb?.docker_ok === undefined) return 'unknown';
  if (hb.docker_ok) return 'ok';
  if (!nodeTakesHostRuns(n)) return 'down';
  const dockerWanted = nodeSetting(n.settings, 'runtime.allowed_runtimes').includes('docker');
  return dockerWanted && hb.docker_last_ok_at ? 'down' : 'host_only';
}

/** The runtimes runs can use on the node. Nodes always list docker; one without Docker has the host runtime alone. */
export function nodeOfferedRuntimes(n: DockerFacts): ('docker' | 'host')[] {
  const all = n.last_heartbeat?.runtimes ?? ['docker'];
  return nodeDockerState(n) === 'host_only' ? all.filter((r) => r !== 'docker') : all;
}
