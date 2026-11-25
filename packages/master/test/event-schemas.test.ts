// Event schema versioning (task 174, SPEC §17.22).
import { buildOpenApi, EventPayloadRegistry, EVENT_PAYLOADS, type EventEnvelope, type Task } from '@vibem/shared';
import { pino } from 'pino';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { loadEnv } from '../src/env.js';
import { EventBus, OutboxDispatcher } from '../src/events/index.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

describe('every emitted event validates against its schema version', () => {
  it('exercises the API and checks all stored events', async () => {
    const mdb = memoryDb();
    const tokens = new TokenService({ repos: mdb.repos });
    const owner = tokens.create({ scope: 'owner' }).secret;
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      git: new FakeGitProvider(),
    });
    const call = async <T = Record<string, unknown>>(
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
      url: string,
      payload?: object,
      bearer = owner,
    ) => {
      const res = await app.inject({
        method,
        url: `/api/v1${url}`,
        headers: { authorization: `Bearer ${bearer}` },
        ...(payload ? { payload } : {}),
      });
      expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(500);
      return res.json() as T;
    };
    try {
      await call('POST', '/projects', { name: 'Sync Music' });
      await call('PATCH', '/projects/sync-music', { description: 'd' });
      for (const a of ['pause', 'resume', 'archive', 'resume', 'done']) await call('POST', `/projects/sync-music/${a}`);
      await call('POST', '/projects/sync-music/resume');
      const t = await call<Task>('POST', '/projects/sync-music/tasks', { title: 't' });
      const u = await call<Task>('POST', '/projects/sync-music/tasks', { title: 'u', depends_on: [t.key] });
      await call('PATCH', `/tasks/${t.key}`, { title: 't2' });
      await call('POST', `/tasks/${t.key}/start`, {});
      await call('POST', `/tasks/${t.key}/block`, { note: 'stuck' });
      await call('POST', `/tasks/${t.key}/reopen`, {});
      await call('POST', '/history/revert', { entity: 'task', id: t.key, version: 1 });
      await call('DELETE', `/tasks/${u.key}`);
      await call('POST', '/secrets', { name: 'K', value: 'v' });
      await call('DELETE', '/secrets/K');
      const tok = await call<{ token: { id: string } }>('POST', '/tokens', { scope: 'owner' });
      await call('DELETE', `/tokens/${tok.token.id}`);

      const rows = mdb.repos.events.list({ order: 'asc' });
      expect(rows.length).toBeGreaterThan(15);
      const problems = rows.flatMap((r) => {
        const res = EVENT_PAYLOADS.validate(r.type, r.schema_version ?? 0, r.data);
        return res.ok ? [] : [`${r.type}@${r.schema_version}: ${res.error}`];
      });
      expect(problems).toEqual([]);
      expect(new Set(rows.map((r) => r.type))).toEqual(
        new Set([
          'project.created',
          'project.updated',
          'project.paused',
          'project.resumed',
          'project.archived',
          'project.done',
          'task.created',
          'task.updated',
          'task.deleted',
          'inbox.created',
          'inbox.resolved',
          'secret.put',
          'secret.deleted',
          'token.created',
          'token.revoked',
        ]),
      );
    } finally {
      await app.close();
      mdb.close();
    }
  });

  it('payload schemas are OpenAPI components', () => {
    const doc = buildOpenApi() as { components: { schemas: Record<string, unknown> } };
    for (const id of ['TaskUpdatedEventV1', 'InboxCreatedEventV1', 'RunEndedEventV1']) {
      expect(doc.components.schemas[id], id).toBeDefined();
    }
  });
});

describe('consumers pinned to an older version', () => {
  it('receive converted payloads after a v2 bump; unconvertible versions are reported and skipped', async () => {
    const v1 = z.object({ task: z.object({ id: z.string() }), fields: z.array(z.string()) });
    const v2 = z.object({ task: z.object({ id: z.string() }), changes: z.array(z.object({ field: z.string() })) });
    const payloads = new EventPayloadRegistry().define({
      type: 'task.updated',
      current: { version: 2, schema: v2 },
      previous: {
        version: 1,
        schema: v1,
        downgrade: (p) => {
          const { task, changes } = v2.parse(p);
          return { task, fields: changes.map((c) => c.field) };
        },
      },
    });
    const mdb = memoryDb();
    const bus = new EventBus({ repos: mdb.repos, transaction: mdb.transaction, payloads });
    const got: Record<string, EventEnvelope[]> = { old: [], current: [], ancient: [] };
    const errors: string[] = [];
    const d = new OutboxDispatcher({
      repos: mdb.repos,
      bus,
      onError: (c, _e, err) => errors.push(`${c}: ${String(err)}`),
    });
    d.register({ name: 'old', from: 'start', versions: { 'task.updated': 1 }, handle: (e) => void got.old!.push(e) });
    d.register({ name: 'current', from: 'start', handle: (e) => void got.current!.push(e) });
    d.register({
      name: 'ancient',
      from: 'start',
      versions: { 'task.updated': 0 },
      handle: (e) => void got.ancient!.push(e),
    });
    d.start();
    bus.atomic(() =>
      bus.publish({ type: 'task.updated', actor: 'owner', data: { task: { id: 'x' }, changes: [{ field: 'title' }] } }),
    );
    await d.idle();
    expect(got.current?.[0]).toMatchObject({ schema_version: 2, data: { changes: [{ field: 'title' }] } });
    expect(got.old?.[0]).toMatchObject({ schema_version: 1, data: { task: { id: 'x' }, fields: ['title'] } });
    expect(payloads.validate('task.updated', 1, got.old?.[0]?.data).ok).toBe(true);
    expect(got.ancient).toEqual([]);
    expect(errors).toEqual(['ancient: Error: task.updated v2 cannot be converted to v0']);
    expect(d.lag()).toEqual({ old: 0, current: 0, ancient: 0 });
    await d.stop();
    mdb.close();
  });

  it('a registry rejects gaps between versions', () => {
    const s = z.object({});
    expect(() =>
      new EventPayloadRegistry().define({
        type: 'x',
        current: { version: 3, schema: s },
        previous: { version: 1, schema: s, downgrade: (p) => p },
      }),
    ).toThrow(/previous version must be 2/);
  });
});
