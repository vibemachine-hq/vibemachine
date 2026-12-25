/**
 * Project › Settings › Tools (VM-875, design VM-877 artboards 08/09; replaces the project's Packages section): the
 * project's agent requests, This project's tools (`tools.project`, staged in the page's Save bar), From the platform
 * (the every-node list), Add from the catalog (Add / added ✕ / every node), Add any package (nixpkgs search, added at
 * once through `POST /tools/list`) and the agent request policy (`tools.agent_policy`, owner-only).
 */
import type { Project } from '@vibem/shared';
import { pinsOfKind } from '@vibem/shared';
import { Plus, Search, X } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigRow } from '../../ui/config.js';
import { Card, CardHeader, Chip, Note, Pill, SCROLL_FADE, QueryLoadError } from '../../ui/kit.js';
import { ChangedBadge, ProvenanceBadge, resetTitle, sourceTitle } from '../../ui/Provenance.js';
import { Button, INPUT, Segmented, Tag } from '../controls.js';
import { configValue, recordValue, stageList, stageValue } from '../settings/GeneralSettings.js';
import {
  AGENT_POLICY_HINT,
  AGENT_POLICY_LABEL,
  byCategory,
  catalogEntryOf,
  sizeLabel,
  type CatalogTool,
} from './model.js';
import { cellsOf, NixSearch, ToolRequests, useCatalog, useNodeStates, usePackages } from './parts.js';
import { ToolRow } from './ToolsSection.js';

type AddFilter = 'all' | 'not-every' | 'recommended' | 'added';

/** A list entry as a catalog-shaped row (`nix:<attr>` outside the catalog becomes a bare `nix` row). */
function rowTool(entry: string, catalog: readonly CatalogTool[]): CatalogTool {
  const hit = catalogEntryOf(entry, catalog);
  if (hit && !entry.startsWith('nix:')) return hit;
  const attr = entry.startsWith('nix:') ? entry.slice(4) : entry;
  return {
    ...(hit ?? {
      category: 'custom',
      description: 'not in catalog',
      size_mb: 0,
      licence: '',
      recommended: false,
      smoke: null,
      login: false,
      unavailable: [],
      custom: false,
      preinstall: false,
      cache_env: [],
    }),
    name: entry,
    source: 'nix',
    package: attr,
  } as CatalogTool;
}

export function ProjectTools({
  project,
  rows,
  editing,
}: {
  project: Project;
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
}) {
  const catalog = useCatalog();
  const states = useNodeStates();
  const packages = usePackages(project.id);
  const [filter, setFilter] = useState<AddFilter>('all');
  const [text, setText] = useState('');
  const [whole, setWhole] = useState(false);
  const list = (configValue(rows, editing, 'tools.project') as string[] | undefined) ?? [];
  const stored = (rows.find((r) => r.path === 'tools.project')?.value as string[] | undefined) ?? [];
  const source = rows.find((r) => r.path === 'tools.project')?.source;
  const platform = (configValue(rows, editing, 'tools.preinstall') as string[] | undefined) ?? [];
  const exclude = recordValue(rows, editing, 'tools.exclude') as Record<string, string[]>;
  const pins = pinsOfKind(recordValue(rows, editing, 'tools.pins') as Record<string, string>, 'version');
  const policy = configValue(rows, editing, 'tools.agent_policy') as string | null | undefined;
  const policyRow = rows.find((r) => r.path === 'tools.agent_policy');
  const tools = catalog.data?.tools ?? [];
  const set = (next: string[]) => stageList(rows, editing, 'tools.project', next);
  const added = (t: CatalogTool) => list.includes(t.name) || (t.source === 'nix' && list.includes(`nix:${t.package}`));
  const q = text.trim().toLowerCase();
  const shown = tools.filter((t) => {
    if (t.source === 'image') return false;
    if (q && !`${t.name} ${t.package} ${t.description}`.toLowerCase().includes(q)) return false;
    if (filter === 'not-every') return !platform.includes(t.name);
    if (filter === 'recommended') return t.recommended;
    if (filter === 'added') return added(t);
    return true;
  });
  const LIMIT = 12;
  const visible = whole || q || filter !== 'all' ? shown : shown.slice(0, LIMIT);
  const counts: Record<AddFilter, number> = {
    all: tools.filter((t) => t.source !== 'image').length,
    'not-every': tools.filter((t) => t.source !== 'image' && !platform.includes(t.name)).length,
    recommended: tools.filter((t) => t.recommended).length,
    added: tools.filter(added).length,
  };
  const entryTools = list.map((e) => rowTool(e, tools));
  const totalMb = entryTools.reduce((s, t) => s + t.size_mb, 0);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <p className="text-[13px] text-tx2">
        {`${project.name}'s runs get the every-node list (${platform.length} tools, set in `}
        <Link className="text-blue hover:underline" to="/settings/tools">
          Settings › Tools
        </Link>
        ) plus the tools below.
      </p>
      <ToolRequests project={project} />
      <Card>
        <CardHeader
          title="This project's tools"
          wrap
          right={
            <>
              <span
                title={sourceTitle(source ?? 'default')}
              >{`${list.length} tool${list.length === 1 ? '' : 's'}${totalMb ? ` · ≈ ${sizeLabel(totalMb)}` : ''}`}</span>
              {source === 'project' ? (
                <>
                  <ProvenanceBadge source="project" />
                  <Button
                    onClick={() => editing.edit('tools.project', { kind: 'reset' })}
                    title={resetTitle('project')}
                  >
                    Reset
                  </Button>
                </>
              ) : (
                <ChangedBadge source={source ?? 'default'} />
              )}
            </>
          }
        />
        <p className="border-b border-bd px-4 py-2 text-[12px] text-tx2">
          {`Added to ${project.name}'s runs on top of the every-node list. Nix packages go into the project's profile on every node; tools and MCP servers install on a node before a ${project.name} run starts there.`}
        </p>
        {catalog.error ? (
          <QueryLoadError what="the tools catalog" q={catalog} />
        ) : !catalog.data ? (
          <Note>Loading…</Note>
        ) : list.length === 0 ? (
          <div className="flex flex-col gap-1 px-4 py-4 text-[13px] text-tx2">
            <span className="font-semibold text-tx">Nothing added</span>
            <span>
              {`${project.name}'s runs get the every-node list only. Add from the catalog or any nixpkgs package below; agents ask with `}
              <span className="font-mono">vibem tool add &lt;name&gt;</span>.
            </span>
          </div>
        ) : (
          <ul className="@container divide-y divide-bd" aria-label="Project tools">
            {entryTools.map((t) => (
              <ToolRow
                key={t.name}
                tool={t}
                cells={cellsOf(t, states, packages.data, exclude, true)}
                wanted
                staged={!stored.includes(t.name)}
                extra={
                  <>
                    {!catalogEntryOf(t.name, tools) ? <Pill tone="tx3">not in catalog</Pill> : null}
                    {pins[t.name] ? <Pill tone="tx3">{`pinned ${pins[t.name]}`}</Pill> : null}
                  </>
                }
                control={
                  <span className="flex items-center gap-2">
                    <span className="text-[11px] text-tx3 @max-[660px]:hidden">
                      {t.source === 'nix' ? 'every node · Nix' : 'before a run'}
                    </span>
                    <Button square label={`Remove ${t.name}`} onClick={() => set(list.filter((e) => e !== t.name))}>
                      <X size={14} aria-hidden="true" />
                    </Button>
                  </span>
                }
              />
            ))}
          </ul>
        )}
      </Card>
      <Card>
        <CardHeader title="From the platform (every node)" right={<span>{`${platform.length} tools`}</span>} />
        <div className="flex flex-wrap gap-1 px-4 py-3">
          {platform.length ? (
            platform.map((n) => <Tag key={n}>{n}</Tag>)
          ) : (
            <span className="text-[12px] text-tx3">Nothing is on every node.</span>
          )}
        </div>
        <p className="border-t border-bd px-4 py-2 text-[12px] text-tx3">
          {`Every ${project.name} run has these. Change the list in `}
          <Link className="text-blue hover:underline" to="/settings/tools">
            Settings › Tools
          </Link>
          .
        </p>
      </Card>
      <Card>
        <CardHeader title="Add from the catalog" />
        <div className="flex flex-wrap items-center gap-2 border-b border-bd px-4 py-2.5">
          <label className="relative min-w-[180px] flex-1 max-md:basis-full">
            <Search size={14} className="absolute top-1/2 left-2.5 -translate-y-1/2 text-tx3" aria-hidden="true" />
            <input
              aria-label="Filter the catalog"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Filter the catalog"
              className={`${INPUT} pl-8`}
            />
          </label>
          <div
            role="group"
            aria-label="Catalog filters"
            className={`flex gap-1.5 max-md:basis-full max-md:overflow-x-auto ${SCROLL_FADE}`}
          >
            {(
              [
                ['all', 'All'],
                ['not-every', 'Not on every node'],
                ['recommended', '★ Recommended'],
                ['added', 'Added here'],
              ] as const
            ).map(([k, label]) => (
              <Chip key={k} active={filter === k} onClick={() => setFilter(k)} count={counts[k]}>
                {label}
              </Chip>
            ))}
          </div>
        </div>
        {!catalog.data ? null : visible.length === 0 ? (
          <Note>No catalog entry matches.</Note>
        ) : (
          <ul className="@container divide-y divide-bd" aria-label="Catalog for this project">
            {byCategory(visible).flatMap(([category, items]) => [
              <li key={`c:${category}`} className="vm-label flex justify-between bg-s2 px-4 py-1.5">
                <span>{category}</span>
                <span className="font-normal normal-case">{`${items.filter(added).length} added`}</span>
              </li>,
              ...items.map((t) => {
                const every = platform.includes(t.name);
                const on = added(t);
                const entry = list.includes(t.name) ? t.name : `nix:${t.package}`;
                return (
                  <ToolRow
                    key={t.name}
                    tool={t}
                    cells={cellsOf(t, states, packages.data, exclude, every || on)}
                    wanted={every || on}
                    control={
                      every ? (
                        <span className="text-[11px] text-tx3">every node</span>
                      ) : on ? (
                        <span className="flex items-center gap-2">
                          <span className="text-[11px] text-green">added</span>
                          <Button
                            square
                            label={`Remove ${t.name}`}
                            onClick={() => set(list.filter((e) => e !== entry))}
                          >
                            <X size={14} aria-hidden="true" />
                          </Button>
                        </span>
                      ) : (
                        <Button label={`Add ${t.name}`} onClick={() => set([...list, t.name])}>
                          <Plus size={14} aria-hidden="true" />
                          Add
                        </Button>
                      )
                    }
                  />
                );
              }),
            ])}
          </ul>
        )}
        {!whole && !q && filter === 'all' && shown.length > LIMIT ? (
          <button
            type="button"
            onClick={() => setWhole(true)}
            className="w-full border-t border-bd px-4 py-2 text-start text-[12px] text-blue hover:underline"
          >
            {`Show the whole catalog (${shown.length})`}
          </button>
        ) : null}
      </Card>
      <NixSearch
        catalog={tools}
        listed={list}
        revision={packages.data?.nixpkgs ?? null}
        channel={packages.data?.channel ?? null}
        targets={[{ project: project.id, label: 'this project' }]}
      />
      <Card>
        <CardHeader
          title="Agent requests"
          right={
            <>
              <Pill tone="tx3">owner-only</Pill>
              <ChangedBadge source={policyRow?.source ?? 'default'} />
            </>
          }
        />
        <div className="flex flex-col gap-2 px-4 py-3">
          <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
            <span className="flex min-w-0 flex-col">
              <span className="text-[13px]" title={sourceTitle(policyRow?.source ?? 'default')}>
                When an agent asks for a tool
              </span>
              <span className="font-mono text-[11px] text-tx3">tools.agent_policy</span>
            </span>
            <Segmented
              label="When an agent asks for a tool"
              value={policy ?? 'catalog'}
              options={['catalog', 'ask', 'allow'] as const}
              labels={AGENT_POLICY_LABEL}
              onChange={(v) => stageValue(rows, editing, 'tools.agent_policy', v)}
            />
            {policyRow?.source === 'project' ? (
              <Button
                onClick={() => editing.edit('tools.agent_policy', { kind: 'reset' })}
                title={resetTitle('project')}
              >
                Reset
              </Button>
            ) : null}
          </span>
          <p className="text-[12px] text-tx3">{AGENT_POLICY_HINT}</p>
        </div>
      </Card>
    </div>
  );
}
