/**
 * Size of the master's data dir (task VM-26, `GET /system/storage`, Settings › About): a walk of everything under it,
 * measured on demand and cached, so the About page does not walk a large tree on every visit. The walk is capped by
 * entries and time (a data dir with millions of files must not stall the master): `truncated` then says the size is a
 * lower bound. Symlinks are counted as links, never followed; unreadable entries are skipped.
 */
import { lstat, readdir } from 'node:fs/promises';
import { statfsSync } from 'node:fs';
import { join } from 'node:path';
import type { MasterStorage } from '@vibem/shared';

export interface StorageMeterOptions {
  dataDir: string;
  /** How long a measurement is reused (default 10 minutes). */
  ttlMs?: number;
  /** The walk stops after this many entries (default 500 000) … */
  maxEntries?: number;
  /** … or after this long (default 20 s). */
  maxMs?: number;
  now?: () => number;
  /** Filesystem size and free space of `path`; tests replace it. */
  statfs?: (path: string) => { total_bytes: number; free_bytes: number };
}

const defaultStatfs = (path: string) => {
  const s = statfsSync(path);
  return { total_bytes: s.blocks * s.bsize, free_bytes: s.bavail * s.bsize };
};

export class StorageMeter {
  private cached: { at: number; value: MasterStorage } | null = null;
  private running: Promise<MasterStorage> | null = null;

  constructor(private readonly opts: StorageMeterOptions) {}

  /** The cached measurement while fresh, else a new one (concurrent callers share it). */
  read(): Promise<MasterStorage> {
    const now = (this.opts.now ?? Date.now)();
    if (this.cached && now - this.cached.at < (this.opts.ttlMs ?? 600_000)) {
      return Promise.resolve({ ...this.cached.value, disk: this.disk() });
    }
    this.running ??= this.measure().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private disk(): MasterStorage['disk'] {
    try {
      return (this.opts.statfs ?? defaultStatfs)(this.opts.dataDir);
    } catch {
      return null;
    }
  }

  private async measure(): Promise<MasterStorage> {
    const now = this.opts.now ?? Date.now;
    const started = now();
    const maxEntries = this.opts.maxEntries ?? 500_000;
    const maxMs = this.opts.maxMs ?? 20_000;
    let bytes = 0;
    let files = 0;
    let entries = 0;
    let truncated = false;
    let error: string | null = null;
    try {
      await lstat(this.opts.dataDir);
      const stack = [this.opts.dataDir];
      walk: while (stack.length) {
        const dir = stack.pop()!;
        let list;
        try {
          list = await readdir(dir, { withFileTypes: true });
        } catch {
          continue; // unreadable directory: skipped
        }
        for (const entry of list) {
          if (++entries > maxEntries || now() - started > maxMs) {
            truncated = true;
            break walk;
          }
          const path = join(dir, entry.name);
          if (entry.isDirectory()) {
            stack.push(path);
            continue;
          }
          try {
            bytes += (await lstat(path)).size;
            files++;
          } catch {
            // vanished or unreadable: skipped
          }
        }
      }
    } catch (err) {
      error = `cannot read the data dir: ${(err as NodeJS.ErrnoException).code ?? 'error'}`;
    }
    const value: MasterStorage = {
      data_dir: this.opts.dataDir,
      bytes: error ? null : bytes,
      files,
      truncated,
      measured_at: error ? null : new Date(now()).toISOString(),
      disk: this.disk(),
      error,
    };
    if (!error) this.cached = { at: now(), value };
    return value;
  }
}
