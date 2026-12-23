/**
 * Registry cleanup and usage (task VM-317, backend of VM-209; SPEC §17.40): project images live in the registry as
 * `<namespace>/<project>-<image>` (VM-208). The master lists them over the OCI distribution API
 * ({@link RegistryCatalog}), groups each repository's tags into versions by digest and sorts them newest first by the
 * config's `created` (of an index: its first platform image's). The policy keeps current + previous (`keep` 2) per
 * image, what a kept index points to and every version without a date (VM-2262, {@link beyondKeep}); the job
 * `registry.cleanup` deletes the rest (daily at 03:30 in the owner's time zone, or on request). Keeping fewer than the policy needs the owner's
 * confirmation: the request answers 409 `confirmation_required` with the preview first. Platform images
 * (`vibemachine`, `vibemachine-run`, `vibem-registry-test`) belong to no project; of them only the node image
 * `vibemachine` is cleaned (task VM-533, global cleanups on the platform registry): per architecture it keeps the
 * master's own commit and the newest build before it, plus whatever a moving alias names ({@link nodeImagePlan}).
 */
import {
  REGISTRY_KEEP_DEFAULT,
  shortCommit,
  type BuildStamp,
  type JsonObject,
  type Project,
  type RegistryCleanupRequest,
  type RegistryCleanupResult,
  type RegistryFacet,
  type RegistryImageVersion,
  type RegistryUsage,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { JobContext, JobRunner, JobService } from '../jobs/index.js';
import type { SecretVault } from '../secrets/index.js';
import { CatalogError } from './catalog.js';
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

/** A version as the master listed it: with the digests its index points to (VM-2262). */
export type ListedVersion = RegistryImageVersion & { manifests?: string[] };

/** One project's images in its registry. */
interface ProjectImages {
  project: Project;
  registry: string;
  /** The registry integration's facet the images were listed through (VM-834). */
  facet: RegistryFacet;
  images: { repository: string; versions: ListedVersion[] }[];
}

export interface RegistryCleanupDeps {
  repos: Pick<Repositories, 'projects' | 'jobs'>;
  /** The effective setting (`locate`) and its registry facet (`facet`, VM-834): catalog reads and deletes. */
  registry: Pick<RegistryService, 'locate' | 'facet'>;
  /** Groups projects by the credential their setting names (a secret missing from the vault = anonymous). */
  vault?: Pick<SecretVault, 'get'>;
  now?: () => number;
  /**
   * The built-in registry's storage (task VM-292): its disk usage goes into `GET /registry/usage`, and after a cleanup
   * the job collects the images no tag needs any more and their blobs (that is what frees the disk).
   */
  builtinStore?: {
    usage(): Promise<{ bytes: number; blobs: number }>;
    collect(opts?: { graceMs?: number }): Promise<{ blobs: number; bytes: number }>;
  };
  /** The master's build (VM-533): the node image of its commit is always kept. Without it no node image goes. */
  build?: () => BuildStamp;
}

/** `0.4.0-3ecb144f[-dirty][-amd64]`: a build tag of a node image (VM-533); null for aliases and anything else. */
function nodeBuildTag(tag: string): { commit: string; arch: string | null } | null {
  const m = /^\d[\w.]*-([0-9a-f]{7,40})(?:-dirty)?(?:-([a-z0-9]+))?$/.exec(tag);
  if (!m || m[2] === 'dirty') return null;
  return { commit: m[1]!.slice(0, 8), arch: m[2] ?? null };
}

/**
 * Which node image versions (by digest) a cleanup removes (task VM-533, pure). Per architecture the builds (commits)
 * newest first by `created`: the master's commit and the newest other one stay (`keep_commits`); a version stays when
 * a kept build names it or when it carries a tag that is not a build tag (a moving alias such as `0.4.0-amd64`,
 * `latest-amd64`, or anything pushed by hand). A multi-arch manifest (`<version>-<sha>`) stays while its commit is
 * kept for any architecture. Without the master's commit nothing is removed.
 */
export function nodeImagePlan(
  versions: readonly RegistryImageVersion[],
  masterCommit: string | null,
): { keep: RegistryImageVersion[]; remove: RegistryImageVersion[] } {
  const master = shortCommit(masterCommit);
  if (!master) return { keep: [...versions], remove: [] };
  const sorted = sortVersions([...versions]);
  const kept = new Map<string, Set<string>>();
  for (const v of sorted) {
    for (const t of v.tags) {
      const b = nodeBuildTag(t);
      if (!b?.arch) continue;
      const set = kept.get(b.arch) ?? new Set([master]);
      // The master's build plus the newest other build of this architecture.
      if (set.size < 2 || set.has(b.commit)) set.add(b.commit);
      kept.set(b.arch, set);
    }
  }
  const anyKept = new Set([master, ...[...kept.values()].flatMap((s) => [...s])]);
  const keep: RegistryImageVersion[] = [];
  const remove: RegistryImageVersion[] = [];
  for (const v of sorted) {
    const tags = v.tags.map((t) => ({ t, b: nodeBuildTag(t) }));
    const stays =
      tags.some(({ b }) => b === null) ||
      tags.some(({ b }) => (b!.arch ? (kept.get(b!.arch)?.has(b!.commit) ?? true) : anyKept.has(b!.commit)));
    (stays ? keep : remove).push(v);
  }
  // Multi-arch manifests first: they reference the per-architecture images.
  const isList = (v: RegistryImageVersion) => v.tags.every((t) => nodeBuildTag(t)?.arch === null);
  remove.sort((a, b) => Number(isList(b)) - Number(isList(a)));
  return { keep, remove };
}

/** Versions newest first: by `created` (unknown last), then by the highest tag. */
export function sortVersions<V extends RegistryImageVersion>(versions: readonly V[]): V[] {
  const t = (v: RegistryImageVersion) => (v.created ? Date.parse(v.created) : -Infinity);
  const tag = (v: RegistryImageVersion) => [...v.tags].sort().at(-1) ?? '';
  return [...versions].sort((a, b) => t(b) - t(a) || (tag(a) < tag(b) ? 1 : tag(a) > tag(b) ? -1 : 0));
}

/** Every digest the indexes among `versions` point to. */
const partsOf = (versions: readonly ListedVersion[]) => new Set(versions.flatMap((v) => v.manifests ?? []));

/**
 * The versions of one image beyond the newest `keep` (VM-2262). A version without a date is never one of them: nothing
 * says that it is old. An image an index points to (`1.2-amd64` of `1.2`) is a part of that version, not one of its own:
 * it stays with any index that stays, and goes after its indexes unless it is as new as what is kept.
 */
export function beyondKeep(versions: readonly ListedVersion[], keep: number): ListedVersion[] {
  const at = (v: ListedVersion) => Date.parse(v.created!);
  const parts = partsOf(versions);
  const dated = sortVersions(versions).filter((v) => v.created !== null);
  const whole = dated.filter((v) => !parts.has(v.digest));
  const gone = whole.slice(keep);
  const oldestKept = Math.min(...whole.slice(0, keep).map(at));
  const needed = partsOf(versions.filter((v) => !gone.includes(v)));
  return [...gone, ...dated.filter((v) => parts.has(v.digest) && !needed.has(v.digest) && at(v) < oldestKept)];
}

/** The versions beyond `keep` of every image. */
export function beyondPolicy(images: ProjectImages['images'], keep: number): RegistryImageVersion[] {
  return images.flatMap((i) => beyondKeep(i.versions, keep).map(listed));
}

/** The version as the API and the job result show it. */
const listed = ({ manifests: _parts, ...version }: ListedVersion): RegistryImageVersion => version;

const bytes = (vs: readonly RegistryImageVersion[]) => vs.reduce((s, v) => s + (v.size_bytes ?? 0), 0);

export class RegistryCleanup {
  private readonly now: () => number;
  private cache: { at: number; usage: RegistryUsage; setting: string } | null = null;

  constructor(private readonly deps: RegistryCleanupDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * Every project's images, grouped by the registry its effective setting names (one catalog listing per registry
   * and namespace). Projects without a usable setting are skipped; `onError` hears a failed registry. Whose a
   * repository is depends on every project of its registry and namespace, whatever their credentials, also with `only`
   * one listed and with projects in the trash, which can be restored (VM-2403).
   */
  async inventory(only?: Project, onError?: (msg: string) => void): Promise<ProjectImages[]> {
    const groups = new Map<
      string,
      { facet: RegistryFacet; registry: string; ns: string; place: string; projects: Project[] }
    >();
    /** Registry and namespace → every project whose images live there. */
    const sharing = new Map<string, Project[]>();
    for (const project of this.deps.repos.projects.list({})) {
      let where: ReturnType<RegistryService['locate']>;
      try {
        where = this.deps.registry.locate(project);
      } catch {
        continue;
      }
      const ns = where.namespace.toLowerCase();
      const place = `${where.registry} ${ns}`;
      sharing.set(place, [...(sharing.get(place) ?? []), project]);
      if (only ? project.id !== only.id : project.deleted_at) continue;
      const secret = where.secret && this.deps.vault?.get(where.secret) ? where.secret : null;
      const key = `${where.origin} ${where.namespace} ${where.username} ${secret ?? ''}`;
      let g = groups.get(key);
      if (!g) {
        let facet: RegistryFacet;
        try {
          facet = this.deps.registry.facet(project);
        } catch (err) {
          onError?.(`${where.registry}: ${(err as Error).message}`);
          continue;
        }
        g = { registry: where.registry, ns, place, facet, projects: [] };
      }
      g.projects.push(project);
      groups.set(key, g);
    }
    const out: ProjectImages[] = [];
    for (const g of groups.values()) {
      let repos: string[];
      try {
        repos = await g.facet.repositories(`${g.ns}/`);
      } catch (err) {
        onError?.(`${g.registry}: ${(err as Error).message}`);
        continue;
      }
      // Longest slug first: `shop-api-run` belongs to project shop-api, not shop.
      const bySlug = [...sharing.get(g.place)!].sort((a, b) => b.slug.length - a.slug.length);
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
            images.push({ repository, versions: await this.versions(g.facet, repository) });
          }
        } catch (err) {
          onError?.(`${project.slug}: ${(err as Error).message}`);
          continue;
        }
        out.push({ project, registry: g.registry, facet: g.facet, images });
      }
    }
    return out;
  }

  /** A repository's tags grouped into versions by digest, newest first. */
  private async versions(facet: RegistryFacet, repository: string): Promise<ListedVersion[]> {
    const byDigest = new Map<string, ListedVersion>();
    for (const tag of await facet.tags(repository)) {
      const m = await facet.manifest(repository, tag);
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
          ...(m.manifests ? { manifests: m.manifests } : {}),
        });
    }
    return sortVersions([...byDigest.values()]);
  }

  /**
   * The node image versions of the platform registry a global cleanup removes (VM-533, {@link nodeImagePlan}); none
   * without the master's commit or a usable platform setting.
   */
  private async nodeImagePlan(onError: (msg: string) => void) {
    const commit = this.deps.build?.().commit ?? null;
    if (!shortCommit(commit)) return null;
    let where: ReturnType<RegistryService['locate']>;
    try {
      where = this.deps.registry.locate();
    } catch {
      return null;
    }
    let facet: RegistryFacet;
    try {
      facet = this.deps.registry.facet();
    } catch {
      return null;
    }
    const repository = `${where.namespace}/vibemachine`.toLowerCase();
    try {
      const versions = await this.versions(facet, repository);
      const plan = nodeImagePlan(versions, commit);
      const going = new Set(plan.remove.map((v) => v.digest));
      // What a kept multi-arch manifest points to stays with it (VM-2262).
      const needed = partsOf(versions.filter((v) => !going.has(v.digest)));
      return {
        keep: [...plan.keep, ...plan.remove.filter((v) => needed.has(v.digest))],
        remove: plan.remove.filter((v) => !needed.has(v.digest)).map(listed),
        facet,
      };
    } catch (err) {
      onError(`${repository}: ${(err as Error).message}`);
      return null;
    }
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
    let address: string | null = null;
    try {
      ({ kind, registry: address } = this.deps.registry.locate());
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
      address,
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
      const plan = inv.flatMap((x) => beyondPolicy(x.images, p.keep).map((v) => ({ v, facet: x.facet })));
      const kept = inv.reduce((s, x) => s + x.images.reduce((n, i) => n + i.versions.length, 0), 0) - plan.length;
      ctx.log(`${plan.length} version(s) beyond ${p.keep} per image; ${kept} kept${p.dry_run ? ' (dry run)' : ''}`);
      for (const { repository, versions } of inv.flatMap((x) => x.images)) {
        const undated = versions.length > p.keep ? versions.filter((v) => v.created === null) : [];
        if (!undated.length) continue;
        const tags = undated.map((v) => v.tags.join(', ')).join('; ');
        ctx.log(`${repository}: ${undated.length} version(s) without a creation date are never deleted (${tags})`);
      }
      // The node image (VM-533): the master's commit and the previous build per architecture stay.
      if (!project) {
        const nodes = await this.nodeImagePlan((m) => ctx.log(`could not list: ${m}`));
        if (nodes) {
          ctx.log(
            `node image: ${nodes.remove.length} older build(s) to delete; ${nodes.keep.length} kept (the master's ` +
              'commit, the previous build per architecture and what the moving aliases name)',
          );
          plan.push(...nodes.remove.map((v) => ({ v, facet: nodes.facet })));
        }
      }
      let done = 0;
      for (const { v, facet } of plan) {
        ctx.signal.throwIfAborted();
        const what = `${v.repository}@${v.digest.slice(0, 19)} (${v.tags.join(', ')})`;
        if (p.dry_run) {
          ctx.log(`would delete ${what}`);
          result.deleted.push(v);
        } else {
          try {
            await facet.remove(v.repository, v.digest);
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
