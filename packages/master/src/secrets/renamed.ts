/**
 * Former secret names (task VM-105, DECISIONS 2026-11-29 "Renames resolve old names through the audit log"): a name
 * resolves through the newest `secret.renamed` event from it, following later renames, as long as no secret holds
 * the name again and the event is retained.
 */
import type { Repositories } from '../db/index.js';

export function secretRenamedTo(
  repos: Pick<Repositories, 'secrets'> & Partial<Pick<Repositories, 'events'>>,
): (name: string) => string | undefined {
  return (name) => {
    if (!repos.events || repos.secrets.get(name)) return undefined;
    const renames = repos.events.list({ type: 'secret.renamed', limit: 200 });
    let current = name;
    const seen = new Set<string>();
    while (!seen.has(current)) {
      seen.add(current);
      const from = current;
      const to = (renames.find((e) => (e.data as { from?: unknown }).from === from)?.data as { name?: unknown })?.name;
      if (typeof to !== 'string') return undefined;
      if (repos.secrets.get(to)) return to;
      current = to;
    }
    return undefined;
  };
}
