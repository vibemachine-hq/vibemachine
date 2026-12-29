// `GET /runs` reads only the page it answers (VM-3081) and pages like the full list, also through equal timestamps.
import { pino } from 'pino';
import { expect, it, vi } from 'vitest';
import type { Run } from '@vibem/shared';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import { loadEnv } from '../env.js';

type Page = { items: Run[]; next_cursor: string | null };

it('cuts the page in SQL, walks every run once and leaves filtered lists to the full read', async () => {
  const db = memoryDb(Date.parse('2026-12-28T10:00:00.000Z')); // a fixed clock: every run has the same created_at
  const project = db.repos.projects.create({ slug: 'p', name: 'P' });
  const ids = Array.from(
    { length: 7 },
    (_, i) =>
      db.repos.runs.create({
        project_id: project.id,
        mode: i % 2 ? 'test' : 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status: 'succeeded',
      }).id,
  );
  const tokens = new TokenService({ repos: db.repos });
  const app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
  const authorization = `Bearer ${tokens.create({ scope: 'owner' }).secret}`;
  const list = vi.spyOn(db.repos.runs, 'list');
  const get = async (query: string) => {
    list.mockClear();
    const res = await app.inject({ url: `/api/v1/runs?${query}`, headers: { authorization } });
    expect(res.statusCode).toBe(200);
    return { ...res.json<Page>(), read: list.mock.results.at(-1)!.value.length as number };
  };
  try {
    const seen: string[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const page: Page & { read: number } = await get(`limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      expect(page.read).toBeLessThanOrEqual(4);
      seen.push(...page.items.map((r) => r.id));
      cursor = page.next_cursor;
    }
    expect(seen).toEqual([...ids].sort().reverse());
    expect((await get('mode=test&limit=2')).items.map((r) => r.mode)).toEqual(['test', 'test']);
    const filtered = await get('filter[mode]=test&limit=2');
    expect([filtered.items.length, filtered.read, filtered.next_cursor !== null]).toEqual([2, 7, true]);
  } finally {
    await app.close();
    db.close();
  }
});
