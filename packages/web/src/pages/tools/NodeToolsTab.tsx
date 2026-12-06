/**
 * Nodes › node › Tools (VM-875, design VM-877 artboards 15/16): what this node has of the tool lists — a summary
 * line, `NodeToolTable` grouped Every node / Project lists / Skipped on this node (version, state, where it comes
 * from, Roll back / Update), and Nix on this node (store, the every-node profile, Sync now, Collect garbage). An
 * unreachable node keeps the last-known values greyed with the actions disabled (the page's banner says why).
 */
import { useMutation, useQuery } from '@tanstack/react-query';
import type { Node, NodeTools } from '@vibem/shared';
import { RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { plural } from '../../ui/format.js';
import { Card, CardHeader, Note, Pill, type Tone } from '../../ui/kit.js';
import { Button, Tag } from '../controls.js';
import { useGlobalConfigExplain } from '../settings/GlobalSettings.js';
import { rowsOf } from '../../ui/config.js';
import { CELL_LABEL, catalogEntryOf, nodeCells, nodeToolsKey, type CatalogTool, type NodeCell } from './model.js';
import { NODE_STATE_TONE, nodeStateLabel } from './packages-model.js';
import { useProjectLists } from './ProjectsOverview.js';
import { NodeStatusDots, useCatalog, usePackages, useToolsRefresh } from './parts.js';

const STATE_TONE: Record<NodeCell['state'], Tone> = {
  installed: 'green',
  installing: 'blue',
  failed: 'red',
  missing: 'tx3',
  excluded: 'tx3',
  unknown: 'tx3',
};

interface Row {
  tool: CatalogTool;
  cell: NodeCell;
  from: string;
  href?: string;
}

export function NodeToolsTab({ node: n }: { node: Node }) {
  const refresh = useToolsRefresh();
  const reachable = n.status !== 'unreachable';
  const catalog = useCatalog();
  const packages = usePackages(null);
  const lists = useProjectLists();
  const config = useGlobalConfigExplain();
  const tools = useQuery({
    queryKey: nodeToolsKey(n.id),
    queryFn: () => api.ops.getNodeTools({ params: { id: n.id } }) as Promise<NodeTools>,
    retry: false,
    enabled: reachable,
  });
  const [note, setNote] = useState<string | null>(null);
  const update = useMutation({
    mutationFn: (name: string) => api.ops.updateNodeTool({ params: { id: n.id, name }, body: {} }),
    onSuccess: (_, name) => {
      setNote(`Updating ${name} on ${n.name}…`);
      refresh();
    },
  });
  const rollback = useMutation({
    mutationFn: (name: string) => api.ops.rollbackNodeTool({ params: { id: n.id, name }, body: {} }),
    onSuccess: (_, name) => {
      setNote(`Rolled ${name} back on ${n.name}.`);
      refresh();
    },
  });
  const sync = useMutation({
    mutationFn: () => api.ops.syncPackages({ body: { node: n.id } }),
    onSuccess: () => setNote('Sync queued.'),
  });
  const gc = useMutation({
    mutationFn: () => api.ops.gcPackages({ body: { node: n.id } }),
    onSuccess: () => setNote('Garbage collection queued — results in Jobs.'),
  });
  const rows = rowsOf(config.data);
  const get = <T,>(p: string, d: T) => (rows.find((r) => r.path === p)?.value as T | undefined) ?? d;
  const preinstall = get<string[]>('tools.preinstall', catalog.data?.preinstall ?? []);
  const exclude = get<Record<string, string[]>>('tools.exclude', {});
  const policy = get<Record<string, string>>('tools.policy', {});
  const pins = get<Record<string, string>>('tools.pins', {});
  const all = catalog.data?.tools ?? [];
  const nodeTools = new Map<string, NodeTools | null>();
  if (tools.data) nodeTools.set(n.id, tools.data);
  else if (tools.error) nodeTools.set(n.id, null);
  const refs = [{ id: n.id, name: n.name }];
  const cell = (t: CatalogTool, wanted: boolean) => nodeCells(t, refs, nodeTools, packages.data, exclude, wanted)[0]!;
  const skipped = (exclude[n.name] ?? []).flatMap((name) => all.filter((t) => t.name === name));
  const every: Row[] = preinstall
    .filter((name) => !(exclude[n.name] ?? []).includes(name))
    .flatMap((name) => all.filter((t) => t.name === name && t.source !== 'image'))
    .map((t) => ({
      tool: t,
      cell: cell(t, true),
      from:
        t.source === 'nix'
          ? 'every node · nixpkgs'
          : `every node · ${policy[t.name] ?? 'notify'}${pins[t.name] ? ` · pin ${pins[t.name]}` : ''}`,
    }));
  const projectRows: Row[] = [];
  for (const l of lists) {
    for (const e of l.entries) {
      const t = catalogEntryOf(e.entry, all);
      if (t && preinstall.includes(t.name)) continue;
      const tool =
        t ??
        ({
          name: e.entry,
          source: e.source === 'unknown' ? 'nix' : e.source,
          package: e.attr ?? e.entry,
          category: e.category ?? 'custom',
          description: e.description ?? '',
        } as CatalogTool);
      const seen = projectRows.find((r) => r.tool.name === tool.name);
      if (seen) seen.from += `, ${l.project.name}`;
      else
        projectRows.push({
          tool,
          // Project Nix profiles are not in the shared overview: a nix entry of a project reads its state only there.
          cell: tool.source === 'nix' ? { ...cell(tool, false), state: 'unknown' } : cell(tool, false),
          from: `project · ${l.project.name}`,
          href: `/projects/${encodeURIComponent(l.project.slug)}/settings?section=tools`,
        });
    }
  }
  const failed = [...every, ...projectRows].filter((r) => r.cell.state === 'failed');
  const pk = packages.data?.nodes.find((x) => x.node_id === n.id);
  const store = n.last_heartbeat?.disk_usage?.nix_mb;
  const error = update.error ?? rollback.error ?? sync.error ?? gc.error;
  return (
    <div className={`flex min-w-0 flex-col gap-4 ${reachable ? '' : 'opacity-70'}`}>
      <p className="text-[13px] text-tx2">
        {`${plural(every.length + projectRows.length, 'tool')} from the lists`}
        {failed.length ? <span className="text-red">{` · ${failed.length} failed`}</span> : null}
        {skipped.length ? ` · ${skipped.length} skipped on this node` : ''}
        {' · '}
        <Link className="text-blue hover:underline" to="/settings/tools">
          Settings › Tools
        </Link>
      </p>
      {note ? <Note tone="tx2">{note}</Note> : null}
      {error ? <Note tone="red">{errorMessage(error)}</Note> : null}
      <Card>
        <CardHeader title="Tools on this node" />
        {!catalog.data ? (
          <Note>Loading…</Note>
        ) : (
          <ul className="divide-y divide-bd" aria-label="Tools on this node">
            <Group label="Every node" rows={every} />
            {every.map((r) => (
              <ToolLine
                key={r.tool.name}
                row={r}
                disabled={!reachable}
                onUpdate={r.tool.source === 'tool' ? () => update.mutate(r.tool.name) : undefined}
                onRollback={
                  r.tool.source === 'tool' && r.cell.versions.length > 1
                    ? () => rollback.mutate(r.tool.name)
                    : undefined
                }
              />
            ))}
            <Group label="Project lists" rows={projectRows} />
            {projectRows.map((r) => (
              <ToolLine key={r.tool.name} row={r} disabled={!reachable} />
            ))}
            {skipped.length ? <Group label="Skipped on this node" rows={skipped} /> : null}
            {skipped.map((t) => (
              <li key={t.name} className="flex min-w-0 items-center gap-3 px-4 py-2 text-[13px] text-tx3">
                <span className="min-w-0 flex-1 truncate font-mono">{t.name}</span>
                <span className="font-mono text-[11px]">{`tools.exclude.${n.name}`}</span>
                <Link
                  className="text-[12px] text-blue hover:underline"
                  to={`/settings/tools?tool=${encodeURIComponent(t.name)}`}
                >
                  Include…
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card>
        <CardHeader
          title="Nix on this node"
          wrap
          right={
            <>
              <Button disabled={!reachable || sync.isPending} onClick={() => sync.mutate()}>
                <RefreshCw size={14} aria-hidden="true" />
                Sync now
              </Button>
              <Button disabled={!reachable || gc.isPending} onClick={() => gc.mutate()}>
                Collect garbage
              </Button>
            </>
          }
        />
        <dl className="grid grid-cols-[150px_minmax(0,1fr)] gap-x-3 gap-y-1.5 px-4 py-3 text-[13px] max-md:grid-cols-[110px_minmax(0,1fr)]">
          <dt className="text-tx3">Store</dt>
          <dd className="font-mono">{store === undefined ? '—' : `${(store / 1024).toFixed(1)} GB`}</dd>
          <dt className="text-tx3">Every-node profile</dt>
          <dd className="flex flex-wrap items-center gap-2">
            {pk ? (
              <>
                <Pill tone={NODE_STATE_TONE[pk.state] ?? 'gray'}>
                  {pk.state === 'ok' ? 'in sync' : nodeStateLabel(pk.state)}
                </Pill>
                <span className="text-[12px] text-tx3">
                  {`${pk.installed.length} installed`}
                  {pk.missing.length ? ` · missing ${pk.missing.join(', ')}` : ''}
                </span>
              </>
            ) : (
              <span className="text-tx3">—</span>
            )}
          </dd>
          <dt className="text-tx3">Nix</dt>
          <dd className="text-tx2">
            {!pk || pk.bootstrapped === null ? 'unknown' : pk.bootstrapped ? 'installed' : 'not installed yet'}
          </dd>
          {pk?.error ? (
            <>
              <dt className="text-tx3">Error</dt>
              <dd className="[overflow-wrap:anywhere] text-red">{pk.error}</dd>
            </>
          ) : null}
        </dl>
      </Card>
    </div>
  );
}

function Group({ label, rows }: { label: string; rows: readonly unknown[] }) {
  return (
    <li className="vm-label flex justify-between bg-s2 px-4 py-1.5">
      <span>{label}</span>
      <span className="font-normal normal-case">{rows.length}</span>
    </li>
  );
}

function ToolLine({
  row: { tool: t, cell: c, from, href },
  disabled,
  onUpdate,
  onRollback,
}: {
  row: Row;
  disabled: boolean;
  onUpdate?: (() => void) | undefined;
  onRollback?: (() => void) | undefined;
}) {
  const failed = c.state === 'failed';
  return (
    <li className="relative flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-[13px]">
      {failed ? <span className="absolute inset-y-0 left-0 w-[3px] bg-red" aria-hidden="true" /> : null}
      <span className="flex min-w-0 flex-1 items-center gap-2 max-md:basis-full">
        <NodeStatusDots cells={[c]} />
        <span className="truncate font-mono font-semibold">{t.name}</span>
        <Tag>{t.source}</Tag>
      </span>
      <span className="w-24 truncate font-mono text-[12px] text-tx2">{c.version ?? '—'}</span>
      <Pill tone={STATE_TONE[c.state]}>{c.state === 'installed' ? 'ok' : CELL_LABEL[c.state]}</Pill>
      <span className="w-[200px] min-w-0 truncate text-[12px] text-tx3 max-md:w-auto max-md:flex-1" title={from}>
        {href ? (
          <Link className="hover:underline" to={href}>
            {from}
          </Link>
        ) : (
          from
        )}
      </span>
      <span className="flex shrink-0 gap-1.5">
        {onRollback ? (
          <Button disabled={disabled} onClick={onRollback}>
            Roll back
          </Button>
        ) : null}
        {onUpdate ? (
          <Button disabled={disabled} onClick={onUpdate}>
            Update
          </Button>
        ) : null}
      </span>
      {c.error ? <span className="basis-full text-[12px] [overflow-wrap:anywhere] text-red">{c.error}</span> : null}
    </li>
  );
}
