/**
 * The registry's newest version of a catalog tool (task VM-1268, design VM-877 03: "newest 2.1.330 · checked 2 h ago ·
 * Check now" in the tool drawer). Answers the newer of two sources: the last `tool_update` job of any node that asked
 * the registry for the tool (its result `tools.<name>.latest`, at the job's end) and the last on-demand check (Check
 * now: the registry at once, kept in memory — a restart falls back to the jobs). Only `tool` entries (npm packages)
 * have a registry version; nothing is installed.
 */
import type { ToolRegistry } from '@vibem/node';
import type { ToolLatest } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { toolCatalog } from './preinstall.js';
import { TOOL_UPDATE_JOB } from './updates.js';

/** How many of the newest tool_update jobs are searched for a tool's latest version. */
const JOBS_SCANNED = 50;

export interface ToolLatestOptions {
  repos: Pick<Repositories, 'config' | 'jobs'>;
  registry: ToolRegistry;
  now?: () => Date;
}

interface Checked {
  latest: string | null;
  checked_at: string | null;
  error: string | null;
  /** When the failed check ran: a node check after it makes the error old news. */
  error_at?: string;
}

export class ToolLatestService {
  private readonly checked = new Map<string, Checked>();

  constructor(private readonly opts: ToolLatestOptions) {}

  private entry(name: string): { name: string; package: string } {
    const t = toolCatalog(this.opts.repos).tools.find((x) => x.name === name);
    if (!t) throw HttpError.notFound(`no catalog tool ${name}`);
    if (t.source !== 'tool') {
      throw new HttpError(
        400,
        'validation_failed',
        `${name} is a ${t.source} entry: only tools have a registry version`,
        [{ path: 'params.name', message: 'expected a catalog entry of source tool' }],
      );
    }
    return { name: t.name, package: t.package };
  }

  /** The newest version a node's tool_update check found, with the job's end. */
  private fromJobs(name: string): { latest: string; at: string } | null {
    for (const job of this.opts.repos.jobs.list({ kind: TOOL_UPDATE_JOB, status: 'succeeded', limit: JOBS_SCANNED })) {
      const tools = (job.result as { tools?: Record<string, { latest?: unknown }> } | null)?.tools;
      const latest = tools?.[name]?.latest;
      if (typeof latest === 'string' && latest) return { latest, at: job.ended_at ?? job.created_at };
    }
    return null;
  }

  /** `GET /tools/catalog/:name/latest`. */
  get(name: string): ToolLatest {
    const t = this.entry(name);
    const job = this.fromJobs(t.name);
    const now = this.checked.get(t.name);
    const stale = !!(now?.error_at && job && Date.parse(job.at) > Date.parse(now.error_at));
    const base = { name: t.name, package: t.package, error: stale ? null : (now?.error ?? null) };
    // The newer answer wins; a failed on-demand check (no version) leaves the job's.
    if (now?.latest && now.checked_at && (!job || Date.parse(now.checked_at) >= Date.parse(job.at))) {
      return { ...base, latest: now.latest, checked_at: now.checked_at, source: 'now' };
    }
    if (job) return { ...base, latest: job.latest, checked_at: job.at, source: 'check' };
    return { ...base, latest: null, checked_at: null, source: null };
  }

  /** `POST /tools/catalog/:name/latest` (Check now). */
  async check(name: string): Promise<ToolLatest> {
    const t = this.entry(name);
    const at = (this.opts.now?.() ?? new Date()).toISOString();
    const before = this.checked.get(t.name);
    try {
      const latest = await this.opts.registry.latest(t.package);
      this.checked.set(t.name, { latest, checked_at: at, error: null });
    } catch (err) {
      const error = (err as Error).message.slice(0, 500) || 'the registry did not answer';
      this.checked.set(t.name, {
        latest: before?.latest ?? null,
        checked_at: before?.checked_at ?? null,
        error,
        error_at: at,
      });
    }
    return this.get(t.name);
  }
}
