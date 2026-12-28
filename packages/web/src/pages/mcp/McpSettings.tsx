/**
 * Settings › MCP (task 138, SPEC §13, DESIGN `MCP`): Add MCP server (Import JSON and Check all in its ⋮ menu) over a table of `McpRow`s —
 * name with its kind pill (preinstalled, custom; built-in ones have none) and scope, transport, per-node check status,
 * tools exposed, estimated tokens per session coloured by cost, default modes, and the enable switch. Until a server was
 * checked one line says so instead of the three check columns (VM-2801). A row opens the edit drawer.
 * Entries generated from an integration's "MCP for agents" toggle (`source: integration:<name>`, task VM-1057) are
 * read-only here: a `generated` pill, a locked switch, and the row opens the integration's card instead.
 */
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import type { McpCheckList, McpServer } from '@vibem/shared';
import { Check, X } from 'lucide-react';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { Card, CardHeader, EmptyState, ErrorLine, Note, Pill, toneVar, QueryLoadError } from '../../ui/kit.js';
import { useNodesQuery } from '../../ui/nodeDown.js';
import { useProjects } from '../../ui/projects.js';
import { ROW, RowButton, RowLink, rowProps } from '../../ui/rowlink.js';
import { ChoiceButton } from '../../ui/ChoiceButton.js';
import { Button, Dialog, Toggle } from '../controls.js';
import { AddHeader } from '../integrations/AddHeader.js';
import { generatedFrom, tabFor } from '../integrations/model.js';
import { useIntegrations } from '../integrations/query.js';
import { McpDrawer } from './McpDrawer.js';
import { McpImport } from './McpImport.js';
import { checkEach, checkSummary, MCP_KEY, mcpChecksKey, mcpKind, tokensShort, tokenTone } from './model.js';

export function useMcpCatalog() {
  return useQuery({
    queryKey: MCP_KEY,
    queryFn: async () => (await api.ops.listMcp({ query: { limit: 200 } })).items as McpServer[],
  });
}

export function useMcpChecks(names: readonly string[]) {
  return useQueries({
    queries: names.map((name) => ({
      queryKey: mcpChecksKey(name),
      queryFn: () => api.ops.getMcpChecks({ params: { name } }) as Promise<McpCheckList>,
      staleTime: 30_000,
    })),
  });
}

/**
 * `onAddIntegration`: the Integrations › MCP tab hosts the catalog; its one add button first asks which kind of server
 * it is (VM-2784), and an MCP integration (credential on the master) opens the tab's integration form.
 */
export function McpSettings({ onAddIntegration }: { onAddIntegration?: () => void } = {}) {
  const qc = useQueryClient();
  const catalog = useMcpCatalog();
  const projects = useProjects();
  const servers = catalog.data ?? [];
  const checks = useMcpChecks(servers.map((s) => s.name));
  const [editing, setEditing] = useState<McpServer | 'new' | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [importing, setImporting] = useState(false);
  const integrations = useIntegrations().data ?? [];
  /** Where a generated entry is changed: its integration's card. */
  const cardOf = (name: string): string => {
    const i = integrations.find((x) => x.name === name);
    const tab = i ? tabFor(i) : null;
    return i && tab ? `/integrations/${tab.path}#integration-${i.id}` : '/integrations/mcp';
  };
  const toggle = useMutation({
    mutationFn: (s: McpServer) =>
      api.ops.patchMcp({ params: { name: s.name }, body: { enabled: !s.enabled } }, { ifVersion: s.version }),
    // Awaited: the next press needs the new version.
    onSettled: () => qc.invalidateQueries({ queryKey: MCP_KEY }),
  });
  const checkAll = useMutation({
    mutationFn: () =>
      checkEach(
        servers.filter((s) => s.enabled).map((s) => s.name),
        (name) => api.ops.checkMcp({ params: { name }, body: {} }),
      ),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['mcp', 'checks'] }),
  });
  const nodes = useNodesQuery().data;
  const noNode =
    nodes?.every((n) => n.connected_at === null) === true
      ? 'No node is connected: a check runs on a connected node.'
      : null;
  const cannotCheck = noNode !== null || checkAll.isPending || !servers.some((s) => s.enabled);
  const checked = checks.some((c) => !!c.data?.checks.length);
  const unchecked = !checked && checks.every((c) => c.isSuccess);
  const slugOf = new Map((projects.data ?? []).map((p) => [p.id, p.slug]));
  return (
    <div className="flex flex-col gap-3">
      <AddHeader
        text="MCP servers that runs and controllers can use. Projects switch them on per mode; every enabled server adds its tool schemas to each session."
        label="Add MCP server"
        onAdd={() => (onAddIntegration ? setChoosing(true) : setEditing('new'))}
        menu={[
          { label: 'Import JSON', onSelect: () => setImporting(true) },
          {
            label: checkAll.isPending ? 'Checking…' : 'Check all',
            onSelect: () => checkAll.mutate(),
            disabled: cannotCheck,
            reason: noNode,
          },
        ]}
      />
      {checkAll.isPending ? (
        <p role="status" className="text-[13px] text-tx2">
          Checking the enabled servers…
        </p>
      ) : null}
      {checkAll.data?.length ? <Note tone="red">{checkAll.data.join(' · ')}</Note> : null}
      {importing ? <McpImport onClose={() => setImporting(false)} /> : null}
      <Card>
        <CardHeader title="MCP servers" right={<span className="font-mono">{servers.length || ''}</span>} />
        {catalog.error ? (
          <QueryLoadError what="the MCP servers" q={catalog} />
        ) : !catalog.data ? (
          <Note>Loading…</Note>
        ) : servers.length === 0 ? (
          <EmptyState title="No MCP servers">Add one or import a Claude / Codex config.</EmptyState>
        ) : (
          <>
            {unchecked ? (
              <p className="border-b border-bd px-4 py-2 text-[12px] text-tx3">
                {'Not checked yet · '}
                <button
                  type="button"
                  className="text-blue hover:underline disabled:opacity-50 max-md:min-h-11"
                  title="Starts every enabled server on the connected nodes and lists its tools and their tokens"
                  disabled={cannotCheck}
                  onClick={() => checkAll.mutate()}
                >
                  Check all
                </button>
                {noNode ? ` · ${noNode}` : null}
              </p>
            ) : null}
            <div
              aria-hidden="true"
              className="flex items-center gap-3 border-b border-bd px-4 py-1.5 text-[11px] text-tx3 max-md:hidden"
            >
              <span className="flex-1">Server</span>
              {checked ? (
                <>
                  <span className="shrink-0">Nodes</span>
                  <span className="w-16 shrink-0 text-right">Tools</span>
                  <span className="w-14 shrink-0 text-right">Tokens</span>
                </>
              ) : null}
              <span className="w-28 shrink-0 text-right">Default modes</span>
              <span className="w-[34px] shrink-0 text-right">On</span>
            </div>
            <ul className="divide-y divide-bd" aria-label="MCP servers">
              {servers.map((s, i) => {
                const kind = mcpKind(s);
                const sum = checkSummary(checks[i]?.data?.checks, s.tool_allowlist);
                const from = generatedFrom(s.source);
                const rowClass = 'flex min-w-0 flex-1 flex-col items-start gap-0.5 text-start max-md:basis-full';
                const head = (
                  <>
                    <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="truncate font-mono text-[13px] font-semibold hover:underline">{s.name}</span>
                      {from ? (
                        <span title="Generated from an integration: change it on the integration">
                          <Pill tone="teal">generated</Pill>
                        </span>
                      ) : s.builtin ? null : (
                        <Pill tone={kind.tone}>{kind.label}</Pill>
                      )}
                      {s.scope === 'project' ? (
                        <Pill tone="blue" mono>
                          {slugOf.get(s.project_id ?? '') ?? 'project'}
                        </Pill>
                      ) : null}
                      <Pill tone="tx3" mono>
                        {s.transport}
                      </Pill>
                    </span>
                    {from ? (
                      <span className="line-clamp-1 text-[12px] text-tx3">
                        {`From integration ${from} · read-only here, the credential stays on the master`}
                      </span>
                    ) : s.description ? (
                      <span className="line-clamp-1 text-[12px] text-tx3">{s.description}</span>
                    ) : null}
                  </>
                );
                return (
                  <li
                    key={s.name}
                    {...rowProps()}
                    className={`${ROW} flex min-w-0 items-center gap-3 px-4 py-2.5 max-md:flex-wrap ${s.enabled ? '' : 'opacity-60'}`}
                  >
                    {from ? (
                      <RowLink to={cardOf(from)} className={rowClass} aria-label={`Open integration ${from}`}>
                        {head}
                      </RowLink>
                    ) : (
                      <RowButton onClick={() => setEditing(s)} className={rowClass} aria-label={`Edit ${s.name}`}>
                        {head}
                      </RowButton>
                    )}
                    {checked ? (
                      <>
                        <span
                          className="flex shrink-0 items-center gap-1 text-[12px]"
                          title={
                            sum.latest
                              ? `${sum.ok} node(s) ok, ${sum.failed} failed${sum.uncheckable ? `, ${sum.uncheckable} not checkable` : ''}${sum.latest.error ? ` — ${sum.latest.error}` : ''}`
                              : 'not checked yet'
                          }
                        >
                          {sum.ok + sum.failed === 0 ? (
                            <span className="text-tx3">{sum.uncheckable ? 'not checkable' : 'unchecked'}</span>
                          ) : (
                            <>
                              {sum.ok ? (
                                <span className="inline-flex items-center gap-0.5 text-green">
                                  <Check size={12} aria-hidden="true" />
                                  {sum.ok}
                                </span>
                              ) : null}
                              {sum.failed ? (
                                <span className="inline-flex items-center gap-0.5 text-red">
                                  <X size={12} aria-hidden="true" />
                                  {sum.failed}
                                </span>
                              ) : null}
                            </>
                          )}
                        </span>
                        {/* Unknown values are a bare dash in the desktop columns; the phone row has no headers, so hide them. */}
                        <span
                          className={`w-16 shrink-0 text-right font-mono text-[12px] max-md:w-auto ${sum.tools === null ? 'text-tx3 max-md:hidden' : 'text-tx2'}`}
                          title="Tools exposed"
                        >
                          {sum.tools === null ? '–' : `${sum.tools} tools`}
                        </span>
                        <span
                          className={`w-14 shrink-0 text-right font-mono text-[12px] max-md:w-auto ${sum.tokens === null ? 'text-tx3 max-md:hidden' : ''}`}
                          style={sum.tokens !== null ? { color: toneVar(tokenTone(sum.tokens)) } : undefined}
                          title="Estimated tokens the tool schemas add to every session"
                        >
                          {sum.tokens === null ? (
                            '–'
                          ) : (
                            <>
                              {`~${tokensShort(sum.tokens)}`}
                              <span className="md:hidden"> tokens</span>
                            </>
                          )}
                        </span>
                      </>
                    ) : null}
                    <span
                      className="flex w-28 shrink-0 flex-wrap justify-end gap-1 max-md:w-auto"
                      title="Default modes"
                    >
                      {s.default_modes.length ? (
                        s.default_modes.map((m) => (
                          <Pill key={m} tone={m === 'dev' ? 'blue' : m === 'test' ? 'yellow' : 'teal'}>
                            {m}
                          </Pill>
                        ))
                      ) : (
                        <span className="text-[12px] text-tx3">no modes</span>
                      )}
                    </span>
                    {/* Fixed slot at the row end, so the switch does not move with the width of the modes. */}
                    <span className="ml-auto flex w-[34px] shrink-0 justify-end">
                      <Toggle
                        on={s.enabled}
                        label={
                          from
                            ? `${s.name}: switched on integration ${from}`
                            : `${s.enabled ? 'Disable' : 'Enable'} ${s.name}`
                        }
                        disabled={from !== null}
                        saving={toggle.isPending}
                        onChange={() => toggle.mutate(s)}
                      />
                    </span>
                  </li>
                );
              })}
            </ul>
          </>
        )}
        {toggle.error ? <ErrorLine className="px-4 pb-3 text-[13px]">{errorMessage(toggle.error)}</ErrorLine> : null}
      </Card>
      {choosing ? (
        <Dialog
          title="Add an MCP server"
          onClose={() => setChoosing(false)}
          actions={<Button onClick={() => setChoosing(false)}>Cancel</Button>}
        >
          <p className="mb-3 text-[13px] text-tx2">Where does its credential stay?</p>
          <ul className="grid grid-cols-1 gap-2" aria-label="Kinds of MCP server">
            <li>
              <ChoiceButton
                title="Server in the run"
                hint="A command or a URL that each session starts or calls itself, with secrets as variables or headers."
                onClick={() => {
                  setChoosing(false);
                  setEditing('new');
                }}
              />
            </li>
            <li>
              <ChoiceButton
                title="Server behind the master"
                hint="A remote MCP server whose token stays on the master: added as an integration, limited to the projects you pick."
                onClick={() => {
                  setChoosing(false);
                  onAddIntegration?.();
                }}
              />
            </li>
          </ul>
        </Dialog>
      ) : null}
      {editing ? <McpDrawer server={editing === 'new' ? null : editing} onClose={() => setEditing(null)} /> : null}
    </div>
  );
}
