import { join } from 'node:path';
import { DEFAULT_CONFIG, resolveConfig, type BackupList, type ConfigOverrides, type JsonObject } from '@vibem/shared';
import type Database from 'better-sqlite3';
import { migrationState } from '../db/database.js';
import type { JobRunner } from '../jobs/service.js';
import { createBackup, listBackups } from './snapshot.js';

export type BackupsConfig = (typeof DEFAULT_CONFIG)['backups'];

export interface BackupServiceOptions {
  dataDir: string;
  sqlite: Database.Database;
  /** Global config layer (backups are global settings). */
  globalConfig: () => ConfigOverrides | undefined;
  /** Where the vault key came from: copied only when it is `<data>/master.key`. */
  vaultKey: 'data_dir' | 'external' | 'none';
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

  /** Whether a scheduled backup is due: on, and no backup newer than the interval. */
  async due(): Promise<boolean> {
    const config = this.config();
    if (config.interval_hours === null) return false;
    const [newest] = await listBackups(this.dir(config));
    if (!newest) return true;
    return this.now() - Date.parse(newest.created_at) >= config.interval_hours * 3600_000 - 60_000;
  }

  /** Writes a backup now outside the job queue (admin, before infrastructure migrations); returns its path. */
  async backupNow(trigger: string, log: (line: string) => void = () => undefined): Promise<string> {
    const result = await this.runner()({
      job: undefined as never,
      params: { trigger },
      attempt: 1,
      signal: new AbortController().signal,
      progress: () => undefined,
      log,
    });
    return String((result as { path: string }).path);
  }

  /** The `backup` job: params `{trigger}`; the result is the manifest summary. */
  runner(override: { dir?: string } = {}): JobRunner {
    return async ({ params, progress, log, signal }) => {
      const config = this.config();
      const { applied } = migrationState(this.opts.sqlite);
      const { manifest, path, removed } = await createBackup({
        dataDir: this.opts.dataDir,
        db: this.opts.sqlite,
        dir: override.dir ?? this.dir(config),
        keep: config.keep,
        transcripts: config.transcripts,
        registry: config.registry,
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
        parts: manifest.entries.map((e) => e.path),
        removed,
      } satisfies JsonObject;
    };
  }
}
