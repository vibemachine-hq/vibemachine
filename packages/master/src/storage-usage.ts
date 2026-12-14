/**
 * What the retention settings keep now (task VM-1737, `GET /system/storage/usage`, Settings › General › Storage and
 * retention): per item its size where the master knows it and a count.
 * - activity log, entity history: rows and bytes of `events` / `entity_history` from the database statistics (bytes
 *   only where SQLite has `dbstat`; the table sizes are the ones the statistics measure every 15 minutes).
 * - transcripts: a capped, cached walk of `<data dir>/transcripts` (the same meter as the data dir's size).
 * - backups: the backups in the backup directory and their sizes (`GET /backups`).
 * - deleted projects and workshops: counts only (their data has no size of its own on the master).
 */
import type { BackupList, MasterStorage, Project, StorageUsage } from '@vibem/shared';
import type { DbTableSizes } from './dbmaint/stats.js';

export interface StorageUsageSources {
  /** Latest table sizes of the database statistics; absent = no statistics (in-memory database). */
  tables?: (() => DbTableSizes) | undefined;
  /** A meter of the transcripts dir; absent = no transcript store. */
  transcripts?: { read: () => Promise<MasterStorage> } | undefined;
  /** The backup list; absent = no backups (in-memory database). */
  backups?: (() => Promise<BackupList>) | undefined;
  projects: () => readonly Pick<Project, 'kind' | 'status' | 'dormant_since'>[];
}

type Item = StorageUsage['items'][number];

export async function storageUsage(src: StorageUsageSources): Promise<StorageUsage> {
  const times: string[] = [];
  let tables: DbTableSizes | undefined;
  try {
    tables = src.tables?.();
  } catch {
    tables = undefined;
  }
  if (tables) times.push(tables.at);
  const table = (name: string): Pick<Item, 'bytes' | 'count'> => {
    const t = tables?.tables[name];
    return t ? { count: t[0], bytes: t[1] } : { count: null, bytes: null };
  };
  const tableNote = tables?.from === 'rows' ? 'size not measured: SQLite has no dbstat here' : null;

  let transcripts: Pick<Item, 'bytes' | 'count' | 'note'> = { bytes: null, count: null, note: null };
  if (src.transcripts) {
    const m = await src.transcripts.read().catch(() => null);
    if (m && m.error === null) {
      transcripts = {
        bytes: m.bytes,
        count: m.files,
        note: m.truncated ? 'size is a lower bound: too many files to count' : null,
      };
      if (m.measured_at) times.push(m.measured_at);
    } else if (m?.error?.includes('ENOENT')) {
      // No transcript has been written yet.
      transcripts = { bytes: 0, count: 0, note: null };
    }
  }

  let backups: Pick<Item, 'bytes' | 'count' | 'note'> = { bytes: null, count: null, note: null };
  if (src.backups) {
    const list = await src.backups().catch(() => null);
    if (list) {
      backups = {
        bytes: list.items.reduce((n, b) => n + b.bytes, 0),
        count: list.items.length,
        note: list.dir ? `in ${list.dir}` : null,
      };
    }
  }

  const projects = src.projects();
  const trashed = projects.filter((p) => p.status === 'deleted').length;
  const workshops = projects.filter((p) => p.kind === 'workshop' && p.status !== 'deleted');
  const dormant = workshops.filter(
    (p) => (p.status === 'active' || p.status === 'paused') && p.dormant_since !== null,
  ).length;
  const archived = workshops.filter((p) => p.status === 'archived').length;

  const items: Item[] = [
    {
      id: 'activity',
      settings: ['activity.retention_days'],
      ...table('events'),
      noun: 'entry',
      note: tableNote,
    },
    {
      id: 'history',
      settings: ['history.retention_days.*'],
      ...table('entity_history'),
      noun: 'version',
      note: tableNote,
    },
    { id: 'transcripts', settings: ['transcripts.keep_per_mode'], ...transcripts, noun: 'file' },
    {
      id: 'trash',
      settings: ['trash.retention_days'],
      bytes: null,
      count: trashed,
      noun: 'project',
      note: 'in the trash',
    },
    {
      id: 'backups',
      settings: ['backups.interval_hours', 'backups.keep', 'backups.path'],
      ...backups,
      noun: 'backup',
    },
    {
      id: 'workshops',
      settings: ['workshop.sleep_after_days', 'workshop.archive_after_days'],
      bytes: null,
      count: workshops.length,
      noun: 'workshop',
      note: workshops.length ? `${dormant} dormant, ${archived} archived` : null,
    },
  ];
  times.sort();
  return { items, measured_at: times[0] ?? null };
}
