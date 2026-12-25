/**
 * Settings › Diagnostics (SPEC §17.37, task VM-123): the last self-test report — a summary with Run now, then the
 * checks of the master and of each node, every warn/fail with its fix. The node page shows its own checks
 * ({@link NodeChecksCard}).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DoctorCheck, DoctorState, DoctorStatus } from '@vibem/shared';
import { RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { ago, fullTime } from '../../ui/format.js';
import { type Tone, Card, CardHeader, Note, Pill, QueryLoadError } from '../../ui/kit.js';
import { Button } from '../controls.js';
import { CheckAction, CheckActionDialog, checkAgain, DOCTOR_KEY, type DialogAction } from './CheckAction.js';
import { DiagnoseButton } from './DiagnoseButton.js';
import { CodeText } from '../../ui/CodeText.js';
import { ExpertOnly, useCatalogText } from '../../ui/simple.js';
import { DatabaseCard } from './DatabaseCard.js';
import { DatabaseMaintenanceCard } from './DatabaseMaintenanceCard.js';
import { GitProxyCard } from './GitProxyCard.js';
import { MasterHistoryCard } from './MasterHistoryCard.js';
import { MASTER_LOG_ID, MasterLogCard } from './MasterLogCard.js';

export { DOCTOR_KEY };

/** A self-test under way (the daily one, one of another tab) is read again until its report is there (VM-2672). */
export const doctorPoll = (state: Pick<DoctorState, 'running'> | undefined): number | false =>
  state?.running ? 3_000 : false;

export function useDoctor() {
  return useQuery({
    queryKey: DOCTOR_KEY,
    queryFn: () => api.ops.getDoctor({}) as Promise<DoctorState>,
    staleTime: 30_000,
    refetchInterval: (q) => doctorPoll(q.state.data),
  });
}

export function useRunDoctor() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.ops.runDoctor({ body: {} }) as Promise<DoctorState>,
    onSuccess: (state) => qc.setQueryData(DOCTOR_KEY, state),
  });
}

const TONE: Record<DoctorStatus, Tone> = { ok: 'green', warn: 'yellow', fail: 'red' };
const RANK: Record<DoctorStatus, number> = { fail: 0, warn: 1, ok: 2 };
const TRIGGER = {
  manual: 'run by hand',
  daily: 'daily run',
  upgrade: 'after an upgrade',
  fix: 'after a fix',
  first: 'first start',
} as const;

/** Failures first, then warnings, then ok — in report order within each. */
export function sortedChecks(checks: readonly DoctorCheck[]): DoctorCheck[] {
  return checks
    .map((c, i) => [c, i] as const)
    .sort((a, b) => RANK[a[0].status] - RANK[b[0].status] || a[1] - b[1])
    .map(([c]) => c);
}

/** Checks grouped by where they ran: the master first, then each node by name. */
export function groupChecks(
  checks: readonly DoctorCheck[],
): { key: string; title: string; nodeId: string | null; checks: DoctorCheck[] }[] {
  const groups = new Map<string, { key: string; title: string; nodeId: string | null; checks: DoctorCheck[] }>();
  for (const c of checks) {
    const key = c.node_id ?? 'master';
    if (!groups.has(key))
      groups.set(key, {
        key,
        title: c.node_id ? `Node ${c.node_name ?? c.node_id}` : 'Master',
        nodeId: c.node_id,
        checks: [],
      });
    groups.get(key)!.checks.push(c);
  }
  return [...groups.values()].sort((a, b) =>
    a.nodeId === null ? -1 : b.nodeId === null ? 1 : a.title.localeCompare(b.title),
  );
}

export function CheckList({ checks }: { checks: readonly DoctorCheck[] }) {
  const qc = useQueryClient();
  const [dialog, setDialog] = useState<DialogAction | null>(null);
  // The dialog may have fixed it: the self-test runs again (an error shows on the next Run now).
  const again = useMutation({ mutationFn: () => checkAgain(qc) });
  return (
    <>
      <ul className="divide-y divide-bd">
        {sortedChecks(checks).map((c) => (
          <li key={`${c.id}@${c.node_id ?? ''}`} className="flex min-w-0 items-start gap-3 px-4 py-2.5 text-[13px]">
            <span className="flex w-9 shrink-0 justify-center">
              <Pill tone={TONE[c.status]}>{c.status}</Pill>
            </span>
            <div className="min-w-0 flex-1">
              <p className="font-[600] [overflow-wrap:anywhere]">{c.title}</p>
              <p className="text-tx2 [overflow-wrap:anywhere]">
                <CodeText text={c.detail} times />
              </p>
              {c.checked_at ? (
                <p className="text-[11.5px] text-tx3" title={fullTime(c.checked_at)} data-testid="check-newer">
                  {`Updated ${ago(c.checked_at)}, after the last full self-test`}
                </p>
              ) : null}
              {c.status !== 'ok' && c.fix ? (
                <p className="mt-1 text-tx [overflow-wrap:anywhere]">
                  <span className="text-tx3">Fix: </span>
                  <CodeText text={c.action?.text ?? c.fix} times />
                </p>
              ) : c.status === 'ok' && c.action?.text ? (
                <p className="mt-1 text-tx2 [overflow-wrap:anywhere]">{c.action.text}</p>
              ) : null}
              {c.action ? <CheckAction check={c} onDialog={setDialog} /> : null}
              {c.status === 'fail' ? (
                <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
                  <DiagnoseButton compact subject={{ kind: 'check', id: c.id, node_id: c.node_id }} />
                  {c.node_id === null ? (
                    <a href={`#${MASTER_LOG_ID}`} className="text-[12px] text-blue hover:underline max-md:py-2">
                      Master log
                    </a>
                  ) : null}
                </div>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      {again.isPending ? <Note>Checking again…</Note> : null}
      {again.error ? <Note tone="red">{errorMessage(again.error)}</Note> : null}
      {dialog ? (
        <CheckActionDialog
          action={dialog}
          onClose={() => {
            setDialog(null);
            again.mutate();
          }}
        />
      ) : null}
    </>
  );
}

function RunButton({ run, running }: { run: ReturnType<typeof useRunDoctor>; running: boolean }) {
  const busy = run.isPending || running;
  return (
    <Button kind="primary" onClick={() => run.mutate()} disabled={busy}>
      <RefreshCw size={14} aria-hidden="true" className={busy ? 'animate-spin' : ''} />
      {busy ? 'Running…' : 'Run now'}
    </Button>
  );
}

/**
 * The self-test report; in expert mode database maintenance (VM-2835) and the closed database statistics and master
 * memory (VM-2790); the master's log. All but the report show also when the self-test cannot be read.
 */
export function DiagnosticsSettings() {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <SelfTestReport />
      <ExpertOnly>
        <DatabaseMaintenanceCard />
        <DatabaseCard />
        <MasterHistoryCard />
      </ExpertOnly>
      <MasterLogCard />
    </div>
  );
}

function SelfTestReport() {
  const words = useCatalogText();
  const q = useDoctor();
  const run = useRunDoctor();
  if (q.error) return <QueryLoadError what="the self-test" q={q} />;
  if (!q.data) return <Note>Loading…</Note>;
  const { report, running } = q.data;
  return (
    <>
      <Card>
        <div className="flex min-w-0 flex-wrap items-center gap-3 px-4 py-4">
          <div className="min-w-0 flex-1">
            {report ? (
              <>
                <p className="flex flex-wrap items-center gap-2">
                  <Pill tone={TONE[report.status]}>
                    {report.status === 'ok' ? 'all ok' : report.status === 'warn' ? 'warnings' : 'failing'}
                  </Pill>
                  <span className="text-[13px] text-tx2">
                    {`${report.counts.fail} failing · ${report.counts.warn} warning${report.counts.warn === 1 ? '' : 's'} · ${report.counts.ok} ok`}
                  </span>
                </p>
                <p className="mt-1 text-[12px] text-tx3" title={fullTime(report.finished_at)}>
                  {`Last self-test ${ago(report.finished_at)} (${TRIGGER[report.trigger]}, version ${report.vibem_version})`}
                </p>
              </>
            ) : (
              <p className="max-w-[72ch] text-[13px] text-tx2">
                {words(
                  'No self-test yet. It runs daily and after each upgrade; run it now to check the master and every node.',
                )}
              </p>
            )}
          </div>
          <RunButton run={run} running={running} />
        </div>
        {run.error ? <Note tone="red">{errorMessage(run.error)}</Note> : null}
        <p className="border-t border-bd px-4 py-2 text-[12px] text-tx3">
          Failing checks also create an inbox item. When the master itself is down, run{' '}
          <code className="font-mono">vibem-master doctor</code> inside its container.
        </p>
      </Card>
      <GitProxyCard />
      {report
        ? groupChecks(report.checks).map((g) => (
            <Card key={g.key}>
              <CardHeader
                title={
                  g.nodeId ? (
                    <Link className="hover:underline" to={`/nodes/${g.nodeId}`}>
                      {g.title}
                    </Link>
                  ) : (
                    g.title
                  )
                }
                right={<span className="font-mono">{g.checks.length}</span>}
              />
              <CheckList checks={g.checks} />
            </Card>
          ))
        : null}
    </>
  );
}

/** The node's own checks from the last self-test (node page). */
export function NodeChecksCard({
  nodeId,
  hide,
}: {
  nodeId: string;
  /** A check the page already shows elsewhere (the lost connection in the node's banner, VM-2786). */
  hide?: string | undefined;
}) {
  const words = useCatalogText();
  const q = useDoctor();
  const run = useRunDoctor();
  const report = q.data?.report;
  const all = report?.checks.filter((c) => c.node_id === nodeId) ?? [];
  const checks = all.filter((c) => c.id !== hide);
  return (
    <Card>
      <CardHeader
        title="Self-test"
        right={
          report ? (
            <span title={`Last full self-test ${fullTime(report.finished_at)}`}>{ago(report.finished_at)}</span>
          ) : null
        }
      />
      {q.error ? (
        <QueryLoadError what="the self-test" q={q} />
      ) : !q.data ? (
        <Note>Loading…</Note>
      ) : checks.length ? (
        <CheckList checks={checks} />
      ) : (
        <Note>
          {all.length
            ? words('The other checks need the node to be connected.')
            : report
              ? words('The last self-test has no checks for this node yet.')
              : 'No self-test yet.'}
        </Note>
      )}
      <div className="flex flex-wrap items-center gap-2 border-t border-bd px-4 py-2">
        <RunButton run={run} running={q.data?.running ?? false} />
        <Link to="/settings/diagnostics" className="text-[12px] text-blue hover:underline">
          All checks
        </Link>
      </div>
      {run.error ? <Note tone="red">{errorMessage(run.error)}</Note> : null}
    </Card>
  );
}
