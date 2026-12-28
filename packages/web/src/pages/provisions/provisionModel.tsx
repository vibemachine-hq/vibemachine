/** What other pages show about a provisioning, apart from its own page (VM-3085). */
import { useQuery } from '@tanstack/react-query';
import { type ProbeInventory, type ProvisionSession } from '@vibem/shared';
import { api } from '../../lib/api.js';

export const PROVISION_KEYS = {
  sessions: ['provisions', 'list'] as const,
  probes: ['provisions', 'probes'] as const,
  detail: (id: string) => ['provisions', 'detail', id] as const,
};

export const ENDED = new Set(['done', 'failed', 'cancelled']);

/** Short hardware line of an inventory: `Debian 12 · arm64 · 4 CPUs · 8 GB RAM`. */
export function hardwareLine(inv: ProbeInventory): string {
  const ram = inv.memory_mb >= 1024 ? `${Math.round(inv.memory_mb / 1024)} GB` : `${inv.memory_mb} MB`;
  return [
    `${inv.os.name || inv.os.id} ${inv.os.version}`.trim(),
    inv.arch,
    `${inv.cpu.count} CPU${inv.cpu.count === 1 ? '' : 's'}`,
    `${ram} RAM`,
  ].join(' · ');
}

// ── Data ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export function useSessions() {
  return useQuery({
    queryKey: PROVISION_KEYS.sessions,
    queryFn: async () => (await api.ops.listProvisions({ query: { limit: 100 } })).items as ProvisionSession[],
    refetchInterval: 30_000,
  });
}
