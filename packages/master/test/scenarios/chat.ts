// Helpers of the chat request scenarios (VM-994…VM-1002): scenarios-chat-requests.e2e.test.ts and
// scenarios-chat-cards.e2e.test.ts (split for the per-file time budget, VM-1932).
import type { Run } from '@vibem/shared';
import type { World } from './world.js';

export const CLAUDE = { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low', max_run_minutes: 2 };

export async function status(w: World, id: string, wanted: string[]): Promise<Run> {
  const end = Date.now() + 30_000;
  let run = w.db.repos.runs.get(id) as Run | undefined;
  while (run && !wanted.includes(run.status)) {
    run = await w.waitForRunStateChange(id, run.status, end - Date.now());
  }
  if (!run) throw new Error(`run ${id} is missing`);
  return run;
}

export async function eventually(probe: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!(await probe())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

export async function texts(w: World, id: string): Promise<string[]> {
  const t = await w.api<{ items: { events?: { kind: string; text?: string }[] }[] }>('GET', `/runs/${id}/transcript`);
  return t.body.items.flatMap((i) => i.events ?? []).flatMap((e) => (e.text ? [`${e.kind}: ${e.text}`] : []));
}
