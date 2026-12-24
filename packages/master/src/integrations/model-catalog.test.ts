// The provider's model list (VM-2218) with a fake fetch: tests never call the provider.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProviderModelList } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';
import type { FetchLike } from './ai-accounts.js';
import {
  fileModelListStore,
  MODEL_LIST_FIRST_MS,
  MODEL_LIST_MAX_AGE_MS,
  MODEL_LIST_TICK_MS,
  ProviderModels,
  type ProviderModelsOptions,
} from './model-catalog.js';

const KEY = 'sk-ant-api03-models-fake'; // secret-scan: allow (fake)
const NOVA = { type: 'model', id: 'claude-nova-9', display_name: 'Claude Nova 9', created_at: '2027-01-01T00:00:00Z' };
const page = (data: object[], more: object = {}) =>
  Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ data, has_more: false, ...more }) });

type Row = ReturnType<ProviderModelsOptions['accounts']['list']>[number];
const account = (over: Partial<Row> = {}) =>
  ({ id: 'a1', name: 'api', provider: 'claude', kind: 'api_key', secret: 'S', state: 'ok', ...over }) as Row;
const service = (rows: Row[], fetch: FetchLike, more: Partial<ProviderModelsOptions> = {}) =>
  new ProviderModels({
    accounts: { list: () => rows, credentialEnv: () => ({ ANTHROPIC_API_KEY: KEY }) },
    fetch,
    ...more,
  });

describe('provider model list (VM-2218)', () => {
  it('reads every page once a day and keeps the list when a later read fails', async () => {
    let now = Date.parse('2027-01-02T00:00:00Z');
    let down = false;
    const log = vi.fn();
    const fetch = vi.fn<FetchLike>((url) =>
      down
        ? Promise.resolve({ ok: false, status: 500 })
        : url.includes('after_id=')
          ? page([NOVA])
          : page([{ id: 'claude-x-1' }], { has_more: true, last_id: 'claude-x-1' }),
    );
    const s = service([account()], fetch, { now: () => now, log });
    expect(await s.refresh()).toBe(true);
    expect(fetch.mock.calls.map((c) => c[0])).toEqual([
      'https://api.anthropic.com/v1/models?limit=1000',
      'https://api.anthropic.com/v1/models?limit=1000&after_id=claude-x-1',
    ]);
    expect(fetch.mock.calls[0]![1].headers['x-api-key']).toBe(KEY);
    expect(s.list().models.map((m) => m.id)).toEqual(['claude-x-1', 'claude-nova-9']);
    expect(await s.refresh()).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);

    down = true;
    now += MODEL_LIST_MAX_AGE_MS;
    expect(await s.refresh()).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(s.list().models).toHaveLength(2);
    expect(JSON.stringify(log.mock.calls)).toContain('HTTP 500');
    expect(JSON.stringify(log.mock.calls)).not.toContain(KEY);
  });

  it('calls nothing and lists nothing without a usable API-key account', async () => {
    const fetch = vi.fn<FetchLike>(() => page([NOVA]));
    const rows = [
      account({ kind: 'subscription' }),
      account({ provider: 'codex' }),
      account({ enabled: false }),
      account({ state: 'invalid' }),
    ];
    const s = service(rows, fetch);
    expect(await s.refresh()).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    // A stored list of an account that is gone is not served either.
    rows.push(account());
    await s.refresh();
    expect(s.list().models).toHaveLength(1);
    rows.pop();
    expect(s.list()).toEqual({ checked_at: null, models: [] });
  });

  it('survives a restart in its file; a broken file counts as no list', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vibem-models-'));
    try {
      const file = join(dir, 'provider-models.json');
      const fetch = vi.fn<FetchLike>(() => page([NOVA]));
      await service([account()], fetch, { store: fileModelListStore(file) }).refresh();
      const again = service([account()], fetch, { store: fileModelListStore(file) });
      expect(again.list().models[0]?.id).toBe('claude-nova-9');
      expect(await again.refresh()).toBe(false);
      writeFileSync(file, '{"checked_at": 5');
      expect(fileModelListStore(file).read()).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('GET /provider-models (VM-2218)', () => {
  let mdb: MasterDatabase;
  let app: FastifyInstance;
  let headers: { authorization: string };
  const fetch = vi.fn<FetchLike>(() => page([NOVA]));

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    // The master's other periodic work stays parked: an hour of its ticks took longer than the test may (VM-2905).
    const every = globalThis.setInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms = 0) =>
      every(fn, ms < MODEL_LIST_TICK_MS ? 2 ** 31 - 1 : ms)) as typeof setInterval);
    mdb = memoryDb();
    const tokens = new TokenService({ repos: mdb.repos });
    headers = { authorization: `Bearer ${tokens.create({ scope: 'owner' }).secret}` };
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      git: new FakeGitProvider('vibem'),
      providerFetch: fetch,
      modelListCheck: true,
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    mdb.close();
    vi.mocked(globalThis.setInterval).mockRestore();
    vi.useRealTimers();
  });

  const list = async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/provider-models', headers });
    expect(res.statusCode).toBe(200);
    return res.json() as ProviderModelList;
  };

  it('is empty without an API key and lists the new model after the next look with one', async () => {
    await vi.advanceTimersByTimeAsync(MODEL_LIST_FIRST_MS);
    expect(fetch).not.toHaveBeenCalled();
    expect(await list()).toEqual({ checked_at: null, models: [] });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/accounts',
      headers,
      payload: { provider: 'claude', kind: 'api_key', name: 'api', credential: KEY },
    });
    expect(res.statusCode).toBe(201);
    await vi.advanceTimersByTimeAsync(MODEL_LIST_TICK_MS);
    const got = await list();
    expect(got.checked_at).toEqual(expect.any(String));
    expect(got.models).toMatchObject([{ id: 'claude-nova-9', display_name: 'Claude Nova 9' }]);
  });
});
