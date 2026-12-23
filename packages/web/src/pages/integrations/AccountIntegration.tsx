/**
 * An account's integration status on the AI tab (task VM-824, SPEC §17.44.7): Claude and Codex accounts are AI
 * integrations (same id, VM-819) with the `claude`/`codex` adapters. The health shows beside the account state only when
 * it is a problem (a green "health ok" repeats the state; VM-2205, both modes since VM-2781); the Test (account state,
 * node logins and, for an API key, the provider's model list) sits in the account's menu.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { IntegrationTestResult } from '@vibem/shared';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { Pill } from '../../ui/kit.js';
import { HEALTH_TONE, healthText } from './model.js';
import { INTEGRATIONS_KEY, useIntegrations } from './query.js';

/** One line of a Test result: `ok · subscription · max_5x` or the error. */
export function accountTestLine(r: IntegrationTestResult): string {
  if (!r.ok) return r.error ?? (r.reachable ? 'test failed' : 'not reachable');
  return ['ok', r.identity].filter(Boolean).join(' · ');
}

/** The Test of an account's integration and its last result (the account's menu on the AI tab). */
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
  const untold = typeof result !== 'string' && result.not_tested === true;
  return (
    <div
      role="status"
      className={`mt-0.5 line-clamp-4 text-[11px] [overflow-wrap:anywhere] ${untold ? 'text-tx2' : failed ? 'text-red' : 'text-green'}`}
    >
      {typeof result === 'string' ? result : accountTestLine(result)}
    </div>
  );
}

/** The health pill and its reason as text, not only in the tooltip: phones have no hover (VM-1247). */
export function AccountHealth({ id }: { id: string }) {
  const row = useIntegrations().data?.find((i) => i.id === id);
  if (!row?.enabled || (row.health.state !== 'failing' && row.health.state !== 'degraded')) return null;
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
