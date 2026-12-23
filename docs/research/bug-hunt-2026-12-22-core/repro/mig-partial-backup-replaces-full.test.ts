// VM-2222: backups of chosen parts (`vibem backup --only …`, VM-1530) count like full ones (backups/snapshot.ts
// `pruneBackups`, backups/service.ts `due`): each one postpones the scheduled full backup by a day, and `backups.keep` of them
// delete every full backup. A master whose owner takes a small daily copy ends without any backup it can be restored from.
// Expected: SPEC §15 "afterwards all but the newest `backups.keep` are deleted", "scheduled every `backups.interval_hours`": the
// retention keeps restorable backups; a copy of one part must not remove or replace the last ones that hold the database.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigOverrides } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BackupService } from '../../../../packages/master/src/backups/service.js';
import { createMasterDatabase, type MasterDatabase } from '../../../../packages/master/src/db/index.js';

const HOUR = 3_600_000;
let tmp: string;
let data: string;
let mdb: MasterDatabase;
let clock: number;
let service: BackupService;

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'mig-backups-'));
  data = join(tmp, 'data');
  mkdirSync(join(data, 'tls'), { recursive: true });
  writeFileSync(join(data, 'tls', 'ca.crt'), 'ca');
  writeFileSync(join(data, 'master.key'), 'k'.repeat(32));
  mdb = createMasterDatabase({ path: join(data, 'vibemachine.db') });
  clock = Date.parse('2026-12-01T03:00:00Z');
  service = new BackupService({
    dataDir: data,
    sqlite: mdb.sqlite,
    globalConfig: () => mdb.repos.config.get()?.data as ConfigOverrides | undefined,
    vaultKey: 'data_dir',
    version: '0.0.0',
    now: () => clock,
  });
});
afterEach(async () => {
  mdb.close();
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
/** The hourly check of the master (app.ts `backupTick`). */
const hourly = async () => {
  if (await service.due()) await take({ trigger: 'scheduled' });
};
const withDatabase = async () => (await service.list()).items.filter((b) => b.parts.includes('database')).length;

describe('a daily copy of one part beside the scheduled full backups', () => {
  it('leaves full backups to restore from', async () => {
    await hourly();
    expect(await withDatabase()).toBe(1);
    // Every day the owner's cron copies the certificates; the master looks hourly whether a full backup is due.
    for (let day = 0; day < 10; day++) {
      for (let h = 0; h < 24; h++) {
        clock += HOUR;
        if (h === 20) await take({ trigger: 'manual', parts: ['tls'] });
        await hourly();
      }
    }
    const { items, keep } = await service.list();
    expect(existsSync(items[0]!.path)).toBe(true);
    expect(
      await withDatabase(),
      `after 10 days: ${items.length} backups (keep ${keep}), parts ${JSON.stringify(items.map((b) => b.parts.join('+')))}`,
    ).toBeGreaterThan(0);
  });

  it('control: without the partial copies there is a full backup of every day', async () => {
    await hourly();
    for (let h = 0; h < 10 * 24; h++) {
      clock += HOUR;
      await hourly();
    }
    expect(await withDatabase()).toBe((await service.list()).keep);
  });
});
