/**
 * Docker leftovers (task VM-3077), a section of the Free disk space dialog over `POST /nodes/:id/docker-leftovers`: what
 * fills Docker without a VibeMachine label, by kind with its size. The machine may be used for other things too, so
 * nothing is picked at first and only the picked kinds are deleted.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DockerLeftoverKind, Node, NodeDockerLeftoversResult } from '@vibem/shared';
import { useState } from 'react';
import { ApiError, api } from '../lib/api.js';
import { ago, plural } from '../ui/format.js';
import { ErrorLine } from '../ui/kit.js';
import { useErrorText } from '../ui/simple.js';
import { Button } from './controls.js';
import { size } from './NodeFreeDisk.js';

const KINDS: Record<DockerLeftoverKind, { title: string; note: string }> = {
  images: { title: 'Images without a name', note: 'Left by builds. No container uses them.' },
  build_cache: { title: 'Build cache', note: 'The next docker build on this machine takes longer without it.' },
  containers: { title: 'Containers of failed builds', note: 'Stopped build steps, with the files they wrote.' },
  volumes: {
    title: 'Volumes without a name',
    note: 'No container uses them. They can hold data of a container that was deleted.',
  },
};
const ORDER: DockerLeftoverKind[] = ['images', 'build_cache', 'containers', 'volumes'];

export interface DockerLeftoversViewProps {
  list: NodeDockerLeftoversResult | undefined;
  listError?: unknown;
  chosen: ReadonlySet<DockerLeftoverKind>;
  deleting?: boolean;
  deleteError?: unknown;
  onToggle: (kind: DockerLeftoverKind) => void;
  onDelete: () => void;
  onRetry: () => void;
}

export function DockerLeftoversView(p: DockerLeftoversViewProps) {
  const errorText = useErrorText();
  const { list } = p;
  const groups = ORDER.flatMap((k) => list?.groups.filter((g) => g.kind === k) ?? []);
  const picked = groups.filter((g) => p.chosen.has(g.kind) && g.count > 0);
  const failed = list?.removed.filter((r) => r.failed > 0) ?? [];
  return (
    <section aria-label="Docker leftovers" className="flex flex-col gap-2 border-t border-bd pt-3">
      <h3 className="font-[650] text-tx">Docker leftovers</h3>
      <p className="text-[12px] text-tx3">
        Not labelled as VibeMachine&apos;s, so never deleted automatically. Other programs on this machine may have made
        them: pick what can go.
      </p>
      {p.listError ? (
        p.listError instanceof ApiError && p.listError.code === 'conflict' ? (
          <p>{errorText(p.listError)}</p>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <ErrorLine className="min-w-0 [overflow-wrap:anywhere]">
              {`Could not list them: ${errorText(p.listError)}`}
            </ErrorLine>
            <Button onClick={p.onRetry}>Retry</Button>
          </div>
        )
      ) : !list ? (
        <p role="status">Asking Docker what it holds…</p>
      ) : (
        <>
          {list.dry_run ? (
            <p className="text-tx">{`Docker uses ${size(list.after_mb)} on this machine.`}</p>
          ) : (
            <p role="status" className="text-tx">
              {`Deleted ${plural(
                list.removed.reduce((s, r) => s + r.count, 0),
                'item',
              )}. Docker used ${size(list.before_mb)}, now ${size(list.after_mb)}.`}
            </p>
          )}
          {failed.map((r) => (
            <ErrorLine key={r.kind} className="[overflow-wrap:anywhere]">
              {`${KINDS[r.kind].title}: ${r.failed} not deleted. ${r.error ?? ''}`}
            </ErrorLine>
          ))}
          <ul className="divide-y divide-bd rounded-md border border-bd">
            {groups.map((g) => (
              <li key={g.kind} className="px-2.5 py-2">
                <label className="flex items-start gap-2.5 max-md:min-h-11">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={p.chosen.has(g.kind) && g.count > 0}
                    disabled={g.count === 0 || p.deleting === true}
                    onChange={() => p.onToggle(g.kind)}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline justify-between gap-3">
                      <span className="text-tx">
                        {KINDS[g.kind].title} <span className="font-mono text-[12px] text-tx3">{g.count}</span>
                      </span>
                      <span className="shrink-0 font-mono text-[12px] text-tx">{size(g.size_mb)}</span>
                    </span>
                    <span className="block text-[12px] text-tx3">
                      {KINDS[g.kind].note}
                      {g.recent ? ` ${g.recent} from the last ${list.min_age_hours} hours stay.` : ''}
                    </span>
                    {g.blocked ? <span className="block text-[12px] text-tx">{`Not now: ${g.blocked}.`}</span> : null}
                  </span>
                </label>
                {g.items.length ? (
                  <details className="mt-1 pl-6 text-[12px]">
                    <summary className="cursor-pointer text-blue max-md:py-2">
                      {g.items.length < g.count ? `Show the ${g.items.length} largest` : 'Show'}
                    </summary>
                    <ul className="mt-1 flex max-h-60 flex-col gap-0.5 overflow-y-auto font-mono">
                      {g.items.map((i) => (
                        <li key={i.target} className="flex justify-between gap-3">
                          <span className="min-w-0 [overflow-wrap:anywhere]" title={i.target}>
                            {i.label}
                          </span>
                          <span className="shrink-0 text-tx3">
                            {`${i.created_at ? `${ago(i.created_at)} · ` : ''}${size(i.size_mb)}`}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
              </li>
            ))}
          </ul>
          {p.deleteError ? (
            <ErrorLine className="[overflow-wrap:anywhere]">{errorText(p.deleteError)}</ErrorLine>
          ) : null}
          <div>
            <Button kind="danger" disabled={picked.length === 0 || p.deleting === true} onClick={p.onDelete}>
              {p.deleting
                ? 'Deleting…'
                : picked.length
                  ? `Delete ${plural(
                      picked.reduce((s, g) => s + g.count, 0),
                      'leftover',
                    )}, at least ${size(picked.reduce((s, g) => s + g.size_mb, 0))}`
                  : 'Delete picked leftovers'}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}

/** The section with its requests: the list when the dialog opens, the deletion on the button. */
export function DockerLeftovers({ node: n }: { node: Pick<Node, 'id'> }) {
  const qc = useQueryClient();
  const [chosen, setChosen] = useState<ReadonlySet<DockerLeftoverKind>>(new Set());
  const ask = (body: { dry_run: boolean; kinds?: DockerLeftoverKind[] }) =>
    api.ops.nodeDockerLeftovers({ params: { id: n.id }, body }) as Promise<NodeDockerLeftoversResult>;
  // Not under `nodes`: every heartbeat refreshes those.
  const list = useQuery({
    queryKey: ['node-docker-leftovers', n.id],
    queryFn: () => ask({ dry_run: true }),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  const run = useMutation({
    mutationFn: (kinds: DockerLeftoverKind[]) => ask({ dry_run: false, kinds }),
    onSuccess: () => setChosen(new Set()),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['nodes'] }),
  });
  return (
    <DockerLeftoversView
      list={run.data ?? (list.isFetching ? undefined : list.data)}
      listError={list.isFetching ? undefined : list.error}
      chosen={chosen}
      deleting={run.isPending}
      deleteError={run.error}
      onToggle={(kind) =>
        setChosen((cur) => {
          const next = new Set(cur);
          if (!next.delete(kind)) next.add(kind);
          return next;
        })
      }
      onDelete={() => run.mutate([...chosen])}
      onRetry={() => void list.refetch()}
    />
  );
}
