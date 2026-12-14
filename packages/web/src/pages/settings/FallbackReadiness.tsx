/**
 * Fallback readiness (VM-1655, proposal VM-1597 §3.1 change 4) in Settings › Limits: a fallback provider (the other
 * provider of a mode's, with its cell of the model table, VM-1675) only helps where one of its accounts can run. A vault-backed account runs on every node, a
 * node login only on the nodes it is logged in on. Warns when the fallback provider can run on fewer than half of the
 * nodes — the configured codex fallback ran once in 12 days because its account was logged in on one node only.
 */
import { useQuery } from '@tanstack/react-query';
import { otherProvider, type Account, type Node } from '@vibem/shared';
import { TriangleAlert } from 'lucide-react';
import { Link } from 'react-router';
import { api } from '../../lib/api.js';
import { useNodesQuery } from '../../ui/nodeDown.js';
import { ACCOUNTS_KEYS } from '../AccountsPage.js';

export interface FallbackGap {
  provider: string;
  /** The modes that fall back to it. */
  modes: string[];
  /** Nodes where one of its accounts can run, of all nodes. */
  ready: number;
  nodes: number;
}

type AccountLike = Pick<Account, 'provider' | 'state' | 'secret' | 'nodes'> & {
  enabled?: boolean | undefined;
  secret_missing?: boolean | undefined;
};

/** Accounts that can take a run at all (not switched off, not invalid). */
const serviceable = (a: AccountLike) => a.enabled !== false && (a.state === 'ok' || a.state === 'limited');

/**
 * The fallback provider per work mode (VM-1675): the other provider of the mode's, when a limit may switch runs at all
 * (`limits.on_limit` fallback, or `wait.then` fallback); none otherwise.
 */
export function fallbackByMode(
  onLimit: unknown,
  waitThen: unknown,
  providers: Readonly<Record<string, unknown>>,
): Record<string, string> {
  if (onLimit !== 'fallback' && !(onLimit === 'wait' && waitThen === 'fallback')) return {};
  const out: Record<string, string> = {};
  for (const [mode, provider] of Object.entries(providers)) {
    const other = typeof provider === 'string' ? otherProvider(provider) : null;
    if (other) out[mode] = other;
  }
  return out;
}

/** The fallback providers that can run on fewer than half of the nodes (none without nodes). */
export function fallbackGaps(
  fallback: Readonly<Record<string, string>> | undefined,
  accounts: readonly AccountLike[],
  nodes: readonly Pick<Node, 'id'>[],
): FallbackGap[] {
  if (!nodes.length) return [];
  const byProvider = new Map<string, string[]>();
  for (const [mode, provider] of Object.entries(fallback ?? {})) {
    if (!provider || provider === 'none') continue;
    byProvider.set(provider, [...(byProvider.get(provider) ?? []), mode]);
  }
  const gaps: FallbackGap[] = [];
  for (const [provider, modes] of byProvider) {
    const own = accounts.filter((a) => a.provider === provider && serviceable(a));
    const everywhere = own.some((a) => a.secret !== null && !a.secret_missing);
    const ready = everywhere ? nodes.length : nodes.filter((n) => own.some((a) => a.nodes.includes(n.id))).length;
    if (ready * 2 < nodes.length) gaps.push({ provider, modes, ready, nodes: nodes.length });
  }
  return gaps;
}

/** The warning line of one gap. */
export function gapText(g: FallbackGap): string {
  const where = g.ready === 0 ? 'on no node' : `on ${g.ready} of ${g.nodes} nodes only`;
  return (
    `The fallback provider ${g.provider} (${g.modes.join(', ')}) can run ${where}: ` +
    `log a ${g.provider} account in on more nodes or add one to the vault, or runs wait for the limit's reset instead.`
  );
}

export function FallbackReadiness({ fallback }: { fallback: Readonly<Record<string, string>> | undefined }) {
  const accounts = useQuery({
    queryKey: ACCOUNTS_KEYS.list,
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
  });
  const nodes = useNodesQuery();
  if (!accounts.data || !nodes.data) return null;
  const gaps = fallbackGaps(fallback, accounts.data, nodes.data);
  if (!gaps.length) return null;
  return (
    <div data-testid="fallback-readiness" role="status" className="flex min-w-0 flex-col gap-2">
      {gaps.map((g) => (
        <p
          key={g.provider}
          className="flex min-w-0 items-start gap-2 rounded-md border border-yellow bg-[color-mix(in_srgb,var(--yellow)_8%,var(--bg))] px-3 py-2 text-[13px] text-tx"
        >
          <TriangleAlert size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-yellow" />
          <span className="min-w-0">
            {gapText(g)}{' '}
            <Link className="text-blue hover:underline" to="/integrations/ai">
              Accounts
            </Link>
          </span>
        </p>
      ))}
    </div>
  );
}
