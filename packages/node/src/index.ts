import { PROVIDERS } from '@vibem/agent-adapters';
import { PRODUCT_NAME, PROTOCOL_VERSION } from '@vibem/shared';

export interface NodeHello {
  proto: number;
  product: string;
  providers: readonly string[];
}

export function nodeHello(): NodeHello {
  return { proto: PROTOCOL_VERSION, product: PRODUCT_NAME, providers: PROVIDERS };
}
