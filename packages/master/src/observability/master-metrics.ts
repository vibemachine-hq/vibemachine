import { VERSION } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { OutboxDispatcher } from '../events/index.js';
import { CollectedGauge, Counter, Histogram, MetricsRegistry } from './metrics.js';

export interface MasterMetricsInput {
  repos?: Pick<Repositories, 'tasks' | 'runs' | 'events'>;
  outbox?: () => OutboxDispatcher | undefined;
  startedAt: number;
  now: () => number;
}

export interface MasterMetrics {
  registry: MetricsRegistry;
  httpRequests: Counter;
  httpDuration: Histogram;
}

/** The master's series (SPEC §17.9): HTTP, tasks (queue), runs, usage, outbox, process. */
export function createMasterMetrics({ repos, outbox, startedAt, now }: MasterMetricsInput): MasterMetrics {
  const registry = new MetricsRegistry();
  registry.add(
    new CollectedGauge('vibem_build_info', 'VibeMachine build.', () => [{ labels: { version: VERSION }, value: 1 }]),
  );
  registry.add(
    new CollectedGauge('vibem_process_uptime_seconds', 'Seconds since the master started.', () => [
      { value: Math.floor((now() - startedAt) / 1000) },
    ]),
  );
  registry.add(
    new CollectedGauge('vibem_process_resident_memory_bytes', 'Resident set size.', () => [
      { value: process.memoryUsage().rss },
    ]),
  );
  const httpRequests = registry.add(
    new Counter('vibem_http_requests_total', 'HTTP requests by method, route template and status.'),
  );
  const httpDuration = registry.add(
    new Histogram('vibem_http_request_duration_seconds', 'HTTP request latency by method and route template.'),
  );
  if (repos) {
    registry.add(
      new CollectedGauge('vibem_tasks', 'Tasks by status (the work queue: ready, in_progress, review, …).', () =>
        repos.tasks.countByStatus().map((r) => ({ labels: { status: r.status }, value: r.n })),
      ),
    );
    registry.add(
      new CollectedGauge('vibem_runs', 'Runs by status.', () =>
        repos.runs.countByStatus().map((r) => ({ labels: { status: r.status }, value: r.n })),
      ),
    );
    registry.add(
      new CollectedGauge('vibem_usage_tokens', 'Tokens used by all runs, by provider, model and kind.', () =>
        repos.runs.usageTotals().flatMap((u) =>
          (['input', 'output', 'cache_read', 'cache_write'] as const).map((kind) => ({
            labels: { provider: u.provider, model: u.model, kind },
            value: u[kind],
          })),
        ),
      ),
    );
    registry.add(
      new CollectedGauge('vibem_usage_cost_usd', 'Estimated cost of all runs, by provider and model.', () =>
        repos.runs.usageTotals().map((u) => ({ labels: { provider: u.provider, model: u.model }, value: u.cost_usd })),
      ),
    );
    registry.add(
      new CollectedGauge('vibem_outbox_last_seq', 'Seq of the newest durable event.', () => [
        { value: repos.events.list({ limit: 1 })[0]?.seq ?? 0 },
      ]),
    );
  }
  registry.add(
    new CollectedGauge('vibem_outbox_lag_events', 'Events each durable outbox consumer is behind.', () =>
      Object.entries(outbox?.()?.lag() ?? {}).map(([consumer, value]) => ({ labels: { consumer }, value })),
    ),
  );
  return { registry, httpRequests, httpDuration };
}
