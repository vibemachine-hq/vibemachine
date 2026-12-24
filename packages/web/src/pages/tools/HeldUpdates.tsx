/**
 * "Updates waiting for you" on Settings › Tools (task VM-1266, design VM-877 `01-tools.html`): the held tool updates
 * (policy `notify`, `GET /updates/tools`), one row per tool and offered version. Install on n nodes installs that
 * version on each of its nodes (`POST /nodes/:id/tools/:name/update`: smoke-tested, running sessions keep theirs);
 * Skip stores the version in `tools.skip` (saved at once, not staged), which hides it here and in the updates digest
 * until a newer version comes.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { ago } from '../../ui/format.js';
import { Card, CardHeader, Pill } from '../../ui/kit.js';
import { useNodeList } from '../NodesPage.js';
import { Button } from '../controls.js';
import { HELD_UPDATES_KEY, heldFrom, installLabel, type HeldUpdate } from './model.js';
import { latestError } from '../../lib/latestError.js';

/** The held tool updates; empty for a user who may not manage the system (the route is owner-only). */
export function useHeldUpdates() {
  return useQuery({
    queryKey: HELD_UPDATES_KEY,
    queryFn: async () => (await api.ops.getHeldToolUpdates()).items as HeldUpdate[],
    refetchInterval: 60_000,
    retry: false,
  });
}

export function HeldUpdates({ items, policy }: { items: readonly HeldUpdate[]; policy: Record<string, string> }) {
  const nodes = useNodeList();
  if (!items.length) return null;
  return (
    <Card>
      <CardHeader title="Updates waiting for you" right={<span className="font-mono">{items.length}</span>} />
      <ul className="divide-y divide-bd" aria-label="Updates waiting for you">
        {items.map((u) => (
          <HeldRow
            key={`${u.tool}@${u.latest}`}
            update={u}
            policy={policy[u.tool] ?? 'notify'}
            nodes={nodes.data}
            nodesPending={nodes.isPending}
            nodesError={nodes.isError}
          />
        ))}
      </ul>
    </Card>
  );
}

function HeldRow({
  update: u,
  policy,
  nodes,
  nodesPending,
  nodesError,
}: {
  update: HeldUpdate;
  policy: string;
  nodes: ReturnType<typeof useNodeList>['data'];
  nodesPending: boolean;
  nodesError: boolean;
}) {
  const qc = useQueryClient();
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['tools'] });
    void qc.invalidateQueries({ queryKey: ['config'] });
    void qc.invalidateQueries({ queryKey: ['inbox'] });
  };
  const install = useMutation({
    mutationFn: async () => {
      const results = await Promise.allSettled(
        u.nodes.map((n) =>
          api.ops.updateNodeTool({ params: { id: n.node_id, name: u.tool }, body: { version: u.latest } }),
        ),
      );
      const failed = results.flatMap((r, i) =>
        r.status === 'rejected' ? [`${u.nodes[i]!.node_name}: ${errorMessage(r.reason)}`] : [],
      );
      if (failed.length) throw new Error(`Not installed on ${failed.join('; ')}`);
    },
    onSettled: refresh,
  });
  const skip = useMutation({
    mutationFn: () => api.ops.patchConfig({ body: { tools: { skip: { [u.tool]: u.latest } } } as never }),
    onSettled: refresh,
  });
  const busy = install.isPending || skip.isPending;
  const error = latestError(install, skip);
  const unavailable = nodesPending
    ? 'Checking node connection…'
    : nodesError || !nodes
      ? 'Cannot check node connection. Reload this page before installing.'
      : u.nodes
          .filter((target) => nodes.find((node) => node.id === target.node_id)?.status === 'unreachable')
          .map((target) => `${target.node_name} is unreachable`)
          .join('; ') || null;
  return (
    <li
      className="flex min-w-0 items-center gap-3 px-4 py-3 max-md:flex-col max-md:items-stretch"
      data-testid="held-update"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-mono text-[13px] font-semibold">{u.tool}</span>
          <span className="font-mono text-[12px] text-tx3">{heldFrom(u)}</span>
          <ArrowRight size={13} aria-label="to" className="text-tx3" />
          <span className="font-mono text-[12px] text-yellow">{u.latest}</span>
          <Pill tone="tx3">tool</Pill>
        </span>
        <span className="text-[12px] text-tx2 [overflow-wrap:anywhere]">
          policy <span className="font-mono">{policy}</span>
          {` · on ${u.nodes.map((n) => n.node_name).join(', ')} · checked ${ago(u.checked_at)} · smoke-tested on install · running sessions keep their version`}
        </span>
        {install.isPending ? (
          <span className="text-[12px] text-blue">{`Installing ${u.tool} ${u.latest} and smoke-testing it…`}</span>
        ) : null}
        {unavailable ? <span className="text-[12px] text-tx3">{unavailable}</span> : null}
        {error ? (
          <span role="alert" className="text-[12px] text-red [overflow-wrap:anywhere]">
            {errorMessage(error)}
          </span>
        ) : null}
      </div>
      <div className="flex shrink-0 gap-2 max-md:[&>*]:flex-1">
        <Button
          disabled={busy || !!unavailable}
          title={unavailable ?? undefined}
          label={`${installLabel(u)}: ${u.tool} ${u.latest}`}
          onClick={() => install.mutate()}
        >
          {installLabel(u)}
        </Button>
        <Button disabled={busy} onClick={() => skip.mutate()}>{`Skip ${u.latest}`}</Button>
      </div>
    </li>
  );
}
