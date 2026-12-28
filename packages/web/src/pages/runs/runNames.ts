/** The names runs are shown with, apart from the runs list (VM-3085). */
import { useQuery } from '@tanstack/react-query';
import { type Account, type Node, type Run } from '@vibem/shared';
import { api } from '../../lib/api.js';
import { runNodeDown } from '../../ui/nodeDown.js';
import { type EntityRef } from '../../ui/EntityLink.js';
import { ACCOUNTS_KEYS } from '../accountModel.js';
import { useNodeList } from '../nodeModel.js';

/** Accounts by id (names for run rows). */
export function useAccountList() {
  return useQuery({
    queryKey: ACCOUNTS_KEYS.list,
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
    refetchInterval: 60_000,
  });
}

export interface RunNames {
  node: (id: string | null) => string;
  account: (id: string | null) => string;
  /** The account's palette index (task VM-348); null while unknown (no account, loading, deleted). */
  accountColor: (id: string | null) => number | null;
  /** A link to the run's node (VM-2156): null without one; plain text (`exists` false) once it is deleted. */
  nodeLink: (id: string | null) => { to: EntityRef | null; exists: boolean };
  accountLink: (id: string | null) => { to: EntityRef | null; exists: boolean };
  /** The node of an active run when it stopped reporting (VM-683), else null (ended, unplaced, healthy, loading). */
  nodeDown: (run: Pick<Run, 'status' | 'node_id'>) => Node | null;
}

export function useRunNames(): RunNames {
  const nodes = useNodeList();
  const accounts = useAccountList();
  const byId = <T extends { id: string; name: string }>(list: T[] | undefined) =>
    new Map((list ?? []).map((x) => [x.id, x.name]));
  const n = byId<Node>(nodes.data);
  const a = byId<Account>(accounts.data);
  const colors = new Map((accounts.data ?? []).map((x) => [x.id, x.color]));
  const nodeById = new Map((nodes.data ?? []).map((x) => [x.id, x]));
  // While a list loads the name is "…"; an id missing from a loaded list (deleted) shows its tail.
  const name = (map: Map<string, string>, loading: boolean, id: string | null) =>
    id ? (map.get(id) ?? (loading ? '…' : id.slice(-6).toLowerCase())) : '–';
  return {
    node: (id) => name(n, nodes.isPending, id),
    account: (id) => name(a, accounts.isPending, id),
    accountColor: (id) => (id ? (colors.get(id) ?? null) : null),
    // While a list loads the link is assumed (no flicker to plain text); a loaded list without the id = deleted.
    nodeLink: (id) => ({ to: id ? { kind: 'node', id } : null, exists: nodes.isPending || n.has(id ?? '') }),
    accountLink: (id) => ({ to: id ? { kind: 'account', id } : null, exists: accounts.isPending || a.has(id ?? '') }),
    nodeDown: (run) => {
      const node = run.node_id ? nodeById.get(run.node_id) : undefined;
      return node && runNodeDown(run, node) ? node : null;
    },
  };
}
