import { join } from 'node:path';
import {
  BACKUP_PARTS,
  DEFAULT_CONFIG,
  resolveConfig,
  type BackupEstimate,
  type BackupList,
  type BackupPartId,
  type ConfigOverrides,
  type JsonObject,
} from '@vibem/shared';
import type Database from 'better-sqlite3';
import { migrationState } from '../db/database.js';
import type { JobRunner } from '../jobs/service.js';
import {
  createBackup,
  defaultParts,
  deleteBackup,
  estimateBackup,
  holdsParts,
  isBackupName,
  listBackups,
  presentParts,
} from './snapshot.js';

export type BackupsConfig = (typeof DEFAULT_CONFIG)['backups'];

export interface BackupServiceOptions {
  dataDir: string;
  sqlite: Database.Database;
  /** Global config layer (backups are global settings). */
  globalConfig: () => ConfigOverrides | undefined;
  /** Where the vault key came from: copied only when it is `<data>/master.key`. */
  vaultKey: 'data_dir' | 'external' | 'none';
  /** The database file, for the size estimate (absent: in-memory). */
  dbPath?: string;
  version: string;
  now?: () => number;
}

/** Scheduled and on-demand backups of a master (SPEC §15, task VM-6); the `backup` job runs {@link runner}. */
export class BackupService {
  private readonly now: () => number;

  constructor(private readonly opts: BackupServiceOptions) {
    this.now = opts.now ?? Date.now;
  }

  config(): BackupsConfig {
    try {
      const global = this.opts.globalConfig();
      return resolveConfig(global ? { global } : {}).config.backups;
    } catch {
      return DEFAULT_CONFIG.backups;
    }
  }

  dir(config = this.config()): string {
    return config.path ?? join(this.opts.dataDir, 'backups');
  }

  async list(): Promise<BackupList> {
    const config = this.config();
    const dir = this.dir(config);
    return { dir, interval_hours: config.interval_hours, keep: config.keep, items: await listBackups(dir) };
  }

  /** The parts of scheduled backups and of a `POST /backup` without `parts` (VM-1530). */
  scheduledParts(config = this.config()): BackupPartId[] {
    return config.parts ?? defaultParts(config);
  }

  /** What each part would take now and the built-in git repos (VM-1530). */
  async estimate(): Promise<BackupEstimate> {
    const scheduled = new Set(this.scheduledParts());
    const e = await estimateBackup({
      dataDir: this.opts.dataDir,
      ...(this.opts.dbPath ? { dbPath: this.opts.dbPath } : {}),
      vaultKey: this.opts.vaultKey,
    });
    return { parts: e.parts.map((p) => ({ ...p, scheduled: scheduled.has(p.part) })), repos: e.repos };
  }

  /** The directory of a complete backup, or undefined. */
  async find(name: string): Promise<string | undefined> {
    if (!isBackupName(name)) return undefined;
    return (await listBackups(this.dir())).find((b) => b.name === name)?.path;
  }

  /** Deletes a complete backup; false when there is none of that name. */
  async remove(name: string): Promise<boolean> {
    return deleteBackup(this.dir(), name);
  }

  /**
   * Whether a scheduled backup is due: on, and no backup newer than the interval that holds every part a scheduled one
   * would take now (a backup of chosen parts does not replace it, VM-2384).
   */
  async due(): Promise<boolean> {
    const config = this.config();
    if (config.interval_hours === null) return false;
    const parts = await presentParts(this.opts.dataDir, this.scheduledParts(config), this.opts.vaultKey);
    const newest = (await listBackups(this.dir(config))).find((b) => holdsParts(b, parts));
    if (!newest) return true;
    return this.now() - Date.parse(newest.created_at) >= config.interval_hours * 3600_000 - 60_000;
  }

  /**
   * Writes a full backup now outside the job queue (admin, before infrastructure migrations: never the scheduled
   * subset, VM-1530); returns its path.
   */
  async backupNow(trigger: string, log: (line: string) => void = () => undefined): Promise<string> {
    const result = await this.runner()({
      job: undefined as never,
      params: { trigger, full: true },
      attempt: 1,
      signal: new AbortController().signal,
      progress: () => undefined,
      log,
    });
    return String((result as { path: string }).path);
  }

  /**
   * The `backup` job: params `{trigger, parts?, repos?, full?}` (`full`: every part by the settings, ignoring
   * `backups.parts`); the result is the manifest summary.
   */
  runner(override: { dir?: string } = {}): JobRunner {
    return async ({ params, progress, log, signal }) => {
      const config = this.config();
      const { applied } = migrationState(this.opts.sqlite);
      const asked = Array.isArray(params.parts)
        ? BACKUP_PARTS.filter((p) => (params.parts as unknown[]).includes(p))
        : undefined;
      const repos = Array.isArray(params.repos) ? params.repos.filter((r): r is string => typeof r === 'string') : null;
      const { manifest, path, removed } = await createBackup({
        dataDir: this.opts.dataDir,
        db: this.opts.sqlite,
        dir: override.dir ?? this.dir(config),
        keep: config.keep,
        transcripts: config.transcripts,
        registry: config.registry,
        project_files: config.project_files,
        parts:
          asked && asked.length > 0 ? asked : params.full === true ? defaultParts(config) : this.scheduledParts(config),
        scheduled: this.scheduledParts(config),
        repos,
        vaultKey: this.opts.vaultKey,
        migrations: applied,
        version: this.opts.version,
        trigger: typeof params.trigger === 'string' ? params.trigger : 'manual',
        now: this.now,
        log,
        progress,
        signal,
      });
      progress(100, 'done');
      log(`backup written to ${path} (${manifest.bytes} bytes)`);
      return {
        name: manifest.name,
        path,
        bytes: manifest.bytes,
        migrations: manifest.migrations,
        vault_key: manifest.vault_key,
        parts: manifest.parts ?? [],
        repos: manifest.repos ?? null,
        sensitive: manifest.vault_key === 'included',
        removed,
      } satisfies JsonObject;
    };
  }
}
