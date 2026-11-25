import type { Repositories } from '../db/index.js';
import type { JobRunner } from './service.js';

/** `gc` job (SPEC §17.20): removes expired idempotency keys (more collectors join as their data appears). */
export function gcRunner(repos: Pick<Repositories, 'idempotency'>): JobRunner {
  return ({ progress, log, signal }) => {
    signal.throwIfAborted();
    progress(10, 'idempotency keys');
    const purged = repos.idempotency.purgeExpired();
    log(`expired idempotency keys removed: ${purged}`);
    progress(100, 'done');
    return Promise.resolve({ idempotency_keys_purged: purged });
  };
}
