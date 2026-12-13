/**
 * The context meter of a work run (VM-1681): the session's current context against its window with ticks at the
 * mode's context warning and critical threshold (`context_limits.<mode>`, VM-1679). Past the warning the run hands
 * over and ends ("context limit"); past critical it gets a soft stop.
 */
import { useQuery } from '@tanstack/react-query';
import { contextKind, contextThresholds, type ContextLimit, type Project, type Run } from '@vibem/shared';
import { api } from '../../lib/api.js';

type Limits = { warn: ContextLimit; critical: ContextLimit | null };

const k = (n: number) => `${Math.round(n / 1000)}k`;

/** The mode's context thresholds from the project's effective config (shares the run page's config query). */
function useContextLimits(run: Run, project: Project): Limits | null {
  const config = useQuery({
    queryKey: ['config', 'project', project.id, 'effective'],
    queryFn: async () =>
      (
        (await api.ops.getProjectConfig({ params: { id: project.id }, query: { effective: true } as never })) as {
          effective?: unknown;
        }
      ).effective ?? null,
    staleTime: 60_000,
  });
  const all = (config.data as { context_limits?: Record<string, Limits> } | null | undefined)?.context_limits;
  return all?.[contextKind(run.mode, project.internal)] ?? null;
}

export function ContextBar({ run, project }: { run: Run; project: Project }) {
  const limits = useContextLimits(run, project);
  if (run.mode === 'controller' || run.mode === 'chat' || typeof run.context_tokens !== 'number' || !limits) {
    return null;
  }
  const t = contextThresholds(limits, run.context_window);
  return (
    <ContextLimitMeter
      used={run.context_tokens}
      window={run.context_window}
      warn={t.warn}
      critical={t.critical}
      warned={Boolean(run.stamps?.context_warn)}
    />
  );
}

/** The meter itself: fill to `used`, ticks at `warn` and `critical` of `window` (else of the larger threshold). */
export function ContextLimitMeter({
  used,
  window,
  warn,
  critical,
  warned,
}: {
  used: number;
  window: number | null;
  warn: number;
  critical: number | null;
  warned: boolean;
}) {
  const max = window ?? critical ?? warn;
  const at = (n: number) => Math.min(100, Math.round((n / max) * 1000) / 10);
  const tone =
    critical !== null && used >= critical ? 'var(--red)' : used >= warn || warned ? 'var(--yellow)' : 'var(--teal)';
  const state =
    critical !== null && used >= critical
      ? 'past critical: soft stop'
      : warned || used >= warn
        ? 'past the warning: hands over and ends'
        : null;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pl-10 max-md:pl-0" data-testid="run-context">
      <span
        className="relative h-1.5 w-48 rounded-full bg-s3 max-md:flex-1"
        role="meter"
        aria-label="Context used"
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={used}
      >
        <span className="block h-full rounded-full" style={{ width: `${at(used)}%`, background: tone }} />
        <span
          className="absolute -top-0.5 h-2.5 w-px bg-yellow"
          style={{ left: `${at(warn)}%` }}
          title={`warning at ${k(warn)}`}
          data-tick="warn"
        />
        {critical !== null ? (
          <span
            className="absolute -top-0.5 h-2.5 w-px bg-red"
            style={{ left: `${at(critical)}%` }}
            title={`critical at ${k(critical)}`}
            data-tick="critical"
          />
        ) : null}
      </span>
      <span className="font-mono text-[12px] text-tx2">{`context ${k(used)}${window ? ` / ${k(window)}` : ''}`}</span>
      <span className="min-w-0 text-[12px] text-tx3">
        {`warn ${k(warn)}${critical !== null ? ` · critical ${k(critical)}` : ''}`}
        {state ? <span className="text-yellow">{` · ${state}`}</span> : null}
      </span>
    </div>
  );
}
