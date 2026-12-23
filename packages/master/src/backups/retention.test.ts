// Retention and schedule beside backups of chosen parts (VM-2384, SPEC §15): a copy of one part neither delays the
// scheduled backup nor pushes out the ones the master can be restored from.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BackupPartId, ConfigOverrides } from '@vibem/shared';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BackupService } from './service.js';

const HOUR = 3_600_000;
/** A small `backups.keep` and a check every 4 h: each backup is real disk work, and the rules are the same. */
const KEEP = 3;
const TICK = 4;
let tmp: string;
let data: string;
let db: Database.Database;
let clock: number;
let global: ConfigOverrides;
let service: BackupService;

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-retention-'));
  data = join(tmp, 'data');
  mkdirSync(join(data, 'tls'), { recursive: true });
  writeFileSync(join(data, 'tls', 'ca.crt'), 'ca');
  writeFileSync(join(data, 'master.key'), 'k'.repeat(32));
  // A tiny database: these tests take dozens of backups.
  db = new Database(join(data, 'vibemachine.db'));
  db.exec('CREATE TABLE t (v TEXT)');
  global = { backups: { keep: KEEP } };
  clock = Date.parse('2026-12-01T03:00:00Z');
  service = new BackupService({
    dataDir: data,
    sqlite: db,
    globalConfig: () => global,
    vaultKey: 'data_dir',
    version: '0.0.0',
    now: () => clock,
  });
});
afterEach(async () => {
  db.close();
  await rm(tmp, { recursive: true, force: true });
});

const take = (params: Record<string, unknown>) =>
  service.runner()({
    job: undefined as never,
    params: params as never,
    attempt: 1,
    signal: new AbortController().signal,
    progress: () => undefined,
    log: () => undefined,
  });
const setParts = (parts: BackupPartId[]) => {
  global = { backups: { keep: KEEP, parts } };
};
/** The regular check of the master (app.ts `backupTick`). */
const tick = async () => {
  if (await service.due()) await take({ trigger: 'scheduled' });
};
const withDatabase = async () => (await service.list()).items.filter((b) => b.parts.includes('database')).length;

describe('a daily copy of one part beside the scheduled full backups', () => {
  it('leaves full backups to restore from', async () => {
    await tick();
    expect(await withDatabase()).toBe(1);
    // Every day the owner's cron copies the certificates; the master looks regularly whether a full backup is due.
    for (let day = 0; day < 5; day++) {
      for (let h = 0; h < 24; h += TICK) {
        clock += TICK * HOUR;
        if (h === 20) await take({ trigger: 'manual', parts: ['tls'] });
        await tick();
      }
    }
    const { items, keep } = await service.list();
    expect(existsSync(items[0]!.path)).toBe(true);
    expect(
      await withDatabase(),
      `after 5 days: ${items.length} backups (keep ${keep}), parts ${JSON.stringify(items.map((b) => b.parts.join('+')))}`,
    ).toBeGreaterThan(0);
  });

  it('control: without the partial copies there is a full backup of every day', async () => {
    await tick();
    for (let h = 0; h < 5 * 24; h += TICK) {
      clock += TICK * HOUR;
      await tick();
    }
    expect(await withDatabase()).toBe((await service.list()).keep);
  });

  it('many partial copies at once: the full ones stay, the partial ones are kept `keep` times apart', async () => {
    const full: string[] = [];
    for (let i = 0; i < 5; i++) {
      await take({ trigger: 'manual' });
      full.unshift((await service.list()).items[0]!.name);
      clock += HOUR;
    }
    for (let i = 0; i < 5; i++) {
      await take({ trigger: 'manual', parts: ['tls'] });
      clock += 1000;
    }
    const { items } = await service.list();
    expect(items.filter((b) => b.parts.includes('database')).map((b) => b.name)).toEqual(full.slice(0, KEEP));
    expect(items.filter((b) => !b.parts.includes('database'))).toHaveLength(KEEP);
  });

  it('due: only a backup with every part of a scheduled one resets the clock', async () => {
    await take({ trigger: 'manual', parts: ['database', 'vault_key'] });
    expect(await service.due()).toBe(true); // no tls
    await take({ trigger: 'manual' });
    expect(await service.due()).toBe(false);
    // A pick of repos is not the git part.
    mkdirSync(join(data, 'git', 'repos', 'a.git'), { recursive: true });
    writeFileSync(join(data, 'git', 'repos', 'a.git', 'HEAD'), 'ref');
    clock += 1000;
    await take({ trigger: 'manual', repos: ['a'] });
    expect(await service.due()).toBe(true);
    await take({ trigger: 'manual' });
    expect(await service.due()).toBe(false);
  });

  it('due: a chosen schedule (`backups.parts`) is satisfied by its own parts', async () => {
    setParts(['tls']);
    await tick();
    expect((await service.list()).items.map((b) => b.parts)).toEqual([['tls']]);
    expect(await service.due()).toBe(false);
    clock += 24 * HOUR;
    expect(await service.due()).toBe(true);
  });

  it('the newest backup with a part no other kept one has stays: a new part, a narrower schedule', async () => {
    const tls = async (n: number) => {
      for (let i = 0; i < n; i++) {
        clock += 1000;
        await take({ trigger: 'manual', parts: ['tls'] });
      }
    };
    await take({ trigger: 'manual' });
    // The first artifact makes the full backup lack a part: it counts as a partial one, yet it has the only database.
    mkdirSync(join(data, 'artifacts'));
    await tls(5);
    expect(await withDatabase()).toBe(1);
    setParts(['tls']);
    await tls(5);
    expect(await withDatabase()).toBe(1);
  });
});
