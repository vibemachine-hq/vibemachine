import { arch } from 'node:os';
import { PROVIDERS } from '@vibem/agent-adapters';
import { PROTOCOL_VERSION, VERSION, type NodeHelloInfo } from '@vibem/shared';

/**
 * What this node tells the master about itself (join body and the WS `hello`); `deployTargets` = the names of its node
 * deploy targets (task VM-231).
 */
export function nodeHello(overrides: Partial<NodeHelloInfo> = {}, deployTargets: string[] = []): NodeHelloInfo {
  return {
    proto: PROTOCOL_VERSION,
    vibem_version: VERSION,
    arch: arch(),
    capabilities: { providers: [...PROVIDERS], ...(deployTargets.length ? { deploy_targets: deployTargets } : {}) },
    ...overrides,
  };
}
