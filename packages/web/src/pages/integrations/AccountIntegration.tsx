/**
 * An account's integration status on the AI tab (task VM-824, SPEC §17.44.7): Claude and Codex accounts are AI
 * integrations (same id, VM-819) with the `claude`/`codex` adapters, so each account shows its integration health
 * beside the account state and a Test (account state, node logins and, for an API key, the provider's model list).
 * Simple mode (VM-2205) shows the health only when it is a problem; the Test moves to the account's menu.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Integration, IntegrationTestResult } from '@vibem/shared';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { fullTime } from '../../ui/format.js';
import { Pill } from '../../ui/kit.js';
import { useKitMode } from '../../ui/simple.js';
import { HEALTH_TONE, healthText } from './model.js';
import { INTEGRATIONS_KEY, useIntegrations } from './query.js';

/** One line of a Test result: `ok · subscription · max_5x` or the error. */
export function accountTestLine(r: IntegrationTestResult): string {
  if (!r.ok) return r.error ?? (r.reachable ? 'test failed' : 'not reachable');
  return ['ok', r.identity].filter(Boolean).join(' · ');
}

/** The Test of an account's integration and its last result (the AI tab's Test button, or its account menu). */
export function useAccountTest(id: string) {
  const qc = useQueryClient();
  const [result, setResult] = useState<IntegrationTestResult | string | null>(null);
  const test = useMutation({
    mutationFn: () => api.ops.testIntegration({ params: { ref: id } }) as Promise<IntegrationTestResult>,
    onSuccess: (r) => setResult(r),
    onError: (err) => setResult(errorMessage(err)),
    onSettled: () => void qc.invalidateQueries({ queryKey: INTEGRATIONS_KEY }),
  });
  return { test, result };
}

/** A Test result under the account. */
export function AccountTestResult({ result }: { result: IntegrationTestResult | string | null }) {
  if (!result) return null;
  const failed = typeof result === 'string' || !result.ok;
  return (
    <div
      role="status"
      className={`mt-0.5 line-clamp-4 text-[11px] [overflow-wrap:anywhere] ${failed ? 'text-red' : 'text-green'}`}
    >
      {typeof result === 'string' ? result : accountTestLine(result)}
    </div>
  );
}

/**
 * Simple mode (VM-2205): the health pill only when the check found a problem (a green "health ok" repeats the state),
 * and no Test here: it sits in the account's menu.
 */
function AccountHealthProblem({ row }: { row: Integration }) {
  if (!row.enabled || (row.health.state !== 'failing' && row.health.state !== 'degraded')) return null;
  return (
    <div className="mt-1 min-w-0">
      <span className="max-w-full min-w-0" title={row.health.error ?? undefined}>
        <Pill tone={HEALTH_TONE[row.health.state]} wrap>
          {`health ${healthText(row)}`}
        </Pill>
      </span>
      {row.health.error ? (
        <div title={row.health.error} className="mt-0.5 line-clamp-4 text-[11px] [overflow-wrap:anywhere] text-red">
          {row.health.error}
        </div>
      ) : null}
    </div>
  );
}

export function AccountIntegration({ id, name }: { id: string; name: string }) {
  const row = useIntegrations().data?.find((i) => i.id === id);
  const { test, result } = useAccountTest(id);
  const simple = useKitMode() === 'simple';
  if (!row) return null;
  if (simple) return <AccountHealthProblem row={row} />;
  return (
    <div className="mt-1 min-w-0">
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px]">
        {/* The pill wraps inside the narrow State column instead of running into the 5 h window (VM-1324). */}
        <span
          className="max-w-full min-w-0"
          title={
            row.health.error ??
            (row.health.checked_at ? `integration health, checked ${fullTime(row.health.checked_at)}` : undefined)
          }
        >
          <Pill tone={row.enabled ? HEALTH_TONE[row.health.state] : 'tx3'} wrap>
            {`health ${healthText(row)}`}
          </Pill>
        </span>
        <button
          type="button"
          aria-label={`Test ${name}`}
          disabled={test.isPending}
          onClick={() => test.mutate()}
          className="rounded px-1 text-[11px] font-semibold text-ac hover:underline disabled:opacity-50 max-md:min-h-11 max-md:px-2"
        >
          {test.isPending ? 'Testing…' : 'Test'}
        </button>
      </div>
      {/* The reason as text, not only in the pill's tooltip: phones have no hover (VM-1247). A fresh Test result says more. */}
      {row.health.error && row.enabled && !result ? (
        <div title={row.health.error} className="mt-0.5 line-clamp-4 text-[11px] [overflow-wrap:anywhere] text-red">
          {row.health.error}
        </div>
      ) : null}
      <AccountTestResult result={result} />
    </div>
  );
}
