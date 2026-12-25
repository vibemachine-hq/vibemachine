import type { Secret } from '@vibem/shared';
import { allPages } from './allPages.js';
import { api } from './api.js';

/**
 * Every secret of the vault (metadata only). One page would call the later ones missing and replace their value without
 * a warning (VM-2724).
 */
export function readSecrets(): Promise<Secret[]> {
  return allPages<Secret>((query) => api.ops.listSecrets({ query }));
}
