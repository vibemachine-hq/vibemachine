/**
 * The reports about ended and salvaged runs the master has not confirmed yet, on disk (VM-2286): a node process that
 * stops with a report still waiting for its connection, or not confirmed, leaves it to the next one. One file per run
 * and report type (`<dir>/<run id>.exit.json`, `.salvaged.json`), a later report of the same type replaces it. Written
 * synchronously: once `reportRun` returned, the run's own record may be gone and the process may end.
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NodeRunExitMessage, NodeRunSalvagedMessage } from '@vibem/shared';
import { NodeRunExitMessage as ExitSchema, NodeRunSalvagedMessage as SalvagedSchema } from '@vibem/shared/node';

export type StoredReport = NodeRunExitMessage | NodeRunSalvagedMessage;

/** As long as the master takes a run's salvaged work: an older report changes nothing any more. */
const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const FILE = /^[0-9A-Z]{26}\.(exit|salvaged)\.json$/;

export class ReportStore {
  /** What each file holds, so that confirming a report never removes the one that replaced it. */
  private readonly held = new Map<string, StoredReport>();

  constructor(
    private readonly dir: string,
    private readonly log?: (msg: string) => void,
  ) {}

  private name(msg: StoredReport): string {
    return `${msg.run_id}.${msg.type === 'run.exit' ? 'exit' : 'salvaged'}.json`;
  }

  /** The reports a previous node process left, oldest first; unreadable and too old ones are removed. */
  load(now: number): StoredReport[] {
    let names: string[];
    try {
      names = readdirSync(this.dir).filter((n) => FILE.test(n));
    } catch {
      return [];
    }
    const out: StoredReport[] = [];
    for (const name of names) {
      if (this.held.has(name)) continue;
      try {
        const raw = JSON.parse(readFileSync(join(this.dir, name), 'utf8')) as unknown;
        const msg = name.endsWith('.exit.json') ? ExitSchema.parse(raw) : SalvagedSchema.parse(raw);
        if (this.name(msg) !== name) throw new Error('it names another run');
        if (now - Date.parse(msg.at) > MAX_AGE_MS) throw new Error('older than 7 days');
        this.held.set(name, msg);
        out.push(msg);
      } catch (err) {
        this.log?.(`stored run report ${name} dropped: ${(err as Error).message}`);
        rmSync(join(this.dir, name), { force: true });
      }
    }
    return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }

  /** Keeps a report; a failure (full disk) is logged, the report still goes out from memory. */
  put(msg: StoredReport): void {
    const name = this.name(msg);
    const file = join(this.dir, name);
    this.held.set(name, msg);
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writeFileSync(`${file}.tmp`, JSON.stringify(msg), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch (err) {
      this.log?.(`run ${msg.run_id}: storing its ${msg.type} failed: ${(err as Error).message}`);
    }
  }

  /** The master has this report, or nobody needs it any more. */
  drop(msg: StoredReport): void {
    const name = this.name(msg);
    if (this.held.get(name) !== msg) return;
    this.held.delete(name);
    try {
      rmSync(join(this.dir, name), { force: true });
    } catch (err) {
      this.log?.(`run ${msg.run_id}: removing its stored ${msg.type} failed: ${(err as Error).message}`);
    }
  }
}
