import { arch } from 'node:os';
import { PROVIDERS } from '@vibem/agent-adapters';
import { PROTOCOL_VERSION, VERSION, type NodeHelloInfo } from '@vibem/shared';
import { nodeBuildCommit } from './build-info.js';

/**
 * What this node tells the master about itself (join body and the WS `hello`); `deployTargets` = the names of its node
 * deploy targets (task VM-231), `refused` = entries of its targets file it refused, with why (VM-257).
 */
export function nodeHello(
  overrides: Partial<NodeHelloInfo> = {},
  deployTargets: string[] = [],
  refused: { name: string; reason: string }[] = [],
): NodeHelloInfo {
  return {
    proto: PROTOCOL_VERSION,
    vibem_version: VERSION,
    build_commit: nodeBuildCommit(),
    arch: arch(),
    capabilities: {
      providers: [...PROVIDERS],
      ...(deployTargets.length ? { deploy_targets: deployTargets } : {}),
      ...(refused.length
        ? {
            deploy_targets_refused: refused
              .slice(0, 64)
              .map((r) => ({ name: r.name.slice(0, 64), reason: r.reason.slice(0, 500) })),
          }
        : {}),
    },
    ...overrides,
  };
}
