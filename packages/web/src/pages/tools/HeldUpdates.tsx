/**
 * "Updates waiting for you" on Settings › Tools (task VM-1266, design VM-877 `01-tools.html`): the held tool updates
 * (policy `notify`, `GET /updates/tools`), one row per tool and offered version. Install on n nodes installs that
 * version on each of its nodes (`POST /nodes/:id/tools/:name/update`: smoke-tested, running sessions keep theirs);
 * Skip stores the version in `tools.skip` (saved at once, not staged), which hides it here and in the updates digest
 * until a newer version comes. What holds for every update stands once above them (VM-2797).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { ago } from '../../ui/format.js';
import { Card, CardHeader } from '../../ui/kit.js';
import { useNodeList } from '../NodesPage.js';
import { Button } from '../controls.js';
import { useCatalogText } from '../../ui/simple.js';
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

export function HeldUpdates({ items }: { items: readonly HeldUpdate[] }) {
  const words = useCatalogText();
  const nodes = useNodeList();
  if (!items.length) return null;
  const checked = items.map((u) => u.checked_at).sort()[0]!;
  // Without the nodes nothing can be installed: the same reason for every row, said once.
  const unknown = nodes.isPending
    ? words('Checking node connection…')
    : nodes.isError || !nodes.data
      ? words('Cannot check node connection. Reload this page before installing.')
      : null;
  return (
    <Card>
      <CardHeader title="Updates waiting for you" right={<span className="font-mono">{items.length}</span>} />
      <div className="border-b border-bd px-4 py-2 text-[12px] text-tx2">
        <p>{`Installs are smoke-tested, running sessions keep their version. Checked ${ago(checked)}.`}</p>
        {unknown ? <p className="text-tx3">{unknown}</p> : null}
      </div>
      <ul className="divide-y divide-bd" aria-label="Updates waiting for you">
        {items.map((u) => (
          <HeldRow
            key={`${u.tool}@${u.latest}`}
            update={u}
            unknown={unknown}
            unreachable={u.nodes
              .filter((target) => nodes.data?.find((node) => node.id === target.node_id)?.status === 'unreachable')
              .map((target) => target.node_name)}
          />
        ))}
      </ul>
    </Card>
  );
}

function HeldRow({
  update: u,
  unknown,
  unreachable,
}: {
  update: HeldUpdate;
  /** Why no node can be installed on now (their connection is not known). */
  unknown: string | null;
  /** Names of its nodes that are not connected. */
  unreachable: readonly string[];
}) {
  const words = useCatalogText();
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
  // One node: its own name, never reworded.
  const target = u.nodes.length === 1 ? installLabel(u) : words(installLabel(u));
  const busy = install.isPending || skip.isPending;
  const error = latestError(install, skip);
  const unavailable = unknown ?? (unreachable.map((name) => `${name} is unreachable`).join('; ') || null);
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
        </span>
        <span className="text-[12px] text-tx2 [overflow-wrap:anywhere]">
          {`on ${u.nodes.map((n) => (unreachable.includes(n.node_name) ? `${n.node_name} (unreachable)` : n.node_name)).join(', ')}`}
        </span>
        {install.isPending ? (
          <span className="text-[12px] text-blue">{`Installing ${u.tool} ${u.latest} and smoke-testing it…`}</span>
        ) : null}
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
          label={`${target}: ${u.tool} ${u.latest}`}
          onClick={() => install.mutate()}
        >
          {target}
        </Button>
        <Button disabled={busy} onClick={() => skip.mutate()}>{`Skip ${u.latest}`}</Button>
      </div>
    </li>
  );
}
