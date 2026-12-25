/**
 * Live test of the cloud services (VM-2845; SPEC §17.44.9 item 3, `vibem integration smoke`; expert mode): the master
 * calls each service once with the test-account tokens under the fixed `SMOKE_*` secret names. It does not check the
 * tokens the integrations use (each card's Test does), and the card says so. A question comes before the calls.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  LIVE_SMOKE_PROVIDER_IDS,
  LIVE_SMOKE_PROVIDERS,
  type LiveSmokeProvider,
  type LiveSmokeReport,
  type LiveSmokeResult,
} from '@vibem/shared';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { useMe } from '../../auth/AuthGate.js';
import { api, errorMessage } from '../../lib/api.js';
import { readSecrets } from '../../lib/secrets.js';
import { FoldCard } from '../../ui/FoldCard.js';
import { ago } from '../../ui/format.js';
import { ErrorLine, Pill, type Tone } from '../../ui/kit.js';
import { Button, Dialog } from '../controls.js';
import { AddMissingSecret } from '../ProjectSecretNeeds.js';
import { NOT_ALLOWED } from '../settings/CheckAction.js';
import { SECRETS_KEY } from '../settings/GlobalSettings.js';

/** Under `integrations`, so the `integration.smoke` event reads it again. */
export const LIVE_SMOKE_KEY = ['integrations', 'smoke'] as const;

/** The tabs whose services the live test covers. */
export const LIVE_SMOKE_TABS: ReadonlySet<string> = new Set(['git', 'registry', 'notifications', 'trackers']);

export interface SmokeRow {
  provider: LiveSmokeProvider;
  label: string;
  /** The last result; null = not in the last report. */
  result: LiveSmokeResult | null;
  /** Secrets the vault lacks now, or lacked at the last run when the vault was not read. */
  missing: string[];
  /** Skipped for secrets that were added since. */
  ready: boolean;
}

/** Every service with its last result; `names` = the vault's secret names, once read. */
export function smokeRows(report: LiveSmokeReport | null | undefined, names?: ReadonlySet<string>): SmokeRow[] {
  return LIVE_SMOKE_PROVIDER_IDS.map((provider) => {
    const { label, secrets } = LIVE_SMOKE_PROVIDERS[provider];
    const result = report?.results.find((r) => r.provider === provider) ?? null;
    const missing = names ? secrets.filter((s) => !names.has(s)) : (result?.missing_secrets ?? []);
    return { provider, label, result, missing, ready: result?.status === 'skipped' && missing.length === 0 };
  });
}

/** `1 failed · 3 ok · 6 without a token · 5 min ago`. */
export function smokeSummary(r: LiveSmokeReport): string {
  return [
    ...(r.failed ? [`${r.failed} failed`] : []),
    ...(r.refused ? [`${r.refused} refused`] : []),
    `${r.ok} ok`,
    ...(r.skipped ? [`${r.skipped} without a token`] : []),
    ago(r.finished_at),
  ].join(' · ');
}

const STATUS: Record<LiveSmokeResult['status'], { tone: Tone; text: string }> = {
  ok: { tone: 'green', text: 'ok' },
  failed: { tone: 'red', text: 'failed' },
  refused: { tone: 'yellow', text: 'refused' },
  skipped: { tone: 'tx3', text: 'no token' },
};

/** The card: folded, with the last result in its line. */
export function LiveSmokeCard({ initialOpen = false }: { initialOpen?: boolean }) {
  const qc = useQueryClient();
  const me = useMe().data;
  const [open, setOpen] = useState(initialOpen);
  const [asking, setAsking] = useState(false);
  const [adding, setAdding] = useState<string | null>(null);
  const last = useQuery({
    queryKey: LIVE_SMOKE_KEY,
    queryFn: () => api.ops.getIntegrationSmoke({}) as Promise<LiveSmokeReport | null>,
  });
  const secrets = useQuery({ queryKey: SECRETS_KEY, queryFn: readSecrets, enabled: open });
  const run = useMutation({
    mutationFn: () => api.ops.runIntegrationSmoke({ body: {} }) as Promise<LiveSmokeReport>,
    onSuccess: (r) => qc.setQueryData(LIVE_SMOKE_KEY, r),
  });
  const names = secrets.data ? new Set(secrets.data.map((s) => s.name)) : undefined;
  return (
    <>
      <FoldCard
        title="Live test"
        hint={
          last.data
            ? smokeSummary(last.data)
            : last.error
              ? 'the last result could not be read'
              : last.isPending
                ? ''
                : 'not run since the master started'
        }
        open={open}
        onToggle={setOpen}
      >
        <LiveSmokeView
          rows={smokeRows(last.data, names)}
          summary={last.data ? smokeSummary(last.data) : null}
          pending={run.isPending}
          error={run.error ?? last.error}
          refused={me && me.scope !== 'owner' ? NOT_ALLOWED : null}
          onRun={() => setAsking(true)}
          onAdd={setAdding}
        />
      </FoldCard>
      {asking ? (
        <LiveSmokeQuestion
          onClose={() => setAsking(false)}
          onRun={() => {
            setAsking(false);
            run.mutate();
          }}
        />
      ) : null}
      {adding ? <AddMissingSecret name={adding} existing={secrets.data ?? []} onClose={() => setAdding(null)} /> : null}
    </>
  );
}

/** What the live test does, asked before it starts. */
export function LiveSmokeQuestion({ onClose, onRun }: { onClose: () => void; onRun: () => void }) {
  return (
    <Dialog
      title="Call the real services?"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" onClick={onRun}>
            Call the services
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2 text-[13px]">
        <p>
          {`The master calls the real services over the internet: ${LIVE_SMOKE_PROVIDER_IDS.map((p) => LIVE_SMOKE_PROVIDERS[p].label).join(', ')}.`}
        </p>
        <p className="text-tx2">
          One read-only call each, with your test-account tokens. It writes nothing and spends no money. A service
          without a token is skipped, and one Inbox item lists the missing secrets.
        </p>
      </div>
    </Dialog>
  );
}

/** The open card's body. */
export function LiveSmokeView({
  rows,
  summary,
  pending,
  error,
  refused,
  onRun,
  onAdd,
}: {
  rows: readonly SmokeRow[];
  summary: string | null;
  pending: boolean;
  error: unknown;
  /** Why the reader may not run it or add secrets. */
  refused: string | null;
  onRun: () => void;
  onAdd: (secret: string) => void;
}) {
  return (
    <div className="flex min-w-0 flex-col">
      <div className="flex min-w-0 flex-col gap-2 px-4 py-3 text-[13px]">
        <p className="max-w-[72ch] text-tx2">
          Checks that this master can reach the cloud services and that your test-account tokens (secrets named SMOKE_…)
          still work. The tokens your integrations use are not part of it: use Test on their cards.
        </p>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <Button disabled={pending || refused !== null} onClick={onRun}>
            {pending ? 'Calling the services…' : 'Run live test…'}
          </Button>
          <span role="status" className="text-[12px] text-tx3">
            {refused ?? summary ?? 'Not run since the master started.'}
          </span>
        </div>
        {error ? <ErrorLine className="[overflow-wrap:anywhere]">{errorMessage(error)}</ErrorLine> : null}
      </div>
      <ul className="divide-y divide-bd border-t border-bd" aria-label="Live test results">
        {rows.map(({ provider, label, result, missing, ready }) => {
          const s = result ? STATUS[result.status] : null;
          const said = result ? (result.error ?? [result.identity, result.detail].filter(Boolean).join(' · ')) : '';
          return (
            <li key={provider} className="flex min-w-0 flex-col gap-1 px-4 py-2 text-[13px]">
              <span className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="font-semibold">{label}</span>
                {ready ? (
                  <Pill tone="blue">token added</Pill>
                ) : s ? (
                  <Pill tone={s.tone}>{s.text}</Pill>
                ) : (
                  <Pill tone="tx3">{missing.length ? 'no token' : 'not tested'}</Pill>
                )}
              </span>
              {ready ? (
                <span className="text-[12px] text-tx3">Run the live test again to check it.</span>
              ) : said ? (
                <span
                  className={`text-[12px] [overflow-wrap:anywhere] ${result?.status === 'failed' ? 'text-red' : 'text-tx2'}`}
                >
                  {said}
                </span>
              ) : null}
              {missing.length ? (
                <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-tx3">
                  Missing:
                  {missing.map((name) =>
                    refused ? (
                      <span key={name} className="font-mono">
                        {name}
                      </span>
                    ) : (
                      <button
                        key={name}
                        type="button"
                        aria-label={`Add ${name}`}
                        onClick={() => onAdd(name)}
                        className="inline-flex items-center gap-1 font-mono text-blue hover:underline max-md:min-h-11"
                      >
                        <Plus size={12} aria-hidden="true" />
                        {name}
                      </button>
                    ),
                  )}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
