/**
 * Nodes › node › Tools (VM-875, design VM-877 artboards 15/16): what this node has of the tool lists — a summary
 * line, `NodeToolTable` grouped Every node / Project lists / Skipped on this node (version, state, where it comes
 * from, Roll back / Update), and Nix on this node (store, the every-node profile, Sync now, Collect garbage). An
 * unreachable node keeps the last-known values greyed with the actions disabled (the page's banner says why).
 * VM-1267: every Nix profile of the node (`GET /nodes/:id/packages`: generation, in sync / syncing / failed) gives the
 * versions of project nix entries, tools in the node's tool dir that no list names get their own group, and a failed
 * row has Retry (a sync for Nix, an update for a tool) and Logs (the last lines of the failure's output).
 */
import { useMutation, useQuery } from '@tanstack/react-query';
import type { Node, NodeNixProfiles, NodeToolChange, NodeTools } from '@vibem/shared';
import { pinsOfKind } from '@vibem/shared';
import { RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { plural } from '../../ui/format.js';
import { Card, CardHeader, Note, Pill, type Tone } from '../../ui/kit.js';
import { useCatalogText } from '../../ui/simple.js';
import { Button, Tag } from '../controls.js';
import { useGlobalConfigExplain } from '../settings/GlobalSettings.js';
import { recordValue } from '../settings/GeneralSettings.js';
import { rowsOf } from '../../ui/config.js';
import {
  CELL_LABEL,
  catalogEntryOf,
  nodeCells,
  nodeProfilesKey,
  nodeToolsKey,
  profileCell,
  profileOf,
  profileState,
  unlistedTools,
  withCheck,
  type CatalogTool,
  type NodeCell,
} from './model.js';
import { NODE_STATE_TONE, nodeStateLabel } from './packages-model.js';
import { useProjectLists } from './ProjectsOverview.js';
import { CellLog, NodeStatusDots, useCatalog, useInstallPasses, usePackages, useToolsRefresh } from './parts.js';
import { latestError } from '../../lib/latestError.js';
import { ActionNote, toolChangeText, type ActionResult } from './ActionNote.js';

const STATE_TONE: Record<NodeCell['state'], Tone> = {
  installed: 'green',
  installing: 'blue',
  failed: 'red',
  missing: 'tx3',
  excluded: 'tx3',
  unknown: 'tx3',
};

interface Row {
  key: string;
  tool: CatalogTool;
  cell: NodeCell;
  from: string;
  href?: string;
}

const projectHref = (slug: string) => `/projects/${encodeURIComponent(slug)}/settings?section=tools`;

export function NodeToolsTab({ node: n }: { node: Node }) {
  const words = useCatalogText();
  const refresh = useToolsRefresh();
  useInstallPasses();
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
  const profiles = useQuery({
    queryKey: nodeProfilesKey(n.id),
    queryFn: () => api.ops.getNodePackages({ params: { id: n.id } }) as Promise<NodeNixProfiles>,
    retry: false,
    enabled: reachable,
    // While a sync is queued or running its progress shows up quickly; otherwise like the packages overview.
    refetchInterval: (q) => (syncActive(q.state.data) ? 3_000 : 20_000),
  });
  // What became of the last action; the next one takes it away, like the old error (VM-2697).
  const [note, setNote] = useState<ActionResult | null>(null);
  /** The note while an update or rollback runs (the call answers when it is over); a refusal takes only this one away. */
  const working = (text: string) => {
    const own = { text };
    setNote(own);
    return own;
  };
  const drop = (_err: unknown, _name: string, own: ActionResult | undefined) =>
    setNote((shown) => (shown === own ? null : shown));
  const update = useMutation({
    mutationFn: (name: string) =>
      api.ops.updateNodeTool({ params: { id: n.id, name }, body: {} }) as Promise<NodeToolChange>,
    onMutate: (name) => working(`Updating ${name} on ${n.name}…`),
    onSuccess: (c) => {
      setNote({ text: toolChangeText(c) });
      refresh();
    },
    onError: drop,
  });
  const rollback = useMutation({
    mutationFn: (name: string) =>
      api.ops.rollbackNodeTool({ params: { id: n.id, name }, body: {} }) as Promise<NodeToolChange>,
    onMutate: (name) => working(`Rolling ${name} back on ${n.name}…`),
    onSuccess: (c) => {
      setNote({ text: toolChangeText(c) });
      refresh();
    },
    onError: drop,
  });
  const sync = useMutation({
    mutationFn: () => api.ops.syncPackages({ body: { node: n.id } }) as Promise<{ job_ids: string[] }>,
    onMutate: () => setNote(null),
    onSuccess: (r) => {
      setNote({ what: 'Sync', jobs: r.job_ids });
      refresh();
    },
  });
  const gc = useMutation({
    mutationFn: () => api.ops.gcPackages({ body: { node: n.id } }) as Promise<{ job_ids: string[] }>,
    onMutate: () => setNote(null),
    onSuccess: (r) => setNote({ what: 'Garbage collection', jobs: r.job_ids }),
  });
  const rows = rowsOf(config.data);
  const get = <T,>(p: string, d: T) => (rows.find((r) => r.path === p)?.value as T | undefined) ?? d;
  const preinstall = get<string[]>('tools.preinstall', catalog.data?.preinstall ?? []);
  // Records merge per key: one explain row per key (VM-1866).
  const exclude = recordValue(rows, null, 'tools.exclude') as Record<string, string[]>;
  const policy = recordValue(rows, null, 'tools.policy') as Record<string, string>;
  const pins = pinsOfKind(recordValue(rows, null, 'tools.pins') as Record<string, string>, 'version');
  const all = catalog.data?.tools ?? [];
  // The node's own profiles once it answered; else the shared overview (every-node entries) and 'unknown'.
  const nix = profiles.data?.state === 'ok' ? profiles.data : undefined;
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
      key: t.name,
      tool: t,
      cell:
        t.source === 'nix' && nix
          ? withCheck(profileCell(t.package, profileOf(nix, null), n, true), t, packages.data)
          : cell(t, true),
      from:
        t.source === 'nix'
          ? words('every node · nixpkgs')
          : `${words('every node')} · ${policy[t.name] ?? 'notify'}${pins[t.name] ? ` · pin ${pins[t.name]}` : ''}`,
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
      // One row per project: each project's Nix entries live in its own profile on the node.
      projectRows.push({
        key: `${tool.name}@${l.project.id}`,
        tool,
        cell:
          tool.source !== 'nix'
            ? cell(tool, false)
            : nix
              ? profileCell(tool.package, profileOf(nix, l.project.id), n, true)
              : { ...cell(tool, false), state: 'unknown' },
        from: `project · ${l.project.name}`,
        href: projectHref(l.project.slug),
      });
    }
  }
  // Every catalog entry a list names (image entries too: they have no row here) is not "on no list".
  const listed = [...all.filter((t) => preinstall.includes(t.name)), ...projectRows.map((r) => r.tool)];
  const unlisted: Row[] = unlistedTools(tools.data, [...listed, ...skipped]).map((x) => {
    const t = all.find((c) => c.name === x.name);
    return {
      key: x.name,
      tool: t ?? { name: x.name, source: 'tool', package: x.package ?? x.name, category: 'custom', description: '' },
      cell: { node_id: n.id, node: n.name, state: 'installed', version: x.current, versions: x.versions, error: null },
      from: 'tool dir · on no list',
    } as Row;
  });
  const failed = [...every, ...projectRows].filter((r) => r.cell.state === 'failed');
  const syncing = syncActive(profiles.data);
  const syncJob = profiles.data?.sync?.job_id;
  const retry = (r: Row) =>
    r.tool.source === 'nix'
      ? () => sync.mutate()
      : r.tool.source === 'tool'
        ? () => update.mutate(r.tool.name)
        : undefined;
  const pk = packages.data?.nodes.find((x) => x.node_id === n.id);
  const store = n.last_heartbeat?.disk_usage?.nix_mb;
  const error = latestError(update, rollback, sync, gc);
  return (
    <div className={`flex min-w-0 flex-col gap-4 ${reachable ? '' : 'opacity-70'}`}>
      <p className="text-[13px] text-tx2">
        {`${plural(every.length + projectRows.length, 'tool')} from the lists`}
        {failed.length ? <span className="text-red">{` · ${failed.length} failed`}</span> : null}
        {skipped.length ? ` · ${skipped.length} ${words('skipped on this node')}` : ''}
        {unlisted.length ? ` · ${unlisted.length} on no list` : ''}
        {' · '}
        <Link className="text-blue hover:underline" to="/settings/tools">
          Settings › Tools
        </Link>
      </p>
      <ActionNote result={note} className="px-4" />
      {error ? <Note tone="red">{errorMessage(error)}</Note> : null}
      <Card>
        <CardHeader title={words('Tools on this node')} />
        {!catalog.data ? (
          <Note>Loading…</Note>
        ) : (
          <ul className="divide-y divide-bd" aria-label={words('Tools on this node')}>
            <Group label={words('Every node')} rows={every} />
            {every.map((r) => (
              <ToolLine
                key={r.key}
                row={r}
                disabled={!reachable}
                onRetry={retry(r)}
                syncJob={syncJob}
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
              <ToolLine key={r.key} row={r} disabled={!reachable} onRetry={retry(r)} syncJob={syncJob} />
            ))}
            {unlisted.length ? <Group label="On no list" rows={unlisted} /> : null}
            {unlisted.map((r) => (
              <ToolLine key={`unlisted:${r.key}`} row={r} disabled={!reachable} />
            ))}
            {skipped.length ? <Group label={words('Skipped on this node')} rows={skipped} /> : null}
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
          title={words('Nix on this node')}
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
          {nix ? null : (
            <>
              <dt className="text-tx3">{words('Every node')} profile</dt>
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
            </>
          )}
          <dt className="text-tx3">Nix</dt>
          <dd className="text-tx2">
            {(nix?.bootstrapped ?? pk?.bootstrapped ?? null) === null
              ? 'unknown'
              : (nix?.bootstrapped ?? pk?.bootstrapped)
                ? 'installed'
                : 'not installed yet'}
          </dd>
          {(profiles.data?.error ?? pk?.error) ? (
            <>
              <dt className="text-tx3">Error</dt>
              <dd className="[overflow-wrap:anywhere] text-red">{profiles.data?.error ?? pk?.error}</dd>
            </>
          ) : null}
          {profiles.data?.sync ? (
            <>
              <dt className="text-tx3">Last sync</dt>
              <dd className="flex flex-wrap items-center gap-2 text-tx2">
                <span>{syncing ? 'running now' : profiles.data.sync.status}</span>
                <Link
                  className="text-[12px] text-blue hover:underline"
                  to={`/activity/jobs?job=${encodeURIComponent(profiles.data.sync.job_id)}`}
                >
                  Job log
                </Link>
              </dd>
            </>
          ) : null}
        </dl>
        {nix ? (
          <ul className="divide-y divide-bd border-t border-bd" aria-label="Nix profiles">
            {nix.profiles.map((p) => {
              const st = profileState(p, syncing);
              const label =
                p.scope === 'shared' ? words('every-node profile') : `project · ${p.project_name ?? p.project_id}`;
              return (
                <li
                  key={p.project_id ?? 'shared'}
                  className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-[13px]"
                >
                  <span className="min-w-0 flex-1 truncate max-md:basis-full" title={label}>
                    {p.project_slug ? (
                      <Link className="hover:underline" to={projectHref(p.project_slug)}>
                        {label}
                      </Link>
                    ) : (
                      label
                    )}
                  </span>
                  <span className="text-[12px] text-tx3">{plural(p.installed.length, 'package')}</span>
                  <Pill tone={st.tone}>{st.text}</Pill>
                  <span className="w-28 text-right font-mono text-[12px] text-tx3 max-md:w-auto">
                    {p.generation === null ? 'no generation' : `generation ${p.generation}`}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : null}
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
  onRetry,
  syncJob,
}: {
  row: Row;
  disabled: boolean;
  onUpdate?: (() => void) | undefined;
  onRollback?: (() => void) | undefined;
  /** A failed row's Retry: a sync (Nix) or an update (tool). */
  onRetry?: (() => void) | undefined;
  /** The node's newest package_sync job: Logs of a Nix row links to it. */
  syncJob?: string | undefined;
}) {
  const failed = c.state === 'failed';
  const [logs, setLogs] = useState(false);
  const log = c.log ?? c.error;
  return (
    <li className="relative flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-[13px]">
      {failed ? <span className="absolute inset-y-0 left-0 w-[3px] bg-red" aria-hidden="true" /> : null}
      {/* A real basis (VM-1303): with buttons and a log open the row wraps instead of squeezing the name to nothing. */}
      <span className="flex min-w-0 flex-[1_1_16rem] items-center gap-2 max-md:basis-full">
        <NodeStatusDots cells={[c]} />
        <span className="truncate font-mono font-semibold" data-testid="tool-name" title={t.name}>
          {t.name}
        </span>
        <span className="shrink-0">
          <Tag>{t.source}</Tag>
        </span>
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
        {failed && onRetry ? (
          <Button disabled={disabled} onClick={onRetry} label={`Retry ${t.name}`}>
            Retry
          </Button>
        ) : null}
        {failed && log ? (
          <Button onClick={() => setLogs((v) => !v)} label={`${logs ? 'Hide' : 'Show'} the log of ${t.name}`}>
            {logs ? 'Hide log' : 'Logs'}
          </Button>
        ) : null}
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
      {c.error && !logs ? (
        <span className="basis-full text-[12px] [overflow-wrap:anywhere] text-red">{c.error}</span>
      ) : null}
      {failed && logs && log ? (
        <span className="flex basis-full flex-col gap-1">
          <CellLog label={`Log of ${t.name}`} log={log} />
          {t.source === 'nix' && syncJob ? (
            <Link
              className="self-start text-[12px] text-blue hover:underline"
              to={`/activity/jobs?job=${encodeURIComponent(syncJob)}`}
            >
              Whole sync job log
            </Link>
          ) : null}
        </span>
      ) : null}
    </li>
  );
}

/** A package_sync job of the node is queued or running. */
function syncActive(data: NodeNixProfiles | undefined): boolean {
  return data?.sync?.status === 'queued' || data?.sync?.status === 'running';
}
