import { arch } from 'node:os';
import { PROVIDERS } from '@vibem/agent-adapters';
import type { NodeHelloInfo } from '@vibem/shared';
import { PROTOCOL_VERSION, VERSION } from '@vibem/shared/node';
import { nodeBuildCommit } from './build-info.js';
import { dockerArch } from './arch.js';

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
    // The Docker/release name (`amd64`, `arm64`), not Node's `x64` (task VM-304): images, the registry and placement
    // use it.
    arch: dockerArch(arch()),
    capabilities: {
      providers: [...PROVIDERS],
      // It answers `node.update_finish` (task VM-465): an update job keeps its old container until the smoke passed.
      update_finish: true,
      // It answers `node.smoke_run` (task VM-468): the update smoke's tiny hello run.
      smoke_run: true,
      // It answers `account.auth_check` (VM-2208): a node login proven without a model call.
      account_auth_check: true,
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
