// What each Storage and retention setting governs (VM-1737): counts and sizes per setting, cached.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../test/db.js';
import type { MasterDatabase } from './db/index.js';
import { StorageUseService } from './storage-use.js';

let db: MasterDatabase;
let dir: string;
afterEach(() => {
  db?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('StorageUseService (VM-1737)', () => {
  it('counts activity, history per entity, transcripts, backups, trash and workshops', async () => {
    db = memoryDb();
    dir = mkdtempSync(join(tmpdir(), 'vibem-storage-use-'));
    mkdirSync(join(dir, 'a', 'b'), { recursive: true });
    writeFileSync(join(dir, 'a', 'one.jsonl'), Buffer.alloc(1000));
    writeFileSync(join(dir, 'a', 'b', 'two.jsonl'), Buffer.alloc(500));
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const old = db.repos.projects.create({ slug: 'old', name: 'Old' });
    db.repos.projects.update(old.id, { deleted_at: '2026-12-01T00:00:00.000Z' });
    const ws = db.repos.projects.create({ slug: 'ws', name: 'WS', kind: 'workshop' });
    db.repos.projects.update(ws.id, { dormant_since: '2026-12-01T00:00:00.000Z' });
    const ws2 = db.repos.projects.create({ slug: 'ws2', name: 'WS2', kind: 'workshop' });
    db.repos.projects.update(ws2.id, { status: 'archived' });
    for (let v = 1; v <= 3; v++)
      db.repos.history.record({
        entity: 'task',
        entity_id: 't1',
        project_id: shop.id,
        version: v,
        op: 'update',
        data: { v },
      });
    let now = 1_000_000;
    let listed = 0;
    const svc = new StorageUseService({
      sqlite: db.sqlite,
      transcriptsDir: dir,
      backups: async () => {
        listed++;
        return { items: [{ bytes: 300 }, { bytes: 200 }] };
      },
      now: () => now,
    });
    const use = await svc.read();
    const by = Object.fromEntries(use.items.map((i) => [i.setting, i]));
    expect(by['activity.retention_days']).toMatchObject({ what: 'activity log entries', approx: false });
    expect(by['activity.retention_days']!.count).toBeGreaterThanOrEqual(0);
    expect(by['history.retention_days.task']).toMatchObject({ what: 'task versions', count: 3, approx: true });
    expect(by['history.retention_days.task']!.bytes).toBeGreaterThan(0);
    expect(by['history.retention_days.milestone']).toMatchObject({ count: 0, bytes: 0 });
    expect(by['transcripts.keep_per_mode']).toMatchObject({ count: 2, bytes: 1500, approx: false });
    expect(by['backups.keep']).toMatchObject({ what: 'backups', count: 2, bytes: 500 });
    expect(by['backups.path']).toBeUndefined();
    expect(by['trash.retention_days']).toMatchObject({ count: 1, bytes: null });
    expect(by['workshop.sleep_after_days']).toMatchObject({
      what: 'dormant workshops',
      one: 'dormant workshop',
      count: 1,
    });
    expect(by['workshop.archive_after_days']).toMatchObject({ what: 'archived workshops', count: 1 });
    // Cached for 10 minutes, then measured again.
    await svc.read();
    expect(listed).toBe(1);
    now += 600_000;
    await svc.read();
    expect(listed).toBe(2);
  });

  it('a capped transcripts walk is a lower bound; no backups and no transcripts dir leave them out or unknown', async () => {
    db = memoryDb();
    dir = mkdtempSync(join(tmpdir(), 'vibem-storage-use-'));
    for (let i = 0; i < 5; i++) writeFileSync(join(dir, `${i}.jsonl`), 'x');
    const capped = await new StorageUseService({ sqlite: db.sqlite, transcriptsDir: dir, maxEntries: 3 }).read();
    const t = capped.items.find((i) => i.setting === 'transcripts.keep_per_mode')!;
    expect(t).toMatchObject({ count: 3, bytes: 3, approx: true });
    expect(capped.items.some((i) => i.setting.startsWith('backups.'))).toBe(false);
    const memory = await new StorageUseService({ sqlite: db.sqlite }).read();
    expect(memory.items.find((i) => i.setting === 'transcripts.keep_per_mode')).toMatchObject({
      count: null,
      bytes: null,
    });
  });
});
