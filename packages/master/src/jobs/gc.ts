import { HISTORY_ENTITIES, resolveConfig, type ConfigOverrides } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { JobRunner } from './service.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * `gc` job (SPEC §17.20): removes expired idempotency keys and entity history older than the configured retention
 * (`history.retention_days`, SPEC §17.18; null = keep all). More collectors join as their data appears.
 */
export function gcRunner(
  repos: Pick<Repositories, 'idempotency' | 'history' | 'config'>,
  now: () => number = Date.now,
): JobRunner {
  return ({ progress, log, signal }) => {
    signal.throwIfAborted();
    progress(10, 'idempotency keys');
    const purged = repos.idempotency.purgeExpired();
    log(`expired idempotency keys removed: ${purged}`);
    progress(50, 'entity history');
    let retention: Record<string, number | null>;
    try {
      const global = repos.config.get()?.data as ConfigOverrides | undefined;
      retention = resolveConfig(global ? { global } : {}).config.history.retention_days;
    } catch {
      retention = {};
      log('global config invalid: history retention skipped');
    }
    const history: Record<string, number> = {};
    for (const entity of HISTORY_ENTITIES) {
      const days = retention[entity];
      if (!days) continue;
      const before = new Date(now() - days * DAY_MS).toISOString();
      history[entity] = repos.history.purge(entity, before);
      log(`${entity} history older than ${days} days removed: ${history[entity]}`);
    }
    progress(100, 'done');
    return Promise.resolve({ idempotency_keys_purged: purged, history_purged: history });
  };
}
