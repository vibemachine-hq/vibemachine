/**
 * Registry cleanup and usage (task VM-317, backend of VM-209; SPEC §17.40): project images live in the registry as
 * `<namespace>/<project>-<image>` (VM-208). The master lists them over the OCI distribution API
 * ({@link RegistryCatalog}), groups each repository's tags into versions by digest and sorts them newest first by the
 * config's `created`. The policy keeps current + previous (`keep` 2) per image; the job `registry.cleanup` deletes the
 * rest (daily at 03:30 in the owner's time zone, or on request). Keeping fewer than the policy needs the owner's
 * confirmation: the request answers 409 `confirmation_required` with the preview first. Platform images
 * (`vibemachine`, `vibemachine-run`, `vibem-registry-test`) belong to no project and are never touched.
 */
import {
  REGISTRY_KEEP_DEFAULT,
  type JsonObject,
  type Project,
  type RegistryCleanupRequest,
  type RegistryCleanupResult,
  type RegistryImageVersion,
  type RegistryUsage,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { JobContext, JobRunner, JobService } from '../jobs/index.js';
import type { SecretVault } from '../secrets/index.js';
import { CatalogError, type CatalogTarget, type RegistryCatalog } from './catalog.js';
import type { RegistryService } from './service.js';

export const REGISTRY_CLEANUP_JOB = 'registry.cleanup';
/** Repositories of the platform, never a project's (VM-207, VM-298, VM-206). */
export const PLATFORM_REPOSITORIES = new Set(['vibemachine', 'vibemachine-run', 'vibem-registry-test']);
/** Preview entries a 409 `confirmation_required` lists at most. */
const PREVIEW_MAX = 200;
const USAGE_CACHE_MS = 5 * 60_000;

export interface RegistryCleanupParams {
  keep: number;
  dry_run: boolean;
  project_id: string | null;
}

/** One project's images in its registry. */
interface ProjectImages {
  project: Project;
  registry: string;
  target: CatalogTarget;
  images: { repository: string; versions: RegistryImageVersion[] }[];
}

export interface RegistryCleanupDeps {
  repos: Pick<Repositories, 'projects' | 'jobs'>;
  registry: Pick<RegistryService, 'locate'>;
  vault?: Pick<SecretVault, 'get' | 'reveal'>;
  catalog: RegistryCatalog;
  now?: () => number;
  /**
   * The built-in registry's storage (task VM-292): its disk usage goes into `GET /registry/usage`, and after a cleanup
   * the job collects the blobs no image references any more (that is what frees the disk).
   */
  builtinStore?: {
    usage(): Promise<{ bytes: number; blobs: number }>;
    collect(opts?: { graceMs?: number }): Promise<{ blobs: number; bytes: number }>;
  };
}

/** Versions newest first: by `created` (unknown last), then by the highest tag. */
export function sortVersions(versions: RegistryImageVersion[]): RegistryImageVersion[] {
  const t = (v: RegistryImageVersion) => (v.created ? Date.parse(v.created) : -Infinity);
  const tag = (v: RegistryImageVersion) => [...v.tags].sort().at(-1) ?? '';
  return [...versions].sort((a, b) => t(b) - t(a) || (tag(a) < tag(b) ? 1 : tag(a) > tag(b) ? -1 : 0));
}

/** The versions beyond `keep` of every image. */
export function beyondPolicy(images: ProjectImages['images'], keep: number): RegistryImageVersion[] {
  return images.flatMap((i) => sortVersions(i.versions).slice(keep));
}

const bytes = (vs: readonly RegistryImageVersion[]) => vs.reduce((s, v) => s + (v.size_bytes ?? 0), 0);

export class RegistryCleanup {
  private readonly now: () => number;
  private cache: { at: number; usage: RegistryUsage; setting: string } | null = null;

  constructor(private readonly deps: RegistryCleanupDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * Every project's images, grouped by the registry its effective setting names (one catalog listing per registry
   * and namespace). Projects without a usable setting are skipped; `onError` hears a failed registry.
   */
  async inventory(only?: Project, onError?: (msg: string) => void): Promise<ProjectImages[]> {
    const projects = only ? [only] : this.deps.repos.projects.list({}).filter((p) => !p.deleted_at);
    const groups = new Map<string, { target: CatalogTarget; registry: string; ns: string; projects: Project[] }>();
    for (const project of projects) {
      let where: ReturnType<RegistryService['locate']>;
      try {
        where = this.deps.registry.locate(project);
      } catch {
        continue;
      }
      const secret = where.secret && this.deps.vault?.get(where.secret) ? where.secret : null;
      const key = `${where.origin} ${where.namespace} ${where.username} ${secret ?? ''}`;
      const g = groups.get(key) ?? {
        registry: where.registry,
        ns: where.namespace.toLowerCase(),
        target: {
          origin: where.origin,
          username: secret ? where.username : null,
          password: secret ? this.deps.vault!.reveal(secret) : null,
        },
        projects: [],
      };
      g.projects.push(project);
      groups.set(key, g);
    }
    const out: ProjectImages[] = [];
    for (const g of groups.values()) {
      let repos: string[];
      try {
        repos = await this.deps.catalog.repositories(g.target, `${g.ns}/`);
      } catch (err) {
        onError?.(`${g.registry}: ${(err as Error).message}`);
        continue;
      }
      // Longest slug first: `shop-api-run` belongs to project shop-api, not shop.
      const bySlug = [...g.projects].sort((a, b) => b.slug.length - a.slug.length);
      const owned = new Map<string, string[]>();
      for (const repo of repos) {
        const name = repo.slice(g.ns.length + 1);
        if (PLATFORM_REPOSITORIES.has(name)) continue;
        const p = bySlug.find((x) => name.startsWith(`${x.slug.toLowerCase()}-`) && name.length > x.slug.length + 1);
        if (p) owned.set(p.id, [...(owned.get(p.id) ?? []), repo]);
      }
      for (const project of g.projects) {
        const images: ProjectImages['images'] = [];
        try {
          for (const repository of (owned.get(project.id) ?? []).sort()) {
            const byDigest = new Map<string, RegistryImageVersion>();
            for (const tag of await this.deps.catalog.tags(g.target, repository)) {
              const m = await this.deps.catalog.manifest(g.target, repository, tag);
              if (!m) continue;
              const v = byDigest.get(m.digest);
              if (v) v.tags.push(tag);
              else
                byDigest.set(m.digest, {
                  repository,
                  digest: m.digest,
                  tags: [tag],
                  size_bytes: m.size_bytes,
                  created: m.created,
                });
            }
            images.push({ repository, versions: sortVersions([...byDigest.values()]) });
          }
        } catch (err) {
          onError?.(`${project.slug}: ${(err as Error).message}`);
          continue;
        }
        out.push({ project, registry: g.registry, target: g.target, images });
      }
    }
    return out;
  }

  /** `GET /registry/usage`: per project, cached for 5 minutes (`refresh` measures again). */
  async usage(refresh = false): Promise<RegistryUsage> {
    // The cache holds for one setting: switching the registry (kind, address) measures again (VM-292).
    const setting = this.settingKey();
    if (!refresh && this.cache && this.cache.setting === setting && this.now() - this.cache.at < USAGE_CACHE_MS) {
      return { ...this.cache.usage, last_cleanup: this.lastCleanup() };
    }
    let configured: { reason: string | null; message: string | null } = { reason: null, message: null };
    let kind: string | null = null;
    try {
      kind = this.deps.registry.locate().kind;
    } catch (err) {
      const reason = err instanceof HttpError ? (err.details as { reason?: string } | undefined)?.reason : undefined;
      configured = { reason: reason ?? 'failed', message: (err as Error).message };
    }
    const errors: string[] = [];
    const inv = await this.inventory(undefined, (m) => errors.push(m));
    const projects = inv.map((p) => {
      const versions = p.images.flatMap((i) => i.versions);
      const beyond = beyondPolicy(p.images, REGISTRY_KEEP_DEFAULT);
      return {
        project_id: p.project.id,
        slug: p.project.slug,
        name: p.project.name,
        registry: p.registry,
        images: p.images.length,
        versions: versions.length,
        size_bytes: bytes(versions),
        beyond_policy: beyond.length,
        beyond_policy_bytes: bytes(beyond),
      };
    });
    const usage: RegistryUsage = {
      configured: configured.reason === null || projects.length > 0,
      reason: configured.reason,
      message: configured.message,
      keep: REGISTRY_KEEP_DEFAULT,
      projects: projects.sort((a, b) => b.size_bytes - a.size_bytes || a.slug.localeCompare(b.slug)),
      total_bytes: projects.reduce((s, p) => s + p.size_bytes, 0),
      checked_at: new Date(this.now()).toISOString(),
      error: errors.length ? errors.join('; ').slice(0, 2000) : null,
      last_cleanup: this.lastCleanup(),
      builtin: await this.builtinUsage(kind === 'builtin'),
    };
    this.cache = { at: this.now(), usage, setting };
    return usage;
  }

  /** The platform setting's location (or its refusal) as a cache key. */
  /**
   * The built-in store's disk use (VM-388): for the built-in platform registry, or — with another kind — only when it
   * still holds data (`in_use: false`); an empty unused store is not mentioned.
   */
  private async builtinUsage(inUse: boolean): Promise<RegistryUsage['builtin']> {
    if (!this.deps.builtinStore) return null;
    const u = await this.deps.builtinStore.usage().catch(() => null);
    if (!u || (!inUse && u.bytes === 0)) return null;
    return { ...u, in_use: inUse };
  }

  private settingKey(): string {
    try {
      const { kind, registry, namespace, username, secret } = this.deps.registry.locate();
      return JSON.stringify([kind, registry, namespace, username, secret]);
    } catch (err) {
      return `error:${(err as Error).message}`;
    }
  }

  private lastCleanup(): RegistryUsage['last_cleanup'] {
    const job = this.deps.repos.jobs.list({ kind: REGISTRY_CLEANUP_JOB })[0];
    if (!job) return null;
    const r = job.result as Partial<RegistryCleanupResult> | null;
    return {
      id: job.id,
      status: job.status,
      created_at: job.created_at,
      ended_at: job.ended_at ?? null,
      error: job.error ?? null,
      deleted: Array.isArray(r?.deleted) ? r.deleted.length : null,
      freed_bytes: typeof r?.freed_bytes === 'number' ? r.freed_bytes : null,
    };
  }

  /**
   * `POST /registry/cleanup`: queues the job. Fewer than the policy keeps (`keep` < 2, not a dry run) answers 409
   * `confirmation_required` with what would go, unless `confirm_prune`.
   */
  async request(jobs: JobService, body: RegistryCleanupRequest, actor: string) {
    const keep = body.keep ?? REGISTRY_KEEP_DEFAULT;
    const dryRun = body.dry_run ?? false;
    const project = body.project ? this.project(body.project) : undefined;
    if (project) this.deps.registry.locate(project);
    else if (!this.anyConfigured()) this.deps.registry.locate();
    if (keep < REGISTRY_KEEP_DEFAULT && !dryRun && !body.confirm_prune) {
      const plan = beyondPolicy(
        (await this.inventory(project)).flatMap((p) => p.images),
        keep,
      );
      throw HttpError.conflict(
        `keeping ${keep} version(s) per image deletes ${plan.length} version(s) (${bytes(plan)} bytes), ` +
          'previous versions included — nothing to roll back to; confirm to delete',
        {
          reason: 'confirmation_required',
          keep,
          versions: plan.length,
          bytes: bytes(plan),
          preview: plan.slice(0, PREVIEW_MAX),
        },
      );
    }
    return this.enqueue(jobs, { keep, dry_run: dryRun, project_id: project?.id ?? null }, actor);
  }

  enqueue(jobs: Pick<JobService, 'enqueue'>, params: RegistryCleanupParams, actor: string) {
    const { job } = jobs.enqueue(
      {
        kind: REGISTRY_CLEANUP_JOB,
        scope: params.project_id ? 'project' : 'global',
        project_id: params.project_id,
        params: params as unknown as JsonObject,
        max_attempts: 1,
        created_by: actor,
      },
      { reuseActive: true },
    );
    return { job_id: job.id, job };
  }

  /** Whether the platform or any project has a usable registry setting. */
  anyConfigured(): boolean {
    const usable = (p?: Project) => {
      try {
        this.deps.registry.locate(p);
        return true;
      } catch {
        return false;
      }
    };
    return usable() || this.deps.repos.projects.list({}).some((p) => !p.deleted_at && usable(p));
  }

  /** The job: deletes the versions beyond `keep` of every image (or one project's), logging each. */
  runner(): JobRunner {
    return async (ctx: JobContext) => {
      const p = ctx.params as unknown as RegistryCleanupParams;
      const project = p.project_id ? this.deps.repos.projects.get(p.project_id) : undefined;
      if (p.project_id && !project) throw new Error(`project ${p.project_id} no longer exists`);
      const errors: string[] = [];
      ctx.progress(5, 'listing the registry');
      const inv = await this.inventory(project, (m) => errors.push(m));
      for (const e of errors) ctx.log(`could not list: ${e}`);
      if (errors.length && inv.length === 0) throw new Error(`the registry could not be listed: ${errors.join('; ')}`);
      const result: RegistryCleanupResult = {
        keep: p.keep,
        dry_run: p.dry_run,
        deleted: [],
        failed: [],
        freed_bytes: 0,
        unsupported: false,
      };
      const plan = inv.flatMap((x) => beyondPolicy(x.images, p.keep).map((v) => ({ v, target: x.target })));
      const kept = inv.reduce((s, x) => s + x.images.reduce((n, i) => n + Math.min(i.versions.length, p.keep), 0), 0);
      ctx.log(`${plan.length} version(s) beyond ${p.keep} per image; ${kept} kept${p.dry_run ? ' (dry run)' : ''}`);
      let done = 0;
      for (const { v, target } of plan) {
        ctx.signal.throwIfAborted();
        const what = `${v.repository}@${v.digest.slice(0, 19)} (${v.tags.join(', ')})`;
        if (p.dry_run) {
          ctx.log(`would delete ${what}`);
          result.deleted.push(v);
        } else {
          try {
            await this.deps.catalog.remove(target, v.repository, v.digest);
            ctx.log(`deleted ${what}`);
            result.deleted.push(v);
            result.freed_bytes += v.size_bytes ?? 0;
          } catch (err) {
            if (err instanceof CatalogError && err.reason === 'unsupported') {
              result.unsupported = true;
              ctx.log(`${err.message}: nothing deleted (the registry keeps every version)`);
              break;
            }
            ctx.log(`failed to delete ${what}: ${(err as Error).message}`);
            result.failed.push({ repository: v.repository, digest: v.digest, error: (err as Error).message });
          }
        }
        ctx.progress(10 + Math.round((90 * ++done) / plan.length));
      }
      this.cache = null;
      if (this.deps.builtinStore && !p.dry_run) {
        // Deleted manifests only drop references; the blobs go here (VM-292). Recent uploads are kept (a push running).
        const gc = await this.deps.builtinStore.collect();
        ctx.log(`built-in registry: ${gc.blobs} unreferenced blob(s) removed, ${gc.bytes} bytes freed`);
        result.gc_bytes = gc.bytes;
      }
      if (result.failed.length && !result.deleted.length) {
        throw new Error(`no version could be deleted: ${result.failed[0]!.error}`);
      }
      return result as unknown as JsonObject;
    };
  }

  private project(ref: string): Project {
    const p = this.deps.repos.projects.resolve(ref);
    if (!p) throw HttpError.notFound('project not found');
    return p;
  }
}

/** Whether the daily cleanup (03:30 in `timeZone`) is due: past 03:30 today and not yet queued today by the system. */
export function cleanupDue(
  now: number,
  timeZone: string,
  lastScheduledAt: string | null,
  at: { hour: number; minute: number } = { hour: 3, minute: 30 },
): boolean {
  const parts = (t: number) => {
    const f = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(t));
    const get = (k: string) => f.find((x) => x.type === k)?.value ?? '';
    return {
      day: `${get('year')}-${get('month')}-${get('day')}`,
      minutes: Number(get('hour')) * 60 + Number(get('minute')),
    };
  };
  const today = parts(now);
  if (today.minutes < at.hour * 60 + at.minute) return false;
  return !lastScheduledAt || parts(Date.parse(lastScheduledAt)).day !== today.day;
}
