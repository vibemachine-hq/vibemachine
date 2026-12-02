/**
 * Full machine access (decision 67, task VM-36): the owner-only project mode `full_access`. Its runs see a config with
 * the network policy `full` and nothing forbidden in the prompt builder ("allowed actions" all on: system packages,
 * sudo, services, Docker), whatever the other keys say; the runtime and `run_as` stay as configured.
 */
import type { Config } from './schema.js';

const MODES = ['dev', 'test', 'merge', 'research', 'design'] as const;

/** The config a full-access project's runs use (the same object when the mode is off). */
export function withFullAccess(config: Config): Config {
  if (!config.full_access) return config;
  const network = { ...config.network };
  const prompt = { ...config.prompt_builder };
  for (const mode of MODES) {
    network[mode] = { ...network[mode], policy: 'full' };
    prompt[mode] = { ...prompt[mode], forbid: [] } as never;
  }
  return { ...config, network, prompt_builder: prompt };
}

/** Badge text wherever full machine access shows (project header, node, every run). */
export const FULL_ACCESS_BADGE = 'full access';

/** What full access means for a run of each runtime (UI and run log). */
export const FULL_ACCESS_NOTE = {
  host: 'Host run with passwordless sudo for the run user (root with run_as root); system changes stay on the node.',
  docker:
    'Docker run as container root with Docker’s default capabilities: apt works, but changes vanish with each ' +
    'container unless you move them into .vibemachine/Dockerfile.',
} as const;
