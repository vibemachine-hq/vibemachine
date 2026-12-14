/**
 * What each Storage and retention setting governs now (VM-1737, `GET /system/storage/use`, Settings › General ›
 * Storage and retention): the activity log and entity history (rows; bytes from SQLite's dbstat, history per entity
 * type estimated from its stored data), transcripts on disk, the backups in the backup directory, retired memory entries (VM-1926), deleted projects in
 * the trash and dormant / archived workshops (counts only: their size is not known to the master). Measured on demand
 * and cached like the data dir size (`StorageMeter`), so the settings page does not walk the transcripts on every visit.
 */
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import type { StorageUse, StorageUseItem } from '@vibem/shared';

/** The entity types of `history.retention_days.*`, as `entity_history.entity` stores them. */
export const HISTORY_ENTITIES = ['task', 'project', 'milestone', 'config'] as const;

export interface StorageUseOptions {
  sqlite: Database.Database;
  /** Where transcripts are written (`<data dir>/transcripts`); undefined = in memory, nothing on disk. */
  transcriptsDir?: string;
  /** The backups in the backup directory (`BackupService.list`); undefined = no backups on this master. */
  backups?: () => Promise<{ items: readonly { bytes?: number | null }[] }>;
  /** How long a measurement is reused (default 10 minutes). */
  ttlMs?: number;
  /** The transcripts walk stops after this many entries (default 200 000); the size is then a lower bound. */
  maxEntries?: number;
  now?: () => number;
}

export class StorageUseService {
  private cached: { at: number; value: StorageUse } | null = null;
  private running: Promise<StorageUse> | null = null;
  private dbstat: boolean | null = null;

  constructor(private readonly opts: StorageUseOptions) {}

  /** The cached measurement while fresh, else a new one (concurrent callers share it). */
  read(): Promise<StorageUse> {
    const now = (this.opts.now ?? Date.now)();
    if (this.cached && now - this.cached.at < (this.opts.ttlMs ?? 600_000)) return Promise.resolve(this.cached.value);
    this.running ??= this.measure().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async measure(): Promise<StorageUse> {
    const now = (this.opts.now ?? Date.now)();
    const items: StorageUseItem[] = [];
    const events = this.table('events');
    items.push({
      setting: 'activity.retention_days',
      what: 'activity log entries',
      one: 'activity log entry',
      ...events,
      approx: false,
    });
    for (const h of this.history())
      items.push({
        setting: `history.retention_days.${h.entity}`,
        what: `${h.entity} versions`,
        one: `${h.entity} version`,
        ...h.use,
      });
    const transcripts = await this.transcripts();
    items.push({
      setting: 'transcripts.keep_per_mode',
      what: 'transcript files',
      one: 'transcript file',
      ...transcripts,
    });
    const backups = await this.backups();
    if (backups) {
      items.push({ setting: 'backups.keep', what: 'backups', one: 'backup', ...backups, approx: false });
    }
    // VM-1926: retired memory entries (superseded or stale) the retention deletes after its days.
    items.push({
      setting: 'memory.retired_delete_days',
      what: 'retired memory entries',
      one: 'retired memory entry',
      count: this.count('SELECT count(*) AS n FROM memories WHERE superseded_by IS NOT NULL OR stale_at IS NOT NULL'),
      bytes: null,
      approx: false,
    });
    const trashed = this.count('SELECT count(*) AS n FROM projects WHERE deleted_at IS NOT NULL AND internal = 0');
    items.push({
      setting: 'trash.retention_days',
      what: 'deleted projects',
      one: 'deleted project',
      count: trashed,
      bytes: null,
      approx: false,
    });
    const dormant = this.count(
      "SELECT count(*) AS n FROM projects WHERE kind = 'workshop' AND internal = 0 AND deleted_at IS NULL " +
        "AND dormant_since IS NOT NULL AND status IN ('active', 'paused')",
    );
    items.push({
      setting: 'workshop.sleep_after_days',
      what: 'dormant workshops',
      one: 'dormant workshop',
      count: dormant,
      bytes: null,
      approx: false,
    });
    const archived = this.count(
      "SELECT count(*) AS n FROM projects WHERE kind = 'workshop' AND internal = 0 AND deleted_at IS NULL " +
        "AND status = 'archived'",
    );
    items.push({
      setting: 'workshop.archive_after_days',
      what: 'archived workshops',
      one: 'archived workshop',
      count: archived,
      bytes: null,
      approx: false,
    });
    const value: StorageUse = { measured_at: new Date(now).toISOString(), items };
    this.cached = { at: now, value };
    return value;
  }

  private count(sql: string): number | null {
    try {
      return (this.opts.sqlite.prepare(sql).get() as { n: number }).n;
    } catch {
      return null;
    }
  }

  private hasDbstat(): boolean {
    if (this.dbstat === null) {
      try {
        this.opts.sqlite.prepare('SELECT 1 FROM dbstat LIMIT 1').all();
        this.dbstat = true;
      } catch {
        this.dbstat = false;
      }
    }
    return this.dbstat;
  }

  /** Rows of a table and, with dbstat, the bytes of the table and its indexes. */
  private table(name: string): { count: number | null; bytes: number | null } {
    const count = this.count(`SELECT count(*) AS n FROM "${name}"`);
    if (!this.hasDbstat()) return { count, bytes: null };
    try {
      const r = this.opts.sqlite
        .prepare(
          'SELECT sum(s.pgsize) AS bytes FROM dbstat AS s JOIN sqlite_schema AS m ON m.name = s.name ' +
            'WHERE s.aggregate = 1 AND m.tbl_name = ?',
        )
        .get(name) as { bytes: number | null };
      return { count, bytes: r.bytes ?? 0 };
    } catch {
      return { count, bytes: null };
    }
  }

  /**
   * Versions per entity type, with their share of the table's bytes (by stored data length; the table's size when
   * dbstat is there, else the data length alone) — an estimate either way.
   */
  private history(): { entity: string; use: Omit<StorageUseItem, 'setting' | 'what' | 'one'> }[] {
    let rows: { entity: string; n: number; len: number | null }[];
    try {
      rows = this.opts.sqlite
        .prepare('SELECT entity, count(*) AS n, sum(length(data)) AS len FROM entity_history GROUP BY entity')
        .all() as typeof rows;
    } catch {
      return HISTORY_ENTITIES.map((entity) => ({ entity, use: { count: null, bytes: null, approx: true } }));
    }
    const total = this.table('entity_history').bytes;
    const lenSum = rows.reduce((s, r) => s + (r.len ?? 0), 0);
    return HISTORY_ENTITIES.map((entity) => {
      const r = rows.find((x) => x.entity === entity);
      const len = r?.len ?? 0;
      const bytes = total !== null && lenSum > 0 ? Math.round((total * len) / lenSum) : len;
      return { entity, use: { count: r?.n ?? 0, bytes, approx: true } };
    });
  }

  /** Files and bytes under the transcripts dir; `approx` when the walk stopped early (a lower bound). */
  private async transcripts(): Promise<Omit<StorageUseItem, 'setting' | 'what' | 'one'>> {
    const dir = this.opts.transcriptsDir;
    if (!dir) return { count: null, bytes: null, approx: false };
    const max = this.opts.maxEntries ?? 200_000;
    let files = 0;
    let bytes = 0;
    let entries = 0;
    const stack = [dir];
    while (stack.length) {
      const at = stack.pop()!;
      const list = await readdir(at, { withFileTypes: true }).catch(() => []);
      for (const e of list) {
        if (++entries > max) return { count: files, bytes, approx: true };
        const path = join(at, e.name);
        if (e.isDirectory()) {
          stack.push(path);
          continue;
        }
        const st = await lstat(path).catch(() => null);
        if (!st) continue;
        files++;
        bytes += st.size;
      }
    }
    return { count: files, bytes, approx: false };
  }

  private async backups(): Promise<{ count: number; bytes: number | null } | null> {
    if (!this.opts.backups) return null;
    try {
      const { items } = await this.opts.backups();
      const sizes = items.map((b) => b.bytes);
      return {
        count: items.length,
        bytes: sizes.every((b) => typeof b === 'number') ? sizes.reduce<number>((s, b) => s + (b as number), 0) : null,
      };
    } catch {
      return { count: 0, bytes: null };
    }
  }
}
