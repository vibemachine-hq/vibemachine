/**
 * Repro (VM-1223 bug hunt, git webhooks): the provider's delivery id (`X-Gitea-Delivery`, `X-GitHub-Delivery`,
 * `X-Gitlab-Event-UUID`, Bitbucket `X-Request-UUID`) is parsed into `DeliveryMeta.delivery` but never used. A
 * redelivered webhook (the provider's automatic retry after a slow/failed answer, "Redeliver" in its UI, or a replay of
 * a captured signed body: the HMAC has no timestamp) publishes `repo.tagged` / `repo.pushed` again as a NEW event (new
 * seq). Pipeline triggers dedupe by event seq (`pipeline_fires` key `event:<seq>`), so a `tag` / `merge` triggered
 * deploy pipeline runs a second time for the same push.
 */
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { GitWebhooks, webhookSecretName } from '../../../../packages/master/src/webhooks/git.js';

let mdb: MasterDatabase;
let events: EventBus;
let projectId: string;
const SECRET = 'fake-webhook-secret'; // secret-scan: allow (fake)

beforeEach(() => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  projectId = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  const created = mdb.repos.repos.create({ project_id: projectId, name: 'code', remote: 'http://gitea/o/shop-code.git' });
  mdb.repos.repos.update(created.id, { provider_access: true } as never);
});
afterEach(() => mdb.close());

it('a redelivered tag push (same delivery id) publishes repo.tagged once', async () => {
  const h = new GitWebhooks({
    repos: mdb.repos,
    vault: { get: (n) => (n === webhookSecretName(projectId) ? {} : undefined), reveal: () => SECRET },
    tasks: { create: vi.fn(), handoff: vi.fn() } as never,
    events,
    pushSettleMs: 0,
  });
  const raw = JSON.stringify({ repository: { name: 'shop-code' }, ref: 'refs/tags/v1.4.0', before: '0'.repeat(40), after: 'a'.repeat(40) });
  const meta = {
    event: 'push',
    signature: createHmac('sha256', SECRET).update(raw).digest('hex'),
    delivery: '3f1c2b7e-0000-4000-8000-000000000001',
  };
  expect((await h.receive('shop', raw, meta, 'gitea')).status).toBe(202);
  // Gitea retries the same delivery (same id, same body, same signature).
  expect((await h.receive('shop', raw, meta, 'gitea')).status).toBe(202);
  expect(mdb.repos.events.list({ type: 'repo.tagged', order: 'asc' })).toHaveLength(1);
});
