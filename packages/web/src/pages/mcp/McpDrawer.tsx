/**
 * MCP edit drawer (task 138, DESIGN "edit drawer"): name, scope, providers, transport segmented stdio/http/sse (stdio:
 * install kind/package/version, command, args, env; http/sse: URL, headers), a `SecretPicker` that inserts
 * `{{secret:NAME}}` (plain secrets are refused by the master), tool allowlist, default modes, enable; Check per node
 * with tools and tokens, Install for node-installable servers, Delete for custom ones. A built-in server
 * shows its command, package and version as text over the fields that can be changed (VM-2801).
 */
import { EntityLink } from '../../ui/EntityLink.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Job, JobAccepted, McpCheck, McpCheckList, McpServer, Secret } from '@vibem/shared';
import { KeyRound, Trash2, X } from 'lucide-react';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { isTopModal, useModal } from '../../ui/useModal.js';
import { ApiError, api, errorMessage } from '../../lib/api.js';
import { readSecrets } from '../../lib/secrets.js';
import { openClean } from '../../lib/openClean.js';
import { ago } from '../../ui/format.js';
import { ErrorLine, Note, Pill, toneVar } from '../../ui/kit.js';
import { useProjects } from '../../ui/projects.js';
import { useNodesQuery } from '../../ui/nodeDown.js';
import { Button, Dialog, INPUT, Segmented } from '../controls.js';
import { useDiscardGuard } from '../DiscardGuard.js';
import { SECRETS_KEY } from '../settings/GlobalSettings.js';
import { SecretField } from '../../ui/SecretField.js';
import { jobKey } from '../JobsPage.js';
import { ActionNote } from '../tools/ActionNote.js';
import { fromError, fromMcpChecks, type ConnectionResult } from '../../ui/connectionTest.js';
import { ConnectionResultView, TestConnection, type ConnectionTestState } from '../../ui/TestConnection.js';
import {
  createBody,
  formProblems,
  hiddenInstall,
  installFailures,
  INSTALL_KINDS,
  MCP_KEY,
  mcpChecksKey,
  notCheckable,
  mcpForm,
  mcpKind,
  patchBody,
  PROVIDERS,
  secretRefs,
  tokensShort,
  tokenTone,
  TRANSPORTS,
  WORK_MODES,
  type McpForm,
  addPending,
  draftProblem,
  draftSecret,
  type PendingSecret,
  type SecretDraft,
  withDraft,
} from './model.js';
import { DrawerFrame } from '../../ui/frames.js';

/** Disabled fields get a muted surface and text: opacity alone looked editable in dark (VM-422). */
/** Inputs sit on `--s1` like every dialog (the shared `INPUT`; on `--bg` placeholders read like values, VM-735). */
const input = `${INPUT} disabled:cursor-not-allowed disabled:bg-s2 disabled:text-tx3`;
const area =
  'w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 py-2 font-mono text-[12px] text-tx placeholder:text-tx3 hover:border-tx3 disabled:cursor-not-allowed disabled:bg-s2 disabled:text-tx3 disabled:opacity-60';

function Labeled({
  label,
  hint,
  children,
  group = false,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
  group?: boolean;
}) {
  const Tag = group ? 'div' : 'label';
  return (
    <Tag className="flex min-w-0 flex-col gap-1">
      <span className="text-[12px] text-tx3">{label}</span>
      {children}
      {hint ? <span className="text-[11px] text-tx3">{hint}</span> : null}
    </Tag>
  );
}

export function McpDrawer({ server, onClose }: { server: McpServer | null; onClose: () => void }) {
  const qc = useQueryClient();
  const creating = server === null;
  const [form, setForm] = useState<McpForm>(() => mcpForm(server ?? undefined));
  const [draft, setDraft] = useState<SecretDraft | null>(null);
  const [removing, setRemoving] = useState(false);
  const set = <K extends keyof McpForm>(k: K, v: McpForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  const projects = useProjects();
  const secrets = useQuery({
    queryKey: SECRETS_KEY,
    queryFn: readSecrets,
  });
  const checks = useQuery({
    queryKey: mcpChecksKey(server?.name ?? ''),
    queryFn: () => api.ops.getMcpChecks({ params: { name: server!.name } }) as Promise<McpCheckList>,
    enabled: !creating,
  });
  // The stored server is checked right after save (VM-2186, Test connection: test after save) instead of staying
  // "unchecked"; a failure stays in the drawer.
  const [afterSave, setAfterSave] = useState<{ name: string; result: ConnectionResult } | null>(null);
  const modalRoot = useRef<HTMLElement>(null);
  // Focus in, Tab kept inside, the page behind inert, focus back on close (VM-2052).
  useModal(modalRoot, { onBack: () => requestClose() });
  const done = () => void qc.invalidateQueries({ queryKey: MCP_KEY });
  // The secret being typed counts too (VM-2587); one for the other transport's field is not on screen.
  const shownDraft = draft?.field === (form.transport === 'stdio' ? 'env' : 'headers') ? draft : null;
  const unfinished = draftProblem(shownDraft);
  const full = withDraft(form, shownDraft);
  const patch = server ? patchBody(full, server) : {};
  // Saved, or saved with a failed check (`afterSave`): nothing is lost by closing (VM-2585).
  const { requestClose, question } = useDiscardGuard({
    dirty:
      !afterSave &&
      (unfinished !== null ||
        (server ? Object.keys(patch).length > 0 : JSON.stringify(full) !== JSON.stringify(mcpForm()))),
    what: server ? `changes to ${server.name}` : 'the new MCP server',
    onClose,
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && isTopModal(modalRoot.current) && requestClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [requestClose]);
  // No node connected (VM-2098): the master would refuse the check (409), so the button says so up front instead.
  const nodes = useNodesQuery();
  const noNode = !!nodes.data && nodes.data.every((n) => n.connected_at === null);
  const save = useMutation({
    mutationFn: async () => {
      const saved = (
        server
          ? await api.ops.patchMcp(
              { params: { name: server.name }, body: patch as never },
              { ifVersion: server.version },
            )
          : await api.ops.createMcp({ body: createBody(full) as never })
      ) as McpServer;
      if (noNode || !saved.enabled) return { name: saved.name, test: null };
      const test = await api.ops
        .checkMcp({ params: { name: saved.name }, body: {} })
        .then((r) => {
          qc.setQueryData(mcpChecksKey(saved.name), r);
          return fromMcpChecks(r as McpCheckList);
        })
        // No node to check on right now (409/503): not a problem of the server, it stays "not checked yet".
        .catch((err: unknown) =>
          err instanceof ApiError && (err.status === 409 || err.status === 503) ? null : fromError(errorMessage(err)),
        );
      return { name: saved.name, test };
    },
    onSuccess: ({ name, test }) => {
      done();
      void qc.invalidateQueries({ queryKey: SECRETS_KEY }); // pasted secrets were created or rotated
      if (test && !test.ok) setAfterSave({ name, result: test });
      else onClose();
    },
  });
  const check = useMutation({
    mutationFn: () => api.ops.checkMcp({ params: { name: server!.name }, body: {} }) as Promise<McpCheckList>,
    onSuccess: (r) => qc.setQueryData(mcpChecksKey(r.name), r),
  });
  const checkResult = check.error
    ? fromError(errorMessage(check.error))
    : checks.data?.checks.length
      ? fromMcpChecks(checks.data)
      : null;
  const checkState: ConnectionTestState = {
    test: () => check.mutate(),
    pending: check.isPending,
    result: checkResult,
    stale: false,
    failed: checkResult !== null && !checkResult.ok && !checkResult.not_tested,
    show: () => undefined,
  };
  const install = useMutation({
    mutationFn: () => api.ops.installMcp({ params: { name: server!.name }, body: {} }) as Promise<JobAccepted>,
  });
  const installable = !!server?.install && ['npx', 'uvx', 'pip', 'binary'].includes(server.install.kind);
  const [deleteSecrets, setDeleteSecrets] = useState(true);
  // Secrets auto-created for this server that nothing else uses (inline secrets, task VM-67): offered for deletion.
  const owned = server ? ownedSecrets(server.name, secrets.data) : [];
  const del = useMutation({
    mutationFn: () =>
      api.ops.deleteMcp(
        {
          params: { name: server!.name },
          ...(owned.length && deleteSecrets ? { query: { delete_secret: true } } : {}),
        },
        { ifVersion: server!.version },
      ),
    onSuccess: () => {
      done();
      void qc.invalidateQueries({ queryKey: SECRETS_KEY });
      onClose();
    },
  });
  const problems = [...formProblems(form, creating), ...(unfinished ? [unfinished] : [])];
  const dirty = creating || Object.keys(patch).length > 0;
  const locked = !!server?.builtin;
  const stdio = form.transport === 'stdio';
  const missing = secretRefs([...form.env.split('\n'), ...form.headers.split('\n')]).filter(
    (n) => secrets.data && !secrets.data.some((s) => s.name === n),
  );
  const insertSecret = (field: 'env' | 'headers', name: string) => {
    if (!name) return;
    const ref = `{{secret:${name}}}`;
    set(
      field,
      form[field]
        ? `${form[field].replace(/\n$/, '')}\n${field === 'env' ? `${name}=${ref}` : `Authorization: Bearer ${ref}`}`
        : field === 'env'
          ? `${name}=${ref}`
          : `Authorization: Bearer ${ref}`,
    );
  };
  const saveError = save.error
    ? save.error instanceof ApiError && Array.isArray(save.error.details)
      ? (save.error.details as { path?: string; message?: string }[])
          .map((d) => `${String(d.path ?? '').replace(/^body\.?/, '') || 'body'}: ${d.message ?? ''}`)
          .join(' · ') || errorMessage(save.error)
      : errorMessage(save.error)
    : null;

  return (
    <DrawerFrame
      ref={modalRoot}
      data-edit-scope
      role="dialog"
      aria-modal="true"
      aria-label={creating ? 'Add MCP server' : `MCP server ${server.name}`}
      title={creating ? 'New MCP server' : server.name}
      aside={server ? <Pill tone={mcpKind(server).tone}>{mcpKind(server).label}</Pill> : null}
      onClose={requestClose}
    >
      <form
        className="flex min-h-0 flex-1 flex-col"
        onSubmit={(e) => {
          e.preventDefault();
          if (!problems.length && dirty) save.mutate();
        }}
      >
        {afterSave ? (
          <>
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3 text-[13px] text-tx2">
              <p>
                {`${afterSave.name} is saved, but the check right after save failed. Runs that enable it start without its tools until it passes; open it again to fix the command, env or headers.`}
              </p>
              <ConnectionResultView result={afterSave.result} />
              <McpCheckRows checks={qc.getQueryData<McpCheckList>(mcpChecksKey(afterSave.name))?.checks ?? []} />
            </div>
            <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-bd px-4 py-2.5">
              <Button kind="primary" onClick={onClose}>
                Done
              </Button>
            </footer>
          </>
        ) : (
          <>
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
              {locked ? (
                <BuiltinFacts server={server} />
              ) : (
                <>
                  <Labeled
                    label="Name"
                    hint={
                      creating
                        ? 'Tools appear as mcp__<name>__<tool>.'
                        : form.name.trim() !== server.name
                          ? `Renaming: projects and modes that enable ${server.name} follow; the old name keeps working in the CLI. Tools become mcp__${form.name.trim() || '<name>'}__<tool>.`
                          : 'Tools appear as mcp__<name>__<tool>. Renaming updates the projects and modes that enable it.'
                    }
                  >
                    <input
                      aria-label="Server name"
                      value={form.name}
                      onChange={(e) => set('name', e.target.value)}
                      placeholder="linear"
                      className={`${input} font-mono`}
                      autoFocus={creating}
                    />
                  </Labeled>
                  <Labeled label="Scope">
                    <select
                      aria-label="Scope"
                      value={form.project}
                      disabled={!creating}
                      onChange={(e) => set('project', e.target.value)}
                      className={input}
                    >
                      <option value="">All projects (global)</option>
                      {(projects.data ?? []).map((p) => (
                        <option key={p.id} value={p.id}>
                          {`Only ${p.name}`}
                        </option>
                      ))}
                    </select>
                  </Labeled>
                </>
              )}
              <Labeled label="Description">
                <input
                  aria-label="Description"
                  value={form.description}
                  onChange={(e) => set('description', e.target.value)}
                  className={input}
                />
              </Labeled>
              <Labeled label="Providers" group>
                <div className="flex gap-3" role="group" aria-label="Providers">
                  {PROVIDERS.map((p) => (
                    <label key={p} className="flex items-center gap-1.5 text-[13px]">
                      <input
                        type="checkbox"
                        checked={form.providers.includes(p)}
                        onChange={(e) =>
                          set(
                            'providers',
                            e.target.checked ? [...form.providers, p] : form.providers.filter((x) => x !== p),
                          )
                        }
                      />
                      {p}
                    </label>
                  ))}
                </div>
              </Labeled>
              {locked ? null : (
                <Labeled label="Transport" group>
                  <Segmented
                    label="Transport"
                    value={form.transport}
                    options={TRANSPORTS}
                    onChange={(v) => set('transport', v)}
                  />
                </Labeled>
              )}
              {stdio ? (
                <>
                  {locked ? null : (
                    <>
                      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-2">
                        <Labeled label="Install">
                          <select
                            aria-label="Install kind"
                            value={form.installKind}
                            onChange={(e) => set('installKind', e.target.value as McpForm['installKind'])}
                            className={input}
                          >
                            <option value="">none</option>
                            {INSTALL_KINDS.map((k) => (
                              <option key={k} value={k}>
                                {k}
                              </option>
                            ))}
                          </select>
                        </Labeled>
                        <Labeled label="Version">
                          <input
                            aria-label="Install version"
                            value={form.installVersion}
                            disabled={!form.installKind || form.installKind === 'preinstalled'}
                            onChange={(e) => set('installVersion', e.target.value)}
                            placeholder="1.2.3"
                            className={`${input} font-mono`}
                          />
                        </Labeled>
                        <div className="col-span-full">
                          <Labeled label="Package">
                            <input
                              aria-label="Install package"
                              value={form.installPackage}
                              disabled={!form.installKind || form.installKind === 'preinstalled'}
                              onChange={(e) => set('installPackage', e.target.value)}
                              placeholder="@scope/server"
                              title={form.installPackage || undefined}
                              className={`${input} font-mono`}
                            />
                          </Labeled>
                        </div>
                      </div>
                      {form.installStored?.kind === form.installKind &&
                      Object.keys(hiddenInstall(form.installStored)).length ? (
                        <p className="text-[11px] [overflow-wrap:anywhere] text-tx3">
                          {`Kept as stored: ${Object.keys(hiddenInstall(form.installStored)).join(', ')}.`}
                          {form.installStored.sha256 &&
                          (form.installVersion.trim() !== (form.installStored.version ?? '') ||
                            form.installPackage.trim() !== (form.installStored.package ?? ''))
                            ? ' The sha256 is of the stored version: another version or package fails its check until the sha256 is changed too (PATCH /mcp in the API).'
                            : null}
                        </p>
                      ) : null}
                      <Labeled label="Command">
                        <input
                          aria-label="Command"
                          value={form.command}
                          onChange={(e) => set('command', e.target.value)}
                          placeholder="npx"
                          className={`${input} font-mono`}
                        />
                      </Labeled>
                      <Labeled
                        label="Arguments"
                        hint={'One per line; with a line break or empty as a JSON string: "a\\nb", "".'}
                      >
                        <textarea
                          aria-label="Arguments"
                          value={form.args}
                          rows={Math.min(6, Math.max(2, form.args.split('\n').length))}
                          spellCheck={false}
                          autoCorrect="off"
                          autoCapitalize="off"
                          onChange={(e) => set('args', e.target.value)}
                          className={area}
                        />
                      </Labeled>
                    </>
                  )}
                  <PairsField
                    label="Environment"
                    hint="KEY=value per line; values: literal, ${RUN_ENV} or {{secret:NAME}} from the vault."
                    value={form.env}
                    onChange={(v) => set('env', v)}
                    secrets={secrets.data ?? []}
                    onPick={(n) => insertSecret('env', n)}
                  />
                  <PasteSecret
                    field="env"
                    server={form.name || server?.name || ''}
                    pending={form.pending}
                    onChange={(p) => set('pending', p)}
                    draft={shownDraft}
                    onDraft={setDraft}
                  />
                </>
              ) : (
                <>
                  {locked ? null : (
                    <Labeled label="URL">
                      <input
                        aria-label="URL"
                        value={form.url}
                        onChange={(e) => set('url', e.target.value)}
                        placeholder="https://mcp.example.com/mcp"
                        className={`${input} font-mono`}
                      />
                    </Labeled>
                  )}
                  <PairsField
                    label="Headers"
                    hint="Name: value per line; put tokens in the vault: Authorization: Bearer {{secret:NAME}}."
                    value={form.headers}
                    onChange={(v) => set('headers', v)}
                    secrets={secrets.data ?? []}
                    onPick={(n) => insertSecret('headers', n)}
                  />
                  <PasteSecret
                    field="headers"
                    server={form.name || server?.name || ''}
                    pending={form.pending}
                    onChange={(p) => set('pending', p)}
                    draft={shownDraft}
                    onDraft={setDraft}
                  />
                </>
              )}
              {missing.length ? <Note tone="red">{`Not in the vault: ${missing.join(', ')}`}</Note> : null}
              <Labeled
                label="Tool allowlist"
                hint="Comma separated; empty exposes every tool (more context per session)."
              >
                <input
                  aria-label="Tool allowlist"
                  value={form.allowlist}
                  onChange={(e) => set('allowlist', e.target.value)}
                  placeholder="search, fetch"
                  className={`${input} font-mono`}
                />
              </Labeled>
              <Labeled
                label="Default modes"
                hint="Suggested for new projects; each project switches modes itself."
                group
              >
                <div className="flex gap-3" role="group" aria-label="Default modes">
                  {WORK_MODES.map((m) => (
                    <label key={m} className="flex items-center gap-1.5 text-[13px]">
                      <input
                        type="checkbox"
                        checked={form.modes.includes(m)}
                        onChange={(e) =>
                          set('modes', e.target.checked ? [...form.modes, m] : form.modes.filter((x) => x !== m))
                        }
                      />
                      {m}
                    </label>
                  ))}
                </div>
              </Labeled>
              <label className="flex items-center gap-2 text-[13px]">
                <input type="checkbox" checked={form.enabled} onChange={(e) => set('enabled', e.target.checked)} />
                Enabled
              </label>
              {server ? (
                <section aria-label="Checks" className="flex flex-col gap-2 rounded-md border border-bd p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="flex-1 text-[13px] font-[650]">Check</span>
                    {installable ? (
                      <Button
                        onClick={() => install.mutate()}
                        disabled={noNode || install.isPending}
                        {...(noNode ? { title: 'No node is connected: an install runs on the connected nodes.' } : {})}
                      >
                        {install.isPending ? 'Queuing…' : 'Install on nodes'}
                      </Button>
                    ) : null}
                  </div>
                  {install.data ? <McpInstallNote jobId={install.data.job_id} /> : null}
                  <TestConnection
                    state={checkState}
                    label="Check now"
                    again="Check again"
                    pills={false}
                    hint="Starts the server on every connected node and lists its tools."
                    disabled={noNode}
                    disabledReason={`No node is connected: ${installable ? 'installs and checks run' : 'a check runs'} on a connected node.`}
                  >
                    <McpCheckRows checks={checks.data?.checks ?? []} />
                  </TestConnection>
                  {install.error ? <ErrorLine className="text-[12px]">{errorMessage(install.error)}</ErrorLine> : null}
                </section>
              ) : null}
            </div>
            <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-bd px-4 py-2.5">
              {server && !server.builtin ? (
                <Button
                  kind="danger"
                  label={`Delete ${server.name}`}
                  onClick={() => {
                    openClean(del);
                    setRemoving(true);
                  }}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </Button>
              ) : null}
              <span className="min-w-0 flex-1 text-[12px]">
                {saveError ? (
                  <span className="text-red">{saveError}</span>
                ) : problems.length ? (
                  <span className="text-tx3">{problems[0]}</span>
                ) : null}
              </span>
              <Button onClick={requestClose}>Cancel</Button>
              <Button type="submit" kind="primary" disabled={!dirty || problems.length > 0 || save.isPending}>
                {save.isPending ? 'Saving…' : creating ? 'Add server' : 'Save'}
              </Button>
            </footer>
          </>
        )}
      </form>
      {removing && server ? (
        <Dialog
          title={`Delete ${server.name}?`}
          onClose={() => setRemoving(false)}
          actions={
            <>
              <Button onClick={() => setRemoving(false)}>Cancel</Button>
              <Button kind="danger" disabled={del.isPending} onClick={() => del.mutate()}>
                Delete
              </Button>
            </>
          }
        >
          <p>Projects that enable it in a mode report it as missing until you add it again.</p>
          {owned.length ? (
            <label className="mt-3 flex items-start gap-2 text-[13px]">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={deleteSecrets}
                onChange={(e) => setDeleteSecrets(e.target.checked)}
              />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {`Also delete ${owned.length === 1 ? 'its secret' : 'its secrets'} `}
                <span className="font-mono">{owned.join(', ')}</span> from the vault (created from pasted values;
                nothing else uses {owned.length === 1 ? 'it' : 'them'})
              </span>
            </label>
          ) : null}
          {del.error ? <ErrorLine className="mt-2">{errorMessage(del.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
      {question}
    </DrawerFrame>
  );
}

/** What comes with VibeMachine and cannot be changed, as text (VM-2801). */
function BuiltinFacts({ server: s }: { server: McpServer }) {
  const facts: [string, string | null | undefined][] = [
    s.transport === 'stdio' ? ['Command', [s.command, ...s.args].filter(Boolean).join(' ')] : ['URL', s.url],
    ['Package', s.install?.package],
    ['Version', s.install?.version],
  ];
  return (
    <section aria-label="Comes with VibeMachine" className="flex flex-col gap-1.5 text-[12px]">
      <p className="text-tx3">Comes with VibeMachine. The fields below can be changed.</p>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        {facts.map(([label, value]) =>
          value ? (
            <Fragment key={label}>
              <dt className="text-tx3">{label}</dt>
              <dd className="font-mono [overflow-wrap:anywhere] text-tx2">{value}</dd>
            </Fragment>
          ) : null,
        )}
      </dl>
    </section>
  );
}

/**
 * What became of "Install on nodes" (VM-2726): the job followed to its end with a link to it, and the nodes that failed
 * in an install that worked on others. The install checks the server on each node, so the checks are read again.
 */
export function McpInstallNote({ jobId }: { jobId: string }) {
  const qc = useQueryClient();
  // `ActionNote` polls the job; this reads the same entry.
  const { data: job } = useQuery({
    queryKey: jobKey(jobId),
    queryFn: () => api.ops.getJob({ params: { id: jobId } }) as Promise<Job>,
  });
  const ended = !!job?.ended_at;
  useEffect(() => {
    if (ended) void qc.invalidateQueries({ queryKey: ['mcp'] });
  }, [ended, qc]);
  const failures = job ? installFailures(job) : [];
  return (
    <div className="flex flex-col gap-1">
      <ActionNote result={{ what: 'Install', jobs: [jobId] }} />
      {failures.map((f) => (
        <ErrorLine key={f.node} className="text-[12px] [overflow-wrap:anywhere]">
          {`${f.node}: ${f.error}`}
        </ErrorLine>
      ))}
    </div>
  );
}

/** The latest check per node: its tools and token cost, or the error (under the shared result line, VM-2186). */
function McpCheckRows({ checks }: { checks: readonly McpCheck[] }) {
  if (!checks.length) return null;
  return (
    <ul className="flex flex-col gap-2">
      {checks.map((c) => (
        <li key={c.node_id} className="flex flex-col gap-0.5 text-[12px]">
          <span className="flex flex-wrap items-center gap-2">
            <Pill tone={c.ok ? 'green' : notCheckable(c) ? 'gray' : 'red'}>
              {c.ok ? 'ok' : notCheckable(c) ? 'not checkable' : 'failed'}
            </Pill>
            <EntityLink to={{ kind: 'node', id: c.node_id }} className="font-mono">
              {c.node_name}
            </EntityLink>
            {c.ok ? (
              <span style={{ color: toneVar(tokenTone(c.schema_tokens)) }} className="font-mono">
                {`${c.tools.length} tools · ~${tokensShort(c.schema_tokens)} tokens`}
              </span>
            ) : null}
            <span className="text-tx3">{ago(c.checked_at)}</span>
          </span>
          {c.error ? (
            <span className={`[overflow-wrap:anywhere] ${notCheckable(c) ? 'text-tx3' : 'text-red'}`}>{c.error}</span>
          ) : null}
          {c.ok && c.tools.length ? (
            <span className="font-mono text-[11px] [overflow-wrap:anywhere] text-tx2">{c.tools.join(', ')}</span>
          ) : null}
          {c.skipped_env.length ? (
            <span className="text-tx3">{`Left out of the check: ${c.skipped_env.join(', ')}`}</span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** A KEY/value textarea with a vault secret picker that appends a `{{secret:NAME}}` line. */
function PairsField({
  label,
  hint,
  value,
  onChange,
  secrets,
  onPick,
}: {
  label: string;
  hint: string;
  value: string;
  onChange: (v: string) => void;
  secrets: readonly Secret[];
  onPick: (name: string) => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex items-center gap-2">
        <span className="flex-1 text-[12px] text-tx3">{label}</span>
        <label className="flex items-center gap-1 text-[12px] text-tx3">
          <KeyRound size={12} aria-hidden="true" />
          <select
            aria-label={`Insert a vault secret into ${label}`}
            value=""
            onChange={(e) => onPick(e.target.value)}
            className="h-7 max-w-[180px] rounded-md border border-bd bg-s1 px-1.5 text-[12px] text-tx max-md:h-10"
          >
            <option value="">Insert secret…</option>
            {secrets
              .filter((s) => !s.name.toUpperCase().startsWith('VIBEM_DEPLOY_KEY_'))
              .map((s) => (
                <option key={s.name} value={s.name}>
                  {s.name}
                </option>
              ))}
          </select>
        </label>
      </div>
      <textarea
        aria-label={label}
        value={value}
        rows={Math.min(8, Math.max(2, value.split('\n').length + 1))}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        onChange={(e) => onChange(e.target.value)}
        className={area}
      />
      <span className="text-[11px] text-tx3">{hint}</span>
    </div>
  );
}

/** Vault secrets auto-created for MCP server `name` that no other user references. */
export function ownedSecrets(name: string, secrets: readonly Secret[] | undefined): string[] {
  return (secrets ?? [])
    .filter(
      (s) =>
        s.created_for === `mcp_server:${name}` &&
        (s.used_by ?? []).every((u) => u.kind === 'mcp_server' && u.id === name),
    )
    .map((s) => s.name);
}

/**
 * "Add a secret" for env vars / headers (inline secrets, task VM-67): a name plus the shared SecretField — paste the
 * value (stored in the vault as `MCP_<SERVER>_<KEY>` on save) or pick an existing secret. Pending entries are listed
 * until the drawer is saved, and a complete draft is saved with them (VM-2587); for a header, paste e.g. `Bearer <token>` (the scheme stays in the header).
 */
function PasteSecret({
  field,
  server,
  pending,
  onChange,
  draft,
  onDraft,
}: {
  field: 'env' | 'headers';
  server: string;
  pending: readonly PendingSecret[];
  onChange: (p: PendingSecret[]) => void;
  /** The secret being typed; null = closed. */
  draft: SecretDraft | null;
  onDraft: (d: SecretDraft | null) => void;
}) {
  const mine = pending.filter((p) => p.field === field);
  const ready = draftSecret(draft);
  const add = () => {
    if (!ready) return;
    onChange(addPending(pending, ready));
    onDraft(null);
  };
  const label = field === 'env' ? 'environment variable' : 'header';
  const autoName = (k: string) =>
    `MCP_${server}_${k}`
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/_+$/, '');
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {mine.length ? (
        <ul className="flex flex-col gap-1" aria-label={`Secret ${label}s to store`}>
          {mine.map((p) => (
            <li
              key={p.key}
              className="flex min-w-0 items-center gap-2 rounded-md border border-bd bg-s1 px-2 py-1 text-[12px]"
            >
              <KeyRound size={12} className="shrink-0 text-tx3" aria-hidden="true" />
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <span className="font-mono">{p.key}</span>
                <span className="text-tx3">
                  {'value' in p.input
                    ? ` · pasted value, stored in the vault on save as ${autoName(p.key)}`
                    : ` · vault secret ${p.input.secret}`}
                </span>
              </span>
              <button
                type="button"
                aria-label={`Remove ${p.key}`}
                className="text-tx3 hover:text-tx"
                onClick={() => onChange(pending.filter((q) => q !== p))}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {draft ? (
        <div className="flex min-w-0 flex-col gap-2 rounded-md border border-bd p-2">
          <label className="flex min-w-0 flex-col gap-1 text-[12px] text-tx3">
            {field === 'env' ? 'Variable name' : 'Header name'}
            <input
              aria-label={`Secret ${label} name`}
              value={draft.key}
              onChange={(e) => onDraft({ ...draft, key: e.target.value })}
              placeholder={field === 'env' ? 'API_KEY' : 'Authorization'}
              spellCheck={false}
              className={`${input} font-mono`}
            />
          </label>
          <SecretField
            label="Secret"
            value={draft.value}
            onChange={(value) => onDraft({ ...draft, value })}
            placeholder={field === 'env' ? 'Paste the value' : 'Paste e.g. Bearer <token>'}
          />
          <span className="flex justify-end gap-1.5">
            <Button onClick={() => onDraft(null)}>Cancel</Button>
            <Button kind="primary" disabled={!ready} onClick={add}>
              {`Add ${label}`}
            </Button>
          </span>
        </div>
      ) : (
        <span>
          <Button onClick={() => onDraft({ field, key: '', value: null })}>
            <KeyRound size={13} aria-hidden="true" />
            {field === 'env' ? 'Add a secret variable' : 'Add a secret header'}
          </Button>
        </span>
      )}
    </div>
  );
}
