/**
 * Docker leftovers (task VM-3077): what fills a node's Docker without a `vibem.*` label, so neither the disk GC nor the
 * prune may take it — images without a name, exited containers of failed build steps, the build cache and anonymous
 * volumes. The machine may be used for other things too: these are listed as choices of their own and removed only
 * when the owner picks them, never by the automatic GC.
 *
 * Kept in every case: what a container uses, what is younger than {@link LEFTOVER_MIN_AGE_H} hours (a build in progress
 * has stages nothing refers to yet), images a live run's build uses, and all images while a build step runs. Docker
 * checks again on removal: nothing is forced.
 */
import type { DockerLeftoverGroup, DockerLeftoverKind, DockerLeftoverRemoval, DockerUsage } from '@vibem/shared';
import { isVibemImage } from '../disk.js';
import { nodeBuildHolds, type BuildHolds } from './build-holds.js';
import type { DockerEngine } from './engine.js';

export const LEFTOVER_MIN_AGE_H = 24;
/** Items listed per group, largest first; the counts and sizes cover all. */
export const LEFTOVER_LIST_MAX = 100;
/** Age up to which the heartbeat reuses a `system df`: Docker walks every volume for it. */
export const DOCKER_DF_MAX_AGE_MS = 10 * 60_000;
/** Newest API whose `/system/df` has the lists below (1.52 replaced them). */
const DF_API = [1, 51] as const;

const MB = 1024 * 1024;
const toMb = (bytes: number) => Math.round((bytes / MB) * 10) / 10;

type Labels = Record<string, string> | null;
interface DfImage {
  Id: string;
  RepoTags?: string[] | null;
  RepoDigests?: string[] | null;
  Created?: number;
  Size?: number;
  SharedSize?: number;
  Labels?: Labels;
}
interface DfContainer {
  Id: string;
  Names?: string[] | null;
  Image?: string;
  ImageID?: string;
  Command?: string;
  State?: string;
  Created?: number;
  SizeRw?: number;
  Labels?: Labels;
  Mounts?: { Type?: string; Name?: string }[] | null;
}
interface DfVolume {
  Name: string;
  Driver?: string;
  CreatedAt?: string;
  Labels?: Labels;
  UsageData?: { RefCount?: number; Size?: number } | null;
}
interface DfCache {
  ID: string;
  Description?: string;
  InUse?: boolean;
  Shared?: boolean;
  Size?: number;
  CreatedAt?: string;
  LastUsedAt?: string | null;
}
export interface SystemDf {
  LayersSize?: number;
  Images?: DfImage[] | null;
  Containers?: DfContainer[] | null;
  Volumes?: DfVolume[] | null;
  BuildCache?: DfCache[] | null;
}

type Engine = Pick<DockerEngine, 'json'>;

async function systemDf(engine: Engine): Promise<SystemDf> {
  const { ApiVersion } = await engine.json<{ ApiVersion?: string }>('GET', '/version');
  const [major = 1, minor = 0] = (ApiVersion ?? '').split('.').map(Number);
  const newer = major > DF_API[0] || minor > DF_API[1];
  return engine.json<SystemDf>('GET', `${newer ? `/v${DF_API.join('.')}` : ''}/system/df`);
}

const sum = <T>(list: readonly T[] | null | undefined, of: (t: T) => number | undefined) =>
  (list ?? []).reduce((s, t) => s + Math.max(0, of(t) ?? 0), 0);

/** The SIZE column of `docker system df`. */
export function dockerUsage(df: SystemDf): DockerUsage {
  const images = df.LayersSize ?? 0;
  const containers = sum(df.Containers, (c) => c.SizeRw);
  const volumes = sum(df.Volumes, (v) => v.UsageData?.Size);
  // Cache records shared with images are counted there.
  const cache = sum(df.BuildCache, (b) => (b.Shared ? 0 : b.Size));
  return {
    images_mb: toMb(images),
    containers_mb: toMb(containers),
    volumes_mb: toMb(volumes),
    build_cache_mb: toMb(cache),
    total_mb: toMb(images + containers + volumes + cache),
  };
}

interface Leftover {
  target: string;
  label: string;
  bytes: number;
  created: number | null;
}
interface Found {
  kind: DockerLeftoverKind;
  items: Leftover[];
  recent: number;
  blocked: string | null;
}

const hasVibemLabel = (labels: Labels | undefined) => Object.keys(labels ?? {}).some((l) => l.startsWith('vibem.'));
const named = (refs: string[] | null | undefined) => (refs ?? []).filter((r) => !r.startsWith('<none>'));
const isAnonymous = (name: string | undefined) => /^[0-9a-f]{64}$/.test(name ?? '');
const time = (iso: string | null | undefined) => {
  const t = Date.parse(iso ?? '');
  return Number.isFinite(t) ? t : null;
};
const STOPPED = new Set(['exited', 'dead', 'created']);

export interface DockerLeftoversOptions {
  engine: Engine;
  holds?: Pick<BuildHolds, 'held'>;
  now?: () => number;
}

export interface LeftoversInput {
  dry_run: boolean;
  kinds: DockerLeftoverKind[];
}
export interface LeftoversOutcome {
  dry_run: boolean;
  min_age_hours: number;
  before_mb: number;
  after_mb: number;
  groups: DockerLeftoverGroup[];
  removed: DockerLeftoverRemoval[];
}

/** Docker's disk use for the heartbeat, and its leftovers: one per node process. */
export class DockerLeftovers {
  private last: { at: number; usage: DockerUsage } | undefined;
  private inflight: Promise<void> | undefined;
  private readonly now: () => number;

  constructor(private readonly opts: DockerLeftoversOptions) {
    this.now = opts.now ?? Date.now;
  }

  /**
   * The last known use (undefined: none yet). One older than {@link DOCKER_DF_MAX_AGE_MS} is measured again in the
   * background, so a slow Docker does not hold up the rest of the disk measurement.
   */
  usage(): DockerUsage | undefined {
    if (!this.inflight && (!this.last || this.now() - this.last.at >= DOCKER_DF_MAX_AGE_MS)) {
      this.inflight = this.df()
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => (this.inflight = undefined));
    }
    return this.last?.usage;
  }

  private async df(): Promise<SystemDf> {
    const df = await systemDf(this.opts.engine);
    this.last = { at: this.now(), usage: dockerUsage(df) };
    return df;
  }

  /** Lists the leftovers; with `dry_run: false` removes those of `kinds` first and lists what is left. */
  async run(input: LeftoversInput): Promise<LeftoversOutcome> {
    let df = await this.df();
    const before = dockerUsage(df).total_mb;
    let found = await this.find(df);
    const removed: DockerLeftoverRemoval[] = [];
    if (!input.dry_run) {
      // Containers first. An image only they hold is offered afterwards, not taken along unseen.
      for (const f of found) if (input.kinds.includes(f.kind)) removed.push(await this.remove(f));
      df = await this.df();
      found = await this.find(df);
    }
    return {
      dry_run: input.dry_run,
      min_age_hours: LEFTOVER_MIN_AGE_H,
      before_mb: before,
      after_mb: dockerUsage(df).total_mb,
      groups: found.map((f) => ({
        kind: f.kind,
        count: f.items.length,
        size_mb: toMb(sum(f.items, (i) => i.bytes)),
        recent: f.recent,
        blocked: f.blocked,
        items: f.items.slice(0, LEFTOVER_LIST_MAX).map((i) => ({
          target: i.target.slice(0, 256),
          label: i.label.slice(0, 200),
          size_mb: toMb(i.bytes),
          created_at: i.created === null ? null : new Date(i.created).toISOString(),
        })),
      })),
      removed,
    };
  }

  private async find(df: SystemDf): Promise<Found[]> {
    const cutoff = this.now() - LEFTOVER_MIN_AGE_H * 3600_000;
    const group = (kind: DockerLeftoverKind, all: Leftover[], blocked: string | null = null): Found => {
      // An unknown age is not an old one.
      const old = all.filter((i) => i.created !== null && i.created <= cutoff);
      return {
        kind,
        items: blocked ? [] : old.sort((a, b) => b.bytes - a.bytes),
        recent: all.length - old.length,
        blocked,
      };
    };

    const steps = await this.buildSteps(df.Containers ?? []);
    const running = steps.find((c) => !STOPPED.has(c.State ?? ''));
    const used = new Set((df.Containers ?? []).map((c) => c.ImageID));
    const holds = this.opts.holds ?? nodeBuildHolds;
    const images = (df.Images ?? []).filter(
      (i) =>
        named(i.RepoTags).length === 0 &&
        // Pulled by its digest: that is its name.
        named(i.RepoDigests).length === 0 &&
        !used.has(i.Id) &&
        !hasVibemLabel(i.Labels) &&
        !isVibemImage({ id: i.Id, tags: [], size: 0, created: 0, labels: i.Labels ?? {} }) &&
        !holds.held(i.Id),
    );
    const volumes = (df.Volumes ?? []).filter(
      (v) => isAnonymous(v.Name) && !hasVibemLabel(v.Labels) && v.UsageData?.RefCount === 0,
    );
    return [
      group(
        'containers',
        steps
          .filter((c) => STOPPED.has(c.State ?? ''))
          .map((c) => ({
            target: c.Id,
            label: `${(c.Names?.[0] ?? c.Id.slice(0, 12)).replace(/^\//, '')}: ${c.Command ?? ''}`,
            bytes: Math.max(0, c.SizeRw ?? 0),
            created: (c.Created ?? 0) * 1000 || null,
          })),
      ),
      group(
        'images',
        images.map((i) => ({
          target: i.Id,
          label: i.Id.replace(/^sha256:/, '').slice(0, 12),
          // Only its own layers: those shared with other images may stay.
          bytes: Math.max(0, (i.Size ?? 0) - Math.max(0, i.SharedSize ?? 0)),
          created: (i.Created ?? 0) * 1000 || null,
        })),
        running
          ? `a build is running (container ${(running.Names?.[0] ?? running.Id.slice(0, 12)).replace(/^\//, '')})`
          : null,
      ),
      group(
        'build_cache',
        (df.BuildCache ?? [])
          .filter((b) => !b.InUse)
          .map((b) => ({
            target: b.ID,
            label: b.Description?.trim() || b.ID,
            bytes: b.Shared ? 0 : Math.max(0, b.Size ?? 0),
            // Docker's `until` filter goes by the last use as well.
            created: time(b.LastUsedAt) ?? time(b.CreatedAt),
          })),
      ),
      group(
        'volumes',
        volumes.map((v) => ({
          target: v.Name,
          label: v.Name.slice(0, 12),
          bytes: Math.max(0, v.UsageData?.Size ?? 0),
          created: time(v.CreatedAt),
        })),
      ),
    ];
  }

  /**
   * Containers of the classic builder's steps, running or not: created from an image id instead of a name, without
   * labels of VibeMachine or Compose and without named volumes or bind mounts. The listing also shows an id when a
   * container's tag moved on to a newer image, so the container itself is asked.
   */
  private async buildSteps(containers: readonly DfContainer[]): Promise<DfContainer[]> {
    const out: DfContainer[] = [];
    for (const c of containers) {
      if (!/^(sha256:)?[0-9a-f]{12,64}$/.test(c.Image ?? '')) continue;
      if (hasVibemLabel(c.Labels) || Object.keys(c.Labels ?? {}).some((l) => l.startsWith('com.docker.compose.')))
        continue;
      if ((c.Mounts ?? []).some((m) => m.Type !== 'volume' || !isAnonymous(m.Name))) continue;
      const info = await this.opts.engine
        .json<{ Config?: { Image?: string } }>('GET', `/containers/${c.Id}/json`)
        .catch(() => undefined);
      if (info?.Config?.Image?.startsWith('sha256:')) out.push(c);
    }
    return out;
  }

  private async remove(f: Found): Promise<DockerLeftoverRemoval> {
    const out: DockerLeftoverRemoval = { kind: f.kind, count: 0, freed_mb: 0, failed: 0 };
    const { engine } = this.opts;
    if (f.kind === 'build_cache') {
      if (f.items.length === 0) return out;
      const filters = encodeURIComponent(JSON.stringify({ until: { [`${LEFTOVER_MIN_AGE_H}h`]: true } }));
      try {
        const r = await engine.json<{ CachesDeleted?: string[] | null; SpaceReclaimed?: number } | undefined>(
          'POST',
          `/build/prune?all=true&filters=${filters}`,
        );
        out.count = r?.CachesDeleted?.length ?? 0;
        out.freed_mb = toMb(r?.SpaceReclaimed ?? 0);
      } catch (err) {
        out.failed = f.items.length;
        out.error = message(err);
      }
      return out;
    }
    let bytes = 0;
    for (const i of f.items) {
      const id = encodeURIComponent(i.target);
      const path =
        f.kind === 'containers' ? `/containers/${id}?v=true` : f.kind === 'images' ? `/images/${id}` : `/volumes/${id}`;
      try {
        await engine.json('DELETE', path);
        out.count++;
        bytes += i.bytes;
      } catch (err) {
        // Gone meanwhile (an image also goes with its last child).
        if ((err as { status?: number }).status === 404) continue;
        out.failed++;
        out.error ??= message(err);
      }
    }
    out.freed_mb = toMb(bytes);
    return out;
  }
}

const message = (err: unknown) =>
  String((err as Error)?.message ?? err)
    .replace(/^[A-Z]+ \/\S*: /, '')
    .slice(0, 500);
