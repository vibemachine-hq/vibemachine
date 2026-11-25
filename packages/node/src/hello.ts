import { arch } from 'node:os';
import { PROVIDERS } from '@vibem/agent-adapters';
import { PROTOCOL_VERSION, VERSION, type NodeHelloInfo } from '@vibem/shared';

/** What this node tells the master about itself (join body and the WS `hello`). */
export function nodeHello(overrides: Partial<NodeHelloInfo> = {}): NodeHelloInfo {
  return {
    proto: PROTOCOL_VERSION,
    vibem_version: VERSION,
    arch: arch(),
    capabilities: { providers: [...PROVIDERS] },
    ...overrides,
  };
}
