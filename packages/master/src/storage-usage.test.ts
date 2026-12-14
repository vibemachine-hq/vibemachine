// What the retention settings keep now (VM-1737): sizes and counts per item of Storage and retention.
import type { BackupList, MasterStorage } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { storageUsage } from './storage-usage.js';

const meter = (m: Partial<MasterStorage>) => ({
  read: async (): Promise<MasterStorage> => ({
    data_dir: '/data/transcripts',
    bytes: 0,
    files: 0,
    truncated: false,
    measured_at: '2026-12-14T08:00:00.000Z',
    disk: null,
    error: null,
    ...m,
  }),
});

const backupList = (sizes: number[]): BackupList =>
  ({
    dir: '/data/backups',
    interval_hours: 24,
    keep: 7,
    items: sizes.map((bytes, i) => ({ name: `b${i}`, bytes })),
  }) as unknown as BackupList;

describe('storageUsage (VM-1737)', () => {
  it('sizes from the table statistics, the transcripts walk and the backups; counts of trash and workshops', async () => {
    const u = await storageUsage({
      tables: () => ({
        at: '2026-12-14T07:45:00.000Z',
        from: 'dbstat',
        tables: { events: [34012, 18_000_000], entity_history: [120, 40_960] },
      }),
      transcripts: meter({ bytes: 5_000_000, files: 42, truncated: true }),
      backups: async () => backupList([1000, 2000]),
      projects: () => [
        { kind: 'product', status: 'deleted', dormant_since: null },
        { kind: 'workshop', status: 'active', dormant_since: '2026-12-01T00:00:00.000Z' },
        { kind: 'workshop', status: 'archived', dormant_since: '2026-11-01T00:00:00.000Z' },
        { kind: 'workshop', status: 'active', dormant_since: null },
        { kind: 'workshop', status: 'deleted', dormant_since: null },
      ],
    });
    const by = Object.fromEntries(u.items.map((i) => [i.id, i]));
    expect(by.activity).toMatchObject({ settings: ['activity.retention_days'], count: 34012, bytes: 18_000_000 });
    expect(by.history).toMatchObject({ settings: ['history.retention_days.*'], count: 120, bytes: 40_960 });
    expect(by.transcripts).toMatchObject({ count: 42, bytes: 5_000_000, note: expect.stringContaining('lower bound') });
    expect(by.backups).toMatchObject({ count: 2, bytes: 3000, note: 'in /data/backups' });
    expect(by.trash).toMatchObject({ count: 2, bytes: null });
    expect(by.workshops).toMatchObject({ count: 3, bytes: null, note: '1 dormant, 1 archived' });
    // The oldest measurement.
    expect(u.measured_at).toBe('2026-12-14T07:45:00.000Z');
  });

  it('unknown where the master cannot tell: no statistics, no backups, an unreadable dir; no dir yet = empty', async () => {
    const none = await storageUsage({
      tables: () => ({ at: '2026-12-14T07:45:00.000Z', from: 'rows', tables: { events: [5, null] } }),
      transcripts: meter({ bytes: null, error: 'cannot read the data dir: EACCES', measured_at: null }),
      projects: () => [],
    });
    const by = Object.fromEntries(none.items.map((i) => [i.id, i]));
    expect(by.activity).toMatchObject({ count: 5, bytes: null, note: expect.stringContaining('dbstat') });
    expect(by.history).toMatchObject({ count: null, bytes: null });
    expect(by.transcripts).toMatchObject({ count: null, bytes: null });
    expect(by.backups).toMatchObject({ count: null, bytes: null });
    expect(by.workshops).toMatchObject({ count: 0, note: null });

    const fresh = await storageUsage({
      transcripts: meter({ bytes: null, error: 'cannot read the data dir: ENOENT', measured_at: null }),
      backups: async () => {
        throw new Error('boom');
      },
      projects: () => [],
    });
    expect(fresh.items.find((i) => i.id === 'transcripts')).toMatchObject({ count: 0, bytes: 0 });
    expect(fresh.items.find((i) => i.id === 'backups')).toMatchObject({ count: null, bytes: null });
    expect(fresh.measured_at).toBeNull();
  });
});
