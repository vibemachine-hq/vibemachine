/**
 * Details of a container (VM-2849, expert mode; `vibem container inspect`): how it was started, with Docker's own data
 * in a fold. Values that look like secrets are hidden in both.
 */
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { ApiError, api } from '../../lib/api.js';
import { ago, fullTime } from '../../ui/format.js';
import { Note, QueryLoadError, QueryRefreshError } from '../../ui/kit.js';
import { OnDemand } from '../../ui/simple.js';
import { Button, Dialog } from '../controls.js';
import { NOT_ALLOWED } from '../settings/CheckAction.js';
import { containerDetails, maskInspect } from './inspect.js';
import type { CContainer } from './model.js';

export const inspectKey = (c: Pick<CContainer, 'node_id' | 'id'>) => ['containers', 'inspect', c.node_id, c.id];

export function DetailsDialog({ container: c, onClose }: { container: CContainer; onClose: () => void }) {
  const q = useQuery({
    queryKey: inspectKey(c),
    // Masked before it is kept: the page never holds the values.
    queryFn: async () =>
      maskInspect(
        (await api.ops.inspectContainer({ params: { id: c.node_id, container: c.id } })).result.inspect ?? {},
      ),
  });
  const refused = q.error instanceof ApiError && q.error.status === 403;
  return (
    <Dialog
      size="wide"
      title={`Details · ${c.name}`}
      onClose={onClose}
      actions={
        <>
          {refused ? null : (
            <Button onClick={() => void q.refetch()} disabled={q.isFetching}>
              Refresh
            </Button>
          )}
          <Button onClick={onClose}>Close</Button>
        </>
      }
    >
      {q.data ? (
        <>
          <QueryRefreshError what="the details" q={q} />
          <DetailsView data={q.data} />
        </>
      ) : refused ? (
        <Note>{NOT_ALLOWED}</Note>
      ) : q.error ? (
        <QueryLoadError what="the details" q={q} />
      ) : (
        <Note>Loading…</Note>
      )}
    </Dialog>
  );
}

const MONO = 'font-mono text-[12px] [overflow-wrap:anywhere]';

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-1.5">
      <h3 className="text-[12px] font-semibold text-tx2">{title}</h3>
      {children}
    </section>
  );
}

/** Names beside values, on phones above them. */
function Pairs({ rows, mono = false }: { rows: [string, ReactNode][]; mono?: boolean }) {
  return (
    <dl className="flex min-w-0 flex-col gap-1 text-[13px]">
      {rows.map(([k, v]) => (
        <div key={k} className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-x-3 max-md:grid-cols-1">
          <dt className={`min-w-0 text-tx3 ${mono ? MONO : ''}`}>{k}</dt>
          <dd className={`min-w-0 text-tx ${mono ? MONO : '[overflow-wrap:anywhere]'}`}>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The sheet's body; `data` went through `maskInspect`. */
export function DetailsView({ data }: { data: unknown }) {
  const d = containerDetails(data);
  const none = <p className="text-[13px] text-tx3">None.</p>;
  const when = (at: string) => <span title={fullTime(at)}>{ago(at)}</span>;
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="container-details">
      <Section title="Start">
        <Pairs
          rows={[
            ['Image', <span className={MONO}>{d.image || '—'}</span>],
            ['Command', <span className={MONO}>{d.command || '—'}</span>],
            ...(d.workdir ? ([['Directory', <span className={MONO}>{d.workdir}</span>]] as [string, ReactNode][]) : []),
            ['User', <span className={MONO}>{d.user || 'root'}</span>],
            ['State', d.state],
            ...(d.startedAt ? ([['Started', when(d.startedAt)]] as [string, ReactNode][]) : []),
            ...(d.finishedAt ? ([['Ended', when(d.finishedAt)]] as [string, ReactNode][]) : []),
            ['Restart', d.restarts],
          ]}
        />
      </Section>
      <Section title="Limits">
        <Pairs rows={d.limits} />
      </Section>
      <Section title="Mounts">
        {d.mounts.length ? (
          <Pairs mono rows={d.mounts.map((m) => [m.target, `${m.source}${m.readOnly ? ' (read-only)' : ''}`])} />
        ) : (
          none
        )}
      </Section>
      <Section title="Networks">
        {d.networks.length ? <Pairs mono rows={d.networks.map((n) => [n.name, n.address || 'no address'])} /> : none}
      </Section>
      <Section title="Environment">
        {d.env.length ? (
          <>
            <p className="text-[12px] text-tx3">Values that look like secrets are hidden.</p>
            <Pairs mono rows={d.env.map(([k, v]) => [k, v || '(empty)'])} />
          </>
        ) : (
          none
        )}
      </Section>
      <Section title="Labels">{d.labels.length ? <Pairs mono rows={d.labels} /> : none}</Section>
      <OnDemand label="Docker's data" always>
        <pre
          aria-label="Docker's data"
          tabIndex={0}
          className="max-h-[50vh] overflow-auto rounded-md border border-bd bg-bg p-2 font-mono text-[11px] leading-[1.45] [overflow-wrap:anywhere] whitespace-pre-wrap text-tx"
        >
          {JSON.stringify(data, null, 2)}
        </pre>
      </OnDemand>
    </div>
  );
}
