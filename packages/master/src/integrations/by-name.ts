import type { Repositories } from '../db/index.js';
import type { IntegrationRow } from '../db/repositories/integrations.js';

/**
 * The integration called `name` (any case), else the one renamed away from it (newest `integration.renamed` from it,
 * SPEC §17.44.1): the old name works until another integration takes it, as long as the event is kept.
 */
export function integrationByName(
  repos: Pick<Repositories, 'integrations'> & Partial<Pick<Repositories, 'events'>>,
  name: string,
): IntegrationRow | undefined {
  const row = repos.integrations.byName(name);
  if (row) return row;
  const key = name.toLowerCase();
  const id = repos.events
    ?.list({ type: 'integration.renamed', limit: 500 })
    .find((e) => typeof e.data.from === 'string' && e.data.from.toLowerCase() === key)?.data.id;
  return typeof id === 'string' ? repos.integrations.get(id) : undefined;
}
