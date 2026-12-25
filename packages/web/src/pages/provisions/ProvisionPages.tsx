/**
 * Provisioning (SPEC §17.36, task 512): machines running the probe and their provisioning sessions on the Nodes page
 * (`ProvisionsCard`), and a session at `/nodes/provisions/:id` (`ProvisionDetail`) — the probe's inventory, the
 * agent's plan with why/changes and danger badges per step, owner approval of the plan (dangerous steps opt-in, each
 * on its own), rejection with a note, step progress, the report, and the agent's live transcript with a message box
 * under it (task VM-202): the owner answers the agent's questions, delivered as the session's input.
 *
 * Queries are keyed `['provisions', …]`; `provision.*` and `probe.*` live events refresh them.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  MessageAttachment,
  Probe,
  ProbeRemoved,
  ProbeInventory,
  ProvisionDanger,
  ProvisionSession,
  ProvisionSessionDetail,
  ProvisionStep,
} from '@vibem/shared';
import { ArrowLeft, ExternalLink, ShieldAlert } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api, ApiError, isNotFound } from '../../lib/api.js';
import { openClean } from '../../lib/openClean.js';
import { RunTranscript } from '../../transcript/Transcript.js';
import { useComposerAttachments } from '../../ui/Attachments.js';
import { Composer } from '../../ui/Composer.js';
import { draftSent, useDraft } from '../../ui/drafts.js';
import { ago } from '../../ui/format.js';
import { forceableOf, StartAnyway } from '../../ui/StartAnyway.js';
import {
  Card,
  CardHeader,
  ErrorLine,
  LoadError,
  Note,
  Pill,
  RefreshError,
  type Tone,
  QueryLoadError,
  QueryRefreshError,
} from '../../ui/kit.js';
import { ROW, RowLink, rowProps } from '../../ui/rowlink.js';
import { Button, ConfirmDialog, Dialog } from '../controls.js';
import { INPUT_FIT } from '../../ui/fields.js';
import { addNodeLabel } from '../../ui/runRefusal.js';
import { ExpertOnly, plainTerm, useCatalogText, useKitMode, useErrorText } from '../../ui/simple.js';

export const PROVISION_KEYS = {
  sessions: ['provisions', 'list'] as const,
  probes: ['provisions', 'probes'] as const,
  detail: (id: string) => ['provisions', 'detail', id] as const,
};

const ENDED = new Set(['done', 'failed', 'cancelled']);

// ── Pure helpers ──────────────────────────────────────────────────────────────────────────────────────────────────

/** Tone of a provisioning session or step status. */
export function provisionTone(status: string): Tone {
  switch (status) {
    case 'done':
      return 'green';
    case 'failed':
      return 'red';
    case 'awaiting_approval':
      return 'yellow';
    case 'executing':
    case 'joining':
    case 'running':
      return 'blue';
    case 'approved':
      return 'teal';
    default:
      return 'gray';
  }
}

/**
 * The agent's state as a pill (task VM-185), shown while the session is open: working (blue), waiting for an answer
 * (yellow), idle (gray, a message wakes it), ended (red: Start the agent), starting (gray). null = nothing to show.
 */
export function agentPill(
  session: Pick<ProvisionSession, 'status' | 'agent'>,
): { label: string; tone: Tone; title: string } | null {
  const a = session.agent;
  if (!a || ENDED.has(session.status)) return null;
  switch (a.state) {
    case 'starting':
      return { label: 'Agent starting', tone: 'gray', title: `run ${a.run_status}` };
    case 'working':
      return { label: 'Agent working', tone: 'blue', title: 'the agent is in a turn' };
    case 'waiting':
      return { label: 'Agent waiting', tone: 'yellow', title: 'its turn ended: it waits for your answer or approval' };
    case 'idle':
      return { label: 'Agent idle', tone: 'gray', title: 'let go after its idle time; a message wakes it' };
    default:
      return { label: 'Agent ended', tone: 'red', title: `its run ended (${a.run_status}): start the agent again` };
  }
}

function AgentPill({ session }: { session: Pick<ProvisionSession, 'status' | 'agent'> }) {
  const p = agentPill(session);
  return p ? (
    <span title={p.title} data-testid="agent-state">
      <Pill tone={p.tone}>{p.label}</Pill>
    </span>
  ) : null;
}

export const DANGER_LABEL: Record<ProvisionDanger, string> = {
  network: 'network / SSH',
  disk: 'disks',
  kernel: 'kernel / drivers',
};

/** The plan's steps that need the owner's own approval and do not have it yet. */
export function pendingDangerous(steps: readonly ProvisionStep[]): ProvisionStep[] {
  return steps.filter((s) => s.danger.length > 0 && s.status === 'pending');
}

/** `3/5 steps done` style progress (skipped steps count as finished). */
/** Steps the owner can send back to the agent (tasks VM-204, VM-294): a failed one (Retry) or a done one (Reopen). */
export function retryable(step: Pick<ProvisionStep, 'status'>): boolean {
  return step.status === 'failed' || step.status === 'done';
}

/**
 * Steps a revised plan keeps (task VM-228): a revision proposed while the plan executed (VM-204) keeps the steps
 * already done or skipped; while it awaits approval those are the kept ones, every other step is new.
 */
export function keptSteps(status: string, steps: readonly Pick<ProvisionStep, 'id' | 'status'>[]): Set<string> {
  if (status !== 'awaiting_approval') return new Set();
  return new Set(steps.filter((s) => s.status === 'done' || s.status === 'skipped').map((s) => s.id));
}

export function stepProgress(steps: readonly ProvisionStep[]): string {
  const finished = steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;
  return `${finished}/${steps.length} steps`;
}

/** Short hardware line of an inventory: `Debian 12 · arm64 · 4 CPUs · 8 GB RAM`. */
export function hardwareLine(inv: ProbeInventory): string {
  const ram = inv.memory_mb >= 1024 ? `${Math.round(inv.memory_mb / 1024)} GB` : `${inv.memory_mb} MB`;
  return [
    `${inv.os.name || inv.os.id} ${inv.os.version}`.trim(),
    inv.arch,
    `${inv.cpu.count} CPU${inv.cpu.count === 1 ? '' : 's'}`,
    `${ram} RAM`,
  ].join(' · ');
}

// ── Data ──────────────────────────────────────────────────────────────────────────────────────────────────────────

function useSessions() {
  return useQuery({
    queryKey: PROVISION_KEYS.sessions,
    queryFn: async () => (await api.ops.listProvisions({ query: { limit: 100 } })).items as ProvisionSession[],
    refetchInterval: 30_000,
  });
}

function useProbes() {
  return useQuery({
    queryKey: PROVISION_KEYS.probes,
    queryFn: async () => (await api.ops.listProbes({ query: { limit: 100 } })).items as Probe[],
    refetchInterval: 30_000,
  });
}

function useSession(id: string) {
  return useQuery({
    queryKey: PROVISION_KEYS.detail(id),
    queryFn: () => api.ops.getProvision({ params: { id } }) as Promise<ProvisionSessionDetail>,
    refetchInterval: 15_000,
  });
}

function useInvalidate() {
  const qc = useQueryClient();
  return () => void qc.invalidateQueries({ queryKey: ['provisions'] });
}

// ── Nodes page card ───────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Machines that ran the bootstrap line (probes) with their newest session: open it, or start provisioning. Nothing
 * when there are no probes (the Nodes page explains how to add machines).
 */
export function ProvisionsCard() {
  const errorText = useErrorText();
  const probes = useProbes();
  const sessions = useSessions();
  const invalidate = useInvalidate();
  const navigate = useNavigate();
  const start = useMutation({
    mutationFn: (probeId: string) =>
      api.ops.createProvision({ body: { probe_id: probeId } }) as Promise<ProvisionSession>,
    onSuccess: (s) => {
      invalidate();
      void navigate(`/nodes/provisions/${s.id}`);
    },
  });
  const [removing, setRemoving] = useState<Probe | null>(null);
  const clear = useMutation({
    mutationFn: () => api.ops.clearProvisions({ body: {} }),
    onSuccess: () => {
      setClearing(false);
      invalidate();
    },
  });
  const [clearing, setClearing] = useState(false);
  // A failed refresh keeps the last list, with its open dialog (VM-2568).
  if (probes.error && !probes.data) return <QueryLoadError what="the machines being added" q={probes} />;
  const list = probes.data ?? [];
  const latest = (probeId: string) => (sessions.data ?? []).find((s) => s.probe_id === probeId);
  const clearable = (sessions.data ?? []).filter((s) => s.status === 'cancelled' || s.status === 'failed').length;
  return (
    <>
      {/* Outside the card: its answer says what was done on the machine, also when that was the last one (VM-2719). */}
      {removing ? <RemoveMachineDialog probe={removing} onClose={() => setRemoving(null)} /> : null}
      {list.length === 0 ? null : (
        <Card>
          <CardHeader
            title="Machines being added"
            right={
              <span className="flex items-center gap-3">
                {clearable ? (
                  <button
                    type="button"
                    className="text-[12px] text-blue hover:underline disabled:opacity-50"
                    onClick={() => {
                      clear.reset();
                      setClearing(true);
                    }}
                    title="Delete the cancelled and failed provisioning sessions"
                  >
                    Clear {clearable} ended
                  </button>
                ) : null}
                <span className="font-mono">{list.length}</span>
              </span>
            }
          />
          <QueryRefreshError what="the machines being added" q={probes} />
          {sessions.error && !sessions.data ? (
            <LoadError
              what="the provisioning sessions"
              error={sessions.error}
              retrying={sessions.isFetching}
              onRetry={() => void sessions.refetch()}
            />
          ) : null}
          {start.error ? <Note tone="red">{errorText(start.error)}</Note> : null}
          {clearing ? (
            <ConfirmDialog
              title="Delete ended sessions?"
              action="Delete"
              pending={clear.isPending}
              error={clear.error}
              onConfirm={() => clear.mutate()}
              onClose={() => setClearing(false)}
            >
              {`The records of ${clearable === 1 ? '1 cancelled or failed provisioning session' : `${clearable} cancelled and failed provisioning sessions`} are deleted for good, with their plans and reports.`}
            </ConfirmDialog>
          ) : null}
          <ul className="divide-y divide-bd">
            {list.map((p) => {
              const s = latest(p.id);
              const active = s && !ENDED.has(s.status);
              return (
                <li
                  key={p.id}
                  {...(s ? rowProps() : {})}
                  className={`${s ? ROW : ''} flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5 text-[13px]`}
                >
                  {/* At least ~14rem for the name: on a phone the session link and button wrap below it (task 516); at
                  most 24rem on wide screens so the pills stay next to the name, actions on the right (VM-703). */}
                  <div className="min-w-[min(100%,14rem)] flex-1 md:max-w-[24rem]">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="min-w-0 truncate font-[600]">{p.name}</span>
                      <Pill tone={p.status === 'connected' ? 'green' : 'red'}>
                        {p.status === 'connected' ? 'online' : 'offline'}
                      </Pill>
                    </div>
                    <div className="truncate text-[12px] text-tx3">
                      {p.inventory ? hardwareLine(p.inventory) : `${p.os} · ${p.arch}`} · {p.hostname}
                    </div>
                  </div>
                  {s ? (
                    <RowLink
                      to={`/nodes/provisions/${s.id}`}
                      className="flex items-center gap-2 text-[12px] text-tx2 hover:text-tx"
                      aria-label={`Provisioning session of ${p.name}`}
                    >
                      <Pill tone={provisionTone(s.status)}>{s.status.replace(/_/g, ' ')}</Pill>
                      <AgentPill session={s} />
                      {s.plan ? <span className="font-mono">{stepProgress(s.plan.steps)}</span> : null}
                      <span className="text-blue">Open</span>
                    </RowLink>
                  ) : null}
                  <span className="ml-auto flex flex-wrap items-center gap-2">
                    {/* Sessions not read (VM-2628): there may be one already, so none is offered. */}
                    {!active && sessions.data ? (
                      <Button
                        kind={s ? 'secondary' : 'primary'}
                        disabled={start.isPending || p.status !== 'connected'}
                        title={p.status !== 'connected' ? 'The probe is offline' : undefined}
                        onClick={() => start.mutate(p.id)}
                      >
                        {s ? 'Provision again' : 'Start provisioning'}
                      </Button>
                    ) : null}
                    <Button onClick={() => setRemoving(p)} label={`Remove ${p.name}`}>
                      Remove…
                    </Button>
                  </span>
                </li>
              );
            })}
          </ul>
        </Card>
      )}
    </>
  );
}

/**
 * Removing a machine being added (task VM-182): its sessions and the probe go; optionally the executed steps are rolled
 * back on the (online) machine and the probe uninstalls itself. Confirmed by typing the machine's name.
 */
function RemoveMachineDialog({ probe, onClose }: { probe: Probe; onClose: () => void }) {
  const errorText = useErrorText();
  const invalidate = useInvalidate();
  const online = probe.status === 'connected';
  const [undo, setUndo] = useState(online);
  const [typed, setTyped] = useState('');
  const remove = useMutation({
    mutationFn: () =>
      api.ops.deleteProbe({
        params: { id: probe.id },
        query: (undo ? { undo: '1' } : {}) as never,
      }) as Promise<ProbeRemoved>,
    onSuccess: invalidate,
  });
  const done = remove.data;
  return (
    <Dialog
      title={`Remove ${probe.name}`}
      onClose={onClose}
      actions={
        done ? (
          <Button kind="primary" onClick={onClose}>
            Close
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button kind="danger" disabled={typed !== probe.name || remove.isPending} onClick={() => remove.mutate()}>
              {undo ? 'Undo and remove' : 'Remove'}
            </Button>
          </>
        )
      }
    >
      {done ? (
        <div className="flex flex-col gap-2 text-[13px]" role="status">
          <p>
            {probe.name} removed: {done.sessions_deleted} provisioning session{done.sessions_deleted === 1 ? '' : 's'}{' '}
            deleted.
          </p>
          {done.rollback.length ? (
            <ul className="flex flex-col gap-1 text-[12px]">
              {done.rollback.map((r) => (
                <li key={`${r.session_id}-${r.step_id}`} className={r.ok ? 'text-tx2' : 'text-red'}>
                  {r.step_id} {r.title}: {r.ok ? 'rolled back' : `rollback failed — ${r.error ?? ''}`}
                </li>
              ))}
            </ul>
          ) : null}
          {undo ? (
            <p role={done.uninstalled ? 'status' : 'alert'} className={done.uninstalled ? 'text-tx2' : 'text-red'}>
              {done.uninstalled
                ? 'The probe was uninstalled from the machine.'
                : 'The probe could not be uninstalled: remove vibem-probe.service on the machine by hand.'}
            </p>
          ) : null}
        </div>
      ) : (
        <div className="flex flex-col gap-3 text-[13px] text-tx2">
          <p>
            Its provisioning sessions are cancelled and deleted and its probe can no longer connect. Only an entry in
            the activity log remains.
          </p>
          <label className={`flex items-start gap-2 ${online ? '' : 'opacity-60'}`}>
            <input
              type="checkbox"
              className="mt-0.5"
              checked={undo}
              disabled={!online}
              onChange={(e) => setUndo(e.target.checked)}
            />
            <span>
              Undo on the machine: run the rollback of every step that ran (newest first), then uninstall the probe.
              {online ? null : ' The probe is offline, so this is not possible now.'}
            </span>
          </label>
          <label className="flex flex-col gap-1">
            <span>
              Type <span className="font-mono text-tx">{probe.name}</span> to confirm
            </span>
            <input
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              data-discard-ok
              aria-label="Machine name to confirm"
              className={INPUT_FIT}
            />
          </label>
          {remove.error ? <ErrorLine>{errorText(remove.error)}</ErrorLine> : null}
        </div>
      )}
    </Dialog>
  );
}

// ── Session page ──────────────────────────────────────────────────────────────────────────────────────────────────

export function ProvisionDetail() {
  const { id = '' } = useParams();
  const q = useSession(id);
  // A failed refresh keeps the page, with its open dialogs (VM-2568); only a deleted session (404) replaces it.
  if (q.error && (!q.data || isNotFound(q.error))) {
    return (
      <div className="mx-auto flex max-w-[1240px] flex-col gap-4">
        <BackLink />
        <QueryLoadError what="the session" q={q} />
      </div>
    );
  }
  if (q.isPending) return <Note>Loading…</Note>;
  const s = q.data;
  return (
    <div className="mx-auto flex max-w-[1240px] flex-col gap-4">
      <BackLink />
      <RefreshError what="this session" error={q.error} retrying={q.isFetching} onRetry={() => void q.refetch()} />
      <Header session={s} />
      {s.error ? <ErrorCard session={s} /> : null}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex min-w-0 flex-col gap-4">
          <PlanCard session={s} />
          {s.smoke ? <AfterJoinCard session={s} /> : null}
          {s.report ? (
            <Card>
              <CardHeader title="Report" />
              <pre className="whitespace-pre-wrap break-words px-4 py-3 font-mono text-[12px] text-tx2">{s.report}</pre>
            </Card>
          ) : null}
          {s.run_id ? (
            <Card>
              <CardHeader title="Agent" right={<span className="font-mono">{s.run_id.slice(-8)}</span>} />
              <div className="px-2 py-2">
                <RunTranscript runId={s.run_id} live={!ENDED.has(s.status)} boxed />
              </div>
            </Card>
          ) : null}
          {s.run_id && !ENDED.has(s.status) ? <AgentMessageBox session={s} runId={s.run_id} /> : null}
        </div>
        <InventoryCard inventory={s.inventory} removed={!!s.probe_removed_at} />
      </div>
    </div>
  );
}

/**
 * The owner's message box for the provisioning agent (task VM-202), pinned under its transcript: answers to its
 * questions ("which fix: push to GitHub, publish an image or Docker CE?") reach a running agent at once and wake an
 * idle one (`POST /runs/:id/input`, like `vibem run say`). Plan approval and rejection stay on the plan card.
 */
function AgentMessageBox({
  session: s,
  runId,
  inline = false,
}: {
  session: Pick<ProvisionSession, 'id'>;
  runId: string;
  /** In another card (the inbox drawer, VM-205): not pinned to the page bottom. */
  inline?: boolean;
}) {
  const errorText = useErrorText();
  const qc = useQueryClient();
  const target = `provision:${s.id}`;
  const [text, setText] = useDraft(target);
  const att = useComposerAttachments(target);
  const say = useMutation({
    mutationFn: async (body: { text: string; attachments?: MessageAttachment[] }) => {
      const files = att.ids();
      await api.ops.inputRun({ params: { id: runId }, body });
      void draftSent(target, { text: body.text, files });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: PROVISION_KEYS.detail(s.id) });
    },
  });
  const send = () => {
    const attachments = att.payload();
    say.mutate({ text: text.trim(), ...(attachments.length ? { attachments } : {}) });
  };
  return (
    // Phone: the shell keeps 76 px for the bottom nav under the sticky box; a page-coloured shadow fills that strip.
    <Composer
      className={
        inline ? '' : 'sticky bottom-0 z-10 border-t border-bd bg-bg pt-2 pb-1 max-md:shadow-[0_28px_0_0_var(--bg)]'
      }
      label="Message the provisioning agent"
      sendLabel="Send to the agent"
      value={text}
      onChange={setText}
      onSend={send}
      att={att}
      busy={say.isPending}
      rows={1}
      maxLength={20_000}
      placeholder="Answer the agent or tell it what to do"
      note="Reaches the agent at once; an idle agent picks it up and continues"
      error={say.error ? errorText(say.error) : null}
    />
  );
}

/**
 * The inbox drawer of a provisioning plan's approval item (task VM-205): the session that raised it (matched by its
 * `inbox_id`) — a link to its page and, while its agent runs, the message box to answer the agent's questions. Nothing
 * for other confirmation items.
 */
export function ProvisionInboxLink({
  itemId,
  children: wrap = (body) => body,
}: {
  itemId: string;
  /** Wraps the content (a drawer section); not called when the item is no provisioning plan's. */
  children?: (body: ReactNode) => ReactNode;
}) {
  const sessions = useSessions();
  const s = sessions.data?.find((x) => x.inbox_id === itemId);
  if (!s) return null;
  return wrap(
    <div className="flex flex-col gap-2">
      <Link
        to={`/nodes/provisions/${s.id}`}
        className="inline-flex min-w-0 items-center gap-1.5 self-start text-[13px] font-[600] break-words text-blue hover:underline"
      >
        <ExternalLink size={14} aria-hidden="true" className="shrink-0" />
        {`Open the session page: ${s.probe_name}`}
      </Link>
      {s.run_id && !ENDED.has(s.status) ? <AgentMessageBox session={s} runId={s.run_id} inline /> : null}
    </div>,
  );
}

/** After a machine joined (task 511): the node smoke test, the saved node recipe and the probe's removal. */
function AfterJoinCard({ session: s }: { session: ProvisionSessionDetail }) {
  const mode = useKitMode();
  const smoke = s.smoke!;
  const tone: Tone = smoke.status === 'passed' ? 'green' : smoke.status === 'failed' ? 'red' : 'blue';
  return (
    <Card>
      <CardHeader title="After the join" right={<Pill tone={tone}>{`smoke test ${smoke.status}`}</Pill>} />
      <ul className="flex flex-col gap-1.5 px-4 py-3 text-[13px]">
        {smoke.checks.map((c) => (
          <li key={c.name} className="flex min-w-0 items-start gap-2">
            <span className="w-[52px] shrink-0">
              <Pill tone={c.ok ? 'green' : 'red'}>{c.ok ? 'ok' : 'failed'}</Pill>
            </span>
            <span className="w-[72px] shrink-0 font-[600]">{c.name}</span>
            <span className="min-w-0 break-words font-mono text-[12px] text-tx2">{c.detail}</span>
          </li>
        ))}
        {smoke.status === 'running' ? <li className="text-tx3">Checking the new {plainTerm('node', mode)}…</li> : null}
      </ul>
      {s.recipe_runbook_id || s.probe_removed_at ? (
        <div className="flex flex-col gap-1 border-t border-bd px-4 py-3 text-[12px] text-tx2">
          {s.recipe_runbook_id ? (
            <p className="break-words">
              {`${mode === 'simple' ? 'Machine' : 'Node'} recipe saved. For a similar machine, start ${addNodeLabel(mode)}, then ask the`}{' '}
              <Link to="/controller" className="text-blue hover:underline">
                Controller
              </Link>{' '}
              to apply the recipe in its session.
              <ExpertOnly>
                {' '}
                Or run{' '}
                <span className="font-mono">{`vibem runbook run ${s.recipe_runbook_id} --input session=<id>`}</span>
              </ExpertOnly>
            </p>
          ) : null}
          {s.probe_removed_at ? <p>The probe was removed {ago(s.probe_removed_at)}.</p> : null}
        </div>
      ) : null}
    </Card>
  );
}

function BackLink() {
  return (
    <Link to="/nodes" className="flex w-fit items-center gap-1.5 text-[13px] text-tx2 hover:text-tx">
      <ArrowLeft size={16} aria-hidden /> Nodes
    </Link>
  );
}

function Header({ session: s }: { session: ProvisionSessionDetail }) {
  const errorText = useErrorText();
  const invalidate = useInvalidate();
  const [confirm, setConfirm] = useState(false);
  const cancel = useMutation({
    mutationFn: () => api.ops.cancelProvision({ params: { id: s.id } }),
    onSuccess: () => {
      setConfirm(false);
      invalidate();
    },
  });
  // An ended session's record goes (task VM-182); back to the Nodes page.
  const navigate = useNavigate();
  const [deleting, setDeleting] = useState(false);
  const del = useMutation({
    mutationFn: () => api.ops.deleteProvision({ params: { id: s.id } }),
    onSuccess: () => {
      invalidate();
      void navigate('/nodes');
    },
  });
  return (
    <header className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <h2 className="min-w-0 truncate text-[18px] font-[650]">Provisioning {s.probe_name}</h2>
      <Pill tone={provisionTone(s.status)}>{s.status.replace(/_/g, ' ')}</Pill>
      <AgentPill session={s} />
      {s.probe_removed_at ? (
        <Pill tone="gray">probe removed</Pill>
      ) : (
        <Pill tone={s.probe_connected ? 'green' : 'red'}>{s.probe_connected ? 'probe online' : 'probe offline'}</Pill>
      )}
      {s.node_id ? (
        <Link to={`/nodes/${s.node_id}`} className="text-[13px] text-blue hover:underline">
          node {s.node_name ?? s.node_id}
        </Link>
      ) : null}
      <span className="text-[12px] text-tx3">started {ago(s.created_at)}</span>
      {!ENDED.has(s.status) ? (
        <div className="ml-auto">
          <Button
            kind="danger"
            onClick={() => {
              openClean(cancel);
              setConfirm(true);
            }}
          >
            Cancel
          </Button>
        </div>
      ) : (
        <div className="ml-auto">
          <Button
            kind="danger"
            onClick={() => {
              del.reset();
              setDeleting(true);
            }}
          >
            Delete
          </Button>
        </div>
      )}
      {deleting ? (
        <ConfirmDialog
          title="Delete provisioning session?"
          action="Delete"
          pending={del.isPending}
          error={del.error}
          onConfirm={() => del.mutate()}
          onClose={() => setDeleting(false)}
        >
          {'The record of provisioning '}
          <b className="text-tx">{s.probe_name}</b>
          {`, started ${ago(s.created_at)}, is deleted for good, with its plan and report. The machine itself is not touched.`}
        </ConfirmDialog>
      ) : null}
      {confirm ? (
        <Dialog
          title="Cancel provisioning?"
          onClose={() => setConfirm(false)}
          actions={
            <>
              <Button onClick={() => setConfirm(false)}>Keep it</Button>
              <Button kind="danger" disabled={cancel.isPending} onClick={() => cancel.mutate()}>
                Cancel provisioning
              </Button>
            </>
          }
        >
          <p className="text-[13px] text-tx2">
            The probe stops accepting this session&apos;s commands. Steps already done stay on the machine.
          </p>
          {cancel.error ? <Note tone="red">{errorText(cancel.error)}</Note> : null}
        </Dialog>
      ) : null}
    </header>
  );
}

/** A session error the owner fixes by starting the agent (again): it could not start, or it ended (task VM-179). */
export const AGENT_DOWN = /agent could not start|the agent ended/;

function ErrorCard({ session: s }: { session: ProvisionSessionDetail }) {
  const errorText = useErrorText();
  const invalidate = useInvalidate();
  const restart = useMutation({
    mutationFn: (force: boolean) =>
      api.ops.startProvisionAgent({ params: { id: s.id }, body: force ? { force: true } : {} }),
    onSuccess: invalidate,
  });
  const canRestart = !ENDED.has(s.status) && AGENT_DOWN.test(s.error ?? '');
  // Refused only for taken resources (task VM-177): the owner may start it anyway.
  const forceable = canRestart ? (forceableOf(restart.error) ?? forceableOf(s.error ?? '')) : null;
  return (
    <Card className="border-red">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3 text-[13px]">
        <span className="min-w-0 flex-1 break-words text-red">{s.error}</span>
        {canRestart ? (
          <Button disabled={restart.isPending} onClick={() => restart.mutate(false)}>
            Start the agent
          </Button>
        ) : null}
      </div>
      {forceable ? (
        <div className="border-t border-bd px-4 py-3">
          <StartAnyway forceable={forceable} pending={restart.isPending} onForce={() => restart.mutate(true)} />
        </div>
      ) : null}
      {restart.error && !forceableOf(restart.error) ? <Note tone="red">{errorText(restart.error)}</Note> : null}
    </Card>
  );
}

function DangerPills({ step }: { step: ProvisionStep }) {
  if (step.danger.length === 0) return null;
  return (
    <>
      {step.danger.map((d) => (
        <Pill
          key={d}
          tone={step.approved_at ? 'yellow' : 'red'}
          title={step.approved_at ? 'Approved' : 'Needs approval'}
        >
          {DANGER_LABEL[d]}
        </Pill>
      ))}
    </>
  );
}

/** The master refused an approval because the plan was revised meanwhile. */
const planChanged = (err: unknown): boolean =>
  err instanceof ApiError && (err.details as { reason?: unknown } | undefined)?.reason === 'plan_changed';

/** Shown in place of an approval whose plan was revised while its dialog was open: nothing of it is approved. */
function PlanChangedDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog
      title="The plan changed"
      onClose={onClose}
      actions={
        <Button kind="primary" onClick={onClose}>
          Read the new plan
        </Button>
      }
    >
      <p role="alert" className="text-[13px] text-tx2">
        The agent revised the plan while this dialog was open. Nothing was approved and no step is ticked: read the plan
        again, then approve it.
      </p>
    </Dialog>
  );
}

function PlanCard({ session: s }: { session: ProvisionSessionDetail }) {
  const errorText = useErrorText();
  const invalidate = useInvalidate();
  const [approving, setApproving] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  // A step's dialog belongs to the plan revision it was opened from: the same id may name another step after it.
  const [confirmStep, setConfirmStep] = useState<{ step: ProvisionStep; revision?: number } | null>(null);
  // Retry a failed step / reopen a done one (tasks VM-204, VM-294): the owner's call, the agent runs it again.
  const [retry, setRetry] = useState<{ step: ProvisionStep; revision?: number } | null>(null);
  const retryStep = useMutation({
    mutationFn: (stepId: string) => api.ops.retryProvisionStep({ params: { id: s.id, step: stepId } }),
    onSuccess: () => {
      invalidate();
      setRetry(null);
    },
  });
  const approveStep = useMutation({
    mutationFn: ({ step, revision }: { step: ProvisionStep; revision?: number }) =>
      api.ops.approveProvision({ params: { id: s.id }, body: { steps: [step.id], plan_revision: revision } }),
    onError: (err) => {
      if (planChanged(err)) invalidate();
    },
    onSuccess: () => {
      invalidate();
      setConfirmStep(null);
    },
  });
  if (!s.plan) {
    return (
      <Card>
        <CardHeader title="Plan" />
        <Note>
          {ENDED.has(s.status)
            ? 'No plan was proposed.'
            : s.rejection
              ? `The agent is revising the plan after your note: “${s.rejection}”`
              : 'The agent is inspecting the machine; its plan appears here for your approval.'}
        </Note>
      </Card>
    );
  }
  const plan = s.plan;
  const waiting = s.status === 'awaiting_approval';
  const executing = s.status === 'executing' || s.status === 'joining';
  const stepPlanChanged =
    confirmStep !== null && (confirmStep.revision !== plan.revision || planChanged(approveStep.error));
  const retryPlanChanged = retry !== null && retry.revision !== plan.revision;
  const retrying = retry?.step;
  const kept = keptSteps(s.status, plan.steps);
  const revised = kept.size > 0;
  const stepItem = (step: ProvisionStep) => (
    <li
      key={step.id}
      className={`rounded-md border border-bd bg-s2 px-3 py-2.5 text-[13px]${kept.has(step.id) ? ' opacity-60' : ''}`}
      data-kept={kept.has(step.id) || undefined}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-[12px] text-tx3">{step.id}</span>
        <span className="min-w-0 flex-1 break-words font-[600]">{step.title}</span>
        <DangerPills step={step} />
        {kept.has(step.id) ? <Pill tone="gray">kept</Pill> : null}
        <Pill tone={provisionTone(step.status)}>{step.status}</Pill>
      </div>
      <dl className="mt-1.5 grid grid-cols-[64px_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px] sm:grid-cols-[72px_minmax(0,1fr)]">
        <dt className="text-tx3">Why</dt>
        <dd className="min-w-0 whitespace-pre-wrap break-words text-tx2">{step.why}</dd>
        <dt className="text-tx3">Changes</dt>
        <dd className="min-w-0 whitespace-pre-wrap break-words text-tx2">{step.changes}</dd>
        {step.rollback ? (
          <>
            <dt className="text-tx3">Rollback</dt>
            <dd className="min-w-0 whitespace-pre-wrap break-words font-mono text-tx2">{step.rollback}</dd>
          </>
        ) : null}
        {step.note ? (
          <>
            <dt className="text-tx3">Note</dt>
            <dd className="min-w-0 whitespace-pre-wrap break-words text-tx2">{step.note}</dd>
          </>
        ) : null}
        {step.commands > 0 ? (
          <>
            <dt className="text-tx3">Commands</dt>
            <dd className="font-mono text-tx2">{step.commands}</dd>
          </>
        ) : null}
      </dl>
      {executing && step.status === 'pending' && step.danger.length > 0 ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <ShieldAlert size={16} className="text-red" aria-hidden />
          <span className="text-[12px] text-tx2">Touches {step.danger.map((d) => DANGER_LABEL[d]).join(', ')}.</span>
          <Button
            kind="danger"
            disabled={approveStep.isPending}
            onClick={() => {
              approveStep.reset();
              setConfirmStep({ step, revision: plan.revision });
            }}
            label={`Approve step ${step.id}`}
          >
            Approve this step…
          </Button>
        </div>
      ) : null}
      {executing && retryable(step) ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 text-[12px] text-tx2">
            {step.status === 'failed'
              ? 'The agent cannot run a failed step again without you.'
              : 'Done, but not working? Reopen it and the agent runs it again.'}
          </span>
          <Button
            kind={step.status === 'failed' ? 'primary' : 'secondary'}
            disabled={retryStep.isPending}
            onClick={() => {
              retryStep.reset();
              setRetry({ step, revision: plan.revision });
            }}
            label={`${step.status === 'failed' ? 'Retry' : 'Reopen'} step ${step.id}`}
          >
            {step.status === 'failed' ? 'Retry…' : 'Reopen…'}
          </Button>
        </div>
      ) : null}
    </li>
  );
  return (
    <Card>
      <CardHeader
        title="Plan"
        right={
          <span>
            {plan.approved_at
              ? `approved by ${plan.approved_by} ${ago(plan.approved_at)}`
              : `${revised ? 'revision ' : ''}proposed ${ago(plan.proposed_at)}`}
            {' · '}
            <span className="font-mono">{stepProgress(plan.steps)}</span>
          </span>
        }
      />
      <p className="whitespace-pre-wrap break-words px-4 pt-3 text-[13px]">{plan.summary}</p>
      {s.status === 'inspecting' && s.rejection ? (
        <Note tone="yellow">Rejected: “{s.rejection}” — the agent is revising it.</Note>
      ) : null}
      {revised ? (
        <Note tone="yellow">
          Revised plan: {[...kept].join(', ')} {kept.size === 1 ? 'stays as it is' : 'stay as they are'} (done or
          skipped); approve the new steps.
        </Note>
      ) : null}
      {waiting ? (
        <div className="flex flex-wrap items-center gap-2 px-4 pt-3">
          <Button kind="primary" onClick={() => setApproving(true)}>
            {revised ? 'Approve revised plan…' : 'Approve plan…'}
          </Button>
          <Button onClick={() => setRejecting(true)}>Reject with a note…</Button>
        </div>
      ) : null}
      {revised ? (
        <h3 className="px-4 pt-3 text-[12px] font-[600] uppercase tracking-wide text-tx3">Kept from the plan</h3>
      ) : null}
      <ol className="flex flex-col gap-2 p-4" aria-label={revised ? 'Kept steps' : undefined}>
        {(revised ? plan.steps.filter((x) => kept.has(x.id)) : plan.steps).map(stepItem)}
      </ol>
      {revised ? (
        <>
          <h3 className="px-4 text-[12px] font-[600] uppercase tracking-wide text-tx3">New steps to approve</h3>
          <ol className="flex flex-col gap-2 p-4" aria-label="New steps">
            {plan.steps.filter((x) => !kept.has(x.id)).map(stepItem)}
          </ol>
        </>
      ) : null}
      {stepPlanChanged ? <PlanChangedDialog onClose={() => setConfirmStep(null)} /> : null}
      {retryPlanChanged ? <PlanChangedDialog onClose={() => setRetry(null)} /> : null}
      {confirmStep && !stepPlanChanged ? (
        <Dialog
          title={`Approve step ${confirmStep.step.id}`}
          onClose={() => setConfirmStep(null)}
          actions={
            <>
              <Button onClick={() => setConfirmStep(null)}>Back</Button>
              <Button kind="danger" disabled={approveStep.isPending} onClick={() => approveStep.mutate(confirmStep)}>
                Approve step
              </Button>
            </>
          }
        >
          <p className="break-words text-[13px] font-[600]">{confirmStep.step.title}</p>
          <p className="mt-2 flex items-start gap-2 text-[13px] text-tx2">
            <ShieldAlert size={16} className="mt-0.5 shrink-0 text-red" aria-hidden />
            <span>
              This step touches{' '}
              <span className="text-red">{confirmStep.step.danger.map((d) => DANGER_LABEL[d]).join(', ')}</span>. The
              agent runs its commands as soon as you approve it.
            </span>
          </p>
          <dl className="mt-2 grid grid-cols-[64px_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px]">
            <dt className="text-tx3">Changes</dt>
            <dd className="min-w-0 whitespace-pre-wrap break-words text-tx2">{confirmStep.step.changes}</dd>
            <dt className="text-tx3">Rollback</dt>
            <dd className="min-w-0 whitespace-pre-wrap break-words font-mono text-tx2">
              {confirmStep.step.rollback || 'none given'}
            </dd>
          </dl>
          {approveStep.error ? <Note tone="red">{errorText(approveStep.error)}</Note> : null}
        </Dialog>
      ) : null}
      {retrying && !retryPlanChanged ? (
        <Dialog
          title={`${retrying.status === 'failed' ? 'Retry' : 'Reopen'} step ${retrying.id}`}
          onClose={() => setRetry(null)}
          actions={
            <>
              <Button onClick={() => setRetry(null)}>Back</Button>
              <Button
                kind={retrying.danger.length ? 'danger' : 'primary'}
                disabled={retryStep.isPending}
                onClick={() => retryStep.mutate(retrying.id)}
              >
                {retrying.status === 'failed' ? 'Retry step' : 'Reopen step'}
              </Button>
            </>
          }
        >
          <p className="break-words text-[13px] font-[600]">{retrying.title}</p>
          <p className="mt-2 text-[13px] text-tx2">
            {retrying.status === 'failed'
              ? 'The agent is told to fix what made it fail and run it again, then go on with the plan.'
              : 'The step goes back to approved: the agent finds out why it does not work and runs it again.'}
            {retrying.danger.length ? (
              <>
                {' '}
                It touches <span className="text-red">{retrying.danger.map((d) => DANGER_LABEL[d]).join(', ')}</span>:
                this approves running it again.
              </>
            ) : null}
          </p>
          {retrying.note ? (
            <dl className="mt-2 grid grid-cols-[64px_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px]">
              <dt className="text-tx3">Note</dt>
              <dd className="min-w-0 whitespace-pre-wrap break-words text-tx2">{retrying.note}</dd>
            </dl>
          ) : null}
          {retryStep.error ? <Note tone="red">{errorText(retryStep.error)}</Note> : null}
        </Dialog>
      ) : null}
      {approving ? <ApproveDialog session={s} onClose={() => setApproving(false)} /> : null}
      {rejecting ? <RejectDialog session={s} onClose={() => setRejecting(false)} /> : null}
    </Card>
  );
}

function ApproveDialog({ session: s, onClose }: { session: ProvisionSessionDetail; onClose: () => void }) {
  const errorText = useErrorText();
  const invalidate = useInvalidate();
  const dangerous = pendingDangerous(s.plan?.steps ?? []);
  const kept = keptSteps(s.status, s.plan?.steps ?? []);
  const [picked, setPicked] = useState<string[]>([]);
  // The approval is for the plan this dialog was opened on.
  const [revision] = useState(s.plan?.revision);
  const approve = useMutation({
    mutationFn: () =>
      api.ops.approveProvision({ params: { id: s.id }, body: { steps: picked, plan_revision: revision } }),
    onError: (err) => {
      if (planChanged(err)) invalidate();
    },
    onSuccess: () => {
      invalidate();
      onClose();
    },
  });
  if (s.plan?.revision !== revision || planChanged(approve.error)) return <PlanChangedDialog onClose={onClose} />;
  return (
    <Dialog
      title={kept.size ? 'Approve the revised plan' : 'Approve the plan'}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Back</Button>
          <Button kind="primary" disabled={approve.isPending} onClick={() => approve.mutate()}>
            {picked.length
              ? `Approve plan + ${picked.length} dangerous step${picked.length === 1 ? '' : 's'}`
              : 'Approve plan'}
          </Button>
        </>
      }
    >
      <p className="text-[13px] text-tx2">
        {kept.size
          ? `${[...kept].join(', ')} ${kept.size === 1 ? 'stays as it is' : 'stay as they are'}; the agent goes on with the new steps. `
          : ''}
        The agent executes the steps without danger. Steps that touch the network, disks or the kernel run only once you
        approve them — here or later on this page.
      </p>
      {dangerous.length ? (
        <fieldset className="mt-3 flex flex-col gap-2">
          <legend className="mb-1 text-[12px] text-tx3">Also approve these dangerous steps</legend>
          {dangerous.map((step) => (
            <label key={step.id} className="flex items-start gap-2 text-[13px]">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 accent-[var(--red)]"
                checked={picked.includes(step.id)}
                onChange={(e) =>
                  setPicked((p) => (e.target.checked ? [...p, step.id] : p.filter((x) => x !== step.id)))
                }
              />
              <span className="min-w-0 break-words">
                <span className="font-mono text-[12px] text-tx3">{step.id}</span> {step.title}{' '}
                <span className="text-red">({step.danger.map((d) => DANGER_LABEL[d]).join(', ')})</span>
              </span>
            </label>
          ))}
        </fieldset>
      ) : null}
      {approve.error ? <Note tone="red">{errorText(approve.error)}</Note> : null}
    </Dialog>
  );
}

function RejectDialog({ session: s, onClose }: { session: ProvisionSessionDetail; onClose: () => void }) {
  const errorText = useErrorText();
  const invalidate = useInvalidate();
  const [note, setNote] = useState('');
  const reject = useMutation({
    mutationFn: () => api.ops.rejectProvision({ params: { id: s.id }, body: { note: note.trim() } }),
    onSuccess: () => {
      invalidate();
      onClose();
    },
  });
  return (
    <Dialog
      title="Reject the plan"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Back</Button>
          <Button kind="primary" disabled={!note.trim() || reject.isPending} onClick={() => reject.mutate()}>
            Send back
          </Button>
        </>
      }
    >
      <label className="flex flex-col gap-1 text-[12px] text-tx2">
        <span>What should the agent change?</span>
        <textarea
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={4}
          placeholder="e.g. keep the data disk as it is, no swap"
          className="w-full min-w-0 resize-y rounded-md border border-bd bg-s1 px-3 py-2 text-[13px] text-tx max-md:text-[16px]"
        />
      </label>
      {reject.error ? <Note tone="red">{errorText(reject.error)}</Note> : null}
    </Dialog>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[88px_minmax(0,1fr)] gap-2 py-1 text-[12px]">
      <span className="text-tx3">{label}</span>
      <span className="min-w-0 break-words text-tx2">{children}</span>
    </div>
  );
}

function InventoryCard({ inventory: inv, removed }: { inventory: ProbeInventory | null; removed: boolean }) {
  const words = useCatalogText();
  return (
    <Card className="h-fit">
      <CardHeader title="Machine" right={inv ? <span>{ago(inv.collected_at)}</span> : null} />
      {!inv ? (
        <Note>
          {removed
            ? words('The probe was removed with its inventory; the node page shows the machine now.')
            : 'No inventory yet — the probe reports it once connected.'}
        </Note>
      ) : (
        <div className="px-4 py-2">
          <Row label="Host">{inv.hostname}</Row>
          <Row label="OS">{`${inv.os.name || inv.os.id} ${inv.os.version}`.trim()}</Row>
          <Row label="Kernel">
            <span className="font-mono">{inv.kernel}</span> · {inv.arch}
          </Row>
          <Row label="CPU">
            {inv.cpu.count} × {inv.cpu.model || 'unknown'}
          </Row>
          <Row label="Memory">
            {inv.memory_mb} MB · swap {inv.swap_mb} MB
          </Row>
          <Row label="Disks">
            {inv.filesystems.length
              ? inv.filesystems.map((f) => (
                  <span key={f.mount} className="block font-mono">
                    {f.mount} {f.fs} {f.free_gb}/{f.size_gb} GB free
                  </span>
                ))
              : '—'}
          </Row>
          <Row label="GPU">
            {inv.gpus.length ? inv.gpus.map((g) => `${g.vendor} ${g.model}`).join(', ') : 'none'}
            {inv.nvidia_driver ? ` · driver ${inv.nvidia_driver}` : ''}
          </Row>
          <Row label="Features">
            {[inv.kvm ? 'KVM' : null, inv.desktop ? 'desktop' : null, inv.ssh ? 'SSH' : null]
              .filter(Boolean)
              .join(', ') || '—'}
          </Row>
          <Row label="Runtimes">
            {[
              inv.runtimes.docker ? `Docker ${inv.runtimes.docker}` : null,
              inv.runtimes.podman ? `Podman ${inv.runtimes.podman}` : null,
              inv.runtimes.nix ? `Nix ${inv.runtimes.nix}` : null,
            ]
              .filter(Boolean)
              .join(', ') || 'none'}
          </Row>
          <Row label="Network">
            {inv.network.length
              ? inv.network.map((n) => (
                  <span key={n.name} className="block font-mono">
                    {n.name} {n.addresses.join(' ')}
                  </span>
                ))
              : '—'}
          </Row>
          {inv.notes.length ? <Row label="Notes">{inv.notes.join('; ')}</Row> : null}
        </div>
      )}
    </Card>
  );
}
