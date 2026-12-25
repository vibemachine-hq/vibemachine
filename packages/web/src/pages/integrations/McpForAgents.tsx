/**
 * "MCP for agents" on an integration card (task VM-1057, SPEC §17.44.6/§17.44.7): the owner switches an integration's
 * third-party MCP server on for runs and sets its server — a remote URL with the header that carries the credential,
 * or a stdio command run in a memory-capped sidecar on a node with the credential in an env variable (VM-1058) — the run modes,
 * a tool allowlist and whether write tools are offered. Runs get the generated catalog entry `integration-<name>`
 * pointing at the master's proxy; the credential stays on the master. Others see the state read-only (the API keeps
 * `mcp` the owner's unless permissions open `integrations.edit`). While it is off the card shows nothing of it but one
 * line in its ⋮ menu (VM-2806).
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { SESSION_MODES, type Integration, type IntegrationMcpInput, type RunMode } from '@vibem/shared';
import { Settings2 } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useMe } from '../../auth/AuthGate.js';
import { api, errorMessage } from '../../lib/api.js';
import { ErrorLine, Pill } from '../../ui/kit.js';
import { Button, Dialog, Toggle } from '../controls.js';
import type { RowMenuItem } from '../automations/AutomationRow.js';
import {
  headerProblem,
  integrationMcpName,
  managedElsewhere,
  mcpUrlProblem,
  mcpView,
  parseEnvLines,
  parseToolList,
  runTokensProblem,
  stdioCommandLine,
  stdioProblem,
  ttlProblem,
  toolListProblem,
  type McpToggleView,
} from './model.js';
import { INTEGRATIONS_KEY } from './query.js';
import { INPUT } from '../../ui/fields.js';

const field = INPUT;

/** The line for the card's ⋮ menu (null when it is on or not this user's to change) and the section on the card. */
export function useMcpForAgents(i: Integration): { item: RowMenuItem | null; section: ReactNode } {
  const qc = useQueryClient();
  const owner = useMe().data?.scope === 'owner';
  const view = mcpView(i);
  const [dialog, setDialog] = useState<{ enable: boolean } | null>(null);
  // Like the card's enabled switch: show the requested state at once, the server's once the list is fresh again.
  const [wanted, setWanted] = useState<boolean | null>(null);
  const on = wanted ?? view.enabled;
  const toggle = useMutation({
    mutationFn: (next: boolean) =>
      api.ops.patchIntegration({ params: { ref: i.id }, body: { mcp: { enabled: next } } }, { ifVersion: i.version }),
    onSettled: async () => {
      await qc.invalidateQueries({ queryKey: INTEGRATIONS_KEY });
      setWanted(null);
    },
  });
  const fixed = i.source === 'builtin' || i.source === 'env' ? managedElsewhere(i) : null;
  const editable = owner && fixed === null;
  const flip = (next: boolean) => {
    setWanted(next);
    toggle.mutate(next);
  };
  const entryName = integrationMcpName(i.name);
  const item: RowMenuItem | null =
    on || !editable || toggle.isPending
      ? null
      : view.catalog
        ? { label: 'Turn on MCP for agents', onSelect: () => flip(true) }
        : // Its server is set (the API refuses it without one) or looked over first.
          { label: 'Turn on MCP for agents…', onSelect: () => setDialog({ enable: true }) };
  const error = toggle.error ? (
    <ErrorLine className="text-[12px] [overflow-wrap:anywhere]">{errorMessage(toggle.error)}</ErrorLine>
  ) : null;
  const form = dialog ? (
    <McpDialog entry={i} view={view} enable={dialog.enable} onClose={() => setDialog(null)} />
  ) : null;
  const section = !on ? (
    <>
      {error}
      {form}
    </>
  ) : (
    <section
      aria-label={`MCP for agents of ${i.name}`}
      className="flex min-w-0 flex-col gap-1.5 rounded-md bg-s2 px-3 py-2"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5 text-[12px] font-[650] text-tx">MCP for agents</span>
        <span className="flex shrink-0 items-center gap-1">
          {editable && !view.catalog ? (
            <Button square label={`Configure MCP for agents of ${i.name}`} onClick={() => setDialog({ enable: false })}>
              <Settings2 size={14} aria-hidden="true" />
            </Button>
          ) : null}
          <Toggle
            on={on}
            label={`MCP for agents of ${i.name}`}
            disabled={!editable}
            saving={toggle.isPending}
            onChange={flip}
          />
        </span>
      </div>
      <McpSummary view={view} entryName={entryName} credential={i.auth.method !== 'none'} />
      {!owner ? <p className="text-[11px] text-tx3">Only the owner changes it.</p> : null}
      {error}
      {form}
    </section>
  );
  return { item, section };
}

function McpSummary({ view, entryName, credential }: { view: McpToggleView; entryName: string; credential: boolean }) {
  if (view.catalog) {
    return (
      <p className="text-[12px] text-tx2">
        Maps the built-in <span className="font-mono">{view.catalog}</span> MCP server: projects switch it on per mode
        in the MCP tab.
      </p>
    );
  }
  if (!view.transport) {
    return <p className="text-[12px] text-tx3">No MCP server set yet.</p>;
  }
  return (
    <>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px]">
        <dt className="text-tx3">Entry</dt>
        <dd className="min-w-0 truncate font-mono text-tx2" title={entryName}>
          {entryName}
        </dd>
        <dt className="text-tx3">Server</dt>
        {view.transport === 'stdio' || view.transport === 'container' ? (
          <dd className="min-w-0 text-tx2">
            <span className="block truncate font-mono" title={stdioCommandLine(view)}>
              {stdioCommandLine(view)}
            </span>
            <span className="block text-[11px] text-tx3">
              {view.transport === 'container'
                ? `inside run containers · per-run token in ${view.tokenEnv}, ${view.ttlMinutes} min, revoked at run end`
                : `stdio sidecar on ${view.node ?? 'any connected node'} · ${view.memoryMb} MB`}
            </span>
          </dd>
        ) : (
          <dd className="min-w-0 truncate font-mono text-tx2" title={view.url ?? undefined}>
            {view.url}
          </dd>
        )}
        <dt className="text-tx3">Modes</dt>
        <dd className="flex min-w-0 flex-wrap gap-1">
          {view.modes.length ? (
            view.modes.map((m) => (
              <Pill key={m} tone="tx2">
                {m}
              </Pill>
            ))
          ) : (
            <span className="text-tx3">none</span>
          )}
        </dd>
        <dt className="text-tx3">Tools</dt>
        <dd className="min-w-0 text-tx2 [overflow-wrap:anywhere]">
          {`${view.toolAllowlist.length ? view.toolAllowlist.join(', ') : 'all'} · ${
            view.writeTools ? 'write tools on' : 'read-only tools'
          }${view.trustedAnswers ? ' · answers trusted' : ''}`}
        </dd>
      </dl>
      <p className="text-[11px] text-tx3">
        {view.transport === 'container'
          ? 'A token enters runs: each run gets its own short-lived token minted from the integration, scoped to the project’s repos; never the integration’s credential.'
          : view.transport === 'stdio'
            ? credential
              ? `Runs reach it through the master with their own session token; the credential is only in the sidecar's ${view.credentialEnv}, never in a run container.`
              : 'Runs reach it through the master with their own session token.'
            : credential
              ? 'Runs reach it through the master with their own session token; the credential stays on the master.'
              : 'Runs reach it through the master with their own session token.'}
      </p>
    </>
  );
}

function McpDialog({
  entry: i,
  view,
  enable,
  onClose,
}: {
  entry: Integration;
  view: McpToggleView;
  /** Opened by switching it on: saving turns it on. */
  enable: boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [enabled, setEnabled] = useState(enable || view.enabled);
  const [transport, setTransport] = useState<'http' | 'stdio' | 'container'>(view.transport ?? 'http');
  const [url, setUrl] = useState(view.url ?? '');
  const [command, setCommand] = useState(view.command ?? '');
  const [args, setArgs] = useState(view.args.join('\n'));
  const [envText, setEnvText] = useState(
    Object.entries(view.env)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n'),
  );
  const [credentialEnv, setCredentialEnv] = useState(view.credentialEnv);
  const [memory, setMemory] = useState(String(view.memoryMb));
  const [node, setNode] = useState(view.node ?? '');
  const [tokenEnv, setTokenEnv] = useState(view.tokenEnv);
  const [ttl, setTtl] = useState(String(view.ttlMinutes));
  const [confirmed, setConfirmed] = useState(view.tokenConfirmed);
  const [header, setHeader] = useState(view.authHeader);
  const [prefix, setPrefix] = useState(view.authPrefix);
  const [modes, setModes] = useState<RunMode[]>(view.modes);
  const [tools, setTools] = useState(view.toolAllowlist.join('\n'));
  const [writeTools, setWriteTools] = useState(view.writeTools);
  const [trustedAnswers, setTrustedAnswers] = useState(view.trustedAnswers);
  const credential = i.auth.method !== 'none';
  const inRun = transport === 'container';
  // The API refuses the container form without a minter or its setup (`run_tokens_unsupported`): say so up front.
  const mintErr = inRun ? runTokensProblem(i) : null;
  const stdio = transport === 'stdio' || inRun;
  const argList = args.split('\n').filter((a) => a.trim() !== '');
  const env = parseEnvLines(envText);
  const urlErr = stdio ? null : mcpUrlProblem(url.trim());
  const stdioErr = stdio
    ? (stdioProblem({
        command,
        args: argList,
        credentialEnv: inRun ? tokenEnv : credentialEnv,
        memoryMb: inRun ? '256' : memory,
      }) ??
      env.problem ??
      (inRun ? ttlProblem(ttl) : null) ??
      (inRun && enabled && !confirmed ? 'Confirm that a token enters runs to switch it on.' : null))
    : null;
  const headerErr = credential && !stdio ? headerProblem(header.trim()) : null;
  const prefixErr = !stdio && prefix.length > 40 ? 'At most 40 characters.' : null;
  const toolList = parseToolList(tools);
  const toolsErr = toolListProblem(toolList);
  const ok =
    mintErr === null &&
    urlErr === null &&
    stdioErr === null &&
    headerErr === null &&
    prefixErr === null &&
    toolsErr === null;
  const save = useMutation({
    mutationFn: () => {
      const mcp: IntegrationMcpInput = {
        enabled,
        server: inRun
          ? {
              transport: 'container',
              command: command.trim(),
              args: argList,
              env: env.env,
              token_env: tokenEnv.trim(),
              ttl_minutes: Number(ttl),
            }
          : stdio
            ? {
                transport: 'stdio',
                command: command.trim(),
                args: argList,
                env: env.env,
                credential_env: credentialEnv.trim(),
                memory_mb: Number(memory),
                node: node.trim() || null,
              }
            : {
                transport: 'http',
                url: url.trim(),
                ...(credential ? { auth_header: header.trim(), auth_prefix: prefix } : {}),
              },
        modes,
        tool_allowlist: toolList,
        write_tools: writeTools,
        // Sent only when changed: the owner's alone (VM-1306).
        ...(trustedAnswers !== view.trustedAnswers ? { trusted_answers: trustedAnswers } : {}),
        ...(inRun && confirmed && !view.tokenConfirmed ? { confirm_token_in_runs: true } : {}),
      };
      return api.ops.patchIntegration({ params: { ref: i.id }, body: { mcp } }, { ifVersion: i.version });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: INTEGRATIONS_KEY });
      void qc.invalidateQueries({ queryKey: ['mcp'] });
      onClose();
    },
  });
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (ok && !save.isPending) save.mutate();
  };
  return (
    <Dialog
      size="form"
      title={`MCP for agents · ${i.name}`}
      onClose={onClose}
      anchor="top"
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!ok || save.isPending} onClick={() => submit()}>
            Save
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <p className="text-[12px] text-tx2">
          Runs get the MCP entry <span className="font-mono text-tx">{integrationMcpName(i.name)}</span>, which points
          at the master. The master forwards each call to this server
          {credential ? ' and adds the credential, which never enters a run container' : ''}.
        </p>
        <label className="flex items-center gap-2 text-[13px] text-tx max-md:min-h-11">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          On for agents
        </label>
        <fieldset className="flex flex-col gap-1 text-[12px] text-tx2">
          <legend className="mb-1">Server</legend>
          <div className="flex flex-wrap gap-1.5">
            {(
              [
                ['http', 'Remote URL'],
                ['stdio', 'Command on a node (stdio)'],
                ['container', 'Command in run containers'],
              ] as const
            ).map(([t, label]) => (
              <label
                key={t}
                className={`flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[13px] max-md:h-11 ${
                  transport === t ? 'border-ac bg-s2 text-tx' : 'border-bd bg-s1 text-tx2'
                }`}
              >
                <input type="radio" name="mcp-transport" checked={transport === t} onChange={() => setTransport(t)} />
                {label}
              </label>
            ))}
          </div>
        </fieldset>
        {stdio ? (
          <>
            {mintErr ? (
              <p role="alert" className="text-[12px] [overflow-wrap:anywhere] text-red">
                {mintErr}
              </p>
            ) : null}
            {inRun ? (
              <p className="text-[12px] text-tx3">
                For servers that must run beside the agent. Each run gets its own short-lived token minted from the
                integration (scoped to the project&apos;s repos, read-only unless write tools are on and allowed) in an
                env variable, revoked when the run ends. Only providers that can mint such tokens offer this.
              </p>
            ) : (
              <p className="text-[12px] text-tx3">
                The command runs in the run image, in a memory-capped sidecar container on a node — outside every run
                container
                {credential ? ', with the credential in its env' : ''}. It is stopped after 10 minutes without calls.
              </p>
            )}
            <label className="flex flex-col gap-1 text-[12px] text-tx2">
              Command
              <input
                className={`${field} font-mono`}
                value={command}
                placeholder="npx"
                maxLength={500}
                onChange={(e) => setCommand(e.target.value)}
                aria-invalid={command.trim() === '' && stdioErr !== null}
              />
            </label>
            <label className="flex flex-col gap-1 text-[12px] text-tx2">
              Arguments
              <textarea
                className="min-h-[56px] w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 py-1.5 font-mono text-[13px] text-tx placeholder:text-tx3 hover:border-tx3"
                value={args}
                placeholder={'One per line, e.g.\n-y\n@example/mcp-server@1.2.3'}
                onChange={(e) => setArgs(e.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1 text-[12px] text-tx2">
              Environment (no secrets)
              <textarea
                className="min-h-[56px] w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 py-1.5 font-mono text-[13px] text-tx placeholder:text-tx3 hover:border-tx3"
                value={envText}
                placeholder="NAME=value, one per line"
                onChange={(e) => setEnvText(e.target.value)}
                aria-invalid={env.problem !== null}
              />
            </label>
            {inRun ? (
              <>
                <div className="grid grid-cols-2 gap-2 max-md:grid-cols-1">
                  <label className="flex min-w-0 flex-col gap-1 text-[12px] text-tx2">
                    Token variable
                    <input
                      className={`${field} font-mono`}
                      value={tokenEnv}
                      maxLength={128}
                      onChange={(e) => setTokenEnv(e.target.value)}
                    />
                  </label>
                  <label className="flex min-w-0 flex-col gap-1 text-[12px] text-tx2">
                    Token lifetime (min)
                    <input
                      className={`${field} font-mono`}
                      value={ttl}
                      inputMode="numeric"
                      maxLength={4}
                      onChange={(e) => setTtl(e.target.value)}
                    />
                  </label>
                </div>
                <label className="flex items-start gap-2 rounded-md border border-bd bg-s1 px-2.5 py-2 text-[13px] text-tx max-md:min-h-11">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={confirmed}
                    disabled={view.tokenConfirmed}
                    onChange={(e) => setConfirmed(e.target.checked)}
                  />
                  <span className="min-w-0">
                    A token enters runs
                    <span className="block text-[12px] text-tx3">
                      Agents can read it while their run lasts. It is never the integration&apos;s own credential.
                    </span>
                  </span>
                </label>
              </>
            ) : (
              <div className="grid grid-cols-3 gap-2 max-md:grid-cols-1">
                {credential ? (
                  <label className="flex min-w-0 flex-col gap-1 text-[12px] text-tx2">
                    Credential variable
                    <input
                      className={`${field} font-mono`}
                      value={credentialEnv}
                      maxLength={128}
                      onChange={(e) => setCredentialEnv(e.target.value)}
                    />
                  </label>
                ) : null}
                <label className="flex min-w-0 flex-col gap-1 text-[12px] text-tx2">
                  Memory (MB)
                  <input
                    className={`${field} font-mono`}
                    value={memory}
                    inputMode="numeric"
                    maxLength={4}
                    onChange={(e) => setMemory(e.target.value)}
                  />
                </label>
                <label className="flex min-w-0 flex-col gap-1 text-[12px] text-tx2">
                  Node
                  <input
                    className={field}
                    value={node}
                    placeholder="any connected node"
                    maxLength={100}
                    onChange={(e) => setNode(e.target.value)}
                  />
                </label>
              </div>
            )}
            {stdioErr ? <span className="text-[12px] text-red">{stdioErr}</span> : null}
          </>
        ) : (
          <>
            <label className="flex flex-col gap-1 text-[12px] text-tx2">
              MCP server URL (Streamable HTTP)
              <input
                className={`${field} font-mono`}
                value={url}
                placeholder="https://mcp.example.com/mcp"
                maxLength={500}
                onChange={(e) => setUrl(e.target.value)}
                aria-invalid={url.trim() !== '' && urlErr !== null}
              />
              {url.trim() && urlErr ? <span className="text-red">{urlErr}</span> : null}
            </label>
            {credential ? (
              <div className="grid grid-cols-2 gap-2 max-md:grid-cols-1">
                <label className="flex min-w-0 flex-col gap-1 text-[12px] text-tx2">
                  Credential header
                  <input
                    className={`${field} font-mono`}
                    value={header}
                    maxLength={100}
                    onChange={(e) => setHeader(e.target.value)}
                    aria-invalid={headerErr !== null}
                  />
                  {headerErr ? <span className="text-red">{headerErr}</span> : null}
                </label>
                <label className="flex min-w-0 flex-col gap-1 text-[12px] text-tx2">
                  Prefix
                  <input
                    className={`${field} font-mono`}
                    value={prefix}
                    placeholder="(none)"
                    maxLength={40}
                    onChange={(e) => setPrefix(e.target.value)}
                    aria-invalid={prefixErr !== null}
                  />
                  {prefixErr ? <span className="text-red">{prefixErr}</span> : null}
                </label>
              </div>
            ) : null}
          </>
        )}
        <fieldset className="flex flex-col gap-1 text-[12px] text-tx2">
          <legend className="mb-1">Run modes</legend>
          <div className="flex flex-wrap gap-1.5">
            {/* Session modes only: research and design tasks run as dev runs (VM-1903). */}
            {SESSION_MODES.map((m) => {
              const checked = modes.includes(m);
              return (
                <label
                  key={m}
                  className={`flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[13px] max-md:h-11 ${
                    checked ? 'border-ac bg-s2 text-tx' : 'border-bd bg-s1 text-tx2'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) =>
                      setModes((ms) =>
                        e.target.checked
                          ? SESSION_MODES.filter((x) => x === m || ms.includes(x))
                          : ms.filter((x) => x !== m),
                      )
                    }
                  />
                  {m}
                </label>
              );
            })}
          </div>
          {modes.length === 0 ? <span>No mode gets it: runs do not see the server.</span> : null}
        </fieldset>
        <label className="flex flex-col gap-1 text-[12px] text-tx2">
          Tool allowlist
          <textarea
            className="min-h-[72px] w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 py-1.5 font-mono text-[13px] text-tx placeholder:text-tx3 hover:border-tx3"
            value={tools}
            placeholder="Empty = every tool. One per line or comma-separated."
            onChange={(e) => setTools(e.target.value)}
            aria-invalid={toolsErr !== null}
          />
          {toolsErr ? <span className="text-red">{toolsErr}</span> : null}
        </label>
        <label className="flex items-start gap-2 text-[13px] text-tx max-md:min-h-11">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={writeTools}
            onChange={(e) => setWriteTools(e.target.checked)}
          />
          <span className="min-w-0">
            Write tools
            <span className="block text-[12px] text-tx3">
              Off: only tools the server marks read-only. On: also the others, for runs whose permissions allow writes.
            </span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-[13px] text-tx max-md:min-h-11">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={trustedAnswers}
            onChange={(e) => setTrustedAnswers(e.target.checked)}
            data-testid="mcp-trusted-answers"
          />
          <span className="min-w-0">
            Trust its answers
            <span className="block text-[12px] text-tx3">
              Off: answers are untrusted input, so a run that called its tools waits for your review before its branch
              is merged. On: such runs merge as usual.
            </span>
          </span>
        </label>
        {save.error ? (
          <ErrorLine className="text-[13px] [overflow-wrap:anywhere]">{errorMessage(save.error)}</ErrorLine>
        ) : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
